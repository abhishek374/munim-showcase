/**
 * Munim's number conventions (founder, 4-Oct-2026) — the ONE place they are
 * written down. Every metric definition in the base layer carries the
 * conventions that apply to it (`MetricDef.conventions`, set by
 * applyConventions below from the rules in this file), and every reader asks
 * here: the "How this was calculated" section (working-detail.ts), the
 * answer's one-line disclosure (conventionLine) and the roles prompts.
 *
 *   ex_gst              discounts and sales EXCLUDING GST
 *   ex_gst_refunds      refund / return values EXCLUDING GST, like sales (batch-1 a13)
 *   calendar_days       a day gap counts CALENDAR days between the two dates
 *   identified_only     new vs returning (and every first / repeat order figure)
 *                       counts IDENTIFIED customers only — guest orders excluded
 *   merged_categories   a category is the STANDARD category (category_std):
 *                       spellings merged across case, spacing and plural
 *
 * A convention is a fact about how the data is computed, not a choice the
 * planner makes: the exporter and the derived build compute the numbers this
 * way, and this module says so. `material` = the convention moves the figure
 * enough that the answer text states it in one short line (ex-GST is ~18% on
 * a discount; identified-only drops every guest order from a new / returning
 * split); the others are shown only in the expandable definition.
 *
 * Legacy (no brand folder): ex_gst is not stated — the synthetic POS universe
 * carries no tax — and the answer line is never added, so legacy answers read
 * as before.
 */
import { getBrand } from "../../../lib/brand-profile.js";
import type { MetricDef, MetricSpec, SemanticLayer } from "./schema.js";

export type ConventionId = "ex_gst" | "ex_gst_refunds" | "calendar_days" | "identified_only" | "merged_categories";

export interface Convention {
  id: ConventionId;
  /** A few words, for a list ("ex-GST"). */
  label: string;
  /** The full statement, for the "How this was calculated" section. */
  definition: string;
  /** The short clause the answer's one line carries when the convention is material. */
  answerClause: string;
  /** Whether it changes a figure enough that the answer text says so (decision 3). */
  material: boolean;
  /** Matches the clause (or an equivalent) already in an answer, so it is never said twice. */
  saidAlready: RegExp;
  /** Brand mode only (legacy data has no such distinction). */
  brandOnly?: boolean;
}

export const CONVENTIONS: Record<ConventionId, Convention> = {
  ex_gst: {
    id: "ex_gst",
    label: "ex-GST",
    definition:
      "Sales and discounts are EXCLUDING GST (tax-exclusive), as Shopify's net sales are. Shopify's order total and the discount it shows on an order include GST, so they read about 18% higher.",
    answerClause: "discounts and sales are ex-GST",
    material: true,
    saidAlready: /\bex[- ]?gst\b|excl(?:uding|\.)? gst|before gst|without gst|net of gst|tax[- ]exclusive|excluding tax/i,
    brandOnly: true,
  },
  // Batch-1 a13 (5-Oct-2026): refund value follows the sales convention.
  // fact_returns.refund_value_inr is the refunded lines' net value EXCLUDING
  // GST (a GoKwik-tagged order's refund equals its net_sales_inr; a Shopify
  // refund's refund_tax_inr is 18% ON TOP of it), so returns are stated
  // ex-GST beside ex-GST sales, and the answer says so.
  ex_gst_refunds: {
    id: "ex_gst_refunds",
    label: "ex-GST refunds",
    definition:
      "Refund and return values are EXCLUDING GST, like net sales: the refunded lines' net value. The GST refunded with them (refund_tax_inr) is not included, so the amount paid back to the customer reads about 18% higher.",
    answerClause: "refund values are ex-GST, like sales (the GST refunded is not included)",
    material: true,
    saidAlready: /\bex[- ]?gst\b|excl(?:uding|\.)? gst|before gst|without gst|net of gst|tax[- ]exclusive|excluding tax/i,
    brandOnly: true,
  },
  calendar_days: {
    id: "calendar_days",
    label: "calendar days",
    definition:
      "A gap in days counts CALENDAR days between the two order dates (1 Oct → 3 Oct = 2 days), not elapsed hours ÷ 24; 'within 60 days' means the second order's date is at most 60 calendar days after the first's.",
    answerClause: "day gaps are calendar days",
    // 4-Oct-2026 (J2): the answer line itself says it whenever a figure is a
    // day gap — graph.ts finalize writes "N calendar days" into the figure
    // (answer-conventions.ts calendarDaysInline); this clause is the fallback.
    material: true,
    saidAlready: /calendar days?/i,
  },
  identified_only: {
    id: "identified_only",
    label: "identified customers only",
    definition:
      "New vs returning, first-order and repeat figures count IDENTIFIED customers only (orders that carry a customer id); guest orders are excluded from both sides of the split.",
    answerClause: "customer figures (new vs returning, first and repeat orders) count identified customers only — guest orders excluded",
    material: true,
    saidAlready: /identified (?:customers?|buyers?|orders?)|guest orders?|guest checkout|anonymous orders?/i,
  },
  merged_categories: {
    id: "merged_categories",
    label: "merged categories",
    definition:
      "A category is the STANDARD category (category_std): labels that differ only by case, spacing or a plural ('Soft Toys', 'soft toy') are one category, named by its most common spelling; a brand's own mapping (semantic_overlay.json dimension_mappings) overrides it.",
    answerClause: "categories merge spellings that differ only by case or plural",
    material: true,
    saidAlready: /merg(?:e|ed|es|ing) (?:spellings?|across|categor)|standard categor|case (?:and|or) plural|spelling variants?/i,
    brandOnly: true,
  },
};

