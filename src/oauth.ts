import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { pkceChallengeS256, randomUrlSafe } from "./crypto";
import { OURA_AUTHORIZE_URL, OURA_SCOPES, type Env, type McpAuthProps } from "./env";
import { callbackUrl, escapeHtml, htmlResponse, textResponse } from "./http";
import { logError, logInfo, logWarn } from "./log";
import { acceptOwnerTokens, OwnerMismatchError } from "./owner";
import {
  consumeOAuthState,
  exchangeAuthorizationCode,
  saveOAuthState,
  TokenError,
} from "./tokens";

/** Data kept server-side (encrypted) between the Oura redirect and /callback for MCP client flows. */
interface UpstreamData {
  code_verifier: string;
  redirect_uri: string;
}

async function ouraAuthorizeUrl(
  env: Env,
  input: { state: string; redirectUri: string; codeVerifier: string },
): Promise<string> {
  const authorize = new URL(OURA_AUTHORIZE_URL);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", env.OURA_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", input.redirectUri);
  authorize.searchParams.set("scope", OURA_SCOPES.join(" "));
  authorize.searchParams.set("state", input.state);
  authorize.searchParams.set("code_challenge", await pkceChallengeS256(input.codeVerifier));
  authorize.searchParams.set("code_challenge_method", "S256");
  return authorize.toString();
}

function missingOuraCredentials(env: Env): Response | null {
  if (!env.OURA_CLIENT_ID || !env.OURA_CLIENT_SECRET) {
    return textResponse("Oura OAuth client credentials are not configured.", 500);
  }
  return null;
}

/** Legacy setup flow: GET /auth (bearer-protected) goes straight to Oura without an MCP client. */
export async function handleAuthStart(request: Request, env: Env): Promise<Response> {
  const missing = missingOuraCredentials(env);
  if (missing) {
    return missing;
  }

  const state = randomUrlSafe(32);
  const codeVerifier = randomUrlSafe(64);
  const redirectUri = callbackUrl(request);
  await saveOAuthState(env, state, {
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    created_at: Date.now(),
  });

  logInfo("oauth_authorize_redirect", { flow: "setup" });
  return Response.redirect(await ouraAuthorizeUrl(env, { state, redirectUri, codeVerifier }), 302);
}

/** GET /authorize shows the consent page; POST /authorize approves or denies it. */
export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const missing = missingOuraCredentials(env);
  if (missing) {
    return missing;
  }
  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("content-type", "text/html; charset=utf-8");
      consent.headers.set("cache-control", "no-store");
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        denied.headers.set("location", denied.redirectTo);
        logInfo("oauth_consent_denied");
        return new Response(null, { status: 302, headers: denied.headers });
      }

      const approved = await oauth.approveConsent(request, handle);
      const codeVerifier = randomUrlSafe(64);
      const redirectUri = callbackUrl(request);
      const upstream = await oauth.beginUpstream(approved.request, {
        data: { code_verifier: codeVerifier, redirect_uri: redirectUri } satisfies UpstreamData,
        headers: approved.headers,
      });
      upstream.headers.set(
        "location",
        await ouraAuthorizeUrl(env, { state: upstream.state, redirectUri, codeVerifier }),
      );
      logInfo("oauth_authorize_redirect", { flow: "mcp" });
      return new Response(null, { status: 302, headers: upstream.headers });
    }

    return textResponse("Method not allowed", 405);
  } catch (error) {
    return authorizationFailure(error);
  }
}

export async function handleAuthCallback(
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");

  if (!state) {
    logWarn("oauth_callback_missing_state");
    return htmlResponse(page("Authorization failed", "<p>Missing OAuth state.</p>"), 400);
  }

  const setupState = await consumeOAuthState(env, state);
  if (setupState) {
    return handleSetupCallback(url, env, setupState, fetchImpl);
  }
  return handleMcpCallback(request, url, env, fetchImpl);
}

