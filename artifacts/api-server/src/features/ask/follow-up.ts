/**
 * Ask v2 follow-ups go through the PLANNER (founder, 4-Oct-2026, decision 4;
 * ASK_ROLES only).
 *
 * The router labels a follow-up's KIND (router-roles.ts `followUp`):
 *   trivial_edit  only the window or the row count of the previous custom
 *                 formula changes — the code fast path (spec-edit.ts), no LLM;
 *   modify        the previous metric changes (a filter, a breakdown, the
 *                 measure, the base);
 *   check         the user doubts a figure or asks why a value is what it is
 *                 ("is that right?", "why is Tuesday so low?", "why is this 0?");
 *   recompose     the previous custom formula must be rebuilt.
 * Every kind but trivial_edit goes to the planner — never straight to the
 * agent (pushback) or the edit skip — with the previous question, the spec
 * that ran and a summary of what it returned (followUpBlock). The planner
 * decides (`followUpAction`): modify the calls, check the data, or hand the
 * formula to the composer (needsComposer). On a check, CODE also looks at the
 * data the previous calls read — the table's date span and missing days, and
 * whether each filter value is stored (value and profile tools,
 * checkPreviousData) — and the findings ride to the answer in the PLANNER
 * block. Nothing here computes a business figure.
 */
import type { MetricCall } from "./metric-tool.js";
import type { PreviousAnswer } from "./router.js";
import { SEMANTIC_LAYER, rawTableName } from "./semantic-layer/schema.js";
import { findValues } from "./entity-graph-adapter.js";
import { fetchTableProfile } from "./table-profile-tool.js";
import type { CallTraceEntry } from "./call-trace.js";

export type FollowUpKind = "trivial_edit" | "modify" | "check" | "recompose";
export const FOLLOW_UP_KINDS: readonly FollowUpKind[] = ["trivial_edit", "modify", "check", "recompose"];
export type FollowUpAction = "modify" | "check" | "recompose";
export const FOLLOW_UP_ACTIONS: readonly FollowUpAction[] = ["modify", "check", "recompose"];

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One previous call in words: table.metric by … where … over …, or the custom formula with its definition and steps. */
export function describePreviousCall(c: MetricCall): string {
  if (c.derived) {
    const steps = c.derived.query.steps
      .map((s) => `${s.name} from ${s.from}${s.dateRange ? ` over ${JSON.stringify(s.dateRange)}` : ""}${s.where?.length ? ` where ${JSON.stringify(s.where)}` : ""}`)
      .join("; ");
    return `custom formula "${c.derived.name}": ${c.derived.definition.replace(/\s+/g, " ").trim()} — steps: ${clip(steps, 700)}`;
  }
  const what = c.metric ? `${c.table}.${c.metric}` : `${c.table} rawSpec ${JSON.stringify(c.rawSpec)}`;
  const by = c.dimension?.length ? ` by ${c.dimension.join(", ")}` : "";
  const where = c.filters?.length ? ` where ${c.filters.map((f) => `${f.column} ${f.op} ${JSON.stringify(f.value ?? null)}`).join(" and ")}` : "";
  const when = c.dateRange ? ` over ${JSON.stringify(c.dateRange)}` : "";
  const extra = c.topKByChange ? ` topKByChange ${JSON.stringify(c.topKByChange)}` : "";
  return `${what}${by}${where}${when}${extra}`;
}

/** What the previous answer showed, compactly: its first rows, its chart points or its prose. */
export function previousResultSummary(prev: PreviousAnswer, maxRows = 12): string {
  const rows = prev.tableData ?? [];
  if (rows.length) {
    const cols = Object.keys(rows[0] ?? {});
    const shown = rows.slice(0, maxRows).map((r) => cols.map((c) => `${c}=${String(r[c])}`).join(", "));
    return `a table of ${rows.length} row${rows.length === 1 ? "" : "s"} (${cols.join(" | ")}):\n${shown.map((l) => `    ${clip(l, 220)}`).join("\n")}${rows.length > maxRows ? `\n    … ${rows.length - maxRows} more` : ""}`;
  }
  const points = prev.chartData ?? [];
  if (points.length) {
    return `a ${prev.chartType ?? "chart"} of ${points.length} points: ${points.slice(0, 24).map((p) => `${p.label}=${p.value}`).join(", ")}${points.length > 24 ? ", …" : ""}`;
  }
  return prev.answer ? `prose: "${clip(prev.answer.replace(/\s+/g, " "), 600)}"` : "nothing recorded";
}

const KIND_WORDS: Record<FollowUpKind, string> = {
  trivial_edit: "a window or row-count change",
  modify: "a change to the previous metric (a filter, a breakdown, the measure or its base)",
  check: "a check of the previous figures — is it right, or why is a value what it is",
  recompose: "a rebuild of the previous custom formula",
};

/**
 * The FOLLOW-UP block the planner reads after its static prompt: the previous
 * question, the spec that ran, a summary of the result, and the decision it
 * returns as "followUpAction".
 */
