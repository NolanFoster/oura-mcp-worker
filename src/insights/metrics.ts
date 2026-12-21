import {
  ACTIVITY_SUMMARY_FIELDS,
  listByDay,
  mainSleepByDay,
  SLEEP_SUMMARY_FIELDS,
  type DailyActivity,
  type DailyReadiness,
  type DailyScore,
  type DailySpo2,
  type DailyStress,
  type DayRange,
  type Fetcher,
  type SleepPeriod,
} from "./data";
import { minutesOfDay, round } from "./format";

/**
 * Metrics an agent can ask about by name. Each is one number per local day.
 * `better` tells the agent which direction is an improvement.
 */
export const METRICS = {
  readiness_score: { unit: "score 0-100", better: "higher", source: "readiness" },
  sleep_score: { unit: "score 0-100", better: "higher", source: "daily_sleep" },
  activity_score: { unit: "score 0-100", better: "higher", source: "activity" },
  hrv: { unit: "ms (average HRV during main sleep)", better: "higher", source: "sleep" },
  resting_hr: { unit: "bpm (lowest heart rate during main sleep)", better: "lower", source: "sleep" },
  total_sleep: { unit: "hours (main sleep)", better: "higher", source: "sleep" },
  deep_sleep: { unit: "minutes", better: "higher", source: "sleep" },
  rem_sleep: { unit: "minutes", better: "higher", source: "sleep" },
  sleep_efficiency: { unit: "% of time in bed asleep", better: "higher", source: "sleep" },
  sleep_latency: { unit: "minutes to fall asleep", better: "lower", source: "sleep" },
  bedtime: { unit: "minutes after local midnight (circular; 1380 = 23:00)", better: "neutral", source: "sleep" },
  breathing_rate: { unit: "breaths/min", better: "neutral", source: "sleep" },
  steps: { unit: "steps", better: "higher", source: "activity" },
  active_calories: { unit: "kcal", better: "higher", source: "activity" },
  temperature_deviation: { unit: "°C vs personal baseline", better: "closer_to_zero", source: "readiness" },
  spo2: { unit: "% average blood oxygen overnight", better: "higher", source: "spo2" },
  breathing_disturbance: { unit: "index 0-100", better: "lower", source: "spo2" },
  stress_high: { unit: "minutes in high stress", better: "lower", source: "stress" },
  recovery_high: { unit: "minutes in high recovery", better: "higher", source: "stress" },
} as const;

export type MetricName = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as [MetricName, ...MetricName[]];
export type DayMetrics = Partial<Record<MetricName, number>>;

type Source = (typeof METRICS)[MetricName]["source"];

/** Fetch only the sources the requested metrics need and index them by local day. */
export async function loadDailyMetrics(
  f: Fetcher,
  range: DayRange,
  metrics: readonly MetricName[],
): Promise<Map<string, DayMetrics>> {
  const sources = new Set<Source>(metrics.map((metric) => METRICS[metric].source));
  const [readiness, dailySleep, activity, sleep, spo2, stress] = await Promise.all([
    sources.has("readiness")
      ? listByDay<DailyReadiness>(f, "/v2/usercollection/daily_readiness", range, "day,score,temperature_deviation")
      : [],
    sources.has("daily_sleep") ? listByDay<DailyScore>(f, "/v2/usercollection/daily_sleep", range, "day,score") : [],
    sources.has("activity")
      ? listByDay<DailyActivity>(f, "/v2/usercollection/daily_activity", range, ACTIVITY_SUMMARY_FIELDS)
      : [],
    sources.has("sleep") ? listByDay<SleepPeriod>(f, "/v2/usercollection/sleep", range, SLEEP_SUMMARY_FIELDS) : [],
    sources.has("spo2") ? listByDay<DailySpo2>(f, "/v2/usercollection/daily_spo2", range) : [],
    sources.has("stress") ? listByDay<DailyStress>(f, "/v2/usercollection/daily_stress", range) : [],
  ]);

  return buildMetricTable({ readiness, dailySleep, activity, sleep, spo2, stress }, metrics);
}

export interface MetricSources {
  readiness?: DailyReadiness[];
  dailySleep?: DailyScore[];
  activity?: DailyActivity[];
  sleep?: SleepPeriod[];
  spo2?: DailySpo2[];
  stress?: DailyStress[];
}

