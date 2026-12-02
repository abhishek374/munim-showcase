/**
 * What a custom formula's columns are computed FROM (round 6, 5-Oct-2026).
 *
 * fix6 J20: asked "which discount code costs us the most in discount per
 * repeat customer it creates?", the composer summed
 * customer_facts.first_order_discount_inr — the discount on each customer's
 * FIRST order only — and named the result "total_discount_inr", which the
 * answer's table headed "Total Acquisition Discount". The truth is the
 * discount on ALL of the code's orders (order_facts.discount_inr): gg100
 * 1,041.61, not 981.08.
 *
 * Two checks read the formula's lineage, generally (no per-question rule):
 *   - firstOrderRestrictionError: the composer's dry run rejects a measure
 *     restricted to first orders when the question does not say first order
 *     or acquisition, with a FIX naming the unrestricted column (cheap: one
 *     rejected dry run, no revise pass);
 *   - columnHonesty: a column whose name claims "total" / "all orders" but is
 *     restricted to first orders (or the reverse) is relabelled truthfully in
 *     the answer table, with a finding.
 */
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import type { DerivedCallSpec, DerivedStep } from "./derived-query.js";

/** A value column restricted to a customer's FIRST order ("first_order_discount_inr", "first_order_net_inr"). */
const FIRST_ORDER_COLUMN = /^first_order_(?!discount_code$|category$|utm_|store|date$|id$|has_|channel|source|medium)/;
/** Aggregations that measure a value (a count of customers grouped by their first code is not "first-order" money). */
const VALUE_AGG = /^(SUM|AVG|MEAN|MEDIAN|MIN|MAX)$/i;
/** The question restricts the measure to first orders / acquisition itself. */
const ASKS_FIRST = /\b(first[- ]?order|first purchase|1st order|acquisition|acquir(?:e|ed|ing) (?:order|discount)|on (?:their|the) first|new[- ]customer|initial order)\b/i;

export function asksFirstOrder(question: string): boolean {
  return ASKS_FIRST.test(question);
}

export interface Lineage {
  /** Restricted to first orders (a first_order_* value column, or a step filtered to is_first_order). */
  first: boolean;
  /** The source value columns it is computed from ("customer_facts.first_order_discount_inr"). */
  sources: string[];
}

/** Column names an expression reads (strings in the expression tree). */
function refs(expr: unknown, out: string[] = []): string[] {
  if (typeof expr === "string") out.push(expr);
  else if (Array.isArray(expr)) for (const e of expr) refs(e, out);
  else if (expr && typeof expr === "object") for (const [k, v] of Object.entries(expr as Record<string, unknown>)) if (k !== "op" && k !== "fn") refs(v, out);
  return out;
}

/** A step filtered to first orders ("is_first_order eq 1 / true"). */
function filtersFirstOrder(where: unknown[] | undefined): boolean {
  return (where ?? []).some((w) => {
    const c = w as { column?: string; op?: string; value?: unknown };
    return c?.column === "is_first_order" && (c.op === "eq" || c.op === "=") && (c.value === 1 || c.value === true || c.value === "1");
  });
}

/** Every named column of the formula → its lineage (later steps see earlier names; a step's name is a table for later steps). */
export function columnLineage(derived: Pick<DerivedCallSpec, "query">): Map<string, Lineage> {
  const lin = new Map<string, Lineage>();
  const merge = (names: string[]): Lineage => {
    const ls = names.map((n) => lin.get(n)).filter((l): l is Lineage => !!l);
    return { first: ls.some((l) => l.first), sources: [...new Set(ls.flatMap((l) => l.sources))] };
  };
  for (const st of (derived.query?.steps ?? []) as DerivedStep[]) {
    const stepFirst = filtersFirstOrder(st.where);
    for (const c of st.compute ?? []) lin.set(c.name, merge(refs(c.expr)));
    for (const m of st.measures ?? []) {
      const col = m.column ?? "";
      const own = VALUE_AGG.test(m.agg) && !!col;
      const first = own && (stepFirst || FIRST_ORDER_COLUMN.test(col) || filtersFirstOrder(m.where));
      const from = merge([col, ...refs(m.expr)]);
      lin.set(m.name, { first: first || (own && from.first), sources: own ? [...new Set([`${st.from}.${col}`, ...from.sources])] : from.sources });
    }
    for (const s of st.select ?? []) lin.set(s.name, merge(refs(s.expr)));
  }
  return lin;
}

