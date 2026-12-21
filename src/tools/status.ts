import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays } from "../dates";
import { OURA_SCOPES } from "../env";
import {
  createFetcher,
  listByDay,
  listByTime,
  localToday,
  userOffsetMinutes,
  type BatteryRow,
  type DailyScore,
  type HeartRateRow,
  type RestModePeriod,
  type RingConfiguration,
} from "../insights/data";
import { compact, formatOffset, localDateTime } from "../insights/format";
import { readTokens } from "../tokens";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const outputSchema = z.object({
  today: z.string(),
  timezone: z.string(),
  last_scored_day: z.string().optional(),
  last_heart_rate: z.string().optional(),
  ring: z.record(z.string(), z.unknown()).optional(),
  battery: z.record(z.string(), z.unknown()).optional(),
  rest_mode: z.record(z.string(), z.unknown()).optional(),
  permissions: z.object({ granted: z.array(z.string()), missing: z.array(z.string()) }),
  diagnosis: z.array(z.string()).describe("Likely explanations for missing or stale data."),
  notes: zNotes.optional(),
});

export function registerStatus(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "check_data_status",
    {
      title: "Check data status",
      description:
        "Diagnose missing or stale data: when the ring last synced scored data and heart rate, battery level and charging state, ring model/firmware, whether Rest Mode is on, and which Oura permissions this server has. Use when another tool returns no data for a recent day. Read-only.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return ok(await status(ctx));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function status(ctx: ToolContext) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const now = ctx.now();
  const offset = await userOffsetMinutes(f, now);
  const today = localToday(offset, now);
  const recent = { start: addUtcDays(today, -14), end: today };

  const [readiness, latestHr, battery, rings, restMode, tokens] = await Promise.all([
    listByDay<DailyScore>(f, "/v2/usercollection/daily_readiness", recent, "day,score"),
    listByTime<HeartRateRow>(f, "/v2/usercollection/heartrate", { latest: "true" }, 1),
    listByTime<BatteryRow>(f, "/v2/usercollection/ring_battery_level", { latest: "true" }, 1),
    listByTime<RingConfiguration>(f, "/v2/usercollection/ring_configuration", {}, 1),
    listByDay<RestModePeriod>(f, "/v2/usercollection/rest_mode_period", { start: addUtcDays(today, -30), end: today }),
    readTokens(ctx.env),
  ]);

  const local = (iso: string) => {
    const { date, time } = localDateTime(Date.parse(iso), offset);
    return `${date} ${time}`;
  };
  const hoursAgo = (iso: string) => Math.round((now.getTime() - Date.parse(iso)) / 3_600_000);

  const lastScored = readiness.map((r) => r.day).sort().at(-1);
  const hr = latestHr.at(-1);
  const bat = battery.at(-1);
  const ring = [...rings].sort((a, b) => (a.set_up_at ?? "").localeCompare(b.set_up_at ?? "")).at(-1);
  const activeRest = restMode.find((p) => p.end_day === null || p.end_day >= today);

  const granted = (tokens?.scope ?? "").split(/\s+/).filter(Boolean).map((s) => s.replace(/^extapi:/, ""));
  const missing = OURA_SCOPES.filter((s) => !granted.includes(s));

  const diagnosis: string[] = [];
  if (!tokens) diagnosis.push("Oura is not connected: reconnect this MCP server and sign in to Oura.");
  if (lastScored && lastScored < today) {
    diagnosis.push(`Latest scored day is ${lastScored}; open the Oura app to sync the ring if today is missing.`);
  }
  if (!lastScored) diagnosis.push("No scored days in the last 14 days.");
  if (hr && hoursAgo(hr.timestamp) > 6) diagnosis.push(`Last heart-rate sample was ${hoursAgo(hr.timestamp)}h ago: ring not worn or not synced.`);
  if (bat && bat.level <= 15 && !bat.charging) diagnosis.push(`Ring battery is low (${bat.level}%).`);
  if (activeRest) diagnosis.push(`Rest Mode is on since ${activeRest.start_day}: scores are adjusted while it is active.`);
  if (missing.length) diagnosis.push(`Missing Oura permissions: ${missing.join(", ")}. Reconnect and approve all permissions.`);
  if (diagnosis.length === 0) diagnosis.push("Data looks current.");

  return compact({
    today,
    timezone: formatOffset(offset),
    last_scored_day: lastScored,
    last_heart_rate: hr ? `${local(hr.timestamp)} (${hoursAgo(hr.timestamp)}h ago)` : undefined,
    ring: ring
      ? compact({
          model: ring.hardware_type ?? undefined,
          firmware: ring.firmware_version ?? undefined,
          color: ring.color ?? undefined,
          design: ring.design ?? undefined,
          size: ring.size ?? undefined,
          set_up: ring.set_up_at?.slice(0, 10),
        })
      : undefined,
    battery: bat
      ? compact({
          level_pct: bat.level,
          charging: bat.charging ?? undefined,
          as_of: `${local(bat.timestamp)} (${hoursAgo(bat.timestamp)}h ago)`,
        })
      : undefined,
    rest_mode: activeRest ? { active: true, since: activeRest.start_day } : { active: false },
    permissions: { granted, missing },
    diagnosis,
    notes: fetchNotes(f),
  });
}
