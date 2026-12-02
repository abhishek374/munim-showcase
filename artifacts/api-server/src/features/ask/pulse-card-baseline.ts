/**
 * The pulse card standard's DEFAULT baseline, guaranteed in code.
 *
 * For a date-scoped pulse-card ask (yesterday, a given day) the standard
 * (docs/features/pulse.md, rule 15) says the comparison column is the SAME
 * DAY LAST WEEK unless the user named a baseline or said "no baseline". The
 * planner prompt asks for it, but a prompt rule is followed most of the
 * time, not every time (3-Sep live runs: emitted for one question, dropped
 * for the next at temperature 0). A default the user can drop must be
 * there to drop, so this appends it deterministically: the main call
 * repeated with `offsetDays: 7` — the same metric, dimension and filters
 * over the window shifted back a week, which exists at any grain (SKU,
 * category, store, network). Pure; no model, no I/O.
 */

import type { MetricCall } from "./metric-tool.js";

/** The executor's cap (metric-tool.ts MAX_CALLS) — never push a plan over it. */
const MAX_CALLS = 8;
const SAME_DAY_LAST_WEEK_DAYS = 7;

/** The user turned the default off ("no baseline", "without a baseline", "skip the baseline"). */
const NO_BASELINE_RE = /\b(no|without( an?| the)?|skip( the)?|drop( the)?|remove( the)?)\s+(baseline|comparison)\b/i;
/** The user named a comparison of their own — the answer uses that one, not the default. */
const NAMED_BASELINE_RE = /\b(target|budget|plan(?:ned)?|baseline|average|avg|mean|median|forecast|last (?:month|year)|same day last (?:month|year)|yoy|mom)\b/i;

function isSingleDay(dr: MetricCall["dateRange"]): boolean {
  if (!dr || dr.mtd) return false;
  if (dr.offsetDays || dr.offsetPeriods) return false;
  if (dr.lastNDays) return dr.lastNDays === 1;
  return !!dr.start && !!dr.end && dr.start === dr.end;
}

function isShifted(dr: MetricCall["dateRange"]): boolean {
  return !!dr && (!!dr.offsetDays || !!dr.offsetPeriods);
}

/** True when the plan already carries a comparison call of some kind. */
function hasBaselineCall(calls: MetricCall[]): boolean {
  return calls.some((c) => isShifted(c.dateRange) || /baseline|target/i.test(c.metric ?? "") || !!c.baselineWindow);
}

/**
 * Append the same-day-last-week call for a date-scoped pulse-card plan.
 * Returns the calls unchanged when: not a pulse destination; the user said
 * "no baseline" or named a baseline; the plan already has a comparison call;
 * no call is scoped to a single day; or the cap would be exceeded.
 */
export function withPulseCardBaseline(calls: MetricCall[], question: string, destination: string): MetricCall[] {
  if (destination !== "pulse") return calls;
  if (NO_BASELINE_RE.test(question) || NAMED_BASELINE_RE.test(question)) return calls;
  if (hasBaselineCall(calls)) return calls;
  if (calls.length >= MAX_CALLS) return calls;
  const dayScoped = calls.filter((c) => isSingleDay(c.dateRange));
  if (!dayScoped.length) return calls;
  // The main call is the entity breakdown when there is one (the table's
  // rows); otherwise the first single-day call (a one-number card).
  const main = dayScoped.find((c) => c.dimension?.length) ?? dayScoped[0]!;
  const baseline: MetricCall = {
    ...main,
    dateRange: { ...(main.dateRange ?? {}), offsetDays: SAME_DAY_LAST_WEEK_DAYS },
  };
  return [...calls, baseline];
}
