import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpBearer, requireSetupAuth } from "./auth";
import { timingSafeEqualString } from "./crypto";
import { MCP_SCOPES, type Env, type McpAuthProps } from "./env";
import { jsonResponse, methodNotAllowed, textResponse } from "./http";
import { logError, logWarn } from "./log";
import { createOuraMcpServer } from "./mcp";
import { handleAuthCallback, handleAuthorize, handleAuthStart } from "./oauth";
import { getOwnerId } from "./owner";
import { hasStoredTokens } from "./tokens";

const THIRTY_DAYS = 30 * 24 * 60 * 60;

/**
 * One OAuthProvider per origin, so the protected-resource metadata always names the host
 * the Worker is actually served from (workers.dev, a custom domain, or localhost in dev).
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    const resource = `${origin}/mcp`;
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: {
        fetch(request, env, ctx) {
          const props = (ctx as ExecutionContext & { props?: McpAuthProps }).props;
          return handleAuthorizedMcp(request, env, props, origin);
        },
      },
      defaultHandler: {
        fetch(request, env) {
          return handleRequest(request, env);
        },
      },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [...MCP_SCOPES],
      resourceMetadata: {
        resource,
        authorization_servers: [origin],
        scopes_supported: [...MCP_SCOPES],
        resource_name: "Oura (read-only)",
      },
      refreshTokenTTL: THIRTY_DAYS,
      refreshTokenIdleTTL: THIRTY_DAYS,
      // Header-capable clients (e.g. Claude Code) may still send the static MCP_BEARER_TOKEN.
      async resolveExternalToken({ token, env }) {
        if (!env.MCP_BEARER_TOKEN || !(await timingSafeEqualString(token, env.MCP_BEARER_TOKEN))) {
          return null;
        }
        const props: McpAuthProps = { ouraUserId: (await getOwnerId(env)) ?? "", via: "bearer" };
        return { props, audience: resource };
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

/**
 * Every tool reads the single stored Oura token, so a grant is only valid while the Oura account
 * it was issued to is still the owner. After an owner reset or an OURA_OWNER_ID change, older
 * grants are refused with invalid_token and the client must re-authorize (and pass the owner check).
 */
export async function handleAuthorizedMcp(
  request: Request,
  env: Env,
  props: McpAuthProps | undefined,
  origin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (!props || (props.via === "oauth" && props.ouraUserId !== (await getOwnerId(env)))) {
    logWarn("mcp_grant_owner_mismatch");
    const description = "This authorization belongs to a previous owner. Reconnect to authorize again.";
    return jsonResponse({ error: "invalid_token", error_description: description }, 401, {
      "www-authenticate": `Bearer error="invalid_token", error_description="${description}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  return handleMcp(request, env, fetchImpl, props);
}

async function handleMcp(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch,
  props: McpAuthProps | undefined,
): Promise<Response> {
  const handler = createMcpHandler(() => createOuraMcpServer(env, fetchImpl), {
    responseMode: "json",
    onerror: () => {
      logError("mcp_handler_error");
    },
  });
  return handler.fetch(request, {
    authInfo: {
      token: props?.via === "oauth" ? "mcp-oauth" : "mcp-bearer",
      clientId: props?.ouraUserId || "personal",
      scopes: [...MCP_SCOPES],
    },
  });
}

/**
 * Routes everything except OAuth-protected /mcp traffic. In production the OAuthProvider
 * answers /mcp, /token, /register and the .well-known metadata itself; tests call this directly.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);

  try {
    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      return jsonResponse({
        ok: true,
        service: "oura-mcp-worker",
        oura_authorized: await hasStoredTokens(env),
      });
    }

    if (url.pathname === "/") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      return textResponse(
        "oura-mcp-worker: personal read-only Oura MCP server. See /health. MCP endpoint: /mcp (OAuth).",
      );
    }

    if (url.pathname === "/authorize") {
      return handleAuthorize(request, env);
    }

    if (url.pathname === "/auth") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      const denied = await requireSetupAuth(request, env);
      if (denied) {
        return denied;
      }
      return handleAuthStart(request, env);
    }

    if (url.pathname === "/callback") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      return handleAuthCallback(request, env, fetchImpl);
    }

    if (url.pathname === "/mcp") {
      // Only reached when called directly (tests); in production OAuthProvider guards /mcp.
      const denied = await requireMcpBearer(request, env);
      if (denied) {
        return denied;
      }
      return handleMcp(request, env, fetchImpl, { ouraUserId: "", via: "bearer" });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    logError("unhandled_worker_error", { path: url.pathname, name });
    return jsonResponse({ error: "Internal server error" }, 500);
  }
}
