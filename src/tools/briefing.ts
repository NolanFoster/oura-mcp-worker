import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays, DateInputError, isIsoDate } from "../dates";
import {
  ACTIVITY_SUMMARY_FIELDS,
  byDay,
  createFetcher,
  listByDay,
  localToday,
  mainSleepByDay,
  SLEEP_SUMMARY_FIELDS,
  userOffsetMinutes,
  type DailyActivity,
  type DailyReadiness,
  type DailyResilience,
  type DailyScore,
  type DailySpo2,
  type DailyStress,
  type SleepPeriod,
  type SleepTime,
} from "../insights/data";
import { compact, duration, formatOffset, limitingFactors, rating, round } from "../insights/format";
import { buildMetricTable, unusualVsBaseline, type MetricName } from "../insights/metrics";
import { bedtimeGuidance, summarizeNight } from "../insights/sleep";
import { dateParam, fail, fetchNotes, ok, READ_ONLY, zLimiting, zNotes, zRating, type ToolContext } from "./common";

const BASELINE_METRICS: MetricName[] = [
  "readiness_score",
  "sleep_score",
  "hrv",
  "resting_hr",
  "total_sleep",
  "deep_sleep",
  "rem_sleep",
  "sleep_efficiency",
  "temperature_deviation",
  "spo2",
  "breathing_disturbance",
];

const outputSchema = z.object({
  date: z.string(),
  timezone: z.string(),
  headline: z.string().describe("One-paragraph plain-language summary of the day."),
  readiness: z
    .object({
      score: z.number().optional(),
      rating: zRating.optional(),
      limiting: zLimiting.optional(),
      temperature_deviation_c: z.number().optional(),
    })
    .optional(),
  last_night: z.record(z.string(), z.unknown()).optional().describe("Main sleep that ended on this date."),
  activity_previous_day: z.record(z.string(), z.unknown()).optional(),
  activity_today_so_far: z.record(z.string(), z.unknown()).optional(),
  stress: z.record(z.string(), z.unknown()).optional(),
  resilience: z.string().optional(),
  blood_oxygen: z.record(z.string(), z.unknown()).optional(),
  bedtime_guidance: z.record(z.string(), z.unknown()).optional(),
  unusual_vs_baseline: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe("Metrics at least 1 SD from the user's own 28-day average."),
  notes: zNotes.optional(),
});