/** The unrestricted column a first-order one stands in for ("first_order_discount_inr" → "order_facts.discount_inr"). */
export function unrestrictedCounterpart(source: string, keyHints: string[] = []): string | null {
  const [, col] = source.split(".", 2) as [string, string | undefined];
  if (!col) return null;
  const bare = col.replace(/^first_order_/, "");
  const keys = keyHints.map((k) => k.replace(/^first_order_/, ""));
  const has = (def: { columns?: { name: string }[] }, c: string) => !!def.columns?.some((x) => x.name === c);
  const tables = Object.entries(SEMANTIC_LAYER.tables).filter(([, def]) => has(def, bare));
  // the table that also carries the grouping key ("discount_code"), one row per order first
  const withKey = tables.filter(([, def]) => keys.every((k) => has(def, k)));
  const pool = withKey.length ? withKey : tables;
  const perOrder = pool.find(([, def]) => /one row per (?:\w+ )?order\b(?!\s*[×x])/i.test(def.grain ?? ""));
  const pick = perOrder ?? pool[0];
  return pick ? `${pick[0]}.${bare}` : null;
}

/** The first-order columns a step groups by, through its computes ("code_clean" = lower(first_order_discount_code)). */
function groupKeys(st: DerivedStep): string[] {
  const computed = new Map((st.compute ?? []).map((c) => [c.name, refs(c.expr)] as const));
  return (st.groupBy ?? []).flatMap((g) => computed.get(g) ?? [g]).filter((k) => /^first_order_/.test(k));
}

/**
 * The composer's dry-run rejection: a value measure restricted to first orders
 * when the question does not ask for first orders / acquisition. Null when
 * the formula is fine.
 */
export function firstOrderRestrictionError(derived: Pick<DerivedCallSpec, "query">, question: string): string | null {
  if (asksFirstOrder(question)) return null;
  for (const st of (derived.query?.steps ?? []) as DerivedStep[]) {
    for (const m of st.measures ?? []) {
      const col = m.column ?? "";
      if (!VALUE_AGG.test(m.agg) || !col) continue;
      if (!(FIRST_ORDER_COLUMN.test(col) || filtersFirstOrder(st.where) || filtersFirstOrder(m.where))) continue;
      const source = `${st.from}.${col}`;
      const alt = FIRST_ORDER_COLUMN.test(col) ? unrestrictedCounterpart(source, groupKeys(st)) : null;
      return (
        `measure "${m.name}" = ${m.agg}(${source}) counts FIRST orders only, but the question does not say first order or acquisition. ` +
        `FIX: compute it over ALL the orders ${alt ? `(${alt}, grouped by the same key — lower()-case a code on both sides)` : "(drop the is_first_order filter)"}, then join it to the rest by that key; ` +
        "keep a first-order column only as a key (the code or category a customer started on), never as the measure."
      );
    }
  }
  return null;
}

/** A column's name or label says it covers ALL orders ("total_…", "all_orders_…", "lifetime"). */
const CLAIMS_ALL = /(^|_|\s)(total|all|lifetime|overall)(_|\s|$)/i;
const SAYS_FIRST = /first[_\s-]?order|acquisition|first/i;

/**
 * The truthful header for a formula column, and a finding, when its name
 * says the opposite of what it is computed from: "total_discount_inr" built
 * from first_order_discount_inr → "First-Order Discount"; "first_order_…"
 * built from every order → "… (all orders)". Null when the name is honest.
 */
export function columnHonesty(derived: Pick<DerivedCallSpec, "query">, col: string, name: string): { header: string; finding: string } | null {
  const l = columnLineage(derived).get(col);
  if (!l) return null;
  const words = (s: string) => s.replace(/_inr$/, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  if (l.first && !SAYS_FIRST.test(col) && !SAYS_FIRST.test(name)) {
    const header = `First-Order ${words(col.replace(/(^|_)(total|all|lifetime|overall)(_|$)/gi, "$1").replace(/^_+|_+$/g, ""))}`.replace(/\s+/g, " ").trim();
    return {
      header,
      finding: `[label] "${col}"${CLAIMS_ALL.test(col) ? " claims a total but" : ""} is computed from ${l.sources.join(", ")} — first orders only; shown as "${header}"`,
    };
  }
  if (!l.first && SAYS_FIRST.test(col) && l.sources.length && l.sources.every((s) => !FIRST_ORDER_COLUMN.test(s.split(".")[1] ?? ""))) {
    const header = `${words(col.replace(/(^|_)first_order(_|$)/i, "$1").replace(/^_+|_+$/g, ""))} (all orders)`;
    return { header, finding: `[label] "${col}" says first order but is computed from ${l.sources.join(", ")} — every order; shown as "${header}"` };
  }
  return null;
}
