import { pkceChallengeS256, randomUrlSafe } from "./crypto";
import {
  OURA_AUTHORIZE_URL,
  OURA_SCOPES,
  type Env,
} from "./env";
import { callbackUrl, escapeHtml, htmlResponse, textResponse } from "./http";
import { logError, logInfo, logWarn } from "./log";
import {
  consumeOAuthState,
  exchangeAuthorizationCode,
  saveOAuthState,
  TokenError,
} from "./tokens";

export async function handleAuthStart(request: Request, env: Env): Promise<Response> {
  if (!env.OURA_CLIENT_ID || !env.OURA_CLIENT_SECRET) {
    return textResponse("Oura OAuth client credentials are not configured.", 500);
  }

  const state = randomUrlSafe(32);
  const codeVerifier = randomUrlSafe(64);
  const redirectUri = callbackUrl(request);
  await saveOAuthState(env, state, {
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    created_at: Date.now(),
  });

  const authorize = new URL(OURA_AUTHORIZE_URL);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", env.OURA_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", redirectUri);
  authorize.searchParams.set("scope", OURA_SCOPES.join(" "));
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", await pkceChallengeS256(codeVerifier));
  authorize.searchParams.set("code_challenge_method", "S256");

  logInfo("oauth_authorize_redirect");
  return Response.redirect(authorize.toString(), 302);
}

export async function handleAuthCallback(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");

  if (!state) {
    logWarn("oauth_callback_missing_state");
    return htmlResponse(page("Authorization failed", "Missing OAuth state."), 400);
  }

  const stored = await consumeOAuthState(env, state);
  if (!stored) {
    logWarn("oauth_callback_invalid_state");
    return htmlResponse(page("Authorization failed", "Invalid or expired OAuth state."), 400);
  }

  if (error) {
    logWarn("oauth_callback_denied", { error });
    return htmlResponse(
      page("Authorization cancelled", `Oura returned: ${escapeHtml(error)}`),
      400,
    );
  }

  if (!code) {
    logWarn("oauth_callback_missing_code");
    return htmlResponse(page("Authorization failed", "Missing authorization code."), 400);
  }

  try {
    await exchangeAuthorizationCode(
      env,
      {
        code,
        redirect_uri: stored.redirect_uri,
        code_verifier: stored.code_verifier,
      },
      fetchImpl,
    );
  } catch (err) {
    logError("oauth_callback_exchange_failed");
    const message = err instanceof TokenError ? err.message : "Token exchange failed.";
    return htmlResponse(page("Authorization failed", escapeHtml(message)), 502);
  }

  logInfo("oauth_callback_success");
  return htmlResponse(
    page(
      "Oura authorization complete",
      "Tokens are stored in Cloudflare KV. You can close this tab and connect an MCP client to /mcp.",
    ),
  );
}

function page(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(title)}</h1>
    <p>${message}</p>
  </body>
</html>`;
}
