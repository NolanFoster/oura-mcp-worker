import { describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";
import { TOKEN_KEY } from "../src/env";
import {
  consumeOAuthState,
  getValidAccessToken,
  readTokens,
  saveOAuthState,
} from "../src/tokens";
import { createTestEnv, jsonRequest, seedTokens } from "./helpers";

describe("OAuth state, callback, and token refresh", () => {
  it("stores CSRF state in KV and includes it on the authorize redirect", async () => {
    const env = createTestEnv();
    const response = await handleRequest(
      jsonRequest("https://worker.example/auth", { token: env.MCP_BEARER_TOKEN }),
      env,
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://cloud.ouraring.com/oauth/authorize");
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("client_id")).toBe("client-id");
    expect(location.searchParams.get("redirect_uri")).toBe("https://worker.example/callback");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const state = location.searchParams.get("state");
    expect(state).toBeTruthy();
    const stored = await env.OURA_TOKENS.get(`oauth:state:${state}`, "json");
    expect(stored).toMatchObject({
      redirect_uri: "https://worker.example/callback",
    });
  });

  it("rejects a callback with missing or unknown state", async () => {
    const env = createTestEnv();
    const missing = await handleRequest(
      new Request("https://worker.example/callback?code=abc"),
      env,
    );
    expect(missing.status).toBe(400);

    const unknown = await handleRequest(
      new Request("https://worker.example/callback?code=abc&state=not-real"),
      env,
    );
    expect(unknown.status).toBe(400);
  });

  it("exchanges a valid callback code and stores tokens in KV", async () => {
    const env = createTestEnv();
    await saveOAuthState(env, "state-1", {
      code_verifier: "verifier-1",
      redirect_uri: "https://worker.example/callback",
      created_at: Date.now(),
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.ouraring.com/oauth/token");
      expect(init?.method).toBe("POST");
      const body = String(init?.body);
      expect(body).toContain("grant_type=authorization_code");
      expect(body).toContain("code=auth-code");
      expect(body).toContain("code_verifier=verifier-1");
      expect(body).not.toContain("access-token");
      return Response.json({
        token_type: "bearer",
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 86400,
      });
    }) as unknown as typeof fetch;

    const response = await handleRequest(
      new Request("https://worker.example/callback?code=auth-code&state=state-1"),
      env,
      fetchImpl,
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Oura authorization complete");
    expect(html).not.toContain("new-access");
    expect(html).not.toContain("new-refresh");

    const stored = await readTokens(env);
    expect(stored?.access_token).toBe("new-access");
    expect(stored?.refresh_token).toBe("new-refresh");
    expect(await consumeOAuthState(env, "state-1")).toBeNull();
  });

  it("does not overwrite tokens when the user denies authorization", async () => {
    const env = createTestEnv();
    await seedTokens(env, { access_token: "keep-me" });
    await saveOAuthState(env, "state-deny", {
      code_verifier: "verifier",
      redirect_uri: "https://worker.example/callback",
      created_at: Date.now(),
    });

    const response = await handleRequest(
      new Request("https://worker.example/callback?error=access_denied&state=state-deny"),
      env,
    );
    expect(response.status).toBe(400);
    const stored = await readTokens(env);
    expect(stored?.access_token).toBe("keep-me");
  });

  it("returns a still-valid access token without calling the token endpoint", async () => {
    const env = createTestEnv();
    await seedTokens(env, {
      access_token: "still-good",
      expires_at: Date.now() + 60 * 60 * 1000,
    });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await expect(getValidAccessToken(env, fetchImpl)).resolves.toBe("still-good");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refreshes near-expiry tokens and writes the new pair to KV", async () => {
    const env = createTestEnv();
    await seedTokens(env, {
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: Date.now() + 30_000,
    });

    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body);
      expect(body).toContain("grant_type=refresh_token");
      expect(body).toContain("refresh_token=old-refresh");
      return Response.json({
        token_type: "bearer",
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      });
    }) as unknown as typeof fetch;

    await expect(getValidAccessToken(env, fetchImpl)).resolves.toBe("rotated-access");
    const stored = await env.OURA_TOKENS.get(TOKEN_KEY, "json");
    expect(stored).toMatchObject({
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
    });
  });

  it("surfaces token endpoint failures without storing a partial token", async () => {
    const env = createTestEnv();
    await seedTokens(env, {
      access_token: "old-access",
      refresh_token: "old-refresh",
      expires_at: Date.now() - 1000,
    });
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 400 })) as unknown as typeof fetch;
    await expect(getValidAccessToken(env, fetchImpl)).rejects.toThrow(/HTTP 400/);
    const stored = await readTokens(env);
    expect(stored?.access_token).toBe("old-access");
  });
});
