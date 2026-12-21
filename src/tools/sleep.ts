import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays } from "../dates";
import {
  byDay,
  createFetcher,
  listByDay,
  localToday,
  mainSleepByDay,
  resolveRange,
  SLEEP_SUMMARY_FIELDS,
  userOffsetMinutes,
  type DailyScore,
  type SleepPeriod,
  type SleepTime,
} from "../insights/data";
import {
  circularMeanMinutes,
  circularSpreadMinutes,
  clockFromMinutes,
  compact,
  duration,
  mean,
  minutesOfDay,
  nums,
  round,
} from "../insights/format";
import { bedtimeGuidance, hourlyFromSample, hypnogram, summarizeNight } from "../insights/sleep";
import { dateParam, fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const MAX_NIGHTS = 31;

const outputSchema = z.object({
  range: z.object({ start: z.string(), end: z.string() }),
  nights: z
    .array(z.record(z.string(), z.unknown()))
    .describe("One entry per night (main sleep), newest last. `day` is the date the sleep ended."),
  averages: z.record(z.string(), z.unknown()).optional(),
  consistency: z.record(z.string(), z.unknown()).optional(),
  bedtime_guidance: z.record(z.string(), z.unknown()).optional(),
  night_detail: z
    .object({
      day: z.string(),
      stages: z.array(z.object({ start: z.string(), stage: z.string(), minutes: z.number() })),
      heart_rate_hourly: z.array(z.record(z.string(), z.unknown())),
      hrv_hourly: z.array(z.record(z.string(), z.unknown())),
    })
    .optional(),
  notes: zNotes.optional(),
});

export function registerSleep(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "analyze_sleep",
    {
      title: "Analyze sleep",
      description:
        "Sleep quality over a range of nights (default: last 7, max 31): per night the score and what limited it, bedtime/wake time, total/deep/REM/light sleep, efficiency, latency, lowest heart rate and HRV; plus averages, bedtime consistency and Oura's recommended bedtime window. Set detail=\"night\" with a single date for a stage-by-stage timeline and hourly heart rate/HRV for that night. Dates are the day the sleep ended (Oura convention). Read-only.",
      inputSchema: z.object({
        start_date: dateParam("First night"),
        end_date: dateParam("Last night (defaults to today)"),
        detail: z
          .enum(["summary", "night"])
          .optional()
          .describe("summary (default) or night: adds the sleep-stage timeline and hourly HR/HRV for end_date."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await analyzeSleep(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function analyzeSleep(
  ctx: ToolContext,
  args: { start_date?: string | undefined; end_date?: string | undefined; detail?: "summary" | "night" | undefined },
) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const today = localToday(offset, ctx.now());
  const wantsNight = args.detail === "night";
  const range = wantsNight
    ? resolveRange({ start_date: args.end_date ?? args.start_date, end_date: args.end_date ?? args.start_date }, today, 1, 1)
    : resolveRange(args, today, 7, MAX_NIGHTS);
  const guidanceRange = { start: addUtcDays(range.end, -7), end: range.end };

  const [daily, periods, sleepTime] = await Promise.all([
    listByDay<DailyScore>(f, "/v2/usercollection/daily_sleep", range),
    // Full periods (with time series) only for a single-night drill-down.
    listByDay<SleepPeriod>(f, "/v2/usercollection/sleep", range, wantsNight ? undefined : SLEEP_SUMMARY_FIELDS),
    listByDay<SleepTime>(f, "/v2/usercollection/sleep_time", guidanceRange),
  ]);

  const dailyByDay = byDay(daily);
  const mains = mainSleepByDay(periods);
  const days = [...new Set([...mains.keys(), ...dailyByDay.keys()])].sort();
  const nights = days.map((day) => {
    const entry = mains.get(day);
    return summarizeNight(day, entry?.main, entry?.naps ?? [], dailyByDay.get(day));
  });

  const mainPeriods = days.map((day) => mains.get(day)?.main).filter((p): p is SleepPeriod => p !== undefined);
  const bedtimes = nums(mainPeriods.map((p) => minutesOfDay(p.bedtime_start)));
  const wakes = nums(mainPeriods.map((p) => minutesOfDay(p.bedtime_end)));
  const avgBed = circularMeanMinutes(bedtimes);
  const avgWake = circularMeanMinutes(wakes);
  const bedSpread = circularSpreadMinutes(bedtimes);

  const notes = fetchNotes(f);
  if (nights.length === 0) notes.push(`No sleep recorded between ${range.start} and ${range.end}.`);

  const night = wantsNight ? mains.get(range.end)?.main : undefined;
  if (wantsNight && !night) notes.push(`No main sleep recorded for ${range.end}.`);

  return compact({
    range,
    nights,
    averages:
      nights.length > 1
        ? compact({
            nights: nights.length,
            score: roundOrUndef(mean(nights.map((n) => n.score))),
            total_sleep: duration(mean(mainPeriods.map((p) => p.total_sleep_duration))) ?? undefined,
            deep: duration(mean(mainPeriods.map((p) => p.deep_sleep_duration))) ?? undefined,
            rem: duration(mean(mainPeriods.map((p) => p.rem_sleep_duration))) ?? undefined,
            efficiency_pct: roundOrUndef(mean(mainPeriods.map((p) => p.efficiency))),
            lowest_hr_bpm: roundOrUndef(mean(mainPeriods.map((p) => p.lowest_heart_rate))),
            avg_hrv_ms: roundOrUndef(mean(mainPeriods.map((p) => p.average_hrv))),
          })
        : undefined,
    consistency:
      bedtimes.length > 1 && avgBed !== null
        ? compact({
            avg_bedtime: clockFromMinutes(avgBed),
            avg_wake: avgWake !== null ? clockFromMinutes(avgWake) : undefined,
            bedtime_variability_min: bedSpread !== null ? Math.round(bedSpread) : undefined,
            assessment:
              bedSpread === null ? undefined : bedSpread <= 30 ? "consistent" : bedSpread <= 60 ? "somewhat irregular" : "irregular",
          })
        : undefined,
    bedtime_guidance: bedtimeGuidance(sleepTime),
    night_detail: night
      ? {
          day: range.end,
          stages: hypnogram(night),
          heart_rate_hourly: hourlyFromSample(night.heart_rate),
          hrv_hourly: hourlyFromSample(night.hrv),
        }
      : undefined,
    notes,
  });
}

function roundOrUndef(value: number | null): number | undefined {
  return value === null ? undefined : round(value, 1);
}
