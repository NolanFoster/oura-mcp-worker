import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpBearer, requireSetupAuth } from "./auth";
import type { Env } from "./env";
import { jsonResponse, methodNotAllowed, textResponse } from "./http";
import { logError } from "./log";
import { createOuraMcpServer } from "./mcp";
import { handleAuthCallback, handleAuthStart } from "./oauth";
import { hasStoredTokens } from "./tokens";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;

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
        "oura-mcp-worker: personal read-only Oura MCP server. See /health. MCP endpoint: /mcp.",
      );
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
      const denied = await requireMcpBearer(request, env);
      if (denied) {
        return denied;
      }
      const handler = createMcpHandler(() => createOuraMcpServer(env, fetchImpl), {
        responseMode: "json",
        onerror: () => {
          logError("mcp_handler_error");
        },
      });
      return handler.fetch(request, {
        authInfo: {
          token: "mcp-bearer",
          clientId: "personal",
          scopes: ["oura:read"],
        },
      });
    }

    return jsonResponse({ error: "Not found" }, 404);
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    logError("unhandled_worker_error", { path: url.pathname, name });
    return jsonResponse({ error: "Internal server error" }, 500);
  }
}
