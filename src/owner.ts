import { OWNER_KEY, type Env } from "./env";
import { logInfo, logWarn } from "./log";
import { fetchOuraUserId } from "./oura";
import { writeTokens, type StoredTokens } from "./tokens";

export class OwnerMismatchError extends Error {
  constructor() {
    super("This Oura account is not allowed to use this server.");
    this.name = "OwnerMismatchError";
  }
}

/** The Oura user id allowed to authorize: OURA_OWNER_ID if set, else the one claimed in KV. */
export async function getOwnerId(env: Env): Promise<string | null> {
  if (env.OURA_OWNER_ID) {
    return env.OURA_OWNER_ID;
  }
  return env.OURA_TOKENS.get(OWNER_KEY);
}

/**
 * Check that freshly issued Oura tokens belong to the owner, then store them.
 * With no owner configured or claimed yet, the first account to sign in becomes the owner.
 * Tokens for any other account are discarded and never written to KV.
 */
export async function acceptOwnerTokens(
  env: Env,
  tokens: StoredTokens,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const ouraUserId = await fetchOuraUserId(tokens.access_token, fetchImpl);
  const owner = await getOwnerId(env);
  if (owner && owner !== ouraUserId) {
    logWarn("oauth_owner_mismatch");
    throw new OwnerMismatchError();
  }
  if (!owner) {
    await env.OURA_TOKENS.put(OWNER_KEY, ouraUserId);
    logInfo("oauth_owner_claimed");
  }
  await writeTokens(env, tokens);
  logInfo("oauth_tokens_stored", { grant: "authorization_code" });
  return ouraUserId;
}
