import { AuthorizationError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../src/env";
import { TOKEN_KEY, type StoredTokens } from "../src/tokens";

interface StoredValue {
  value: string;
  expiresAt?: number;
}

export class MemoryKV {
  private readonly store = new Map<string, StoredValue>();

  async get(key: string, type?: "text" | "json"): Promise<string | unknown | null> {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    if (type === "json") {
      return JSON.parse(entry.value) as unknown;
    }
    return entry.value;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void> {
    const expiresAt =
      options?.expirationTtl !== undefined
        ? Date.now() + options.expirationTtl * 1000
        : undefined;
    this.store.set(key, expiresAt === undefined ? { value } : { value, expiresAt });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  keys(): string[] {
    return [...this.store.keys()];
  }
}

export type TestEnv = Env & { kv: MemoryKV; MCP_BEARER_TOKEN: string; oauth: FakeOAuthProvider };

export function createTestEnv(overrides: Partial<Env> = {}): TestEnv {
  const kv = new MemoryKV();
  const oauth = new FakeOAuthProvider();
  return {
    kv,
    oauth,
    OURA_TOKENS: kv as unknown as KVNamespace,
    OAUTH_KV: new MemoryKV() as unknown as KVNamespace,
    OAUTH_PROVIDER: oauth as unknown as OAuthHelpers,
    OURA_CLIENT_ID: "client-id",
    OURA_CLIENT_SECRET: "client-secret",
    MCP_BEARER_TOKEN: "test-bearer-token",
    ...overrides,
  } as TestEnv;
}

/**
 * Minimal stand-in for the workers-oauth-provider helpers used by /authorize and /callback.
 * The real library's consent/upstream cookie binding is covered by its own tests.
 */
export class FakeOAuthProvider {
  readonly authRequest = {
    responseType: "code",
    clientId: "mcp-client-1",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    scope: ["oura:read"],
    state: "client-state",
  };
  readonly upstream = new Map<string, unknown>();
  completed: { userId: string; props: unknown } | null = null;

  async parseAuthRequest(_request: Request) {
    return this.authRequest;
  }

  async describeConsent(_authRequest: unknown) {
    return {
      clientId: this.authRequest.clientId,
      clientName: "Claude <script>",
      redirectUri: this.authRequest.redirectUri,
      redirectHost: "claude.ai",
      redirectIsLoopback: false,
      scope: this.authRequest.scope,
    };
  }

  async beginConsent(_authRequest: unknown) {
    return { handle: "consent-handle", headers: new Headers({ "x-frame-options": "DENY" }) };
  }

  async approveConsent(_request: Request, handle: string) {
    if (handle !== "consent-handle") {
      throw new AuthorizationError("invalid_request", { description: "This page expired." });
    }
    return { request: this.authRequest, headers: new Headers() };
  }

  async denyConsent(_request: Request, _handle: string) {
    return {
      request: this.authRequest,
      redirectTo: `${this.authRequest.redirectUri}?error=access_denied&state=client-state`,
      headers: new Headers(),
    };
  }

  async beginUpstream(_authRequest: unknown, options: { data: unknown; headers: Headers }) {
    this.upstream.set("upstream-state", options.data);
    return { state: "upstream-state", headers: options.headers };
  }

  async finishUpstream(request: Request) {
    const state = new URL(request.url).searchParams.get("state") ?? "";
    if (!this.upstream.has(state)) {
      throw new AuthorizationError("invalid_request", { description: "Unknown or expired state." });
    }
    const data = this.upstream.get(state);
    this.upstream.delete(state);
    return { request: this.authRequest, data, headers: new Headers() };
  }

  async completeAuthorization(options: { userId: string; props: unknown }) {
    this.completed = { userId: options.userId, props: options.props };
    return { redirectTo: `${this.authRequest.redirectUri}?code=mcp-code&state=client-state` };
  }
}

/** Fake Oura API: token endpoint plus personal_info for the owner check. */
export function fakeOura(options: { userId?: string; accessToken?: string } = {}): typeof fetch {
  const accessToken = options.accessToken ?? "new-access";
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://api.ouraring.com/oauth/token") {
      return Response.json({
        token_type: "bearer",
        access_token: accessToken,
        refresh_token: "new-refresh",
        expires_in: 86400,
      });
    }
    if (url === "https://api.ouraring.com/v2/usercollection/personal_info") {
      return Response.json({ id: options.userId ?? "oura-user-1" });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

export async function seedTokens(
  env: Env,
  tokens: Partial<StoredTokens> = {},
): Promise<StoredTokens> {
  const stored: StoredTokens = {
    access_token: tokens.access_token ?? "access-token",
    refresh_token: tokens.refresh_token ?? "refresh-token",
    token_type: tokens.token_type ?? "bearer",
    expires_at: tokens.expires_at ?? Date.now() + 60 * 60 * 1000,
    ...(tokens.scope ? { scope: tokens.scope } : {}),
  };
  await env.OURA_TOKENS.put(TOKEN_KEY, JSON.stringify(stored));
  return stored;
}

export function jsonRequest(
  url: string,
  init: RequestInit & { token?: string } = {},
): Request {
  const headers = new Headers(init.headers);
  if (init.token) {
    headers.set("authorization", `Bearer ${init.token}`);
  }
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Request(url, { ...init, headers });
}
