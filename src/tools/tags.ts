import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { addUtcDays } from "../dates";
import { createFetcher, daysBetween, listByDay, localToday, userOffsetMinutes, type EnhancedTag } from "../insights/data";
import { circularMeanMinutes, clockFromMinutes, compact, humanize, round } from "../insights/format";
import { interpret, loadDailyMetrics, METRIC_NAMES, METRICS, type MetricName } from "../insights/metrics";
import { fail, fetchNotes, ok, READ_ONLY, zNotes, type ToolContext } from "./common";

const DEFAULT_METRICS: MetricName[] = [
  "sleep_score",
  "readiness_score",
  "hrv",
  "resting_hr",
  "total_sleep",
  "deep_sleep",
  "sleep_latency",
];

const outputSchema = z.object({
  lookback: z.object({ start: z.string(), end: z.string() }),
  available_tags: z
    .array(z.object({ tag: z.string(), times_used: z.number(), last_used: z.string() }))
    .optional()
    .describe("Tags the user has logged, most used first. Returned when no tag is given or the tag is not found."),
  tag: z.string().optional(),
  effect_measured_on: z.string().optional(),
  tagged_days: z.number().optional(),
  comparison_days: z.number().optional(),
  metrics: z.array(z.record(z.string(), z.unknown())).optional(),
  summary: z.string().optional(),
  notes: zNotes.optional(),
});

export function registerTags(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "compare_tag_impact",
    {
      title: "Compare tag impact",
      description:
        "Does something the user tagged in Oura (alcohol, late meal, caffeine, sauna, a custom tag…) change their sleep and recovery? Compares the night/morning after tagged days with all other days over the lookback window, per metric, with sample sizes. Call without `tag` to list the tags the user has actually logged. Correlational, not causal. Read-only.",
      inputSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe('Tag to analyse, e.g. "alcohol" or a name from available_tags. Case-insensitive, partial match.'),
        metrics: z.array(z.enum(METRIC_NAMES)).min(1).max(10).optional().describe(`Default: ${DEFAULT_METRICS.join(", ")}.`),
        lookback_days: z.number().int().min(14).max(365).optional().describe("Days of history to use. Default 180."),
      }),
      outputSchema,
      annotations: READ_ONLY,
    },
    async (args) => {
      try {
        return ok(await compareTag(ctx, args));
      } catch (error) {
        return fail(error);
      }
    },
  );
}

/** Readable name for a tag: custom name, else the code without Oura's prefix. */
export function tagLabel(tag: EnhancedTag): string {
  if (tag.custom_name) return tag.custom_name;
  const code = tag.tag_type_code ?? "unknown";
  if (/^[0-9a-f-]{36}$/i.test(code)) return `custom tag ${code.slice(0, 8)}`;
  return humanize(code.replace(/^tag_(generic_)?/, ""));
}

