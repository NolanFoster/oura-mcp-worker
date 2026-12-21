import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays, DateInputError, isIsoDate } from "../dates";
import { createFetcher, listByTime, localToday, resolveRange, userOffsetMinutes } from "../insights/data";
import type { AllowedOuraPath } from "../oura";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

/** Day-indexed collections (start_date/end_date). */
const DAY_COLLECTIONS = [
  "daily_sleep",
  "sleep",
  "sleep_time",
  "daily_readiness",
  "daily_activity",
  "daily_stress",
  "daily_resilience",
  "daily_spo2",
  "daily_cardiovascular_age",
  "vO2_max",
  "workout",
  "session",
  "enhanced_tag",
  "rest_mode_period",
] as const;
/** Timestamp-indexed or undated collections. */
const TIME_COLLECTIONS = ["heartrate", "ring_battery_level", "ring_configuration"] as const;
const COLLECTIONS = [...DAY_COLLECTIONS, ...TIME_COLLECTIONS] as const;
type Collection = (typeof COLLECTIONS)[number];

/** High-frequency series that dominate response size; dropped unless asked for. */
const HEAVY_FIELDS = [
  "met",
  "class_5_min",
  "heart_rate",
  "hrv",
  "heart_rate_variability",
  "motion_count",
  "movement_30_sec",
  "sleep_phase_30_sec",
  "sleep_phase_5_min",
  "app_sleep_phase_5_min",
];

const MAX_ITEMS = 200;

const outputSchema = z.object({
  collection: z.string(),
  count: z.number(),
  truncated: z.boolean(),
  data: z.array(z.record(z.string(), z.unknown())),
  notes: zNotes.optional(),
});

export function registerRaw(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "query_oura_raw",
    {
      title: "Query raw Oura data",
      description:
        "Escape hatch for questions the other tools cannot answer: returns raw Oura v2 records for one collection and date range (max 31 days, 200 records). Prefer get_daily_briefing, analyze_sleep, get_trends, review_activity and get_heart_rate, which summarise and interpret. Durations are seconds; high-frequency series are omitted unless include_timeseries is true. Read-only.",
      inputSchema: z.object({
        collection: z.enum(COLLECTIONS).describe("Oura collection name."),
        start_date: z.string().optional().describe("YYYY-MM-DD, inclusive. Default: 7 days before end_date."),
        end_date: z.string().optional().describe("YYYY-MM-DD, inclusive. Default: today."),
        fields: z
          .string()
          .optional()
          .describe("Comma-separated Oura field names to return (filters the response; id is always included)."),
        include_timeseries: z.boolean().optional().describe("Keep 5-minute/30-second series. Default false."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await raw(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function raw(
  ctx: ToolContext,
  args: {
    collection: Collection;
    start_date?: string | undefined;
    end_date?: string | undefined;
    fields?: string | undefined;
    include_timeseries?: boolean | undefined;
  },
) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const today = localToday(offset, ctx.now());
  if (args.start_date && !isIsoDate(args.start_date)) throw new DateInputError("start_date must be YYYY-MM-DD.");
  const range = resolveRange(args, today, 7, 31);
  const path = `/v2/usercollection/${args.collection}` as AllowedOuraPath;

  let query: Record<string, string | undefined>;
  if (args.collection === "heartrate" || args.collection === "ring_battery_level") {
    const startMs = Date.parse(`${range.start}T00:00:00Z`) - offset * 60_000;
    const endMs = Date.parse(`${addUtcDays(range.end, 1)}T00:00:00Z`) - offset * 60_000;
    query = { start_datetime: new Date(startMs).toISOString(), end_datetime: new Date(endMs).toISOString() };
  } else if (args.collection === "ring_configuration") {
    query = {};
  } else {
    query = { start_date: range.start, end_date: addUtcDays(range.end, 1) };
  }
  query.fields = args.fields;

  const items = await listByTime<Record<string, unknown>>(f, path, query, 10);
  const inRange = items.filter((item) => {
    const day = (item.day ?? item.start_day) as string | undefined;
    return typeof day !== "string" || (day >= range.start && day <= range.end);
  });
  const stripped = args.include_timeseries
    ? inRange
    : inRange.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => !HEAVY_FIELDS.includes(key))));

  const notes = fetchNotes(f);
  const truncated = stripped.length > MAX_ITEMS || f.truncated;
  if (stripped.length > MAX_ITEMS) notes.push(`Showing the first ${MAX_ITEMS} of ${stripped.length} records; narrow the range.`);
  if (!args.include_timeseries && inRange.some((item) => HEAVY_FIELDS.some((key) => key in item))) {
    notes.push("High-frequency series omitted; set include_timeseries to keep them.");
  }

  return {
    collection: args.collection,
    count: Math.min(stripped.length, MAX_ITEMS),
    truncated,
    data: stripped.slice(0, MAX_ITEMS),
    ...(notes.length ? { notes } : {}),
  };
}
