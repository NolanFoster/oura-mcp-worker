import { McpServer } from "@modelcontextprotocol/server";
import type { Env } from "./env";
import { registerActivity } from "./tools/activity";
import { registerBriefing } from "./tools/briefing";
import type { ToolContext } from "./tools/common";
import { registerFitness } from "./tools/fitness";
import { registerHeart } from "./tools/heart";
import { registerRaw } from "./tools/raw";
import { registerSleep } from "./tools/sleep";
import { registerStatus } from "./tools/status";
import { registerTags } from "./tools/tags";
import { registerTrends } from "./tools/trends";

const INSTRUCTIONS = `Read-only access to the user's Oura Ring data. Tools answer questions, not endpoints:
- "How am I doing / should I push today / how did I sleep last night?" -> get_daily_briefing
- Sleep over several nights, or one night in depth -> analyze_sleep
- "Is X improving?", month-over-month comparisons -> get_trends
- "Does alcohol / late eating / caffeine affect my sleep?" -> compare_tag_impact
- Steps, calories, workouts, meditation sessions -> review_activity
- Heart rate at a specific time or during a workout -> get_heart_rate
- VO2 max, cardiovascular age, resilience -> get_fitness_markers
- Data missing or stale -> check_data_status
- Anything else -> query_oura_raw (raw records; last resort)
Dates are the user's local days (YYYY-MM-DD). A night's sleep is filed under the day it ended. Scores are 0-100: 85+ optimal, 70-84 good, 60-69 fair, below 60 pay attention. Results include a "notes" list with caveats (missing permissions, partial days, small samples): mention them when relevant. This is wellness data, not medical advice.`;

export function createOuraMcpServer(
  env: Env,
  fetchImpl: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): McpServer {
  const server = new McpServer({ name: "oura-mcp-worker", version: "2.0.0" }, { instructions: INSTRUCTIONS });
  const ctx: ToolContext = { env, fetchImpl, now };
  registerBriefing(server, ctx);
  registerSleep(server, ctx);
  registerTrends(server, ctx);
  registerTags(server, ctx);
  registerActivity(server, ctx);
  registerHeart(server, ctx);
  registerFitness(server, ctx);
  registerStatus(server, ctx);
  registerRaw(server, ctx);
  return server;
}
