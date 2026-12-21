import * as z from "zod/v4";
import { DateInputError } from "../dates";
import type { Env } from "../env";
import type { Fetcher } from "../insights/data";
import { logError } from "../log";
import { MissingScopeError, OuraApiError } from "../oura";
import { TokenError } from "../tokens";

export interface ToolContext {
  env: Env;
  fetchImpl: typeof fetch;
  now: () => Date;
}

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const zRating = z.enum(["optimal", "good", "fair", "pay_attention"]);
export const zLimiting = z
  .array(z.object({ factor: z.string(), score: z.number() }))
  .describe("Contributors below 70, weakest first: what is pulling the score down.");
export const zNotes = z
  .array(z.string())
  .describe("Caveats about this answer: missing permissions, partial data, small samples.");

export const dateParam = (what: string) =>
  z.string().optional().describe(`${what} as YYYY-MM-DD (inclusive, the user's local day).`);

const SCOPE_HELP: Record<string, string> = {
  heart_health: "VO2 max and cardiovascular age",
  stress: "resilience",
  ring_configuration: "ring details and battery",
  spo2: "blood oxygen",
  session: "sessions",
  tag: "tags",
  workout: "workouts",
  heartrate: "heart rate",
};

/** Caveats every tool appends: missing Oura permissions and capped pagination. */
export function fetchNotes(f: Fetcher): string[] {
  const notes: string[] = [];
  for (const scope of f.missingScopes) {
    notes.push(
      `No access to ${SCOPE_HELP[scope] ?? scope} (Oura "${scope}" permission). Reconnect this server and approve all Oura permissions to include it.`,
    );
  }
  if (f.truncated) {
    notes.push("Some Oura data was cut off by the page limit; narrow the date range for complete results.");
  }
  return notes;
}

/**
 * Successful result: compact JSON as text (what most clients pass to the model) and the same
 * object as structuredContent (validated against the tool's outputSchema).
 */
export function ok<T extends Record<string, unknown>>(result: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

/** Errors are returned as tool results with a next step, never thrown to the client. */
export function fail(error: unknown) {
  let message: string;
  if (error instanceof DateInputError || error instanceof MissingScopeError || error instanceof TokenError) {
    message = error.message;
  } else if (error instanceof OuraApiError) {
    message = error.message;
  } else {
    logError("tool_unexpected_error", { name: error instanceof Error ? error.name : "unknown" });
    message = "Unexpected error while reading Oura data. Try again, or narrow the request.";
  }
  return { content: [{ type: "text" as const, text: message }], isError: true };
}
