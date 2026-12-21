import { describe, expect, it } from "vitest";
import {
  circularMeanMinutes,
  clock,
  clockFromMinutes,
  duration,
  formatOffset,
  limitingFactors,
  localDateTime,
  offsetMinutes,
  rating,
} from "../src/insights/format";
import { interpret } from "../src/insights/metrics";

describe("formatting for agents", () => {
  it("renders durations and Oura score bands", () => {
    expect(duration(25_920)).toBe("7h 12m");
    expect(duration(2_700)).toBe("45m");
    expect(duration(null)).toBeNull();
    expect([rating(90), rating(75), rating(65), rating(40), rating(null)]).toEqual([
      "optimal",
      "good",
      "fair",
      "pay_attention",
      null,
    ]);
  });

  it("keeps Oura's local wall clock and converts UTC with the user's offset", () => {
    expect(clock("2026-12-20T23:05:00.000-08:00")).toBe("23:05");
    expect(offsetMinutes("2026-12-20T04:00:00.000-08:00")).toBe(-480);
    expect(offsetMinutes("2026-12-20T04:00:00Z")).toBe(0);
    expect(localDateTime(Date.parse("2026-12-21T05:30:00Z"), -480)).toEqual({ date: "2026-12-20", time: "21:30" });
    expect(formatOffset(330)).toBe("UTC+05:30");
  });

  it("averages bedtimes around midnight on a circle", () => {
    const mean = circularMeanMinutes([23 * 60 + 30, 30]);
    expect(clockFromMinutes(mean ?? -1)).toBe("00:00");
  });

  it("lists only contributors below 70, weakest first", () => {
    expect(limitingFactors({ resting_heart_rate: 1, hrv_balance: 63, sleep_balance: 100, timing: null })).toEqual([
      { factor: "resting heart rate", score: 1 },
      { factor: "hrv balance", score: 63 },
    ]);
  });

  it("knows which direction is better for each metric", () => {
    expect(interpret("hrv", 40, 30)).toBe("worse");
    expect(interpret("resting_hr", 60, 55)).toBe("better");
    expect(interpret("temperature_deviation", 0.8, -0.1)).toBe("better");
    expect(interpret("steps", 8000, 8050)).toBe("unchanged");
  });
});
