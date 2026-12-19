import { timingSafeEqualString } from "./crypto";
import type { Env } from "./env";
import { getBearerToken, getSetupToken, unauthorized } from "./http";

export async function requireMcpBearer(request: Request, env: Env): Promise<Response | null> {
  if (!env.MCP_BEARER_TOKEN) {
    return unauthorized("MCP bearer token is not configured");
  }
  const provided = getBearerToken(request);
  if (!provided) {
    return unauthorized();
  }
  const ok = await timingSafeEqualString(provided, env.MCP_BEARER_TOKEN);
  return ok ? null : unauthorized();
}

export async function requireSetupAuth(request: Request, env: Env): Promise<Response | null> {
  if (!env.MCP_BEARER_TOKEN) {
    return unauthorized("MCP bearer token is not configured");
  }
  const provided = getSetupToken(request);
  if (!provided) {
    return unauthorized("Setup token required");
  }
  const ok = await timingSafeEqualString(provided, env.MCP_BEARER_TOKEN);
  return ok ? null : unauthorized("Invalid setup token");
}
