import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { DateInputError, resolveHeartrateRange, resolveInclusiveDateRange } from "./dates";
import type { Env } from "./env";
import { ouraGet, OuraApiError, type AllowedOuraPath } from "./oura";
import { TokenError } from "./tokens";

const DATE_DESCRIPTION =
  "Inclusive calendar date in YYYY-MM-DD. Tool dates are inclusive. Oura's API end_date is exclusive on several endpoints, so this server sends the day after your inclusive end_date. Omit both dates to use the last 7 days including today (UTC).";

const dateRangeSchema = z.object({
  start_date: z.string().optional().describe(`Inclusive start date. ${DATE_DESCRIPTION}`),
  end_date: z.string().optional().describe(`Inclusive end date. ${DATE_DESCRIPTION}`),
  next_token: z.string().optional().describe("Oura pagination token from a previous response."),
  fields: z
    .string()
    .optional()
    .describe("Optional comma-separated list of extra fields to include."),
});

const heartrateSchema = z.object({
  start_date: z
    .string()
    .optional()
    .describe("Inclusive start date (YYYY-MM-DD). Used when start_datetime is omitted. Defaults to the last 7 days including today (UTC)."),
  end_date: z
    .string()
    .optional()
    .describe("Inclusive end date (YYYY-MM-DD). Converted to an exclusive UTC midnight bound for Oura."),
  start_datetime: z
    .string()
    .optional()
    .describe("RFC 3339 start timestamp. Takes precedence over start_date."),
  end_datetime: z
    .string()
    .optional()
    .describe("RFC 3339 end timestamp. Takes precedence over end_date."),
  latest: z.boolean().optional().describe("If true, return only the most recent heart-rate sample."),
  next_token: z.string().optional().describe("Oura pagination token from a previous response."),
  fields: z.string().optional().describe("Optional comma-separated list of extra fields to include."),
});

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export function createOuraMcpServer(env: Env, fetchImpl: typeof fetch = fetch): McpServer {
  const server = new McpServer({
    name: "oura-mcp-worker",
    version: "1.0.0",
  });

  registerPersonalInfo(server, env, fetchImpl);
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_sleep",
    title: "Daily sleep",
    path: "/v2/usercollection/daily_sleep",
    description:
      "Read daily sleep summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_sleep",
    title: "Sleep sessions",
    path: "/v2/usercollection/sleep",
    description:
      "Read detailed sleep periods/sessions from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_readiness",
    title: "Daily readiness",
    path: "/v2/usercollection/daily_readiness",
    description:
      "Read daily readiness summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_activity",
    title: "Daily activity",
    path: "/v2/usercollection/daily_activity",
    description:
      "Read daily activity summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_stress",
    title: "Daily stress",
    path: "/v2/usercollection/daily_stress",
    description:
      "Read daily stress summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_resilience",
    title: "Daily resilience",
    path: "/v2/usercollection/daily_resilience",
    description:
      "Read daily resilience summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_daily_spo2",
    title: "Daily SpO2",
    path: "/v2/usercollection/daily_spo2",
    description:
      "Read daily SpO2 averages from Oura. " + DATE_DESCRIPTION,
  });
  registerHeartrate(server, env, fetchImpl);
  registerDateCollection(server, env, fetchImpl, {
    name: "get_workouts",
    title: "Workouts",
    path: "/v2/usercollection/workout",
    description:
      "Read workout summaries from Oura. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_sessions",
    title: "Sessions",
    path: "/v2/usercollection/session",
    description:
      "Read guided and unguided Oura app sessions. " + DATE_DESCRIPTION,
  });
  registerDateCollection(server, env, fetchImpl, {
    name: "get_tags",
    title: "Tags",
    path: "/v2/usercollection/enhanced_tag",
    description:
      "Read enhanced tags from Oura. " + DATE_DESCRIPTION,
  });

  return server;
}

function registerPersonalInfo(server: McpServer, env: Env, fetchImpl: typeof fetch): void {
  server.registerTool(
    "get_personal_info",
    {
      title: "Personal info",
      description:
        "Read the authorized user's Oura personal info (age, height, weight, and related profile fields). This tool is read-only.",
      annotations: READ_ONLY,
    },
    async () => invoke(env, fetchImpl, "/v2/usercollection/personal_info"),
  );
}

function registerDateCollection(
  server: McpServer,
  env: Env,
  fetchImpl: typeof fetch,
  tool: { name: string; title: string; path: AllowedOuraPath; description: string },
): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: `${tool.description} This tool is read-only and only issues GET requests.`,
      inputSchema: dateRangeSchema,
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date, next_token, fields }) => {
      try {
        const range = resolveInclusiveDateRange({
          ...(start_date ? { start_date } : {}),
          ...(end_date ? { end_date } : {}),
        });
        return invoke(env, fetchImpl, tool.path, {
          start_date: range.start_date,
          end_date: range.end_date,
          next_token,
          fields,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}

function registerHeartrate(server: McpServer, env: Env, fetchImpl: typeof fetch): void {
  server.registerTool(
    "get_heartrate",
    {
      title: "Heart rate",
      description:
        "Read heart-rate samples from Oura. Date-only inputs are inclusive calendar dates and default to the last 7 days including today (UTC). Datetime inputs use RFC 3339. This tool is read-only.",
      inputSchema: heartrateSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        if (args.latest) {
          return invoke(env, fetchImpl, "/v2/usercollection/heartrate", {
            latest: "true",
            next_token: args.next_token,
            fields: args.fields,
          });
        }
        const range = resolveHeartrateRange({
          ...(args.start_date ? { start_date: args.start_date } : {}),
          ...(args.end_date ? { end_date: args.end_date } : {}),
          ...(args.start_datetime ? { start_datetime: args.start_datetime } : {}),
          ...(args.end_datetime ? { end_datetime: args.end_datetime } : {}),
        });
        return invoke(env, fetchImpl, "/v2/usercollection/heartrate", {
          start_datetime: range.start_datetime,
          end_datetime: range.end_datetime,
          next_token: args.next_token,
          fields: args.fields,
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );
}

async function invoke(
  env: Env,
  fetchImpl: typeof fetch,
  path: AllowedOuraPath,
  query: Record<string, string | undefined> = {},
) {
  try {
    const data = await ouraGet(env, path, query, { fetchImpl });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    };
  } catch (error) {
    return toolError(error);
  }
}

function toolError(error: unknown) {
  const message =
    error instanceof DateInputError ||
    error instanceof OuraApiError ||
    error instanceof TokenError
      ? error.message
      : "Unexpected error while reading Oura data.";
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}