async function handleSetupCallback(
  url: URL,
  env: Env,
  stored: { code_verifier: string; redirect_uri: string },
  fetchImpl: typeof fetch,
): Promise<Response> {
  const error = url.searchParams.get("error");
  if (error) {
    logWarn("oauth_callback_denied", { error });
    return htmlResponse(page("Authorization cancelled", `<p>Oura returned: ${escapeHtml(error)}</p>`), 400);
  }
  const code = url.searchParams.get("code");
  if (!code) {
    logWarn("oauth_callback_missing_code");
    return htmlResponse(page("Authorization failed", "<p>Missing authorization code.</p>"), 400);
  }

  try {
    const tokens = await exchangeAuthorizationCode(
      env,
      { code, redirect_uri: stored.redirect_uri, code_verifier: stored.code_verifier },
      fetchImpl,
    );
    await acceptOwnerTokens(env, tokens, fetchImpl);
  } catch (err) {
    return callbackFailure(err);
  }

  logInfo("oauth_callback_success", { flow: "setup" });
  return htmlResponse(
    page(
      "Oura authorization complete",
      "<p>Tokens are stored in Cloudflare KV. You can close this tab and connect an MCP client to /mcp.</p>",
    ),
  );
}

async function handleMcpCallback(
  request: Request,
  url: URL,
  env: Env,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let resumed;
  try {
    resumed = await oauth.finishUpstream<UpstreamData>(request);
  } catch (error) {
    logWarn("oauth_callback_invalid_state");
    return authorizationFailure(error);
  }
  const { request: original, data, headers } = resumed;

  if (url.searchParams.get("error")) {
    logWarn("oauth_callback_denied", { error: url.searchParams.get("error") ?? "" });
    headers.set("location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const code = url.searchParams.get("code");
  if (!code) {
    logWarn("oauth_callback_missing_code");
    return htmlResponse(page("Authorization failed", "<p>Missing authorization code.</p>"), 400);
  }

  let ouraUserId: string;
  try {
    const tokens = await exchangeAuthorizationCode(
      env,
      { code, redirect_uri: data.redirect_uri, code_verifier: data.code_verifier },
      fetchImpl,
    );
    ouraUserId = await acceptOwnerTokens(env, tokens, fetchImpl);
  } catch (err) {
    return callbackFailure(err);
  }

  const props: McpAuthProps = { ouraUserId, via: "oauth" };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: ouraUserId,
    metadata: {},
    scope: original.scope,
    props,
  });
  logInfo("oauth_callback_success", { flow: "mcp" });
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

function callbackFailure(err: unknown): Response {
  if (err instanceof OwnerMismatchError) {
    return htmlResponse(
      page("Access denied", "<p>This Oura account is not allowed to use this server.</p>"),
      403,
    );
  }
  logError("oauth_callback_exchange_failed");
  const message = err instanceof TokenError ? err.message : "Token exchange failed.";
  return htmlResponse(page("Authorization failed", `<p>${escapeHtml(message)}</p>`), 502);
}

function authorizationFailure(error: unknown): Response {
  if (error instanceof AuthorizationError && error.redirectTo) {
    return Response.redirect(error.redirectTo, 302);
  }
  if (error instanceof AuthorizationError) {
    return htmlResponse(page("Authorization failed", `<p>${escapeHtml(error.description)}</p>`), 400);
  }
  if (error instanceof CimdFetchError) {
    return htmlResponse(page("Authorization failed", "<p>This app could not be verified.</p>"), 400);
  }
  throw error;
}

function consentPage(details: ConsentDescription, handle: string): string {
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>"
    : "";
  const body = `
    <p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
    ${loopback}
    <p>It will get <strong>read-only</strong> access to your Oura data. You will sign in to Oura next.</p>
    <form method="post">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}" />
      <button name="decision" value="approve">Allow and sign in to Oura</button>
      <button name="decision" value="deny">Deny</button>
    </form>`;
  return page(`Allow ${details.clientName} to read your Oura data?`, body);
}

/** `bodyHtml` is inserted as-is: escape anything that came from a client or a URL. */
function page(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
      button { font: inherit; padding: 0.5rem 1rem; margin-right: 0.5rem; cursor: pointer; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(title)}</h1>
    ${bodyHtml}
  </body>
</html>`;
}
