import { describe, expect, it } from "vitest";
import {
  addUtcDays,
  resolveHeartrateRange,
  resolveInclusiveDateRange,
} from "../src/dates";

describe("date handling", () => {
  const now = new Date("2026-12-19T15:04:05.000Z");

  it("defaults to the last 7 inclusive days and converts end_date to Oura's exclusive bound", () => {
    expect(resolveInclusiveDateRange({}, now)).toEqual({
      start_date: "2026-12-13",
      inclusive_end_date: "2026-12-19",
      end_date: "2026-12-20",
    });
  });

  it("treats caller end_date as inclusive and adds one day for Oura", () => {
    expect(
      resolveInclusiveDateRange({ start_date: "2026-12-01", end_date: "2026-12-01" }, now),
    ).toEqual({
      start_date: "2026-12-01",
      inclusive_end_date: "2026-12-01",
      end_date: "2026-12-02",
    });
  });

  it("defaults start_date to 6 days before an explicit inclusive end_date", () => {
    expect(resolveInclusiveDateRange({ end_date: "2026-12-10" }, now)).toEqual({
      start_date: "2026-12-04",
      inclusive_end_date: "2026-12-10",
      end_date: "2026-12-11",
    });
  });

  it("rejects inverted or invalid dates", () => {
    expect(() =>
      resolveInclusiveDateRange({ start_date: "2026-12-10", end_date: "2026-12-01" }, now),
    ).toThrow(/on or before/);
    expect(() => resolveInclusiveDateRange({ start_date: "12-01-2026" }, now)).toThrow(/YYYY-MM-DD/);
    expect(() => addUtcDays("2026-02-30", 1)).toThrow(/Invalid date/);
  });

  it("expands inclusive dates to heart-rate datetime bounds", () => {
    expect(resolveHeartrateRange({ start_date: "2026-12-18", end_date: "2026-12-19" }, now)).toEqual({
      start_datetime: "2026-12-18T00:00:00.000Z",
      end_datetime: "2026-12-20T00:00:00.000Z",
    });
  });
});
