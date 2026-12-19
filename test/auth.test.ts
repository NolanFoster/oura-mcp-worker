import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index";
import { timingSafeEqualString } from "../src/crypto";
import { createTestEnv, jsonRequest } from "./helpers";

describe("bearer auth", () => {
  it("compares secrets in constant time via hashed equality", async () => {
    await expect(timingSafeEqualString("abc", "abc")).resolves.toBe(true);
    await expect(timingSafeEqualString("abc", "abd")).resolves.toBe(false);
    await expect(timingSafeEqualString("short", "much-longer")).resolves.toBe(false);
  });

  it("rejects /mcp without a bearer token", async () => {
    const env = createTestEnv();
    const response = await handleRequest(
      jsonRequest("https://example.com/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("rejects /mcp with the wrong bearer token", async () => {
    const env = createTestEnv();
    const response = await handleRequest(
      jsonRequest("https://example.com/mcp", {
        method: "POST",
        token: "wrong-token",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
    );
    expect(response.status).toBe(401);
  });

  it("protects /auth so visitors cannot start OAuth without the setup token", async () => {
    const env = createTestEnv();
    const unauthenticated = await handleRequest(new Request("https://example.com/auth"), env);
    expect(unauthenticated.status).toBe(401);

    const wrongQuery = await handleRequest(
      new Request("https://example.com/auth?token=nope"),
      env,
    );
    expect(wrongQuery.status).toBe(401);
  });

  it("allows /auth with the bearer token or setup query token", async () => {
    const env = createTestEnv();
    const withHeader = await handleRequest(
      jsonRequest("https://example.com/auth", { token: env.MCP_BEARER_TOKEN }),
      env,
    );
    expect(withHeader.status).toBe(302);
    expect(withHeader.headers.get("location")).toContain("https://cloud.ouraring.com/oauth/authorize");

    const withQuery = await handleRequest(
      new Request(`https://example.com/auth?token=${env.MCP_BEARER_TOKEN}`),
      env,
    );
    expect(withQuery.status).toBe(302);
  });

  it("reports health without leaking secrets or health data", async () => {
    const env = createTestEnv();
    const response = await handleRequest(new Request("https://example.com/health"), env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      service: "oura-mcp-worker",
      oura_authorized: false,
    });
    expect(JSON.stringify(body)).not.toContain(env.MCP_BEARER_TOKEN);
    expect(JSON.stringify(body)).not.toContain(env.OURA_CLIENT_SECRET);
  });
});
