import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  ACTIVITY_SUMMARY_FIELDS,
  createFetcher,
  listByDay,
  localToday,
  resolveRange,
  userOffsetMinutes,
  type DailyActivity,
  type Session,
  type Workout,
} from "../insights/data";
import { clock, compact, duration, km, limitingFactors, mean, rating, round } from "../insights/format";
import { dateParam, fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const outputSchema = z.object({
  range: z.object({ start: z.string(), end: z.string() }),
  days: z.array(z.record(z.string(), z.unknown())),
  workouts: z
    .array(z.record(z.string(), z.unknown()))
    .describe("start_iso/end_iso can be passed to get_heart_rate to see heart rate during a workout."),
  sessions: z.array(z.record(z.string(), z.unknown())),
  totals: z.record(z.string(), z.unknown()).optional(),
  notes: zNotes.optional(),
});

export function registerActivity(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "review_activity",
    {
      title: "Review activity",
      description:
        "Movement and exercise over a date range (default: last 7 days, max 92): per day the activity score and what limited it, steps, calories, active and sedentary time; every workout (type, time, duration, intensity, calories, distance) and guided/unguided session (meditation, breathing, naps) with mood; plus totals and daily averages. Read-only.",
      inputSchema: z.object({
        start_date: dateParam("First day"),
        end_date: dateParam("Last day (defaults to today)"),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await reviewActivity(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function reviewActivity(ctx: ToolContext, args: { start_date?: string | undefined; end_date?: string | undefined }) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const today = localToday(offset, ctx.now());
  const range = resolveRange(args, today, 7, 92);

  const [activity, workouts, sessions] = await Promise.all([
    listByDay<DailyActivity>(f, "/v2/usercollection/daily_activity", range, ACTIVITY_SUMMARY_FIELDS),
    listByDay<Workout>(f, "/v2/usercollection/workout", range),
    listByDay<Session>(f, "/v2/usercollection/session", range, "day,type,start_datetime,end_datetime,mood"),
  ]);

  const days = activity.map((a) => {
    const active = (a.high_activity_time ?? 0) + (a.medium_activity_time ?? 0) + (a.low_activity_time ?? 0);
    return compact({
      day: a.day,
      score: a.score ?? undefined,
      rating: rating(a.score) ?? undefined,
      limiting: limitingFactors(a.contributors),
      steps: a.steps,
      active_calories: a.active_calories,
      total_calories: a.total_calories,
      active_time: duration(active) ?? undefined,
      high_intensity: duration(a.high_activity_time) ?? undefined,
      medium_intensity: duration(a.medium_activity_time) ?? undefined,
      sedentary: duration(a.sedentary_time) ?? undefined,
      not_worn: a.non_wear_time ? duration(a.non_wear_time) ?? undefined : undefined,
      partial_day: a.day === today ? true : undefined,
    });
  });

  const workoutRows = workouts.map((w) =>
    compact({
      day: w.day,
      activity: w.label ?? w.activity.replaceAll("_", " "),
      start: clock(w.start_datetime) ?? undefined,
      duration: duration((Date.parse(w.end_datetime) - Date.parse(w.start_datetime)) / 1000) ?? undefined,
      intensity: w.intensity,
      calories: w.calories != null ? Math.round(w.calories) : undefined,
      distance_km: km(w.distance) ?? undefined,
      source: w.source.replaceAll("_", " "),
      start_iso: w.start_datetime,
      end_iso: w.end_datetime,
    }),
  );

  const sessionRows = sessions.map((s) =>
    compact({
      day: s.day,
      type: s.type,
      start: clock(s.start_datetime) ?? undefined,
      duration: duration((Date.parse(s.end_datetime) - Date.parse(s.start_datetime)) / 1000) ?? undefined,
      mood: s.mood ?? undefined,
    }),
  );

  const complete = activity.filter((a) => a.day !== today);
  const totalSteps = activity.reduce((sum, a) => sum + (a.steps ?? 0), 0);
  const notes = fetchNotes(f);
  if (activity.some((a) => a.day === today)) notes.push("Today's activity is partial (day still in progress).");

  return compact({
    range,
    days,
    workouts: workoutRows,
    sessions: sessionRows,
    totals: compact({
      steps: totalSteps,
      avg_daily_steps: complete.length ? Math.round(mean(complete.map((a) => a.steps)) ?? 0) : undefined,
      avg_activity_score: complete.length ? round(mean(complete.map((a) => a.score)) ?? 0, 1) : undefined,
      active_calories: activity.reduce((sum, a) => sum + (a.active_calories ?? 0), 0),
      workouts: workouts.length,
      workout_time: duration(
        workouts.reduce((sum, w) => sum + (Date.parse(w.end_datetime) - Date.parse(w.start_datetime)) / 1000, 0),
      ) ?? undefined,
    }),
    notes,
  });
}
