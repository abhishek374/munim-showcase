/**
 * Entity populations — the dimensions whose FULL roster the executor can
 * complete a grouped result against (`includeZeros` on a metric call).
 *
 * Why this exists. A grouped metric result can only ever contain dimension
 * values that HAVE rows after the filters and the date window. That is the
 * right answer for "top 5 SKUs by sales" and exactly the wrong one for "which
 * SKUs sold nothing" — a SKU with zero sales has no row, so the entities the
 * question is about are precisely the ones absent from the result, and nothing
 * in the payload said the result was a subset. Live, 9-Sep: "which active SKUs
 * sold nothing at all in the last 30 days?" gathered 113 rows of a 120-SKU
 * catalogue, and the answer — every individual number in it real — named three
 * SKUs from an unrelated metric that happened to have three rows, presented as
 * the complete list. The true answer was seven.
 *
 * `includeZeros: true` on a call with ONE dimension left-joins the grouped
 * result onto that dimension's canonical roster: every real entity comes back,
 * misses filled with 0 (SUM/COUNT/COUNT_DISTINCT — the arithmetic truth) or
 * null (AVG/MEDIAN/MAX — where 0 would state a number nobody measured), each
 * row flagged `_noRows`. The data service also echoes `meta.population`, which
 * the gathered-data block prints as an explicit "N of M" line, so an answer can
 * no longer read a subset as the whole without contradicting its own evidence.
 *
 * This list is the PLANNER-facing half; the executable half is
 * `_DIMENSION_POPULATIONS` in data-service main.py — keep the two in step when
 * adding an entry, exactly as with virtual-dimensions.ts. The executor is the
 * final authority: an unsupported dimension is a clean 400 naming the ones
 * that ARE supported, never a scan of whatever table looked close.
 *
 * Deliberately short. An entry is a claim that one table IS the authoritative
 * roster of that entity. Not listed, on purpose: customer_id (dim_customer is
 * authoritative, but an anti-join over 45K customers is a count, not a list),
 * date (a calendar gap is a continuous spine, not an entity roster), and every
 * virtual dimension (month/channel/customer_type are materialised from the
 * fact's own rows, so there is no external roster to complete against).
 */

export interface EntityPopulation {
  /** Dimension column the roster completes. */
  dimension: string;
  /** Human description of what the full population IS — quoted into the prompt. */
  meaning: string;
}

export const ENTITY_POPULATIONS: EntityPopulation[] = [
  { dimension: "sku_id", meaning: "every SKU in the current catalogue (dim_sku, is_current=true — 120 SKUs)" },
  { dimension: "sku_name", meaning: "every SKU name in the current catalogue (dim_sku, is_current=true)" },
  { dimension: "category", meaning: "every product category in the current catalogue (dim_sku, is_current=true)" },
  { dimension: "store_id", meaning: "every current store, including the 'web' channel (dim_store, is_current=true)" },
  { dimension: "store_name", meaning: "every current store by display name (dim_store, is_current=true)" },
  { dimension: "vendor_id", meaning: "every vendor on record (dim_vendor)" },
];

const BY_NAME = new Map(ENTITY_POPULATIONS.map((p) => [p.dimension, p]));

/** Whether `dimension` has a declared full population. */
export function hasEntityPopulation(dimension: string): boolean {
  return BY_NAME.has(dimension);
}

/** The supported dimension names, for error messages and the prompt. */
export function entityPopulationNames(): string[] {
  return ENTITY_POPULATIONS.map((p) => p.dimension);
}

/** The planner-prompt block naming every completable population. */
export function entityPopulationsBlock(): string {
  const lines = ENTITY_POPULATIONS.map((p) => `- "${p.dimension}": ${p.meaning}`);
  return [
    'ENTITIES WITH NO ROWS ("which X had none / never / zero / not a single one").',
    "A normal dimensioned call returns ONLY the entities that HAVE rows, so the ones",
    "the question is asking about are exactly the ones missing from it — you cannot",
    "answer a none/never/zero question from an ordinary breakdown, and you must never",
    "substitute a different metric that happens to have few rows. Add",
    '"includeZeros": true to a call with exactly ONE dimension and the executor',
    "returns EVERY real value of that entity, left-joined against the result: misses",
    "come back as 0 (SUM/COUNT metrics) or null (AVG/MEDIAN/MAX), each row flagged",
    '"_noRows": true, and the gathered block states how many of the full population',
    "had no row. Completable dimensions (nothing else — anything else is a 400):",
    ...lines,
    'Optional "populationFilters": [{"column","op","value"}] narrows the ROSTER',
    "itself using the dimension table's own columns (e.g. one category's SKUs);",
    "the call's ordinary \"filters\" scope the MEASUREMENT and never the roster.",
    'Only for a single-column dictionary metric or rawSpec — not a ratio, and not',
    "with baselineWindow.",
    "Worked example — which SKUs sold nothing at all in the last 30 days:",
    '  {"table": "sales_sku_day", "metric": "sku_units", "dimension": ["sku_id"],',
    '   "includeZeros": true, "dateRange": {"lastNDays": 30}}',
    'Then read the rows flagged "_noRows" — that IS the answer, and the row count is',
    "the size of the catalogue, so the answer can state it as \"N of M\" honestly.",
  ].join("\n");
}