export function registerBriefing(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_daily_briefing",
    {
      title: "Daily briefing",
      description:
        "Start here for \"how am I doing / how did I sleep / should I train hard today?\". One call returns the day's readiness, last night's sleep, the previous day's activity, stress, resilience, blood oxygen and Oura's bedtime guidance, each with its score rating and the factors pulling it down, plus any metric that is unusual against the user's own 28-day baseline. Defaults to the most recent day with data. Read-only.",
      inputSchema: z.object({ date: dateParam("Day to brief on; defaults to the latest day with data") }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async ({ date }) => {
      try {
        return ok(await briefing(ctx, date));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function briefing(ctx: ToolContext, requested: string | undefined) {
  if (requested !== undefined && !isIsoDate(requested)) {
    throw new DateInputError("date must be a valid YYYY-MM-DD date.");
  }
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const today = localToday(offset, ctx.now());
  const anchor = requested ?? today;
  const range = { start: addUtcDays(anchor, -28), end: anchor };
  const recent = { start: addUtcDays(anchor, -7), end: anchor };

  const [readiness, dailySleep, sleep, activity, stress, spo2, resilience, sleepTime] = await Promise.all([
    listByDay<DailyReadiness>(f, "/v2/usercollection/daily_readiness", range),
    listByDay<DailyScore>(f, "/v2/usercollection/daily_sleep", range),
    listByDay<SleepPeriod>(f, "/v2/usercollection/sleep", range, SLEEP_SUMMARY_FIELDS),
    listByDay<DailyActivity>(f, "/v2/usercollection/daily_activity", range, ACTIVITY_SUMMARY_FIELDS),
    listByDay<DailyStress>(f, "/v2/usercollection/daily_stress", recent),
    listByDay<DailySpo2>(f, "/v2/usercollection/daily_spo2", range),
    listByDay<DailyResilience>(f, "/v2/usercollection/daily_resilience", recent),
    listByDay<SleepTime>(f, "/v2/usercollection/sleep_time", recent),
  ]);

  // Without an explicit date, brief on the latest day Oura has scored (today's data may not be synced yet).
  const latestScored = [...readiness, ...dailySleep].map((item) => item.day).sort().at(-1);
  const date = requested ?? latestScored ?? anchor;
  const notes = fetchNotes(f);
  if (!requested && latestScored && latestScored < today) {
    notes.push(`No scored data for ${today} yet (the ring may not have synced); briefing on ${latestScored}.`);
  }

  const r = byDay(readiness).get(date);
  const nights = mainSleepByDay(sleep).get(date);
  const ds = byDay(dailySleep).get(date);
  const activityByDay = byDay(activity);
  const prevActivity = activityByDay.get(addUtcDays(date, -1));
  const todayActivity = date === today ? activityByDay.get(date) : undefined;
  const st = byDay(stress).get(date) ?? stress.at(-1);
  const ox = byDay(spo2).get(date);
  const res = resilience.at(-1);

  const table = buildMetricTable({ readiness, dailySleep, sleep, spo2 }, BASELINE_METRICS);
  const unusual = unusualVsBaseline(table, date, BASELINE_METRICS);
  const night = nights || ds ? summarizeNight(date, nights?.main, nights?.naps ?? [], ds) : undefined;

  if (!r && !night) {
    notes.push(`Oura has no readiness or sleep data for ${date}.`);
  }

  const result = compact({
    date,
    timezone: formatOffset(offset),
    headline: headline({ r, night, prevActivity, unusualCount: unusual.length }),
    readiness: r
      ? compact({
          score: r.score ?? undefined,
          rating: rating(r.score) ?? undefined,
          limiting: limitingFactors(r.contributors),
          temperature_deviation_c: r.temperature_deviation != null ? round(r.temperature_deviation, 2) : undefined,
        })
      : undefined,
    last_night: night,
    activity_previous_day: prevActivity ? activitySummary(prevActivity) : undefined,
    activity_today_so_far: todayActivity
      ? compact({ steps: todayActivity.steps, active_calories: todayActivity.active_calories })
      : undefined,
    stress: st
      ? compact({
          day: st.day,
          summary: st.day_summary ?? undefined,
          high_stress: duration(st.stress_high) ?? undefined,
          high_recovery: duration(st.recovery_high) ?? undefined,
        })
      : undefined,
    resilience: res ? `${res.level} (as of ${res.day})` : undefined,
    blood_oxygen: ox
      ? compact({
          average_pct: ox.spo2_percentage?.average != null ? round(ox.spo2_percentage.average, 1) : undefined,
          breathing_disturbance_index: ox.breathing_disturbance_index ?? undefined,
        })
      : undefined,
    bedtime_guidance: bedtimeGuidance(sleepTime),
    unusual_vs_baseline: unusual,
    notes,
  });
  return result;
}

function activitySummary(a: DailyActivity) {
  const active = (a.high_activity_time ?? 0) + (a.medium_activity_time ?? 0) + (a.low_activity_time ?? 0);
  return compact({
    day: a.day,
    score: a.score ?? undefined,
    rating: rating(a.score) ?? undefined,
    limiting: limitingFactors(a.contributors),
    steps: a.steps,
    active_calories: a.active_calories,
    active_time: duration(active) ?? undefined,
    sedentary_time: duration(a.sedentary_time) ?? undefined,
  });
}

function headline(input: {
  r: DailyReadiness | undefined;
  night: ReturnType<typeof summarizeNight> | undefined;
  prevActivity: DailyActivity | undefined;
  unusualCount: number;
}): string {
  const parts: string[] = [];
  const { r, night, prevActivity } = input;
  if (r?.score != null) {
    const limiting = limitingFactors(r.contributors).slice(0, 3).map((l) => l.factor);
    parts.push(
      `Readiness ${r.score} (${rating(r.score)?.replace("_", " ")})${limiting.length ? `, held back by ${limiting.join(", ")}` : ""}.`,
    );
  }
  if (night) {
    const bits = [
      night.score != null ? `score ${night.score} (${night.rating?.replace("_", " ")})` : null,
      night.total_sleep ? `${night.total_sleep} asleep` : null,
      night.bedtime && night.wake ? `${night.bedtime}–${night.wake}` : null,
    ].filter(Boolean);
    if (bits.length) parts.push(`Sleep: ${bits.join(", ")}.`);
  }
  if (prevActivity) {
    parts.push(
      `Previous day: ${prevActivity.steps ?? 0} steps${prevActivity.score != null ? `, activity score ${prevActivity.score}` : ""}.`,
    );
  }
  if (input.unusualCount > 0) {
    parts.push(`${input.unusualCount} metric(s) unusual vs your 28-day baseline (see unusual_vs_baseline).`);
  }
  return parts.join(" ") || "No Oura data for this day.";
}
