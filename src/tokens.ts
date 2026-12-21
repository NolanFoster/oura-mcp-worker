import {
  OURA_TOKEN_URL,
  REFRESH_LOCK_KEY,
  STATE_KEY_PREFIX,
  STATE_TTL_SECONDS,
  TOKEN_KEY,
  TOKEN_REFRESH_SKEW_MS,
  USER_AGENT,
  type Env,
} from "./env";
import { logError, logInfo, logWarn } from "./log";

export { TOKEN_KEY };

export const NOT_AUTHORIZED_MESSAGE =
  "Oura is not authorized yet. Connect this server from your MCP client (or visit /auth) and sign in to Oura.";

export interface StoredTokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_at: number;
  scope?: string;
}

export interface OAuthStateRecord {
  code_verifier: string;
  redirect_uri: string;
  created_at: number;
}

export interface TokenEndpointResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenError";
  }
}

export async function readTokens(env: Env): Promise<StoredTokens | null> {
  const raw = await env.OURA_TOKENS.get(TOKEN_KEY, "json");
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Partial<StoredTokens>;
  if (
    typeof record.access_token !== "string" ||
    typeof record.refresh_token !== "string" ||
    typeof record.expires_at !== "number"
  ) {
    return null;
  }
  return {
    access_token: record.access_token,
    refresh_token: record.refresh_token,
    token_type: typeof record.token_type === "string" ? record.token_type : "bearer",
    expires_at: record.expires_at,
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
  };
}

export async function writeTokens(env: Env, tokens: StoredTokens): Promise<void> {
  await env.OURA_TOKENS.put(TOKEN_KEY, JSON.stringify(tokens));
}

export async function hasStoredTokens(env: Env): Promise<boolean> {
  return (await readTokens(env)) !== null;
}

export async function saveOAuthState(
  env: Env,
  state: string,
  record: OAuthStateRecord,
): Promise<void> {
  await env.OURA_TOKENS.put(`${STATE_KEY_PREFIX}${state}`, JSON.stringify(record), {
    expirationTtl: STATE_TTL_SECONDS,
  });
}

export async function consumeOAuthState(
  env: Env,
  state: string,
): Promise<OAuthStateRecord | null> {
  const key = `${STATE_KEY_PREFIX}${state}`;
  const raw = await env.OURA_TOKENS.get(key, "json");
  await env.OURA_TOKENS.delete(key);
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Partial<OAuthStateRecord>;
  if (typeof record.code_verifier !== "string" || typeof record.redirect_uri !== "string") {
    return null;
  }
  return {
    code_verifier: record.code_verifier,
    redirect_uri: record.redirect_uri,
    created_at: typeof record.created_at === "number" ? record.created_at : Date.now(),
  };
}

export function tokensFromEndpoint(payload: TokenEndpointResponse, now = Date.now()): StoredTokens {
  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    token_type: payload.token_type || "bearer",
    expires_at: now + payload.expires_in * 1000,
    ...(payload.scope ? { scope: payload.scope } : {}),
  };
}

export function isNearExpiry(tokens: StoredTokens, now = Date.now()): boolean {
  return tokens.expires_at - now <= TOKEN_REFRESH_SKEW_MS;
}

export async function exchangeAuthorizationCode(
  env: Env,
  input: { code: string; redirect_uri: string; code_verifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<StoredTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirect_uri,
    client_id: env.OURA_CLIENT_ID,
    client_secret: env.OURA_CLIENT_SECRET,
    code_verifier: input.code_verifier,
  });
  const payload = await postToken(body, fetchImpl);
  // Not persisted here: the caller stores the tokens only after the Oura account passes the owner check.
  return tokensFromEndpoint(payload);
}

export async function getValidAccessToken(
  env: Env,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<string> {
  const current = await readTokens(env);
  if (!current) {
    throw new TokenError(NOT_AUTHORIZED_MESSAGE);
  }
  if (!isNearExpiry(current, now)) {
    return current.access_token;
  }
  const refreshed = await refreshStoredTokens(env, current, fetchImpl, now);
  return refreshed.access_token;
}

export async function refreshStoredTokens(
  env: Env,
  current: StoredTokens,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<StoredTokens> {
  const lockOwner = crypto.randomUUID();
  const existingLock = await env.OURA_TOKENS.get(REFRESH_LOCK_KEY);
  if (existingLock) {
    const waited = await waitForFreshTokens(env, current.access_token, now);
    if (waited) {
      return waited;
    }
  }

  await env.OURA_TOKENS.put(REFRESH_LOCK_KEY, lockOwner, { expirationTtl: 60 });
  try {
    const latest = (await readTokens(env)) ?? current;
    if (!isNearExpiry(latest, now) && latest.access_token !== current.access_token) {
      return latest;
    }

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: latest.refresh_token,
      client_id: env.OURA_CLIENT_ID,
      client_secret: env.OURA_CLIENT_SECRET,
    });

    try {
      const payload = await postToken(body, fetchImpl);
      const next = tokensFromEndpoint(payload, now);
      await writeTokens(env, next);
      logInfo("oauth_tokens_refreshed", { grant: "refresh_token" });
      return next;
    } catch (error) {
      const recovered = await readTokens(env);
      if (
        recovered &&
        recovered.access_token !== latest.access_token &&
        !isNearExpiry(recovered, now)
      ) {
        logWarn("oauth_refresh_recovered_from_kv");
        return recovered;
      }
      logError("oauth_refresh_failed");
      throw error;
    }
  } finally {
    const holder = await env.OURA_TOKENS.get(REFRESH_LOCK_KEY);
    if (holder === lockOwner) {
      await env.OURA_TOKENS.delete(REFRESH_LOCK_KEY);
    }
  }
}

async function waitForFreshTokens(
  env: Env,
  previousAccessToken: string,
  now: number,
): Promise<StoredTokens | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sleep(50 * (attempt + 1));
    const latest = await readTokens(env);
    if (latest && latest.access_token !== previousAccessToken && !isNearExpiry(latest, now)) {
      return latest;
    }
  }
  return null;
}

async function postToken(
  body: URLSearchParams,
  fetchImpl: typeof fetch,
): Promise<TokenEndpointResponse> {
  const response = await fetchImpl(OURA_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": USER_AGENT,
    },
    body,
  });

  if (!response.ok) {
    logError("oauth_token_endpoint_error", { status: response.status });
    throw new TokenError(`Oura token endpoint returned HTTP ${response.status}`);
  }

  const payload = (await response.json()) as Partial<TokenEndpointResponse>;
  if (
    typeof payload.access_token !== "string" ||
    typeof payload.refresh_token !== "string" ||
    typeof payload.expires_in !== "number"
  ) {
    throw new TokenError("Oura token endpoint returned an unexpected payload");
  }

  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    token_type: typeof payload.token_type === "string" ? payload.token_type : "bearer",
    expires_in: payload.expires_in,
    ...(typeof payload.scope === "string" ? { scope: payload.scope } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