export function followUpBlock(prev: PreviousAnswer, kind: FollowUpKind): string {
  const calls = prev.lastMetricCalls.slice(0, 6).map((c, i) => `  ${i}. ${describePreviousCall(c)}`);
  return [
    `FOLLOW-UP (the router read this message as ${KIND_WORDS[kind]} of the previous answer)`,
    `Previous question: "${clip(prev.question ?? "(not recorded)", 300)}"`,
    "Previous spec (what ran):",
    ...calls,
    `Previous result: ${previousResultSummary(prev)}`,
    'Decide, and return "followUpAction" with your metricCalls:',
    '  "modify" — re-plan the previous calls with only what this message changes (keep every other part of the spec: metric, window, filters, breakdown);',
    '  "check" — the user doubts a figure or asks why a value is what it is: re-run the previous call(s) at the grain that shows the value in question (by day, by the row named), add the counts behind it (orders, customers, units) and what makes it high or low (the same weekday of earlier weeks, the window before), so the answer can say whether it is right and what explains it. Code also checks the data the previous calls read (its date span, missing days, whether each filter value is stored) — never plan an RCA for a check;',
    '  "recompose" — the previous custom formula must be rebuilt (a different definition): set "needsComposer" to what changes, with the calls you can make (or none).',
  ].join("\n");
}

/** The real table a previous call reads. */
function realTableOf(c: MetricCall): string | null {
  if (c.rawSpec?.table) return c.rawSpec.table;
  const t = SEMANTIC_LAYER.tables[c.table];
  return t?.realSource ? rawTableName(t.realSource) : null;
}

/**
 * The code half of a "check" follow-up: for each table the previous calls
 * read, its date span and missing days (profile_table), and for each filter
 * value they applied, whether it is stored and its spelling variants
 * (find_values). Notes for the answer — no business figure, never evidence.
 * Bounded: at most `maxTables` profiles, `maxValues` lookups, `timeoutMs` each.
 */
export async function checkPreviousData(
  prev: PreviousAnswer,
  opts: { maxTables?: number; maxValues?: number; timeoutMs?: number } = {},
): Promise<{ notes: string[]; trace: CallTraceEntry[] }> {
  const notes: string[] = [];
  const trace: CallTraceEntry[] = [];
  const tables = [...new Set(prev.lastMetricCalls.filter((c) => !c.derived).map(realTableOf).filter((t): t is string => !!t))].slice(0, opts.maxTables ?? 2);
  for (const t of tables) {
    const t0 = Date.now();
    try {
      const p = await fetchTableProfile(t, { top: 3, timeoutMs: opts.timeoutMs ?? 4000 });
      if ("error" in p) {
        trace.push({ step: 0, tool: "follow_up_check", args: `profile ${t}`, ms: Date.now() - t0, ok: false, note: clip(p.error, 200), engine: "graph" });
        continue;
      }
      if (p.dateColumn && p.dateMax) {
        const gaps = p.missingDays ? `; ${p.missingDays} day${p.missingDays === 1 ? " is" : "s are"} missing inside that span (no rows at all on those days)` : "; no day inside that span is missing";
        notes.push(`DATA CHECK: ${t} has rows from ${p.dateMin ?? "?"} to ${p.dateMax} (the latest day on record)${gaps}. A value on the latest day may still be settling; a missing day reads as zero.`);
      }
      trace.push({ step: 0, tool: "follow_up_check", args: `profile ${t}`, ms: Date.now() - t0, ok: true, note: clip(`date span ${p.dateMin ?? "?"} → ${p.dateMax ?? "?"}, missing ${p.missingDays ?? "n/a"}`, 200), engine: "graph" });
    } catch (err) {
      trace.push({ step: 0, tool: "follow_up_check", args: `profile ${t}`, ms: Date.now() - t0, ok: false, note: clip(String((err as Error)?.message ?? err), 200), engine: "graph" });
    }
  }
  let lookups = 0;
  for (const c of prev.lastMetricCalls) {
    const t = realTableOf(c);
    if (!t) continue;
    for (const f of [...(c.filters ?? []), ...(c.rawSpec?.filters ?? [])]) {
      if (lookups >= (opts.maxValues ?? 4)) break;
      const values = (Array.isArray(f.value) ? f.value : [f.value]).filter((v): v is string => typeof v === "string" && !!v.trim());
      for (const v of values.slice(0, 2)) {
        lookups++;
        const m = await findValues(`${t}.${f.column}`, v, 5);
        const exact = m.matches.find((x) => x.value === v);
        const variants = m.cluster.filter((x) => x !== v);
        if (!m.distinct) continue; // no dictionary for this column: nothing to say
        if (exact) {
          if (variants.length) notes.push(`VALUE CHECK: "${v}" is stored in ${t}.${f.column}, and so are its spelling variants ${variants.slice(0, 4).map((x) => `"${x}"`).join(", ")} — a filter on one spelling leaves the others out.`);
        } else {
          const near = m.matches.slice(0, 3).map((x) => `"${x.value}"`).join(", ");
          notes.push(`VALUE CHECK: "${v}" is NOT a stored value of ${t}.${f.column}${near ? ` (nearest stored: ${near})` : ""} — a filter on it matches no rows, which reads as zero.`);
        }
        trace.push({ step: 0, tool: "follow_up_check", args: `values ${t}.${f.column}=${clip(v, 40)}`, ms: 0, ok: true, note: exact ? `stored${variants.length ? `, ${variants.length} variants` : ""}` : "not stored", engine: "graph" });
      }
    }
  }
  return { notes, trace };
}
