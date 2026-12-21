import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays } from "../dates";
import {
  createFetcher,
  getOne,
  listByDay,
  localToday,
  userOffsetMinutes,
  type CardiovascularAge,
  type DailyResilience,
  type PersonalInfo,
  type Vo2Max,
} from "../insights/data";
import { compact, round } from "../insights/format";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const RESILIENCE_ORDER = ["limited", "adequate", "solid", "strong", "exceptional"];

const outputSchema = z.object({
  range: z.object({ start: z.string(), end: z.string() }),
  vo2_max: z.record(z.string(), z.unknown()).optional().describe("Estimated VO2 max in ml/kg/min."),
  cardiovascular_age: z.record(z.string(), z.unknown()).optional(),
  resilience: z.record(z.string(), z.unknown()).optional(),
  notes: zNotes.optional(),
});

export function registerFitness(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_fitness_markers",
    {
      title: "Fitness markers",
      description:
        "Long-term fitness and heart-health markers and how they have moved: Oura's VO2 max estimate, cardiovascular (vascular) age compared with actual age, pulse wave velocity, and long-term resilience level. Monthly averages over the lookback (default 6 months). Read-only.",
      inputSchema: z.object({
        months: z.number().int().min(1).max(24).optional().describe("Lookback in months. Default 6."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await fitness(ctx, args.months ?? 6));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

async function fitness(ctx: ToolContext, months: number) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const end = localToday(offset, ctx.now());
  const range = { start: addUtcDays(end, -(months * 30)), end };

  const [vo2, cva, resilience, personal] = await Promise.all([
    listByDay<Vo2Max>(f, "/v2/usercollection/vO2_max", range),
    listByDay<CardiovascularAge>(f, "/v2/usercollection/daily_cardiovascular_age", range),
    listByDay<DailyResilience>(f, "/v2/usercollection/daily_resilience", range),
    getOne<PersonalInfo>(f, "/v2/usercollection/personal_info"),
  ]);

  const notes = fetchNotes(f);
  const latestVo2 = vo2.at(-1);
  const firstVo2 = vo2[0];
  const latestCva = [...cva].reverse().find((c) => c.vascular_age != null);
  const firstCva = cva.find((c) => c.vascular_age != null);
  const latestRes = resilience.at(-1);

  if (!vo2.length && !f.missingScopes.has("heart_health")) {
    notes.push(
      "No VO2 max estimates in this window. Oura derives VO2 max (Cardio Capacity) from qualifying outdoor walks with the ring, so estimates only appear after enough such walks.",
    );
  }
  if (!cva.length && !f.missingScopes.has("heart_health")) notes.push("No cardiovascular age data in this window.");

  return compact({
    range,
    vo2_max: latestVo2
      ? compact({
          latest: latestVo2.vo2_max,
          latest_day: latestVo2.day,
          change_since_start: firstVo2 && firstVo2 !== latestVo2 ? latestVo2.vo2_max - firstVo2.vo2_max : undefined,
          monthly: monthly(vo2.map((v) => [v.day, v.vo2_max])),
        })
      : undefined,
    cardiovascular_age: latestCva
      ? compact({
          vascular_age: latestCva.vascular_age ?? undefined,
          actual_age: personal?.age ?? undefined,
          years_vs_actual:
            latestCva.vascular_age != null && personal?.age != null ? latestCva.vascular_age - personal.age : undefined,
          interpretation:
            latestCva.vascular_age != null && personal?.age != null
              ? latestCva.vascular_age < personal.age
                ? "arteries younger than actual age"
                : latestCva.vascular_age > personal.age
                  ? "arteries older than actual age"
                  : "matches actual age"
              : undefined,
          pulse_wave_velocity_m_s:
            latestCva.pulse_wave_velocity != null ? round(latestCva.pulse_wave_velocity, 2) : undefined,
          latest_day: latestCva.day,
          change_since_start:
            firstCva && firstCva !== latestCva && firstCva.vascular_age != null && latestCva.vascular_age != null
              ? latestCva.vascular_age - firstCva.vascular_age
              : undefined,
          monthly: monthly(cva.filter((c) => c.vascular_age != null).map((c) => [c.day, c.vascular_age as number])),
        })
      : undefined,
    resilience: latestRes
      ? {
          latest: latestRes.level,
          latest_day: latestRes.day,
          scale: RESILIENCE_ORDER.join(" < "),
          days_at_level: Object.fromEntries(
            RESILIENCE_ORDER.map((level) => [level, resilience.filter((r) => r.level === level).length]).filter(
              ([, count]) => (count as number) > 0,
            ),
          ),
        }
      : undefined,
    notes,
  });
}

function monthly(points: Array<[string, number]>): Array<{ month: string; avg: number }> {
  const groups = new Map<string, number[]>();
  for (const [day, value] of points) {
    const list = groups.get(day.slice(0, 7)) ?? [];
    list.push(value);
    groups.set(day.slice(0, 7), list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, list]) => ({ month, avg: round(list.reduce((s, v) => s + v, 0) / list.length, 1) }));
}
