/**
 * Ask Munim — the ONE place that answers "what values may this column hold?".
 *
 * The problem it exists for: a filter on a string column with a
 * plausible-but-wrong value — category = "Home Décor" against a real value of
 * "Home Decor", reason = "promotion" against "promotional" — returns
 * `status: ok, value: null` from the data service, indistinguishable from an
 * honest "nothing in this window". Three DIFFERENT lists close that hole, and
 * before this file each was consulted (or not) in its own place:
 *
 *  1. DECLARED  — `ColumnDef.enumValues` on a column typed `enum`. A
 *     hand-written contract: what the data is ALLOWED to contain.
 *  2. DECLARED  — a VIRTUAL dimension's `values` (virtual-dimensions.ts).
 *     Also hand-written, and the column isn't a column at all — `channel` is
 *     materialised by the executor from grain_level='channel' rows, so no
 *     scan of `t.columns` can ever see it.
 *  3. OBSERVED  — auto-discovered from the real data at build time into
 *     column-values.generated.ts, for ANY plain `string` column whose real
 *     distinct count is small. What the data CONTAINED, as of a date.
 *
 * Both consumers — the planner prompt (planner.ts semanticIndex) and the
 * pre-flight filter check (metric-tool.ts checkFilterValues) — go through
 * `columnValuesFor` / `filterValuesFor` here, so there is exactly one
 * precedence order and one matching policy rather than three parallel checks
 * that can disagree about the same column.
 *
 * BUILD TIME, NOT RUNTIME (9-Sep). Three mechanisms for (3) were built and
 * A/B'd on the same questions: this generated file, a runtime probe of each
 * column's distinct values, and a hybrid that probed only when the running
 * data service's manifest moved past the file's. The probe and hybrid cost
 * 74-98 SECONDS of cold-start latency and produced answers identical to this
 * file's, so neither shipped and there is no mode switch — static is the only
 * behaviour, and nothing here touches the network. A refresh is
 * `pnpm gen:column-values`; `pnpm check` fails while the file disagrees with
 * data/v3.
 *
 * Determinism (metric-tool.ts's architecture note) is unchanged: nothing here
 * lets the LLM trigger a lookup. The prompt is built from an already-loaded
 * constant and the validation runs in code after the plan, so the planner
 * stays a single temperature-0 call with a fixed system prompt.
 */
import { SEMANTIC_LAYER, rawTableName, type TableDef } from "./semantic-layer/schema.js";
import { COLUMN_VALUES, columnValuesAsOf } from "./semantic-layer/column-values-source.js";
import { VIRTUAL_DIMENSIONS } from "./semantic-layer/virtual-dimensions.js";
import { knownDimensionColumns } from "./dimension-resolver.js";

/** The demo's generated values' date (scripts/check-column-values.ts); per brand: columnValuesAsOf(). */
export { COLUMN_VALUES_AS_OF } from "./semantic-layer/column-values.generated.js";

export interface ColumnValues {
  values: string[];
  /**
   * "declared" — a hand-written contract (enumValues, or a virtual
   * dimension's `values`): what the data is ALLOWED to hold.
   * "observed"  — auto-discovered from data/v3: what it DID hold on `asOf`.
   * The two are matched under different policies — see matchColumnValue.
   */
  source: "declared" | "observed";
  /** ISO date the values were read from the data; "" for declared (a contract has no date). */
  asOf: string;
}

/**
 * The id families dimension-resolver.ts already resolves against live
 * endpoints (store_id, sku_id, …) and the STORES prompt block already lists.
 * Listing them again here would double the tokens for no new information —
 * and worse, would validate an id against a build-time snapshot when a live
 * lookup is available a few lines earlier in executeOne.
 */
const RESOLVED_ELSEWHERE = new Set(knownDimensionColumns());

/**
 * The values of `column` as a REAL column of semantic table `t` — declared
 * enum first (a contract outranks a snapshot of the data), then the
 * auto-discovered list for a plain `string` column. null = nothing is known
 * (a number, a date, a high-cardinality column, an id resolved elsewhere).
 *
 * This is the PROMPT-facing lookup: it deliberately does NOT see virtual
 * dimensions, which planner.ts already renders in their own block and would
 * otherwise print twice.
 */
