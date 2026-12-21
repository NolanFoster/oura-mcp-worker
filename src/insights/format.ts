/** Presentation helpers: every value an agent sees is unit-labelled and human-scaled. */

export type Rating = "optimal" | "good" | "fair" | "pay_attention";

/** Oura's own score bands. */
export function rating(score: number | null | undefined): Rating | null {
  if (score === null || score === undefined) {
    return null;
  }
  if (score >= 85) return "optimal";
  if (score >= 70) return "good";
  if (score >= 60) return "fair";
  return "pay_attention";
}

/** 25 200 -> "7h 0m"; 2 700 -> "45m". */
export function duration(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return null;
  }
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Local wall-clock "HH:MM" from an Oura timestamp. Oura's localized timestamps carry the
 * user's offset (2026-12-20T23:05:00.000-08:00), so the wall clock is the text itself.
 */
export function clock(localizedIso: string | null | undefined): string | null {
  if (!localizedIso) {
    return null;
  }
  const match = /T(\d{2}:\d{2})/.exec(localizedIso);
  return match?.[1] ?? null;
}

/** Minutes east of UTC from an ISO offset suffix, e.g. "-08:00" -> -480. */
export function offsetMinutes(iso: string): number | null {
  if (/Z$/i.test(iso)) {
    return 0;
  }
  const match = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  if (!match) {
    return null;
  }
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/** A UTC instant rendered as local "YYYY-MM-DD HH:MM" for a fixed offset. */
export function localDateTime(utcMs: number, offset: number): { date: string; time: string } {
  const shifted = new Date(utcMs + offset * 60_000).toISOString();
  return { date: shifted.slice(0, 10), time: shifted.slice(11, 16) };
}

export function formatOffset(offset: number): string {
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Minutes after local midnight for a localized timestamp. */
export function minutesOfDay(localizedIso: string): number | null {
  const match = /T(\d{2}):(\d{2})/.exec(localizedIso);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function clockFromMinutes(minutes: number): string {
  const normalized = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}

/** Mean time of day on a 24h circle, so 23:30 and 00:30 average to 00:00, not 12:00. */
export function circularMeanMinutes(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let x = 0;
  let y = 0;
  for (const minutes of values) {
    const angle = (minutes / 1440) * 2 * Math.PI;
    x += Math.cos(angle);
    y += Math.sin(angle);
  }
  const angle = Math.atan2(y / values.length, x / values.length);
  return (((angle / (2 * Math.PI)) * 1440) + 1440) % 1440;
}

/** Spread of times of day in minutes (circular standard deviation). */
export function circularSpreadMinutes(values: number[]): number | null {
  if (values.length < 2) {
    return null;
  }
  let x = 0;
  let y = 0;
  for (const minutes of values) {
    const angle = (minutes / 1440) * 2 * Math.PI;
    x += Math.cos(angle);
    y += Math.sin(angle);
  }
  const r = Math.min(1, Math.hypot(x / values.length, y / values.length));
  return (Math.sqrt(-2 * Math.log(Math.max(r, 1e-9))) / (2 * Math.PI)) * 1440;
}

export function mean(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return nums.length === 0 ? null : nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

export function nums(values: Array<number | null | undefined>): number[] {
  return values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

/** "resting_heart_rate" -> "resting heart rate". */
export function humanize(key: string): string {
  return key.replaceAll("_", " ");
}

/**
 * Contributors scoring below 70 (Oura's "good" threshold), weakest first. These are what is
 * pulling a score down, which is what an agent usually needs to explain it.
 */
export function limitingFactors(
  contributors: Record<string, number | null | undefined> | null | undefined,
): Array<{ factor: string; score: number }> {
  if (!contributors) {
    return [];
  }
  return Object.entries(contributors)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] < 70)
    .sort((a, b) => a[1] - b[1])
    .map(([factor, score]) => ({ factor: humanize(factor), score }));
}

export function km(meters: number | null | undefined): number | null {
  return meters === null || meters === undefined ? null : round(meters / 1000, 2);
}

/** Optional detail lists that carry no information when empty. Other empty arrays are kept: [] means "none". */
const DROP_IF_EMPTY = new Set(["limiting", "notes", "unusual_vs_baseline"]);

/** Drop null/undefined fields (and empty optional detail lists) so JSON stays compact. */
export function compact<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === null || field === undefined) continue;
    if (Array.isArray(field) && field.length === 0 && DROP_IF_EMPTY.has(key)) continue;
    out[key] = field;
  }
  return out as T;
}
