import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  OURA_TOKENS: KVNamespace;
  /** KV namespace used by workers-oauth-provider for MCP client registrations, grants and tokens. */
  OAUTH_KV: KVNamespace;
  /** Injected by OAuthProvider into the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
  OURA_CLIENT_ID: string;
  OURA_CLIENT_SECRET: string;
  /** Optional static bearer for header-capable MCP clients and the legacy /auth setup flow. */
  MCP_BEARER_TOKEN?: string;
  /** Optional Oura user id allowed to authorize. When unset, the first Oura account to sign in is claimed. */
  OURA_OWNER_ID?: string;
}

/** Props stored with every MCP grant and passed to the /mcp handler. */
export interface McpAuthProps {
  ouraUserId: string;
  via: "oauth" | "bearer";
}

export const USER_AGENT = "oura-mcp-worker/1.0.0";
export const OURA_API_BASE = "https://api.ouraring.com";
export const OURA_AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
export const OURA_TOKEN_URL = "https://api.ouraring.com/oauth/token";
export const OURA_SCOPES = [
  "personal",
  "daily",
  "heartrate",
  "workout",
  "tag",
  "session",
  "spo2",
  // Not listed in Oura's OpenAPI scope table, but required by the API:
  // heart_health -> vO2_max, daily_cardiovascular_age; stress -> daily_resilience;
  // ring_configuration -> ring_configuration, ring_battery_level.
  "heart_health",
  "stress",
  "ring_configuration",
] as const;

export const TOKEN_KEY = "oura:tokens";
export const OWNER_KEY = "oura:owner";
export const TZ_KEY = "oura:tz-offset-minutes";
export const MCP_SCOPES = ["oura:read"] as const;
export const REFRESH_LOCK_KEY = "oura:refresh-lock";
export const STATE_KEY_PREFIX = "oauth:state:";
export const STATE_TTL_SECONDS = 600;
export const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
