import type { DailyScore, Sample, SleepPeriod, SleepTime } from "./data";
import { clock, clockFromMinutes, compact, duration, limitingFactors, rating, round } from "./format";

export interface NightSummary {
  day: string;
  score?: number | undefined;
  rating?: string | undefined;
  limiting?: Array<{ factor: string; score: number }> | undefined;
  bedtime?: string | undefined;
  wake?: string | undefined;
  total_sleep?: string | undefined;
  total_sleep_hours?: number | undefined;
  time_in_bed?: string | undefined;
  deep?: string | undefined;
  rem?: string | undefined;
  light?: string | undefined;
  awake?: string | undefined;
  efficiency_pct?: number | undefined;
  latency?: string | undefined;
  lowest_hr_bpm?: number | undefined;
  avg_hr_bpm?: number | undefined;
  avg_hrv_ms?: number | undefined;
  breathing_rate?: number | undefined;
  restless_periods?: number | undefined;
  naps?: string | undefined;
}

/** One night in human units. `daily` carries Oura's score and contributors for that day. */
export function summarizeNight(
  day: string,
  main: SleepPeriod | undefined,
  naps: SleepPeriod[],
  daily: DailyScore | undefined,
): NightSummary {
  const napSeconds = naps.reduce((sum, nap) => sum + (nap.total_sleep_duration ?? 0), 0);
  return compact({
    day,
    score: daily?.score ?? undefined,
    rating: rating(daily?.score) ?? undefined,
    limiting: limitingFactors(daily?.contributors),
    bedtime: clock(main?.bedtime_start) ?? undefined,
    wake: clock(main?.bedtime_end) ?? undefined,
    total_sleep: duration(main?.total_sleep_duration) ?? undefined,
    total_sleep_hours:
      main?.total_sleep_duration != null ? round(main.total_sleep_duration / 3600, 2) : undefined,
    time_in_bed: duration(main?.time_in_bed) ?? undefined,
    deep: duration(main?.deep_sleep_duration) ?? undefined,
    rem: duration(main?.rem_sleep_duration) ?? undefined,
    light: duration(main?.light_sleep_duration) ?? undefined,
    awake: duration(main?.awake_time) ?? undefined,
    efficiency_pct: main?.efficiency ?? undefined,
    latency: duration(main?.latency) ?? undefined,
    lowest_hr_bpm: main?.lowest_heart_rate ?? undefined,
    avg_hr_bpm: main?.average_heart_rate != null ? Math.round(main.average_heart_rate) : undefined,
    avg_hrv_ms: main?.average_hrv ?? undefined,
    breathing_rate: main?.average_breath != null ? round(main.average_breath, 1) : undefined,
    restless_periods: main?.restless_periods ?? undefined,
    naps: naps.length > 0 ? `${naps.length} other period(s), ${duration(napSeconds)} asleep` : undefined,
  });
}

const STAGES: Record<string, string> = { "1": "deep", "2": "light", "3": "rem", "4": "awake" };

/**
 * Oura's 5-minute stage string ("4422331114…") as stage segments with local start times.
 * Merges consecutive equal stages, so a night is ~20-60 segments instead of ~100 characters
 * the model would have to decode.
 */
export function hypnogram(period: SleepPeriod): Array<{ start: string; stage: string; minutes: number }> {
  const phases = period.sleep_phase_5_min;
  const startMinutes = parseClockMinutes(period.bedtime_start);
  if (!phases || startMinutes === null) return [];
  const segments: Array<{ start: string; stage: string; minutes: number }> = [];
  let runStart = 0;
  for (let i = 1; i <= phases.length; i += 1) {
    if (i === phases.length || phases[i] !== phases[runStart]) {
      segments.push({
        start: clockFromMinutes(startMinutes + runStart * 5),
        stage: STAGES[phases[runStart] ?? ""] ?? "unknown",
        minutes: (i - runStart) * 5,
      });
      runStart = i;
    }
  }
  return segments;
}

/** Average a 5-minute Oura sample series into hourly buckets with local clock labels. */
export function hourlyFromSample(sample: Sample | null | undefined): Array<{ hour: string; avg: number; min: number; max: number }> {
  if (!sample || sample.items.length === 0) return [];
  const startMinutes = parseClockMinutes(sample.timestamp);
  if (startMinutes === null) return [];
  const buckets = new Map<number, number[]>();
  sample.items.forEach((value, index) => {
    if (typeof value !== "number") return;
    const minute = startMinutes + (index * sample.interval) / 60;
    const hour = Math.floor(minute / 60);
    const list = buckets.get(hour) ?? [];
    list.push(value);
    buckets.set(hour, list);
  });
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, values]) => ({
      hour: clockFromMinutes(hour * 60),
      avg: Math.round(values.reduce((sum, v) => sum + v, 0) / values.length),
      min: Math.min(...values),
      max: Math.max(...values),
    }));
}

const RECOMMENDATIONS: Record<string, string> = {
  improve_efficiency: "Improve sleep efficiency (less time awake in bed).",
  earlier_bedtime: "Go to bed earlier.",
  later_bedtime: "Go to bed later.",
  earlier_wake_up_time: "Wake up earlier.",
  later_wake_up_time: "Wake up later.",
  follow_optimal_bedtime: "Keep to the optimal bedtime window.",
};

/** Oura's bedtime guidance: offsets are seconds from local midnight (negative = previous evening). */
export function bedtimeGuidance(times: SleepTime[]): { window?: string | undefined; advice?: string | undefined; status?: string | undefined } | undefined {
  const latest = times.at(-1);
  if (!latest) return undefined;
  const window = latest.optimal_bedtime
    ? `${clockFromMinutes(latest.optimal_bedtime.start_offset / 60)}–${clockFromMinutes(latest.optimal_bedtime.end_offset / 60)}`
    : undefined;
  return compact({
    window,
    advice: latest.recommendation ? RECOMMENDATIONS[latest.recommendation] ?? latest.recommendation : undefined,
    status: latest.status ?? undefined,
  });
}

function parseClockMinutes(iso: string): number | null {
  const match = /T(\d{2}):(\d{2})/.exec(iso);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}
