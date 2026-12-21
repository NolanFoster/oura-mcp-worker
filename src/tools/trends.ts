import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays, DateInputError } from "../dates";
import { createFetcher, localToday, userOffsetMinutes } from "../insights/data";
import { circularMeanMinutes, clockFromMinutes, compact, round } from "../insights/format";
import { interpret, loadDailyMetrics, METRIC_NAMES, METRICS, type DayMetrics, type MetricName } from "../insights/metrics";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

type Bucket = "day" | "week" | "month";
const MAX_DAILY_WEEKS = 5;

const DEFAULT_METRICS: MetricName[] = [
  "readiness_score",
  "sleep_score",
  "activity_score",
  "hrv",
  "resting_hr",
  "total_sleep",
  "steps",
];

const outputSchema = z.object({
  period: z.object({ start: z.string(), end: z.string(), bucket: z.string() }),
  previous_period: z.object({ start: z.string(), end: z.string() }).optional(),
  metrics: z.array(
    z.object({
      metric: z.string(),
      unit: z.string(),
      better: z.string(),
      period_avg: z.union([z.number(), z.string()]).optional(),
      previous_avg: z.union([z.number(), z.string()]).optional(),
      change: z.number().optional(),
      change_pct: z.number().optional(),
      interpretation: z.string().optional(),
      buckets: z.array(z.record(z.string(), z.unknown())),
    }),
  ),
  notes: zNotes.optional(),
});

export function registerTrends(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_trends",
    {
      title: "Trends",
      description:
        "How metrics are changing: daily, weekly or monthly values for each metric, plus the change versus the preceding period of equal length and whether that change is better or worse. Use for \"is my HRV improving?\", \"compare this week to last\", or day-by-day values such as readiness or steps per day (bucket=day, up to 5 weeks). Read-only.",
      inputSchema: z.object({
        metrics: z
          .array(z.enum(METRIC_NAMES))
          .min(1)
          .max(10)
          .optional()
          .describe(`Metrics to trend. Default: ${DEFAULT_METRICS.join(", ")}.`),
        weeks: z.number().int().min(1).max(52).optional().describe("Length of the period ending today, in weeks. Default 8."),
        bucket: z
          .enum(["day", "week", "month"])
          .optional()
          .describe("day = one value per day (weeks <= 5); week or month = averages. Default: week (month when weeks > 16)."),
        compare_to_previous: z
          .boolean()
          .optional()
          .describe("Also compare against the preceding period of the same length. Default true."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await trends(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function trends(
  ctx: ToolContext,
  args: {
    metrics?: MetricName[] | undefined;
    weeks?: number | undefined;
    bucket?: Bucket | undefined;
    compare_to_previous?: boolean | undefined;
  },
) {
  const metrics = args.metrics ?? DEFAULT_METRICS;
  const weeks = args.weeks ?? 8;
  const bucket = args.bucket ?? (weeks > 16 ? "month" : "week");
  const compare = args.compare_to_previous ?? true;
  if (bucket === "day" && weeks > MAX_DAILY_WEEKS) {
    throw new DateInputError(`bucket=day is limited to ${MAX_DAILY_WEEKS} weeks; use week or month for longer periods.`);
  }

  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const end = localToday(offset, ctx.now());
  const start = addUtcDays(end, -(weeks * 7 - 1));
  const prevEnd = addUtcDays(start, -1);
  const prevStart = addUtcDays(prevEnd, -(weeks * 7 - 1));

  const table = await loadDailyMetrics(f, { start: compare ? prevStart : start, end }, metrics);
  const inPeriod = (from: string, to: string) => [...table.entries()].filter(([day]) => day >= from && day <= to);

  const result = metrics.map((metric) => {
    const current = values(inPeriod(start, end), metric);
    const previous = compare ? values(inPeriod(prevStart, prevEnd), metric) : [];
    const periodAvg = average(metric, current);
    const previousAvg = average(metric, previous);
    const numeric = metric !== "bedtime" && typeof periodAvg === "number" && typeof previousAvg === "number";
    return compact({
      metric,
      unit: metric === "bedtime" ? "local clock time" : METRICS[metric].unit,
      better: METRICS[metric].better,
      period_avg: display(metric, periodAvg),
      previous_avg: display(metric, previousAvg),
      change: numeric ? round((periodAvg as number) - (previousAvg as number), 1) : undefined,
      change_pct:
        numeric && previousAvg !== 0
          ? round((((periodAvg as number) - (previousAvg as number)) / Math.abs(previousAvg as number)) * 100, 1)
          : undefined,
      interpretation: numeric ? interpret(metric, previousAvg as number, periodAvg as number) : undefined,
      buckets: buckets(inPeriod(start, end), metric, bucket),
    });
  });

  const notes = fetchNotes(f);
  const empty = result.filter((m) => m.period_avg === undefined).map((m) => m.metric);
  if (empty.length) notes.push(`No data in this period for: ${empty.join(", ")}.`);

  return compact({
    period: { start, end, bucket },
    previous_period: compare ? { start: prevStart, end: prevEnd } : undefined,
    metrics: result,
    notes,
  });
}

function values(rows: Array<[string, DayMetrics]>, metric: MetricName): number[] {
  return rows.map(([, row]) => row[metric]).filter((v): v is number => typeof v === "number");
}

function average(metric: MetricName, list: number[]): number | undefined {
  if (list.length === 0) return undefined;
  if (metric === "bedtime") return circularMeanMinutes(list) ?? undefined;
  return list.reduce((sum, v) => sum + v, 0) / list.length;
}

function display(metric: MetricName, value: number | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  return metric === "bedtime" ? clockFromMinutes(value) : round(value, 1);
}

function buckets(rows: Array<[string, DayMetrics]>, metric: MetricName, bucket: Bucket) {
  const groups = new Map<string, number[]>();
  for (const [day, row] of rows) {
    const value = row[metric];
    if (typeof value !== "number") continue;
    const key = bucket === "month" ? day.slice(0, 7) : bucket === "day" ? day : weekStart(day);
    const list = groups.get(key) ?? [];
    list.push(value);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, list]) =>
      bucket === "day"
        ? { day: key, value: display(metric, average(metric, list)) }
        : { [bucket === "month" ? "month" : "week_of"]: key, avg: display(metric, average(metric, list)), days: list.length },
    );
}

/** Monday of the ISO week containing `day`. */
function weekStart(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addUtcDays(day, -((weekday + 6) % 7));
}
