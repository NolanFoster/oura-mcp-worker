import { describe, expect, it } from "vitest";
import { OWNER_KEY } from "../src/env";
import { handleAuthorizedMcp, handleRequest } from "../src/index";
import { readTokens } from "../src/tokens";
import { createTestEnv, fakeOura, seedTokens } from "./helpers";

const ORIGIN = "https://worker.example";

function approve(handle = "consent-handle", decision = "approve"): Request {
  return new Request(`${ORIGIN}/authorize`, {
    method: "POST",
    body: new URLSearchParams({ handle, decision }),
  });
}

async function authorizeThroughOura(env: ReturnType<typeof createTestEnv>) {
  const started = await handleRequest(approve(), env);
  expect(started.status).toBe(302);
  const oura = new URL(started.headers.get("location") ?? "");
  return oura.searchParams.get("state") ?? "";
}

describe("MCP OAuth: consent, Oura sign-in, owner check", () => {
  it("shows a consent page with the escaped client name and redirect host before any Oura redirect", async () => {
    const env = createTestEnv();
    const response = await handleRequest(new Request(`${ORIGIN}/authorize?client_id=x`), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const html = await response.text();
    expect(html).toContain("Claude &lt;script&gt;");
    expect(html).not.toContain("Claude <script>");
    expect(html).toContain("claude.ai");
    expect(html).toContain('name="handle" value="consent-handle"');
    expect(env.oauth.upstream.size).toBe(0);
  });

  it("redirects to Oura with PKCE only after the user approves", async () => {
    const env = createTestEnv();
    const response = await handleRequest(approve(), env);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe("https://cloud.ouraring.com/oauth/authorize");
    expect(location.searchParams.get("state")).toBe("upstream-state");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(env.oauth.upstream.get("upstream-state")).toMatchObject({
      redirect_uri: `${ORIGIN}/callback`,
    });
  });

  it("sends access_denied back to the client when the user denies", async () => {
    const env = createTestEnv();
    const response = await handleRequest(approve("consent-handle", "deny"), env);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=access_denied");
    expect(env.oauth.upstream.size).toBe(0);
  });

  it("renders an expired or forged consent handle locally", async () => {
    const env = createTestEnv();
    const response = await handleRequest(approve("forged"), env);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This page expired.");
  });

  it("claims the first Oura account as owner, stores tokens, and completes the MCP grant", async () => {
    const env = createTestEnv();
    const state = await authorizeThroughOura(env);
    const response = await handleRequest(
      new Request(`${ORIGIN}/callback?code=oura-code&state=${state}`),
      env,
      fakeOura({ userId: "owner-1" }),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://claude.ai/api/mcp/auth_callback?code=mcp-code&state=client-state",
    );
    expect(await env.OURA_TOKENS.get(OWNER_KEY)).toBe("owner-1");
    expect((await readTokens(env))?.access_token).toBe("new-access");
    expect(env.oauth.completed).toEqual({
      userId: "owner-1",
      props: { ouraUserId: "owner-1", via: "oauth" },
    });
  });

  it("refuses a different Oura account and keeps the owner's tokens", async () => {
    const env = createTestEnv();
    await env.OURA_TOKENS.put(OWNER_KEY, "owner-1");
    await seedTokens(env, { access_token: "owner-access" });
    const state = await authorizeThroughOura(env);
    const response = await handleRequest(
      new Request(`${ORIGIN}/callback?code=oura-code&state=${state}`),
      env,
      fakeOura({ userId: "intruder", accessToken: "intruder-access" }),
    );
    expect(response.status).toBe(403);
    expect((await readTokens(env))?.access_token).toBe("owner-access");
    expect(await env.OURA_TOKENS.get(OWNER_KEY)).toBe("owner-1");
    expect(env.oauth.completed).toBeNull();
  });

  it("enforces OURA_OWNER_ID even before any account is claimed", async () => {
    const env = createTestEnv({ OURA_OWNER_ID: "pinned-owner" });
    const state = await authorizeThroughOura(env);
    const response = await handleRequest(
      new Request(`${ORIGIN}/callback?code=oura-code&state=${state}`),
      env,
      fakeOura({ userId: "someone-else" }),
    );
    expect(response.status).toBe(403);
    expect(await readTokens(env)).toBeNull();
    expect(await env.OURA_TOKENS.get(OWNER_KEY)).toBeNull();
  });

  it("applies the owner check to the legacy /auth setup flow too", async () => {
    const env = createTestEnv();
    await env.OURA_TOKENS.put(OWNER_KEY, "owner-1");
    const started = await handleRequest(
      new Request(`${ORIGIN}/auth?token=${env.MCP_BEARER_TOKEN}`),
      env,
    );
    const state = new URL(started.headers.get("location") ?? "").searchParams.get("state");
    const response = await handleRequest(
      new Request(`${ORIGIN}/callback?code=oura-code&state=${state}`),
      env,
      fakeOura({ userId: "intruder" }),
    );
    expect(response.status).toBe(403);
    expect(await readTokens(env)).toBeNull();
  });

  it("returns access_denied to the client when the user declines at Oura", async () => {
    const env = createTestEnv();
    const state = await authorizeThroughOura(env);
    const response = await handleRequest(
      new Request(`${ORIGIN}/callback?error=access_denied&state=${state}`),
      env,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("error=access_denied");
    expect(env.oauth.completed).toBeNull();
  });

  describe("grants after an ownership change", () => {
    const initialize = () =>
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
        }),
      });

    it("serves a grant issued to the current owner", async () => {
      const env = createTestEnv();
      await env.OURA_TOKENS.put(OWNER_KEY, "owner-1");
      const response = await handleAuthorizedMcp(initialize(), env, { ouraUserId: "owner-1", via: "oauth" }, ORIGIN);
      expect(response.status).toBe(200);
    });

    it("refuses a previous owner's grant after the owner is reset or re-claimed", async () => {
      const env = createTestEnv();
      const props = { ouraUserId: "owner-1", via: "oauth" } as const;

      const reset = await handleAuthorizedMcp(initialize(), env, props, ORIGIN);
      expect(reset.status).toBe(401);

      await env.OURA_TOKENS.put(OWNER_KEY, "owner-2");
      const reclaimed = await handleAuthorizedMcp(initialize(), env, props, ORIGIN);
      expect(reclaimed.status).toBe(401);
      expect(reclaimed.headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect(reclaimed.headers.get("www-authenticate")).toContain(
        `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    });

    it("refuses grants when OURA_OWNER_ID now pins a different account", async () => {
      const env = createTestEnv({ OURA_OWNER_ID: "owner-2" });
      await env.OURA_TOKENS.put(OWNER_KEY, "owner-1");
      const response = await handleAuthorizedMcp(initialize(), env, { ouraUserId: "owner-1", via: "oauth" }, ORIGIN);
      expect(response.status).toBe(401);
    });

    it("keeps accepting the operator's static bearer and fails closed without props", async () => {
      const env = createTestEnv();
      const bearer = await handleAuthorizedMcp(initialize(), env, { ouraUserId: "", via: "bearer" }, ORIGIN);
      expect(bearer.status).toBe(200);
      const none = await handleAuthorizedMcp(initialize(), env, undefined, ORIGIN);
      expect(none.status).toBe(401);
    });
  });
});