async function compareTag(
  ctx: ToolContext,
  args: { tag?: string | undefined; metrics?: MetricName[] | undefined; lookback_days?: number | undefined },
) {
  const f = createFetcher(ctx.env, ctx.fetchImpl);
  const offset = await userOffsetMinutes(f, ctx.now());
  const end = localToday(offset, ctx.now());
  const start = addUtcDays(end, -((args.lookback_days ?? 180) - 1));
  const lookback = { start, end };

  const tags = await listByDay<EnhancedTag>(f, "/v2/usercollection/enhanced_tag", lookback);
  const usage = new Map<string, { count: number; last: string }>();
  for (const tag of tags) {
    const label = tagLabel(tag);
    const entry = usage.get(label) ?? { count: 0, last: tag.start_day };
    entry.count += 1;
    if (tag.start_day > entry.last) entry.last = tag.start_day;
    usage.set(label, entry);
  }
  const available = [...usage.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([tag, { count, last }]) => ({ tag, times_used: count, last_used: last }));

  const notes = fetchNotes(f);
  if (available.some((t) => t.tag.startsWith("custom tag "))) {
    notes.push("Oura's API does not expose names for custom tag types; they are shown by id prefix.");
  }

  if (!args.tag) {
    if (available.length === 0) notes.push("No tags logged in this window.");
    return compact({ lookback, available_tags: available, notes });
  }

  const needle = args.tag.toLowerCase();
  const matching = tags.filter((tag) => {
    const label = tagLabel(tag).toLowerCase();
    return label.includes(needle) || (tag.tag_type_code ?? "").toLowerCase().includes(needle);
  });
  if (matching.length === 0) {
    notes.push(`No "${args.tag}" tags between ${start} and ${end}. Pick one from available_tags.`);
    return compact({ lookback, available_tags: available, notes });
  }

  const effectDays = effectDaysFor(matching, { start, end });
  const metrics = args.metrics ?? DEFAULT_METRICS;
  const table = await loadDailyMetrics(f, { start, end }, metrics);
  // Loading metrics can surface more caveats (missing permissions, page cap) than the tag fetch did.
  for (const note of fetchNotes(f)) {
    if (!notes.includes(note)) notes.push(note);
  }

  const rows = metrics.map((metric) => {
    const withTag: number[] = [];
    const without: number[] = [];
    for (const [day, row] of table) {
      const value = row[metric];
      if (typeof value !== "number") continue;
      (effectDays.has(day) ? withTag : without).push(value);
    }
    const a = avg(metric, withTag);
    const b = avg(metric, without);
    const numeric = metric !== "bedtime" && a !== undefined && b !== undefined;
    return compact({
      metric,
      unit: metric === "bedtime" ? "local clock time" : METRICS[metric].unit,
      after_tag: show(metric, a),
      otherwise: show(metric, b),
      difference: numeric ? round(a - b, 1) : undefined,
      difference_pct: numeric && b !== 0 ? round(((a - b) / Math.abs(b)) * 100, 1) : undefined,
      interpretation: numeric ? interpret(metric, b, a) : undefined,
      n_after_tag: withTag.length,
      n_otherwise: without.length,
    });
  });

  const tagged = Math.max(...rows.map((r) => r.n_after_tag), 0);
  if (tagged > 0 && tagged < 5) notes.push(`Only ${tagged} tagged day(s) with data: treat differences as anecdotal.`);
  const worse = rows.filter((r) => r.interpretation === "worse").map((r) => r.metric);
  const better = rows.filter((r) => r.interpretation === "better").map((r) => r.metric);
  const label = tagLabel(matching[0] as EnhancedTag);

  return compact({
    lookback,
    tag: label,
    effect_measured_on: "the night and morning after each tagged day",
    tagged_days: effectDays.size,
    comparison_days: Math.max(...rows.map((r) => r.n_otherwise), 0),
    metrics: rows,
    summary:
      tagged === 0
        ? `No measurements on the mornings after "${label}" days, so no comparison is possible.`
        : `After "${label}" days: ` +
          [worse.length ? `worse ${worse.join(", ")}` : null, better.length ? `better ${better.join(", ")}` : null]
            .filter(Boolean)
            .join("; ") +
          (worse.length || better.length ? "." : "no meaningful difference."),
    notes,
  });
}

const MAX_TAG_SPAN_DAYS = 31;

/**
 * Mornings affected by the tags: a tag covering days D..E affects the nights ending D+1..E+1
 * (and those mornings' readiness). Restricted to the analysis window.
 */
export function effectDaysFor(tags: EnhancedTag[], window: { start: string; end: string }): Set<string> {
  const days = new Set<string>();
  for (const tag of tags) {
    const last = tag.end_day && tag.end_day >= tag.start_day ? tag.end_day : tag.start_day;
    const span = Math.min(daysBetween(tag.start_day, last), MAX_TAG_SPAN_DAYS);
    for (let i = 0; i <= span; i += 1) {
      const day = addUtcDays(tag.start_day, i + 1);
      if (day >= window.start && day <= window.end) days.add(day);
    }
  }
  return days;
}

function avg(metric: MetricName, list: number[]): number | undefined {
  if (list.length === 0) return undefined;
  if (metric === "bedtime") return circularMeanMinutes(list) ?? undefined;
  return list.reduce((sum, v) => sum + v, 0) / list.length;
}

function show(metric: MetricName, value: number | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  return metric === "bedtime" ? clockFromMinutes(value) : round(value, 1);
}
