export function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export function textResponse(body: string, status = 200, contentType = "text/plain; charset=utf-8"): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentType,
      "cache-control": "no-store",
    },
  });
}

export function htmlResponse(body: string, status = 200): Response {
  return textResponse(body, status, "text/html; charset=utf-8");
}

export function unauthorized(message = "Unauthorized"): Response {
  return jsonResponse({ error: message }, 401, {
    "www-authenticate": 'Bearer realm="oura-mcp-worker"',
  });
}

export function methodNotAllowed(allow: string): Response {
  return jsonResponse({ error: "Method not allowed" }, 405, { allow });
}

export function getBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

export function getSetupToken(request: Request): string | null {
  const bearer = getBearerToken(request);
  if (bearer) {
    return bearer;
  }
  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token");
  return queryToken && queryToken.length > 0 ? queryToken : null;
}

export function callbackUrl(request: Request): string {
  const url = new URL(request.url);
  return `${url.origin}/callback`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
