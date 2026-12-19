import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";
import { createTestEnv, seedTokens } from "./helpers";

const EXPECTED_TOOLS = [
  "get_personal_info",
  "get_daily_sleep",
  "get_sleep",
  "get_daily_readiness",
  "get_daily_activity",
  "get_daily_stress",
  "get_daily_resilience",
  "get_daily_spo2",
  "get_heartrate",
  "get_workouts",
  "get_sessions",
  "get_tags",
];

describe("MCP tools", () => {
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  async function connect(env = createTestEnv(), fetchImpl: typeof fetch = fetch) {
    await seedTokens(env);
    const transport = new StreamableHTTPClientTransport(new URL("https://example.com/mcp"), {
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", `Bearer ${env.MCP_BEARER_TOKEN}`);
        return handleRequest(new Request(url, { ...init, headers }), env, fetchImpl);
      },
    });
    client = new Client(
      { name: "test-harness", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(transport);
    return { env, client };
  }

  it("lists every read-only Oura tool with readOnlyHint", async () => {
    const { client: mcp } = await connect();
    const listed = await mcp.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description ?? "").toMatch(/read-only/i);
    }
    const dailySleep = listed.tools.find((tool) => tool.name === "get_daily_sleep");
    expect(dailySleep?.description).toMatch(/inclusive/i);
    expect(dailySleep?.description).toMatch(/exclusive/i);
    expect(dailySleep?.description).toMatch(/last 7 days/i);
  });

  it("invokes get_personal_info through the read-only Oura client", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://api.ouraring.com/v2/usercollection/personal_info");
      return Response.json({ id: "oura-user", age: 34 });
    }) as unknown as typeof fetch;

    const { client: mcp } = await connect(createTestEnv(), fetchImpl);
    const result = await mcp.callTool({ name: "get_personal_info", arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = result.content.find((block) => block.type === "text");
    expect(text && "text" in text ? text.text : "").toContain("oura-user");
  });

  it("invokes get_daily_sleep with default inclusive dates converted for Oura", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/v2/usercollection/daily_sleep");
        expect(url.searchParams.get("start_date")).toBe("2026-12-13");
        expect(url.searchParams.get("end_date")).toBe("2026-12-20");
        return Response.json({ data: [{ day: "2026-12-19", score: 77 }] });
      }) as unknown as typeof fetch;

      const { client: mcp } = await connect(createTestEnv(), fetchImpl);
      const result = await mcp.callTool({ name: "get_daily_sleep", arguments: {} });
      expect(result.isError).toBeFalsy();
      const text = result.content.find((block) => block.type === "text");
      expect(text && "text" in text ? text.text : "").toContain("2026-12-19");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a tool error for invalid dates", async () => {
    const { client: mcp } = await connect();
    const result = await mcp.callTool({
      name: "get_daily_activity",
      arguments: { start_date: "not-a-date" },
    });
    expect(result.isError).toBe(true);
  });
});
