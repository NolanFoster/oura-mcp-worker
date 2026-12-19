const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export class DateInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DateInputError";
  }
}

export function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isIsoDateTime(value: string): boolean {
  return DATETIME_RE.test(value) && !Number.isNaN(Date.parse(value));
}

export function utcToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function addUtcDays(isoDate: string, days: number): string {
  if (!isIsoDate(isoDate)) {
    throw new DateInputError(`Invalid date: ${isoDate}`);
  }
  const parsed = new Date(`${isoDate}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export interface InclusiveDateRange {
  start_date: string;
  end_date: string;
}

export interface OuraDateQuery {
  start_date: string;
  /** Exclusive Oura `end_date` (the day after the inclusive tool end date). */
  end_date: string;
  inclusive_end_date: string;
}

/**
 * Resolve tool date parameters.
 *
 * Tool `start_date` and `end_date` are inclusive calendar dates.
 * When omitted, the range is the last 7 days including today (UTC).
 * Oura's API `end_date` is exclusive on several endpoints, so the client
 * sends the day after the inclusive end date.
 */
export function resolveInclusiveDateRange(
  input: { start_date?: string; end_date?: string } = {},
  now: Date = new Date(),
): OuraDateQuery {
  const today = utcToday(now);
  const inclusiveEnd = input.end_date ?? today;
  const start = input.start_date ?? addUtcDays(inclusiveEnd, -6);

  if (!isIsoDate(start)) {
    throw new DateInputError("start_date must be a valid YYYY-MM-DD date");
  }
  if (!isIsoDate(inclusiveEnd)) {
    throw new DateInputError("end_date must be a valid YYYY-MM-DD date");
  }
  if (start > inclusiveEnd) {
    throw new DateInputError("start_date must be on or before end_date");
  }

  return {
    start_date: start,
    inclusive_end_date: inclusiveEnd,
    end_date: addUtcDays(inclusiveEnd, 1),
  };
}

export interface HeartrateQuery {
  start_datetime: string;
  end_datetime: string;
}

export function resolveHeartrateRange(
  input: {
    start_date?: string;
    end_date?: string;
    start_datetime?: string;
    end_datetime?: string;
  } = {},
  now: Date = new Date(),
): HeartrateQuery {
  if (input.start_datetime || input.end_datetime) {
    const end = input.end_datetime ?? now.toISOString();
    const start =
      input.start_datetime ??
      new Date(Date.parse(end) - 7 * 24 * 60 * 60 * 1000).toISOString();
    if (!isIsoDateTime(start) || !isIsoDateTime(end)) {
      throw new DateInputError("start_datetime and end_datetime must be RFC 3339 timestamps");
    }
    if (Date.parse(start) > Date.parse(end)) {
      throw new DateInputError("start_datetime must be on or before end_datetime");
    }
    return { start_datetime: start, end_datetime: end };
  }

  const range = resolveInclusiveDateRange(
    {
      ...(input.start_date ? { start_date: input.start_date } : {}),
      ...(input.end_date ? { end_date: input.end_date } : {}),
    },
    now,
  );
  return {
    start_datetime: `${range.start_date}T00:00:00.000Z`,
    // Exclusive upper bound: midnight at the start of the day after the inclusive end date.
    end_datetime: `${range.end_date}T00:00:00.000Z`,
  };
}
