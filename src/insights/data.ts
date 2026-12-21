import { addUtcDays, DateInputError, isIsoDate } from "../dates";
import { TZ_KEY, type Env } from "../env";
import { MissingScopeError, ouraGet, ouraList, type AllowedOuraPath } from "../oura";
import { offsetMinutes } from "./format";

/** Shapes of the Oura v2 fields this server reads (OpenAPI 1.44). Unread fields are omitted. */
export type Contributors = Record<string, number | null>;

export interface DailyScore {
  day: string;
  score: number | null;
  contributors?: Contributors;
  timestamp?: string;
}

export interface DailyReadiness extends DailyScore {
  temperature_deviation?: number | null;
  temperature_trend_deviation?: number | null;
}

export interface DailyActivity extends DailyScore {
  steps?: number;
  active_calories?: number;
  total_calories?: number;
  high_activity_time?: number;
  medium_activity_time?: number;
  low_activity_time?: number;
  sedentary_time?: number;
  resting_time?: number;
  non_wear_time?: number;
  equivalent_walking_distance?: number;
  inactivity_alerts?: number;
  target_calories?: number;
}

export interface DailyStress {
  day: string;
  day_summary: "restored" | "normal" | "stressful" | null;
  stress_high: number | null;
  recovery_high: number | null;
}

export interface DailyResilience {
  day: string;
  level: string;
  contributors?: Record<string, number>;
}

export interface DailySpo2 {
  day: string;
  spo2_percentage: { average: number } | null;
  breathing_disturbance_index: number | null;
}

export interface Sample {
  interval: number;
  items: Array<number | null>;
  timestamp: string;
}

export interface SleepPeriod {
  id: string;
  day: string;
  type: "deleted" | "sleep" | "long_sleep" | "late_nap" | "rest" | null;
  bedtime_start: string;
  bedtime_end: string;
  total_sleep_duration?: number | null;
  time_in_bed?: number;
  awake_time?: number | null;
  deep_sleep_duration?: number | null;
  light_sleep_duration?: number | null;
  rem_sleep_duration?: number | null;
  efficiency?: number | null;
  latency?: number | null;
  lowest_heart_rate?: number | null;
  average_heart_rate?: number | null;
  average_hrv?: number | null;
  average_breath?: number | null;
  restless_periods?: number | null;
  sleep_phase_5_min?: string | null;
  heart_rate?: Sample | null;
  hrv?: Sample | null;
}

export interface SleepTime {
  day: string;
  optimal_bedtime: { day_tz: number; start_offset: number; end_offset: number } | null;
  recommendation: string | null;
  status: string | null;
}

export interface Workout {
  id: string;
  day: string;
  activity: string;
  label: string | null;
  intensity: string;
  calories: number | null;
  distance: number | null;
  start_datetime: string;
  end_datetime: string;
  source: string;
}

export interface Session {
  id: string;
  day: string;
  type: string;
  start_datetime: string;
  end_datetime: string;
  mood: string | null;
  heart_rate?: Sample | null;
}

export interface EnhancedTag {
  id: string;
  tag_type_code: string | null;
  custom_name: string | null;
  comment: string | null;
  start_day: string;
  end_day: string | null;
  start_time: string;
}

export interface HeartRateRow {
  timestamp: string;
  bpm: number;
  source: string;
}

export interface Vo2Max {
  day: string;
  vo2_max: number;
}

export interface CardiovascularAge {
  day: string;
  vascular_age: number | null;
  pulse_wave_velocity: number | null;
}

export interface RestModePeriod {
  start_day: string;
  end_day: string | null;
  start_time: string | null;
  end_time: string | null;
}

export interface RingConfiguration {
  hardware_type: string | null;
  firmware_version: string | null;
  color: string | null;
  design: string | null;
  size: number | null;
  set_up_at: string | null;
}

export interface BatteryRow {
  timestamp: string;
  level: number;
  charging: boolean | null;
  in_charger: boolean | null;
}

export interface PersonalInfo {
  age: number | null;
  biological_sex: string | null;
  weight: number | null;
  height: number | null;
}

/** Per-period summary fields for sleep: excludes the large 5-minute/30-second time series. */
export const SLEEP_SUMMARY_FIELDS = [
  "day",
  "type",
  "bedtime_start",
  "bedtime_end",
  "total_sleep_duration",
  "time_in_bed",
  "awake_time",
  "deep_sleep_duration",
  "light_sleep_duration",
  "rem_sleep_duration",
  "efficiency",
  "latency",
  "lowest_heart_rate",
  "average_heart_rate",
  "average_hrv",
  "average_breath",
  "restless_periods",
].join(",");

/** Daily activity without the 1 440-item MET series and the 5-minute class string. */
export const ACTIVITY_SUMMARY_FIELDS = [
  "day",
  "score",
  "contributors",
  "timestamp",
  "steps",
  "active_calories",
  "total_calories",
  "target_calories",
  "high_activity_time",
  "medium_activity_time",
  "low_activity_time",
  "sedentary_time",
  "resting_time",
  "non_wear_time",
  "equivalent_walking_distance",
  "inactivity_alerts",
].join(",");

export interface DayRange {
  /** Inclusive. */
  start: string;
  /** Inclusive. */
  end: string;
}

export interface Fetcher {
  env: Env;
  fetchImpl: typeof fetch;
  /** Scopes that turned out to be missing while building this answer. */
  missingScopes: Set<string>;
  /** Set when a list hit the page cap. */
  truncated: boolean;
}

