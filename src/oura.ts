import { OURA_API_BASE, USER_AGENT, type Env } from "./env";
import { logError, logInfo } from "./log";
import {
  getValidAccessToken,
  NOT_AUTHORIZED_MESSAGE,
  refreshStoredTokens,
  readTokens,
  TokenError,
} from "./tokens";

export const ALLOWED_OURA_PATHS = [
  "/v2/usercollection/personal_info",
  "/v2/usercollection/daily_sleep",
  "/v2/usercollection/sleep",
  "/v2/usercollection/sleep_time",
  "/v2/usercollection/daily_readiness",
  "/v2/usercollection/daily_activity",
  "/v2/usercollection/daily_stress",
  "/v2/usercollection/daily_resilience",
  "/v2/usercollection/daily_spo2",
  "/v2/usercollection/daily_cardiovascular_age",
  "/v2/usercollection/vO2_max",
  "/v2/usercollection/heartrate",
  "/v2/usercollection/workout",
  "/v2/usercollection/session",
  "/v2/usercollection/enhanced_tag",
  "/v2/usercollection/rest_mode_period",
  "/v2/usercollection/ring_configuration",
  "/v2/usercollection/ring_battery_level",
] as const;

export type AllowedOuraPath = (typeof ALLOWED_OURA_PATHS)[number];

export class OuraApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(status: number, path: string, message: string) {
    super(message);
    this.name = "OuraApiError";
    this.status = status;
    this.path = path;
  }
}

/** Oura answered 401 because the grant lacks a scope (not because the token is bad). */
export class MissingScopeError extends Error {
  readonly scope: string;

  constructor(scope: string) {
    super(
      `Oura access for "${scope}" data was not granted. Reconnect this MCP server and approve all requested Oura permissions.`,
    );
    this.name = "MissingScopeError";
    this.scope = scope;
  }
}

export class ReadOnlyViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadOnlyViolationError";
  }
}

export interface OuraClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export function assertReadOnlyOuraRequest(method: string, path: string): asserts path is AllowedOuraPath {
  if (method.toUpperCase() !== "GET") {
    throw new ReadOnlyViolationError("Only GET requests to Oura are allowed");
  }
  if (!path.startsWith("/v2/usercollection/")) {
    throw new ReadOnlyViolationError("Only Oura /v2/usercollection endpoints are allowed");
  }
  if (!(ALLOWED_OURA_PATHS as readonly string[]).includes(path)) {
    throw new ReadOnlyViolationError(`Oura path is not allowed: ${path}`);
  }
}

export async function ouraGet(
  env: Env,
  path: AllowedOuraPath,
  query: Record<string, string | undefined> = {},
  options: OuraClientOptions = {},
): Promise<unknown> {
  assertReadOnlyOuraRequest("GET", path);
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  const url = new URL(path, OURA_API_BASE);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, value);
    }
  }

  const first = await authorizedGet(env, url, fetchImpl, now);
  if (first.status !== 401) {
    return parseOuraResponse(first, path);
  }
  // A missing scope is also a 401; refreshing the token cannot fix it.
  const scope = missingScope(await first.clone().text());
  if (scope) {
    throw new MissingScopeError(scope);
  }

  const current = await readTokens(env);
  if (!current) {
    throw new TokenError(NOT_AUTHORIZED_MESSAGE);
  }
  await refreshStoredTokens(env, current, fetchImpl, now());
  const retry = await authorizedGet(env, url, fetchImpl, now);
  return parseOuraResponse(retry, path);
}

function missingScope(body: string): string | null {
  const match = /not authorized access (\w+) scope/i.exec(body);
  return match?.[1] ?? null;
}

export interface OuraPage<T> {
  data: T[];
  /** True when more pages existed than `maxPages` allowed. */
  truncated: boolean;
}

/** GET a list endpoint and follow `next_token` up to `maxPages` pages. */
export async function ouraList<T>(
  env: Env,
  path: AllowedOuraPath,
  query: Record<string, string | undefined> = {},
  options: OuraClientOptions & { maxPages?: number } = {},
): Promise<OuraPage<T>> {
  const maxPages = options.maxPages ?? 10;
  const data: T[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const body = (await ouraGet(env, path, { ...query, next_token: nextToken }, options)) as {
      data?: T[];
      next_token?: string | null;
    };
    data.push(...(body.data ?? []));
    if (!body.next_token) {
      return { data, truncated: false };
    }
    nextToken = body.next_token;
  }
  return { data, truncated: true };
}

async function authorizedGet(
  env: Env,
  url: URL,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<Response> {
  const accessToken = await getValidAccessToken(env, fetchImpl, now());
  logInfo("oura_get", { path: url.pathname });
  return fetchImpl(url, {
    method: "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      "user-agent": USER_AGENT,
    },
  });
}

async function parseOuraResponse(response: Response, path: string): Promise<unknown> {
  if (response.ok) {
    return response.json();
  }

  logError("oura_api_error", { path, status: response.status });
  throw new OuraApiError(response.status, path, ouraErrorMessage(response.status));
}

function ouraErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return "Oura rejected the request as invalid.";
    case 401:
      return "Oura authorization failed. Reconnect this MCP server to sign in to Oura again.";
    case 403:
      return "Oura denied access. The granted scopes or Oura membership may not cover this data.";
    case 422:
      return "Oura rejected the query parameters.";
    case 429:
      return "Oura rate limit exceeded. Retry later.";
    default:
      return `Oura API request failed with HTTP ${status}.`;
  }
}

/**
 * Read the Oura account id for a freshly issued access token, before it is stored.
 * Uses the allowlisted, read-only personal_info endpoint.
 */
export async function fetchOuraUserId(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const path: AllowedOuraPath = "/v2/usercollection/personal_info";
  assertReadOnlyOuraRequest("GET", path);
  const response = await fetchImpl(new URL(path, OURA_API_BASE), {
    method: "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      "user-agent": USER_AGENT,
    },
  });
  const body = (await parseOuraResponse(response, path)) as { id?: unknown };
  if (typeof body.id !== "string" || body.id.length === 0) {
    throw new OuraApiError(502, path, "Oura personal_info did not include an account id.");
  }
  return body.id;
}
