export interface Env {
  OURA_TOKENS: KVNamespace;
  OURA_CLIENT_ID: string;
  OURA_CLIENT_SECRET: string;
  MCP_BEARER_TOKEN: string;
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
] as const;

export const TOKEN_KEY = "oura:tokens";
export const REFRESH_LOCK_KEY = "oura:refresh-lock";
export const STATE_KEY_PREFIX = "oauth:state:";
export const STATE_TTL_SECONDS = 600;
export const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