export function columnValuesFor(t: TableDef, column: string): ColumnValues | null {
  const c = t.columns.find((x) => x.name === column);
  if (!c) return null;
  if (c.type === "enum" && c.enumValues?.length) return { values: c.enumValues, source: "declared", asOf: "" };
  if (c.type !== "string" || !t.realSource || RESOLVED_ELSEWHERE.has(c.name)) return null;
  const real = rawTableName(t.realSource);
  const observed = real ? COLUMN_VALUES[`${real}.${column}`] : undefined;
  return observed?.length ? { values: observed, source: "observed", asOf: columnValuesAsOf() } : null;
}

/**
 * The VALIDATION-facing lookup: everything columnValuesFor knows, plus
 * virtual dimensions with an exhaustive declared value list. `channel` is not
 * a column of v4_trading_day at all, so `channel eq "online"` — against the
 * real value "web" — matched zero rows and returned a confident `value: null`
 * (found 9-Sep). The planner IS told the legal values, which is exactly why a
 * value outside them is a plan mistake worth naming. Entries without `values`
 * ("month" is open-ended) are left to the executor.
 */
export function filterValuesFor(t: TableDef, column: string): ColumnValues | null {
  const real = columnValuesFor(t, column);
  if (real) return real;
  const vd = VIRTUAL_DIMENSIONS.find(
    (d) => d.name === column && d.values?.length && (d.table === null || d.table === t.name),
  );
  return vd ? { values: vd.values!, source: "declared", asOf: "" } : null;
}

// ── Matching ─────────────────────────────────────────────────────────────────

/** "Home Décor" → "home decor"; "Seasonal_Markdown" → "seasonal markdown". */
function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "") // strip combining marks: "Décor" → "Decor"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Match a planner-guessed value against a column's known list.
 *
 * CORRECTION POLICY — deliberately a function of `source`, not one global
 * rule (the open question the 9-Sep research left; decided here):
 *
 *  - DECLARED (enumValues, virtual-dimension values): exact, then
 *    accent/case/punctuation-insensitive equality. NO substring matching.
 *    A declared list is a CONTRACT, it is short, and the planner is shown it
 *    verbatim in the prompt — so a guess that isn't one of those values is a
 *    genuine plan mistake and the loud rejection (with the real list, as a
 *    retryable `plan` error) is the CHEAPER outcome than a silent
 *    reinterpretation. The concrete hazard is not hypothetical: this
 *    prototype's own bench "corrected" price_band "<300" to "300-699" under a
 *    substring rule — a different number, silently. Numbers, bands, codes and
 *    short tokens are exactly what people hand-type as enums.
 *
 *  - OBSERVED (auto-discovered): exact, then normalized equality, then an
 *    UNAMBIGUOUS substring — dimension-resolver.ts matchRecord's rule
 *    ("Decor" → "Home Decor", "candles" → "Candles & Fragrance"), never
 *    guessing when more than one candidate matches. This is the deliberate
 *    half of the decision: an observed list and dimension-resolver's record
 *    list are the SAME kind of thing — real values read out of the real data,
 *    which the planner must reach from prose that will rarely quote them
 *    exactly. Being stricter here than dimension-resolver is for FKs would be
 *    an inconsistency with no argument behind it, and the failure mode it
 *    buys (a wasted replan on "Decor") is worse than the one it prevents.
 *    The numeric guard below keeps the price_band hazard out of this branch
 *    too, so the looser policy only ever applies to word-shaped values.
 *
 * Returns null for "no confident match" — the caller rejects loudly with the
 * real list rather than sending a filter that will match zero rows.
 */
