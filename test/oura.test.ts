import { describe, expect, it, vi } from "vitest";
import { assertReadOnlyOuraRequest, ouraGet, ReadOnlyViolationError } from "../src/oura";
import type { OuraApiError } from "../src/oura";
import { createTestEnv, seedTokens } from "./helpers";

describe("Oura API client", () => {
  it("allows only GET requests to approved /v2/usercollection paths", () => {
    expect(() => assertReadOnlyOuraRequest("GET", "/v2/usercollection/daily_sleep")).not.toThrow();
    expect(() => assertReadOnlyOuraRequest("POST", "/v2/usercollection/daily_sleep")).toThrow(
      ReadOnlyViolationError,
    );
    expect(() => assertReadOnlyOuraRequest("GET", "/v2/webhook/subscription")).toThrow(
      ReadOnlyViolationError,
    );
    expect(() => assertReadOnlyOuraRequest("DELETE", "/v2/usercollection/tag")).toThrow(
      ReadOnlyViolationError,
    );
  });

  it("sends GET requests with the required User-Agent and query string", async () => {
    const env = createTestEnv();
    await seedTokens(env);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(init?.method).toBe("GET");
      expect(url.pathname).toBe("/v2/usercollection/daily_sleep");
      expect(url.searchParams.get("start_date")).toBe("2026-12-13");
      expect(url.searchParams.get("end_date")).toBe("2026-12-20");
      const headers = new Headers(init?.headers);
      expect(headers.get("user-agent")).toBe("oura-mcp-worker/1.0.0");
      expect(headers.get("authorization")).toBe("Bearer access-token");
      return Response.json({ data: [{ day: "2026-12-18", score: 80 }], next_token: null });
    }) as unknown as typeof fetch;

    const result = await ouraGet(
      env,
      "/v2/usercollection/daily_sleep",
      { start_date: "2026-12-13", end_date: "2026-12-20" },
      { fetchImpl },
    );
    expect(result).toEqual({ data: [{ day: "2026-12-18", score: 80 }], next_token: null });
  });

  it("maps Oura HTTP errors without including response payloads", async () => {
    const env = createTestEnv();
    await seedTokens(env);
    const fetchImpl = vi.fn(async () =>
      Response.json({ detail: "secret-health-payload" }, { status: 429 }),
    ) as unknown as typeof fetch;

    await expect(
      ouraGet(env, "/v2/usercollection/personal_info", {}, { fetchImpl }),
    ).rejects.toMatchObject({
      name: "OuraApiError",
      status: 429,
      message: "Oura rate limit exceeded. Retry later.",
    } satisfies Partial<OuraApiError>);
  });

  it("refreshes the access token after a 401 and retries the GET", async () => {
    const env = createTestEnv();
    await seedTokens(env, { access_token: "stale-access", refresh_token: "refresh-token" });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.ouraring.com/oauth/token") {
        return Response.json({
          token_type: "bearer",
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
          expires_in: 3600,
        });
      }
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") === "Bearer stale-access") {
        return new Response("expired", { status: 401 });
      }
      expect(headers.get("authorization")).toBe("Bearer fresh-access");
      return Response.json({ id: "user-1" });
    }) as unknown as typeof fetch;

    await expect(
      ouraGet(env, "/v2/usercollection/personal_info", {}, { fetchImpl }),
    ).resolves.toEqual({ id: "user-1" });
  });

  it("reports a missing Oura scope without trying to refresh the token", async () => {
    const env = createTestEnv();
    await seedTokens(env);
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ detail: "Token is not authorized access heart_health scope." }, { status: 401 });
    }) as unknown as typeof fetch;

    await expect(ouraGet(env, "/v2/usercollection/vO2_max", {}, { fetchImpl })).rejects.toMatchObject({
      name: "MissingScopeError",
      scope: "heart_health",
    });
    expect(calls).toHaveLength(1);
    expect(calls.some((url) => url.includes("/oauth/token"))).toBe(false);
  });
});