const ORDER: ConventionId[] = ["ex_gst", "ex_gst_refunds", "identified_only", "merged_categories", "calendar_days"];

// ── Which columns carry which convention ─────────────────────────────────────

/** Money columns that are a SALE or a DISCOUNT (cost and price columns are not "sales"). */
const SALES_OR_DISCOUNT = /(^|_)(net_sales|gross_sales|sales|discount|revenue|aov|order_value|spend|net)(_inr|_given)?(_|$)|discount|net_sales|gross_sales/i;
/** A refund or return VALUE (money paid back), never a count of returns. */
const REFUND_VALUE = /(^|_)(refund(?:ed)?_(?:value|amount|inr)|return(?:ed)?_value|refund_value_inr|return_value_inr)(_|$)/i;
/** A gap or window counted in days between two events. */
const DAY_GAP = /gap_days|days_to_|days_between|repeat_within_\d+d|days_observed|days_since_(?:first|last)_order/i;
/** A customer-sequence fact: who is new, who came back. */
const IDENTIFIED = /(^|_)(is_first_order|order_seq|first_order|customer_type|orders_count|repeat_within|repeat_rate|returning|new_customer|first_purchase)/i;
/** The tables whose every row is an identified customer. */
const CUSTOMER_TABLES = new Set(["customer_facts", "dim_customer", "v4_customer_day", "customer_visits", "customer_cohorts", "agg_customer_week"]);
/** A category column (the merchant's label, the standard one, or a customer's first-order category). */
const CATEGORY = /(^|_)category(_std)?$/i;

function columnsOfSpec(spec: MetricSpec, out: string[] = []): string[] {
  if (spec.kind === "simple") {
    out.push(spec.column);
    for (const f of spec.filters ?? []) out.push(f.column);
    for (const g of spec.preAggregate?.groupBy ?? []) out.push(g);
  } else if (spec.kind === "ratio") {
    columnsOfSpec(spec.numerator, out);
    columnsOfSpec(spec.denominator, out);
  }
  return out;
}

function tablesOfSpec(spec: MetricSpec, out: string[] = []): string[] {
  if (spec.kind === "simple") out.push(spec.table);
  else if (spec.kind === "ratio") {
    tablesOfSpec(spec.numerator, out);
    tablesOfSpec(spec.denominator, out);
  }
  return out;
}

const active = (id: ConventionId): boolean => !CONVENTIONS[id].brandOnly || !!getBrand();