/** Pure: index already-fetched Oura data into one row of metrics per local day. */
export function buildMetricTable(
  { readiness = [], dailySleep = [], activity = [], sleep = [], spo2 = [], stress = [] }: MetricSources,
  metrics: readonly MetricName[] = METRIC_NAMES,
): Map<string, DayMetrics> {
  const table = new Map<string, DayMetrics>();
  const set = (day: string, metric: MetricName, value: number | null | undefined) => {
    if (typeof value !== "number" || !Number.isFinite(value) || !metrics.includes(metric)) return;
    const row = table.get(day) ?? {};
    row[metric] = value;
    table.set(day, row);
  };

  for (const r of readiness) {
    set(r.day, "readiness_score", r.score);
    set(r.day, "temperature_deviation", r.temperature_deviation);
  }
  for (const s of dailySleep) set(s.day, "sleep_score", s.score);
  for (const a of activity) {
    set(a.day, "activity_score", a.score);
    set(a.day, "steps", a.steps);
    set(a.day, "active_calories", a.active_calories);
  }
  for (const [day, { main }] of mainSleepByDay(sleep)) {
    set(day, "hrv", main.average_hrv);
    set(day, "resting_hr", main.lowest_heart_rate);
    set(day, "total_sleep", main.total_sleep_duration != null ? round(main.total_sleep_duration / 3600, 2) : null);
    set(day, "deep_sleep", main.deep_sleep_duration != null ? Math.round(main.deep_sleep_duration / 60) : null);
    set(day, "rem_sleep", main.rem_sleep_duration != null ? Math.round(main.rem_sleep_duration / 60) : null);
    set(day, "sleep_efficiency", main.efficiency);
    set(day, "sleep_latency", main.latency != null ? Math.round(main.latency / 60) : null);
    set(day, "bedtime", minutesOfDay(main.bedtime_start));
    set(day, "breathing_rate", main.average_breath);
  }
  for (const s of spo2) {
    set(s.day, "spo2", s.spo2_percentage?.average != null ? round(s.spo2_percentage.average, 1) : null);
    set(s.day, "breathing_disturbance", s.breathing_disturbance_index);
  }
  for (const s of stress) {
    set(s.day, "stress_high", s.stress_high != null ? Math.round(s.stress_high / 60) : null);
    set(s.day, "recovery_high", s.recovery_high != null ? Math.round(s.recovery_high / 60) : null);
  }
  return table;
}

export type Interpretation = "better" | "worse" | "unchanged" | "n/a";

/** Whether moving from `before` to `after` is an improvement for this metric. */
export function interpret(metric: MetricName, before: number, after: number): Interpretation {
  const better = METRICS[metric].better;
  const scale = Math.max(Math.abs(before), 1);
  if (Math.abs(after - before) / scale < 0.02) return "unchanged";
  switch (better) {
    case "higher":
      return after > before ? "better" : "worse";
    case "lower":
      return after < before ? "better" : "worse";
    case "closer_to_zero":
      return Math.abs(after) < Math.abs(before) ? "better" : "worse";
    default:
      return "n/a";
  }
}

export interface BaselineDeviation {
  metric: MetricName;
  value: number;
  baseline_avg: number;
  /** Standard deviations from the personal baseline. */
  sd_from_baseline: number;
  interpretation: Interpretation;
  unit: string;
}

/**
 * Metrics on `day` that are unusual for this person: at least `threshold` standard deviations
 * from their own average over the other days in `table` (needs 7+ baseline days).
 */
export function unusualVsBaseline(
  table: Map<string, DayMetrics>,
  day: string,
  metrics: readonly MetricName[],
  threshold = 1,
): BaselineDeviation[] {
  const today = table.get(day);
  if (!today) return [];
  const out: BaselineDeviation[] = [];
  for (const metric of metrics) {
    const value = today[metric];
    if (value === undefined || metric === "bedtime") continue;
    const history = [...table.entries()]
      .filter(([d]) => d < day)
      .map(([, row]) => row[metric])
      .filter((v): v is number => typeof v === "number");
    if (history.length < 7) continue;
    const avg = history.reduce((sum, v) => sum + v, 0) / history.length;
    const sd = Math.sqrt(history.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (history.length - 1));
    // Floor the spread at 5% of the average so a very steady baseline still flags a large change
    // without tiny wobbles producing huge z-scores.
    const spread = Math.max(sd, Math.abs(avg) * 0.05, 1e-6);
    const z = (value - avg) / spread;
    if (Math.abs(z) < threshold) continue;
    out.push({
      metric,
      value,
      baseline_avg: round(avg, 1),
      sd_from_baseline: round(z, 1),
      interpretation: interpret(metric, avg, value),
      unit: METRICS[metric].unit,
    });
  }
  return out.sort((a, b) => Math.abs(b.sd_from_baseline) - Math.abs(a.sd_from_baseline));
}
