/**
 * Ask v2 (workstream C) — conversation edits of a composed spec.
 *
 * A follow-up that only changes a custom formula's window, a filter or how
 * many rows it returns ("same for the last 90 days", "only online orders",
 * "show the top 20") does not need the metric composer again: the resolver
 * names the edit, this module applies it to the previous answer's derived
 * spec, and the edited call goes straight to the executor. Pure — no IO; the
 * executor is the authority on whether the edited query is valid, and a
 * rejection takes the normal bounded replan.
 */
import type { DerivedCallSpec, DerivedQuery, DerivedStep } from "./derived-query.js";
import type { MetricCall, MetricDateRange } from "./metric-tool.js";
import { describeEntity, realTable } from "./entity-graph-adapter.js";

export interface SpecEditFilter {
  column: string;
  op: string;
  value?: unknown;
}

/** What a minor follow-up changes. Every field optional; an empty edit is no edit. */
export interface SpecEdit {
  /** The new window for the formula's dated steps; "all" removes every window (all history). */
  window?: MetricDateRange | "all";
  /** Conditions added to the base step (the first step that reads a real table carrying the column). */
  addFilters?: SpecEditFilter[];
  /** Columns whose conditions are removed from every step. */
  removeFilters?: string[];
  /** Rows the output step returns. */
  limit?: number;
  /** One line, the user's words: what changed. */
  summary?: string;
}

export function isEmptyEdit(e: SpecEdit | null | undefined): boolean {
  return !e || (!e.window && !e.addFilters?.length && !e.removeFilters?.length && e.limit === undefined);
}

/** The previous answer's composed (derived) call, when it had exactly one. */
export function previousComposedCall(calls: MetricCall[] | undefined): MetricCall | null {
  const derived = (calls ?? []).filter((c) => c.derived);
  return derived.length === 1 ? derived[0]! : null;
}

const isRealStep = (s: DerivedStep, stepNames: Set<string>) => !stepNames.has(s.from);

function windowText(w: MetricDateRange | "all"): string {
  if (w === "all") return "all history";
  if (w.lastNDays) return `last ${w.lastNDays} days`;
  if (w.calendarMonths) return `${w.calendarMonths} calendar month${w.calendarMonths === 1 ? "" : "s"}${w.offsetMonths ? `, ${w.offsetMonths} back` : ""}`;
  if (w.start && w.end) return `${w.start} → ${w.end}`;
  if (w.mtd) return "month to date";
  return JSON.stringify(w);
}

/**
 * Apply an edit to a composed spec. Returns the edited spec and a one-line
 * note for the definition, or an error naming why the edit cannot be applied
 * in place (the caller then re-composes or re-plans).
 */
export function applySpecEdit(spec: DerivedCallSpec, edit: SpecEdit): { spec: DerivedCallSpec; note: string } | { error: string } {
  if (isEmptyEdit(edit)) return { error: "the edit changes nothing" };
  const steps: DerivedStep[] = spec.query.steps.map((s) => ({ ...s }));
  const names = new Set(steps.map((s) => s.name));
  const notes: string[] = [];
  if (edit.window) {
    const real = steps.filter((s) => isRealStep(s, names));
    if (!real.length) return { error: "no step reads a real table, so there is no window to change" };
    if (edit.window === "all") {
      for (const s of real) delete s.dateRange;
    } else {
      const dated = real.filter((s) => s.dateRange);
      // The steps that already carried a window take the new one; a formula
      // with none (all history) gets it on its base step.
      for (const s of dated.length ? dated : [real[0]!]) s.dateRange = { ...(edit.window as Record<string, unknown>) };
    }
    notes.push(`window: ${windowText(edit.window)}`);
  }
  for (const col of edit.removeFilters ?? []) {
    let hit = false;
    for (const s of steps) {
      const before = (s.where ?? []).length;
      if (s.where) s.where = (s.where as { column?: string }[]).filter((c) => c?.column !== col);
      if ((s.where ?? []).length !== before) hit = true;
    }
    if (!hit) return { error: `no condition on ${col} to remove` };
    notes.push(`no filter on ${col}`);
  }
  for (const f of edit.addFilters ?? []) {
    // The base step: the first that reads a real table carrying the column.
    const target = steps.find((s) => {
      if (!isRealStep(s, names)) return false;
      const real = realTable(s.from);
      const d = real ? describeEntity(real) : null;
      return !!d?.columns.some((c) => c.name === f.column);
    });
    if (!target) return { error: `no step reads a table with the column ${f.column}` };
    target.where = [...((target.where as unknown[]) ?? []), { column: f.column, op: f.op, ...(f.value !== undefined ? { value: f.value } : {}) }];
    notes.push(`${f.column} ${f.op}${f.value !== undefined ? ` ${JSON.stringify(f.value)}` : ""}`);
  }
  if (edit.limit !== undefined) {
    const n = Math.floor(edit.limit);
    if (!(n >= 1 && n <= 500)) return { error: "limit must be 1–500" };
    const out = spec.query.output ?? steps[steps.length - 1]!.name;
    const s = steps.find((x) => x.name === out);
    if (!s) return { error: "the output step is missing" };
    s.limit = n;
    notes.push(`top ${n}`);
  }
  const note = edit.summary?.trim() || notes.join("; ");
  const query: DerivedQuery = { ...spec.query, steps };
  return {
    spec: { ...spec, query, definition: `${spec.definition.replace(/\s*\(edited:[^)]*\)\s*$/, "")} (edited: ${note})` },
    note,
  };
}