/** The conventions a set of column names and tables carries, in a fixed order. */
export function conventionsForColumns(columns: string[], tables: string[] = [], opts: { unit?: string; name?: string } = {}): ConventionId[] {
  const hit = new Set<ConventionId>();
  const names = [...columns, ...(opts.name ? [opts.name] : [])];
  const money = opts.unit === undefined || /₹|inr/i.test(opts.unit);
  if (money && names.some((c) => SALES_OR_DISCOUNT.test(c))) hit.add("ex_gst");
  if (money && names.some((c) => REFUND_VALUE.test(c))) hit.add("ex_gst_refunds");
  if (names.some((c) => DAY_GAP.test(c))) hit.add("calendar_days");
  if (names.some((c) => IDENTIFIED.test(c)) || tables.some((t) => CUSTOMER_TABLES.has(t))) hit.add("identified_only");
  if (columns.some((c) => CATEGORY.test(c))) hit.add("merged_categories");
  return ORDER.filter((id) => hit.has(id) && active(id));
}

/** The conventions of one registered metric, from its spec (what the data service computes). */
export function metricConventions(m: Pick<MetricDef, "spec" | "unit" | "name">): ConventionId[] {
  return conventionsForColumns(columnsOfSpec(m.spec), tablesOfSpec(m.spec), { unit: m.unit, name: m.name });
}

/**
 * Writes the conventions into every metric definition of the layer (in
 * place, like the capability gate): `MetricDef.conventions`. A metric whose
 * definition already lists its own is left as declared.
 */
export function applyConventions(layer: SemanticLayer): SemanticLayer {
  for (const t of Object.values(layer.tables)) {
    for (const m of t.metrics) {
      if (m.conventions) continue;
      const ids = metricConventions(m);
      if (ids.length) m.conventions = ids;
    }
  }
  return layer;
}

// ── The call level (what actually ran) ───────────────────────────────────────

/** Every string value in a derived query that could name a column (select, where, groupBy, on, entity paths). */
function derivedColumnWords(query: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      for (const w of v.split(/[^A-Za-z0-9_]+/)) if (w) out.push(w);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  walk(query);
  return out;
}

export interface CallLike {
  table: string;
  metric?: string;
  dimension?: string[];
  filters?: { column: string }[];
  rawSpec?: { table: string; column: string; filters?: { column: string }[]; preAggregate?: { groupBy?: string[] } };
  derived?: { query: unknown };
}

/**
 * The conventions an executed call carries: its metric's own, plus what its
 * breakdown and filters add (a split by first order or customer type is
 * identified-only; a breakdown by category is the standard category), plus,
 * for a raw spec or a custom formula, what its columns name.
 */
export function callConventions(call: CallLike, def?: Pick<MetricDef, "conventions" | "spec" | "unit" | "name">): ConventionId[] {
  const own = def ? (def.conventions ?? metricConventions(def)) : [];
  const cols = [...(call.dimension ?? []), ...(call.filters ?? []).map((f) => f.column)];
  const tables: string[] = [];
  let unit: string | undefined = def?.unit;
  if (call.rawSpec) {
    cols.push(call.rawSpec.column, ...(call.rawSpec.filters ?? []).map((f) => f.column), ...(call.rawSpec.preAggregate?.groupBy ?? []));
    tables.push(call.rawSpec.table);
    unit = undefined;
  }
  if (call.derived) {
    cols.push(...derivedColumnWords(call.derived.query));
    unit = undefined;
  }
  const extra = conventionsForColumns(cols, tables, unit === undefined ? {} : { unit });
  // A breakdown alone does not make a sales metric ex-GST or a count of
  // something else a sales figure: ex_gst comes from the measure only.
  const fromCols = def ? extra.filter((id) => id !== "ex_gst" && id !== "ex_gst_refunds") : extra;
  const all = new Set<ConventionId>([...own, ...fromCols]);
  return ORDER.filter((id) => all.has(id) && active(id));
}

/** The definition texts, for the "How this was calculated" section. */
export function conventionTexts(ids: ConventionId[]): string[] {
  return ids.map((id) => CONVENTIONS[id].definition);
}

/**
 * The ONE short line the answer text carries when a convention changes the
 * figures materially (decision 3) — brand mode only; null when nothing
 * material ran or the answer already says each one.
 */
export function conventionLine(ids: ConventionId[], answer: string): string | null {
  if (!getBrand()) return null;
  const clauses = ORDER.filter((id) => ids.includes(id))
    .map((id) => CONVENTIONS[id])
    .filter((c) => c.material && !c.saidAlready.test(answer))
    .map((c) => c.answerClause);
  if (!clauses.length) return null;
  const text = clauses.join("; ");
  return `Convention: ${text.charAt(0).toLowerCase()}${text.slice(1)}.`;
}
