import { describe, expect, it } from "vitest";
import { addUtcDays, DateInputError, isIsoDate, isIsoDateTime } from "../src/dates";
import { localToday, mainSleepByDay, resolveRange, type EnhancedTag, type SleepPeriod } from "../src/insights/data";
import { effectDaysFor } from "../src/tools/tags";

describe("dates and ranges", () => {
  it("validates calendar dates and RFC 3339 timestamps", () => {
    expect(isIsoDate("2026-02-28")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDateTime("2026-12-20T07:30:00-08:00")).toBe(true);
    expect(isIsoDateTime("2026-12-20 07:30")).toBe(false);
    expect(addUtcDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("uses the user's local day, not UTC, for today", () => {
    const evening = new Date("2026-12-22T03:00:00Z"); // 19:00 on the 21st in UTC-08:00
    expect(localToday(-480, evening)).toBe("2026-12-21");
    expect(localToday(0, evening)).toBe("2026-12-22");
  });

  it("resolves inclusive ranges ending today and enforces limits", () => {
    expect(resolveRange({}, "2026-12-21", 7, 31)).toEqual({ start: "2026-12-15", end: "2026-12-21" });
    expect(resolveRange({ end_date: "2026-12-10" }, "2026-12-21", 7, 31)).toEqual({
      start: "2026-12-04",
      end: "2026-12-10",
    });
    expect(() => resolveRange({ start_date: "2026-12-22", end_date: "2026-12-21" }, "2026-12-21", 7, 31)).toThrow(
      DateInputError,
    );
    expect(() => resolveRange({ start_date: "2026-01-01" }, "2026-12-21", 7, 31)).toThrow(/at most 31 days/);
  });

  it("picks long_sleep as the main sleep, else the longest period", () => {
    const period = (id: string, type: SleepPeriod["type"], total: number): SleepPeriod => ({
      id,
      day: "2026-12-20",
      type,
      bedtime_start: "2026-12-19T23:00:00-08:00",
      bedtime_end: "2026-12-20T07:00:00-08:00",
      total_sleep_duration: total,
    });
    const withLong = mainSleepByDay([period("a", "sleep", 9000), period("b", "long_sleep", 8000)]);
    expect(withLong.get("2026-12-20")?.main.id).toBe("b");
    expect(withLong.get("2026-12-20")?.naps.map((p) => p.id)).toEqual(["a"]);
    const noLong = mainSleepByDay([period("a", "sleep", 900), period("b", "sleep", 20000), period("c", "deleted", 99999)]);
    expect(noLong.get("2026-12-20")?.main.id).toBe("b");
  });

  it("maps tags to the mornings they affect, spanning multi-day tags and clipping to the window", () => {
    const tag = (start_day: string, end_day: string | null): EnhancedTag => ({
      id: start_day,
      tag_type_code: "tag_generic_alcohol",
      custom_name: null,
      comment: null,
      start_day,
      end_day,
      start_time: `${start_day}T20:00:00-08:00`,
    });
    const window = { start: "2026-12-01", end: "2026-12-21" };
    expect([...effectDaysFor([tag("2026-12-05", null)], window)]).toEqual(["2026-12-06"]);
    expect([...effectDaysFor([tag("2026-12-05", "2026-12-07")], window)]).toEqual(["2026-12-06", "2026-12-07", "2026-12-08"]);
    expect([...effectDaysFor([tag("2026-12-21", "2026-12-21")], window)]).toEqual([]);
    expect([...effectDaysFor([tag("2026-12-05", "2026-12-01")], window)]).toEqual(["2026-12-06"]);
  });
});
