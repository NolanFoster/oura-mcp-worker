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

export function createTestEnv(overrides: Partial<Env> = {}): Env & { kv: MemoryKV } {
  const kv = new MemoryKV();
  return {
    kv,
    OURA_TOKENS: kv as unknown as KVNamespace,
    OURA_CLIENT_ID: "client-id",
    OURA_CLIENT_SECRET: "client-secret",
    MCP_BEARER_TOKEN: "test-bearer-token",
    ...overrides,
  };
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