export function createFetcher(env: Env, fetchImpl: typeof fetch): Fetcher {
  return { env, fetchImpl, missingScopes: new Set(), truncated: false };
}

/**
 * Fetch a day-indexed collection for an inclusive range. Oura treats `end_date` as exclusive
 * on some endpoints, so one extra day is requested and results are filtered back to the range.
 * A missing scope yields [] and is recorded, so one unavailable source never sinks an answer.
 */
export async function listByDay<T extends { day?: string; start_day?: string }>(
  f: Fetcher,
  path: AllowedOuraPath,
  range: DayRange,
  fields?: string,
): Promise<T[]> {
  try {
    const page = await ouraList<T>(
      f.env,
      path,
      { start_date: range.start, end_date: addUtcDays(range.end, 1), fields },
      { fetchImpl: f.fetchImpl },
    );
    f.truncated ||= page.truncated;
    return page.data.filter((item) => {
      const day = item.day ?? item.start_day;
      return day === undefined || (day >= range.start && day <= range.end);
    });
  } catch (error) {
    if (error instanceof MissingScopeError) {
      f.missingScopes.add(error.scope);
      return [];
    }
    throw error;
  }
}

export async function listByTime<T>(
  f: Fetcher,
  path: AllowedOuraPath,
  query: Record<string, string | undefined>,
  maxPages = 10,
): Promise<T[]> {
  try {
    const page = await ouraList<T>(f.env, path, query, { fetchImpl: f.fetchImpl, maxPages });
    f.truncated ||= page.truncated;
    return page.data;
  } catch (error) {
    if (error instanceof MissingScopeError) {
      f.missingScopes.add(error.scope);
      return [];
    }
    throw error;
  }
}

export async function getOne<T>(f: Fetcher, path: AllowedOuraPath): Promise<T | null> {
  try {
    return (await ouraGet(f.env, path, {}, { fetchImpl: f.fetchImpl })) as T;
  } catch (error) {
    if (error instanceof MissingScopeError) {
      f.missingScopes.add(error.scope);
      return null;
    }
    throw error;
  }
}

const TZ_TTL_SECONDS = 6 * 60 * 60;

/**
 * The user's UTC offset in minutes, read from the offset Oura stamps on recent daily activity
 * (Oura days are local days). Cached in KV for six hours; UTC if Oura has no recent data.
 */
export async function userOffsetMinutes(f: Fetcher, now: Date = new Date()): Promise<number> {
  const cached = await f.env.OURA_TOKENS.get(TZ_KEY);
  if (cached !== null && Number.isFinite(Number(cached))) {
    return Number(cached);
  }
  const today = now.toISOString().slice(0, 10);
  const recent = await listByDay<DailyActivity>(
    f,
    "/v2/usercollection/daily_activity",
    { start: addUtcDays(today, -3), end: addUtcDays(today, 1) },
    "day,timestamp",
  );
  const latest = recent.filter((item) => item.timestamp).at(-1);
  const offset = latest?.timestamp ? offsetMinutes(latest.timestamp) : null;
  if (offset === null) {
    return 0;
  }
  await f.env.OURA_TOKENS.put(TZ_KEY, String(offset), { expirationTtl: TZ_TTL_SECONDS });
  return offset;
}

export function localToday(offset: number, now: Date = new Date()): string {
  return new Date(now.getTime() + offset * 60_000).toISOString().slice(0, 10);
}

/** Resolve optional inclusive dates to a range ending today (local) by default. */
export function resolveRange(
  input: { start_date?: string | undefined; end_date?: string | undefined },
  today: string,
  defaultDays: number,
  maxDays: number,
): DayRange {
  const end = input.end_date ?? today;
  const start = input.start_date ?? addUtcDays(end, -(defaultDays - 1));
  if (!isIsoDate(start)) throw new DateInputError("start_date must be a valid YYYY-MM-DD date.");
  if (!isIsoDate(end)) throw new DateInputError("end_date must be a valid YYYY-MM-DD date.");
  if (start > end) throw new DateInputError("start_date must be on or before end_date.");
  if (daysBetween(start, end) + 1 > maxDays) {
    throw new DateInputError(`Range too long: at most ${maxDays} days. Use get_trends for longer periods.`);
  }
  return { start, end };
}

export function daysBetween(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
}

/**
 * The night's main sleep: Oura's `long_sleep` if present, otherwise the longest period.
 * Naps and short rests are reported separately.
 */
export function mainSleepByDay(periods: SleepPeriod[]): Map<string, { main: SleepPeriod; naps: SleepPeriod[] }> {
  const byDay = new Map<string, SleepPeriod[]>();
  for (const period of periods) {
    if (period.type === "deleted") continue;
    const list = byDay.get(period.day) ?? [];
    list.push(period);
    byDay.set(period.day, list);
  }
  const out = new Map<string, { main: SleepPeriod; naps: SleepPeriod[] }>();
  for (const [day, list] of byDay) {
    const main =
      list.find((period) => period.type === "long_sleep") ??
      [...list].sort((a, b) => (b.total_sleep_duration ?? 0) - (a.total_sleep_duration ?? 0))[0];
    if (!main) continue;
    out.set(day, { main, naps: list.filter((period) => period !== main) });
  }
  return out;
}

export function byDay<T extends { day: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((item) => [item.day, item]));
}
