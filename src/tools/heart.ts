import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DateInputError, isIsoDate, isIsoDateTime } from "../dates";
import { createFetcher, listByTime, localToday, userOffsetMinutes, type HeartRateRow } from "../insights/data";
import { compact, formatOffset, localDateTime, offsetMinutes } from "../insights/format";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const RESOLUTION_MINUTES = { "5min": 5, "15min": 15, hourly: 60 } as const;
type Resolution = keyof typeof RESOLUTION_MINUTES | "raw";
const MAX_RAW_HOURS = 6;
const MAX_HOURS = 7 * 24;

const outputSchema = z.object({
  window: z.object({ start: z.string(), end: z.string(), timezone: z.string(), resolution: z.string() }),
  overall: z
    .object({ min_bpm: z.number(), avg_bpm: z.number(), max_bpm: z.number(), samples: z.number() })
    .optional(),
  by_source: z
    .record(z.string(), z.object({ avg_bpm: z.number(), samples: z.number() }))
    .optional()
    .describe("Averages by measurement context: awake, rest, sleep, workout, session, live."),
  series: z.array(z.record(z.string(), z.unknown())),
  notes: zNotes.optional(),
});

export function registerHeart(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_heart_rate",
    {
      title: "Heart rate",
      description:
        "Heart rate over a time window, summarised: min/avg/max per bucket (hourly by default; 15min, 5min, or raw samples for windows up to 6 hours), overall stats, and averages by context (awake, rest, sleep, workout). Give a local `date`, or `start`/`end` timestamps — e.g. a workout's start_iso/end_iso from review_activity. Times are shown in the user's local timezone. Read-only.",
      inputSchema: z.object({
        date: z.string().optional().describe("A local day (YYYY-MM-DD). Ignored when start is given. Default: today."),
        start: z.string().optional().describe("RFC 3339 start, e.g. 2026-12-20T07:30:00-08:00."),
        end: z.string().optional().describe("RFC 3339 end. Default: start + 24h, capped at now."),
        resolution: z.enum(["hourly", "15min", "5min", "raw"]).optional().describe("Bucket size. Default hourly."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await heartRate(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function heartRate(
  ctx: ToolContext,
  args: { date?: string | undefined; start?: string | undefined; end?: string | undefined; resolution?: Resolution | undefined },
) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const now = ctx.now();
  const userOffset = await userOffsetMinutes(f, now);
  const resolution = args.resolution ?? "hourly";

  let startMs: number;
  let endMs: number;
  let offset = userOffset;
  if (args.start) {
    if (!isIsoDateTime(args.start)) throw new DateInputError("start must be an RFC 3339 timestamp.");
    if (args.end && !isIsoDateTime(args.end)) throw new DateInputError("end must be an RFC 3339 timestamp.");
    startMs = Date.parse(args.start);
    endMs = args.end ? Date.parse(args.end) : Math.min(startMs + 86_400_000, now.getTime());
    offset = offsetMinutes(args.start) ?? userOffset;
  } else {
    const day = args.date ?? localToday(userOffset, now);
    if (!isIsoDate(day)) throw new DateInputError("date must be a valid YYYY-MM-DD date.");
    startMs = Date.parse(`${day}T00:00:00Z`) - userOffset * 60_000;
    endMs = Math.min(startMs + 86_400_000, now.getTime());
  }
  if (endMs <= startMs) throw new DateInputError("end must be after start.");
  const hours = (endMs - startMs) / 3_600_000;
  if (hours > MAX_HOURS) throw new DateInputError("Window too long: at most 7 days. Use get_trends for longer periods.");
  if (resolution === "raw" && hours > MAX_RAW_HOURS) {
    throw new DateInputError(`raw resolution is limited to ${MAX_RAW_HOURS} hours; use 5min or hourly for longer windows.`);
  }

  const rows = await listByTime<HeartRateRow>(
    f,
    "/v2/usercollection/heartrate",
    { start_datetime: new Date(startMs).toISOString(), end_datetime: new Date(endMs).toISOString() },
    20,
  );

  const local = (ms: number) => {
    const { date, time } = localDateTime(ms, offset);
    return `${date} ${time}`;
  };
  const notes = fetchNotes(f);
  if (rows.length === 0) notes.push("No heart-rate samples in this window (ring not worn or not yet synced).");

  const bpms = rows.map((r) => r.bpm);
  const bySource = new Map<string, number[]>();
  for (const row of rows) {
    const list = bySource.get(row.source) ?? [];
    list.push(row.bpm);
    bySource.set(row.source, list);
  }

  let series: Array<Record<string, unknown>>;
  if (resolution === "raw") {
    series = rows.map((r) => ({ time: local(Date.parse(r.timestamp)).slice(11), bpm: r.bpm, source: r.source }));
  } else {
    const size = RESOLUTION_MINUTES[resolution] * 60_000;
    const buckets = new Map<number, HeartRateRow[]>();
    for (const row of rows) {
      const key = Math.floor(Date.parse(row.timestamp) / size) * size;
      const list = buckets.get(key) ?? [];
      list.push(row);
      buckets.set(key, list);
    }
    const multiDay = hours > 24;
    series = [...buckets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([key, list]) => {
        const values = list.map((r) => r.bpm);
        const sources = [...new Set(list.map((r) => r.source))];
        return compact({
          time: multiDay ? local(key) : local(key).slice(11),
          min: Math.min(...values),
          avg: Math.round(values.reduce((s, v) => s + v, 0) / values.length),
          max: Math.max(...values),
          samples: values.length,
          context: sources.length === 1 ? sources[0] : sources.join("+"),
        });
      });
  }

  return compact({
    window: { start: local(startMs), end: local(endMs), timezone: formatOffset(offset), resolution },
    overall: bpms.length
      ? {
          min_bpm: Math.min(...bpms),
          avg_bpm: Math.round(bpms.reduce((s, v) => s + v, 0) / bpms.length),
          max_bpm: Math.max(...bpms),
          samples: bpms.length,
        }
      : undefined,
    by_source: bySource.size
      ? Object.fromEntries(
          [...bySource.entries()].map(([source, list]) => [
            source,
            { avg_bpm: Math.round(list.reduce((s, v) => s + v, 0) / list.length), samples: list.length },
          ]),
        )
      : undefined,
    series,
    notes,
  });
}