export function matchColumnValue(known: ColumnValues, guess: string): { value: string; corrected: boolean } | null {
  const { values, source } = known;
  if (values.includes(guess)) return { value: guess, corrected: false };
  const g = norm(guess);
  if (!g) return null;
  // NOTHING fuzzy for a guess with no letters at all. norm() throws away
  // punctuation, which is noise inside a word and MEANING inside a number or
  // a code: price_band "<300" and "300" both normalize to "300", so without
  // this guard a planner asking for the "300" band would silently be handed
  // the "<300" one — a different set of SKUs, no error. A letterless guess is
  // a number, a band or a code; it matches exactly or it is rejected with the
  // real list. (Values that merely CONTAIN digits, like the subcategory
  // "a5-notebook", still normalize freely — the guess has letters, and the
  // digits survive normalization on both sides.)
  if (!/[a-z]/.test(g)) return null;
  const byNorm = values.filter((v) => norm(v) === g);
  if (byNorm.length === 1) return { value: byNorm[0]!, corrected: true };
  if (byNorm.length > 1) return null; // two real values that differ only in punctuation — never guess
  if (source === "declared") return null;
  // Substring is looser still, so it needs a real WORD to work from — a
  // two-letter fragment is inside far too much to be evidence of intent.
  if (!/[a-z]{3,}/.test(g)) return null;
  const sub = values.filter((v) => {
    const n = norm(v);
    return n.includes(g) || g.includes(n);
  });
  return sub.length === 1 ? { value: sub[0]!, corrected: true } : null;
}

// ── Drift ────────────────────────────────────────────────────────────────────

export interface EnumDrift {
  table: string;
  column: string;
  /** In the data, absent from schema.ts — a filter on it is rejected as invalid today. */
  missing: string[];
  /** Declared in schema.ts, never observed — harmless, but the list isn't describing this data. */
  extra: string[];
}

/**
 * Hand-typed `enumValues` that disagree with what the data actually contains
 * — the staleness a declared list can have and an auto-discovered one cannot.
 * Reported (as a warning, not a failure) by scripts/check-column-values.ts:
 * these are pre-existing schema bugs to fix deliberately, not a reason to
 * block every build until someone does.
 */
export function declaredEnumDrift(): EnumDrift[] {
  const out: EnumDrift[] = [];
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.hidden || !t.realSource) continue;
    const real = rawTableName(t.realSource);
    if (!real) continue;
    for (const c of t.columns) {
      if (c.type !== "enum" || !c.enumValues?.length) continue;
      const observed = COLUMN_VALUES[`${real}.${c.name}`];
      if (!observed) continue;
      const missing = observed.filter((v) => !c.enumValues!.includes(v));
      const extra = c.enumValues.filter((v) => !observed.includes(v));
      if (missing.length || extra.length) out.push({ table: t.name, column: c.name, missing, extra });
    }
  }
  return out;
}

// ── Prompt rendering ─────────────────────────────────────────────────────────

/** Keep a long list (40 subcategories, sentence-long stock_movement reasons) from eating the prompt. */
const RENDER_MAX_CHARS = 400;

/**
 * The inline suffix planner.ts appends after a column name. A declared list
 * keeps the "one of:" wording — it is a closed set. An observed list carries
 * its date, so the model can qualify an answer if it matters, and one too
 * long to show whole is truncated with a count (validation still uses the
 * full list, so a truncated tail is a wasted replan, never a wrong number).
 *
 * `alreadyShownAs` renders a back-reference instead of the list — see
 * planner.ts's dedup: the same 8 categories appear on 5 different semantic
 * tables and printing them 5 times doubled this block's token cost for zero
 * new information.
 */
export function renderColumnValues(cv: ColumnValues, alreadyShownAs?: string): string {
  if (alreadyShownAs) return ` (same values as ${alreadyShownAs} above)`;
  if (cv.source === "declared") return ` (one of: ${cv.values.join(", ")})`;
  const full = cv.values.join(", ");
  if (full.length <= RENDER_MAX_CHARS) return ` (values as of ${cv.asOf}: ${full})`;
  const shown: string[] = [];
  let used = 0;
  for (const v of cv.values) {
    if (used + v.length + 2 > RENDER_MAX_CHARS) break;
    shown.push(v);
    used += v.length + 2;
  }
  return ` (${cv.values.length} values as of ${cv.asOf}, e.g. ${shown.join(", ")}, …)`;
}
