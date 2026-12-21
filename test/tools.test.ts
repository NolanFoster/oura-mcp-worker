import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";
import { fakeOuraApi, monthOfData, NOW, TODAY, type FakeOura } from "./fake-oura";
import { createTestEnv, seedTokens } from "./helpers";

const TOOLS = [
  "get_daily_briefing",
  "analyze_sleep",
  "get_trends",
  "compare_tag_impact",
  "review_activity",
  "get_heart_rate",
  "get_fitness_markers",
  "check_data_status",
  "query_oura_raw",
];

const ALL_SCOPES =
  "extapi:personal extapi:daily extapi:heartrate extapi:workout extapi:tag extapi:session extapi:spo2 extapi:heart_health extapi:stress extapi:ring_configuration";

describe("intent-based Oura tools", () => {
  let client: Client | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await client?.close();
    client = undefined;
  });

  async function connect(api: FakeOura, scope = ALL_SCOPES) {
    const env = createTestEnv();
    await seedTokens(env, { scope });
    const transport = new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${env.MCP_BEARER_TOKEN}`);
        return handleRequest(new Request(url, { ...init, headers }), env, api.fetch);
      },
    });
    client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    return client;
  }

  async function call(mcp: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await mcp.callTool({ name, arguments: args });
    const block = result.content.find((b) => b.type === "text");
    const text = block && "text" in block ? block.text : "";
    if (result.isError) {
      return { error: text, text, data: undefined as never };
    }
    expect(result.structuredContent).toEqual(JSON.parse(text));
    // Tool outputs are validated by their outputSchema; tests read them loosely.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { error: undefined, text, data: result.structuredContent as Record<string, any> };
  }

  it("exposes nine read-only, intent-named tools with output schemas and usage instructions", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData()));
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.outputSchema).toBeDefined();
      expect(tool.description?.length ?? 0).toBeGreaterThan(80);
    }
    expect(mcp.getInstructions()).toContain("get_daily_briefing");
  });

  it("get_daily_briefing explains the day and flags metrics unusual for this person", async () => {
    const api = fakeOuraApi(monthOfData());
    const { data, text } = await call(await connect(api), "get_daily_briefing");
    expect(data.date).toBe(TODAY);
    expect(data.timezone).toBe("UTC-08:00");
    expect(data.readiness).toMatchObject({ score: 50, rating: "pay_attention", temperature_deviation_c: 0.9 });
    expect(data.readiness.limiting[0]).toEqual({ factor: "resting heart rate", score: 1 });
    expect(data.headline).toContain("Readiness 50");
    expect(data.headline).toContain("resting heart rate");
    expect(data.last_night).toMatchObject({ total_sleep: "5h 0m", lowest_hr_bpm: 85, avg_hrv_ms: 12 });
    expect(data.bedtime_guidance).toEqual({
      window: "21:45–22:45",
      advice: "Keep to the optimal bedtime window.",
      status: "optimal_found",
    });
    const unusual = data.unusual_vs_baseline.map((u: { metric: string }) => u.metric);
    expect(unusual).toEqual(expect.arrayContaining(["resting_hr", "hrv", "total_sleep"]));
    const rhr = data.unusual_vs_baseline.find((u: { metric: string }) => u.metric === "resting_hr");
    expect(rhr.interpretation).toBe("worse");
    // Compact: no raw time series reach the model.
    expect(text).not.toContain("sleep_phase_5_min");
    expect(text.length).toBeLessThan(4000);
    const sleepRequest = api.requests.find((u) => u.pathname.endsWith("/sleep"));
    const fields = (sleepRequest?.searchParams.get("fields") ?? "").split(",");
    expect(fields).toContain("average_hrv");
    expect(fields).not.toContain("heart_rate");
    expect(fields).not.toContain("sleep_phase_5_min");
  });

  it("degrades gracefully when a scope is missing, and says how to fix it", async () => {
    const api = fakeOuraApi(monthOfData(), { missingScopes: { daily_resilience: "stress" } });
    const { data } = await call(await connect(api), "get_daily_briefing");
    expect(data.readiness.score).toBe(50);
    expect(data.resilience).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/resilience.*Reconnect/);
  });

  it("analyze_sleep picks the main sleep over naps and reports consistency and averages", async () => {
    const { data } = await call(await connect(fakeOuraApi(monthOfData())), "analyze_sleep");
    expect(data.range).toEqual({ start: "2026-12-15", end: TODAY });
    expect(data.nights).toHaveLength(7);
    const withNap = data.nights.find((n: { day: string }) => n.day === "2026-12-20");
    expect(withNap.total_sleep).toBe("7h 13m");
    expect(withNap.naps).toBe("1 other period(s), 40m asleep");
    expect(data.consistency.assessment).toBe("consistent");
    expect(data.averages.nights).toBe(7);
  });

  it("analyze_sleep night detail returns a merged stage timeline and hourly heart rate", async () => {
    const { data } = await call(await connect(fakeOuraApi(monthOfData())), "analyze_sleep", {
      end_date: TODAY,
      detail: "night",
    });
    expect(data.night_detail.stages.slice(0, 3)).toEqual([
      { start: "23:10", stage: "awake", minutes: 10 },
      { start: "23:20", stage: "light", minutes: 15 },
      { start: "23:35", stage: "deep", minutes: 10 },
    ]);
    expect(data.night_detail.heart_rate_hourly[0]).toMatchObject({ hour: "23:00" });
  });

  it("get_trends aggregates by week and judges direction per metric", async () => {
    const { data } = await call(await connect(fakeOuraApi(monthOfData(60))), "get_trends", {
      metrics: ["resting_hr", "steps", "bedtime"],
      weeks: 2,
    });
    expect(data.period).toEqual({ start: "2026-12-08", end: TODAY, bucket: "week" });
    const rhr = data.metrics.find((m: { metric: string }) => m.metric === "resting_hr");
    expect(rhr.better).toBe("lower");
    expect(["better", "worse", "unchanged"]).toContain(rhr.interpretation);
    expect(rhr.buckets.length).toBeGreaterThanOrEqual(2);
    const bedtime = data.metrics.find((m: { metric: string }) => m.metric === "bedtime");
    expect(bedtime.period_avg).toMatch(/^23:\d{2}$/);
  });

  it("get_trends bucket=day returns one value per day, e.g. readiness by day", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData(30)));
    const { data } = await call(mcp, "get_trends", { metrics: ["readiness_score"], weeks: 1, bucket: "day" });
    const readiness = data.metrics[0];
    expect(readiness.buckets).toHaveLength(7);
    expect(readiness.buckets.at(-1)).toEqual({ day: TODAY, value: 50 });
    expect(readiness.period_avg).toBeDefined();

    const tooLong = await call(mcp, "get_trends", { metrics: ["steps"], weeks: 8, bucket: "day" });
    expect(tooLong.error).toMatch(/limited to 5 weeks/);
  });

  it("compare_tag_impact lists logged tags, then measures the morning after", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData(60)));
    const listed = await call(mcp, "compare_tag_impact");
    expect(listed.data.available_tags[0]).toMatchObject({ tag: "alcohol" });

    const { data } = await call(mcp, "compare_tag_impact", { tag: "Alcohol", lookback_days: 60 });
    expect(data.tag).toBe("alcohol");
    const hrv = data.metrics.find((m: { metric: string }) => m.metric === "hrv");
    expect(hrv.after_tag).toBeLessThan(hrv.otherwise);
    expect(hrv.interpretation).toBe("worse");
    expect(data.summary).toContain("worse");

    const missing = await call(mcp, "compare_tag_impact", { tag: "sauna" });
    expect(missing.data.notes.join(" ")).toContain("available_tags");
  });

  it("compare_tag_impact counts every morning covered by a multi-day tag", async () => {
    const fx = monthOfData(60);
    // A 3-day tag (Dec 1-3) affects the mornings of Dec 2, 3 and 4.
    fx.enhanced_tag = [
      { id: "trip", tag_type_code: "tag_generic_travel", custom_name: null, comment: "", start_day: "2026-12-01", end_day: "2026-12-03", start_time: "2026-12-01T09:00:00-08:00" },
    ];
    const { data } = await call(await connect(fakeOuraApi(fx)), "compare_tag_impact", { tag: "travel", lookback_days: 60 });
    expect(data.tagged_days).toBe(3);
    const hrv = data.metrics.find((m: { metric: string }) => m.metric === "hrv");
    expect(hrv.n_after_tag).toBe(3);
    expect(data.notes.join(" ")).toContain("Only 3 tagged day(s)");
  });

  it("compare_tag_impact reports permissions that went missing while loading metrics", async () => {
    const api = fakeOuraApi(monthOfData(60), {
      missingScopes: { sleep: "daily", daily_sleep: "daily", daily_readiness: "daily" },
    });
    const { data } = await call(await connect(api), "compare_tag_impact", { tag: "alcohol", lookback_days: 60 });
    expect(data.notes.join(" ")).toMatch(/"daily" permission.*Reconnect/);
    expect(data.summary).toContain("No measurements");
    expect(data.summary).not.toContain("no meaningful difference");
  });

  it("review_activity summarises days, workouts with heart-rate handles, and sessions", async () => {
    const { data } = await call(await connect(fakeOuraApi(monthOfData())), "review_activity");
    expect(data.days).toHaveLength(7);
    expect(data.days.at(-1).partial_day).toBe(true);
    expect(data.workouts[0]).toMatchObject({ activity: "running", duration: "45m", distance_km: 6.2, calories: 413 });
    expect(data.workouts[0].start_iso).toMatch(/T07:30/);
    expect(data.sessions[0]).toMatchObject({ type: "meditation", duration: "10m", mood: "good" });
    expect(data.totals.workouts).toBeGreaterThan(0);
  });

  it("get_heart_rate buckets samples in local time and refuses huge raw windows", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData()));
    const { data } = await call(mcp, "get_heart_rate", { date: TODAY });
    expect(data.window.timezone).toBe("UTC-08:00");
    expect(data.series[0]).toMatchObject({ time: "06:00", samples: 12 });
    expect(data.by_source.rest.samples).toBe(18);
    expect(data.overall.samples).toBe(72);

    const raw = await call(mcp, "get_heart_rate", { date: TODAY, resolution: "raw" });
    expect(raw.error).toMatch(/limited to 6 hours/);
  });

  it("get_fitness_markers compares vascular age with actual age", async () => {
    const { data } = await call(await connect(fakeOuraApi(monthOfData(70))), "get_fitness_markers", { months: 3 });
    expect(data.cardiovascular_age).toMatchObject({ vascular_age: 36, actual_age: 40, years_vs_actual: -4 });
    expect(data.vo2_max.latest).toBe(44);
    expect(data.resilience.latest).toBe("solid");
  });

  it("check_data_status reports ring, battery and missing permissions", async () => {
    const { data } = await call(
      await connect(fakeOuraApi(monthOfData()), "extapi:personal extapi:daily"),
      "check_data_status",
    );
    expect(data.ring).toMatchObject({ model: "gen4", firmware: "2.9.1" });
    expect(data.battery.level_pct).toBe(64);
    expect(data.permissions.missing).toContain("heart_health");
    expect(data.diagnosis.join(" ")).toContain("Missing Oura permissions");
  });

  it("query_oura_raw strips high-frequency series unless asked", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData()));
    const { data } = await call(mcp, "query_oura_raw", { collection: "daily_activity", start_date: "2026-12-20" });
    expect(data.count).toBe(2);
    expect(data.data[0].met).toBeUndefined();
    expect(data.notes.join(" ")).toContain("include_timeseries");

    const full = await call(mcp, "query_oura_raw", {
      collection: "daily_activity",
      start_date: "2026-12-21",
      include_timeseries: true,
    });
    expect(full.data.data[0].met).toBeDefined();
  });

  it("returns actionable tool errors for bad input", async () => {
    const mcp = await connect(fakeOuraApi(monthOfData()));
    const bad = await call(mcp, "analyze_sleep", { start_date: "2026-13-01" });
    expect(bad.error).toMatch(/YYYY-MM-DD/);
    const long = await call(mcp, "analyze_sleep", { start_date: "2026-01-01" });
    expect(long.error).toMatch(/get_trends/);
  });
});
