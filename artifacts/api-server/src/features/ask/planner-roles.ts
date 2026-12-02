/**
 * Ask v2 (workstream C, ASK_ROLES) — the planner's shorter prompt.
 *
 * The planner stays the planner: it plans calls with REGISTERED metrics (and
 * the rawSpec grammar for a formula over one table). Custom formulas and
 * fact-to-fact joins are the metric composer's job (composer.ts), so the
 * planner no longer carries the derived-query grammar, and it no longer
 * carries the whole semantic layer either:
 *   - the static index lists only the tables with at least one metric the
 *     brand can compute (plus the dimension tables they join to), only the
 *     computable metrics, and EVERY column with its keys marked — grain and
 *     primary key in each header, nothing hidden (ask-workflow-diagnosis.md §2);
 *   - the retail-era RELATED-TABLE paragraph and the attached-table rules (when
 *     nothing is attached) are dropped;
 *   - the per-question tail carries the router's reading and fit, and the
 *     knowledge graph's retrieval for THIS question (nearest metrics, columns,
 *     values, join paths, and the nearest NOT COMPUTABLE metrics with what
 *     would unblock them) — queried, not loaded.
 * The legacy builder (planner.ts buildPlannerPrompt) is untouched: this one
 * starts from its static output and replaces sections, each replacement
 * asserted, so the shared rules stay one text.
 */
import { SEMANTIC_LAYER, isComputable, rawTableName, type MetricSpec, type TableDef } from "./semantic-layer/schema.js";
import { columnValuesFor, renderColumnValues } from "./column-values.js";
import { buildPlannerPrompt, notComputableTag, semanticIndex, DERIVED_RULE, type Destination } from "./planner.js";
import { describeEntity, getEntityGraph } from "./entity-graph-adapter.js";
import { readingBlock, retrievalHints, type RolesReading } from "./router-roles.js";
import { retrievalBlock, retrievalModeFor, retrieveForQuestion, searchKnowledge } from "./knowledge-graph.js";
import { shortUnblocker } from "./planner.js";

function realOf(t: TableDef): string | null {
  return t.realSource ? rawTableName(t.realSource) : null;
}

function covered(t: TableDef): Set<string> {
  const out = new Set<string>(t.dimensions);
  const walk = (s: MetricSpec): void => {
    if (s.kind === "simple") {
      out.add(s.column);
      for (const c of s.preAggregate?.groupBy ?? []) out.add(c);
      for (const f of s.filters ?? []) out.add(f.column);
    } else if (s.kind === "ratio") {
      walk(s.numerator);
      walk(s.denominator);
    }
  };
  for (const m of t.metrics) walk(m.spec);
  return out;
}

/** Tables a computable table joins to (the dimension side of an N:1 edge) — kept so a breakdown by their columns reads. */
function joinTargets(keep: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const e of getEntityGraph().edges) {
    if (e.cardinality === "one_to_many") continue;
    for (const t of Object.values(SEMANTIC_LAYER.tables)) if (realOf(t) === e.from && keep.has(t.name)) out.add(e.to);
  }
  return out;
}

/**
 * The brand's computable metric index: tables with a metric the brand can
 * compute, each with its grain and key in the header, its computable metrics,
 * and every column (keys marked). NOT COMPUTABLE metrics are not listed — the
 * per-question retrieval names the nearest ones with their unblockers.
 */
export function rolesSemanticIndex(): string {
  const shownAs = new Map<string, string>();
  const tables = Object.values(SEMANTIC_LAYER.tables).filter((t) => !t.hidden);
  const keep = new Set(tables.filter((t) => t.metrics.some(isComputable)).map((t) => t.name));
  const targets = joinTargets(keep);
  const lines: string[] = [];
  for (const t of tables) {
    const real = realOf(t);
    const isTarget = !!real && targets.has(real) && t.layer === "dimension";
    if (!keep.has(t.name) && !isTarget) continue;
    const enumOf = (name: string): string => {
      const cv = columnValuesFor(t, name);
      if (!cv) return "";
      const key = `${cv.source}:${JSON.stringify(cv.values)}`;
      const seen = shownAs.get(key);
      if (seen) return renderColumnValues(cv, seen);
      shownAs.set(key, `${t.name}.${name}`);
      return renderColumnValues(cv);
    };
    const ent = real ? describeEntity(real) : null;
    const pk = ent?.primaryKey.length ? ent.primaryKey.join(" + ") : null;
    const keyCols = new Set((ent?.columns ?? []).filter((c) => c.key).map((c) => c.name));
    const header = `  ${t.name} [${t.layer}${real ? `; real table ${real}` : ""}] grain: ${t.grain.replace(/\s+/g, " ").slice(0, 140)}${pk ? `; key ${pk}` : ""}; ${t.dateColumn ? `date column ${t.dateColumn}` : "no time axis"}`;
    const dims = t.dimensions.length ? `    dimensions: ${t.dimensions.map((d) => `${d}${enumOf(d)}`).join(", ")}` : "    no dimensions";
    const ctx =
      (t.alwaysFilter ? `\n    ALWAYS FILTER: ${t.alwaysFilter}` : "") +
      (t.gotchas?.length ? `\n    GOTCHAS: ${t.gotchas.join(" · ")}` : "");
    const metrics = t.metrics
      .filter(isComputable)
      .map((m) => `${t.name}.${m.name} — ${m.displayName}${m.extraDimensions?.length ? ` (dimension=[${m.extraDimensions.map((d) => `'${d}'`).join(", ")}] only on this metric)` : ""}`);
    const cov = covered(t);
    const cols = t.columns.map((c) => `${c.name}${keyCols.has(c.name) ? "*" : ""}${!cov.has(c.name) ? enumOf(c.name) : ""}`);
    lines.push(
      `${header}\n${dims}\n    USE WHEN: ${t.useWhen}${ctx}${metrics.length ? `\n    ${metrics.join("\n    ")}` : ""}${real ? `\n    columns of ${real} (* = a key; rawSpec "table" is ${real}): ${cols.join(", ")}` : ""}`,
    );
  }
  return lines.join("\n");
}

/** The rules the planner gains with ASK_ROLES (conventions, the composer pointer). Static. */
export const ROLES_PLANNER_RULES = `- ROLES: you plan with REGISTERED metrics (and a rawSpec over one table's real columns). A custom formula, an order sequence, products bought together or a join between two facts is the METRIC COMPOSER's job: when no registered metric (with a breakdown, filter or window) answers the question as the READING states it, return "needsComposer": "<what is missing, one line>" with the calls you CAN make (or none) — never substitute a registered metric whose definition answers a different question (a category for a product, orders with X vs without X for X+Y vs X only).
- JOINS: a filter or breakdown on a column of a related table (a product's category, an order's is_first_order) is written as if it were the base table's; the executor resolves the one-hop join from the entity graph. Keys are marked * in the index.
- WINDOWS: use the READING's window. No window named → no dateRange for a customer, lifecycle, cohort, basket or ranking question (all history), the registry's own default otherwise. Never copy a lastNDays from a worked example.
- DRIVERS: a "change" driver is topKByChange (direction from the question, "absolute" when unsaid) PLUS the two periods' totals; a "level" driver is the plain breakdown plus the window total (for the share).
- RATES carry their base: a rate by a dimension also gets the count of its base by the same dimension when the metric does not return it.`;

/** One-line nearest NOT COMPUTABLE metrics, with what would unblock them — retrieved, not listed in full. */
export function nearestNotComputable(question: string, limit = 4): string {
  const hits = searchKnowledge(question, { kinds: ["metric"], computableOnly: false, limit: 20 }).filter((h) => !h.node.computable).slice(0, limit);
  if (!hits.length) return "";
  const lines = hits.map(({ node }) => {
    const t = SEMANTIC_LAYER.tables[node.table];
    const m = t?.metrics.find((x) => x.name === node.data?.["metric"]);
    const why = m && m.spec.kind === "not_computable" ? shortUnblocker(m.spec.unblockedBy) : "";
    return `  - ${node.label} — ${String(node.data?.["displayName"] ?? "")}${m ? notComputableTag(m) : " [NOT COMPUTABLE]"}${why && !(m && notComputableTag(m).includes(why)) ? ` (${why})` : ""}`;
  });
  return `Nearest NOT COMPUTABLE metrics for this brand (say so plainly, with what would unblock it, if the question needs one):\n${lines.join("\n")}`;
}

/** The per-question block the planner reads after the static prompt: the reading, then the retrieval. */
export function rolesPlannerBlock(question: string, reading: RolesReading | undefined): string {
  const parts = [reading ? readingBlock(reading) : "", retrievalBlock(retrieveForQuestion(question, retrievalHints(reading))), nearestNotComputable(question)].filter(Boolean);
  return parts.join("\n\n");
}

/** Ask determinism: what rolesPlannerBlock's retrieval was — the metric candidates in order and the retrieval mode (vector or keyword-only). */
export function rolesPlannerRecord(question: string, reading: RolesReading | undefined): { candidates: string[]; embedding: string } {
  const hints = retrievalHints(reading);
  return { candidates: retrieveForQuestion(question, hints).metrics.map((m) => `${m.table}.${m.metric}`), embedding: retrievalModeFor(question, hints) };
}

const RELATED_HEAD = "- RELATED-TABLE COLUMNS:";
const ATTACHED_HEAD = "- ATTACHED TABLES (only when that block appears above";
const ATTACHED_JOIN_HEAD = "- JOIN TO AN ATTACHED TABLE";
const CONTRACT_HEAD = '\nALSO RETURN "contract"';

function dropLine(text: string, head: string): string {
  const at = text.indexOf(`\n${head}`);
  if (at < 0) throw new Error(`planner-roles: section not found: ${head}`);
  const end = text.indexOf("\n", at + 1);
  return text.slice(0, at) + (end < 0 ? "" : text.slice(end));
}

/**
 * The planner's prompt with ASK_ROLES on: the legacy static prompt with the
 * semantic index swapped for the computable index, the derived grammar and
 * the retail RELATED-TABLE paragraph removed (and the attached-table rules
 * when nothing is attached), the roles rules added before the contract ask,
 * then the dynamic tail — the reading and the retrieval, memory, retry.
 */
export function buildRolesPlannerPrompt(
  destination: Destination,
  storeList: string,
  rolesBlock: string,
  memoryContext?: string,
  retryContext?: string,
  uploadBlock?: string,
): string {
  const p = rolesStaticPart(destination, storeList, uploadBlock);
  // The dynamic tail, after everything static (prefix caching).
  return `${p}\n${rolesBlock}\n${memoryContext ? `\n${memoryContext}\n\nA terse follow-up ("what about X", "and last week?") inherits this scope.\n` : ""}${
    retryContext ? `\nPREVIOUS ATTEMPT AT THIS QUESTION FAILED — fix this before re-emitting metricCalls, do not repeat the same mistake:\n${retryContext}\n` : ""
  }`;
}

/** Everything static in the roles planner prompt — identical for every question (with the same uploads). */
function rolesStaticPart(destination: Destination, storeList: string, uploadBlock?: string): string {
  let p = buildPlannerPrompt(destination, storeList, undefined, undefined, uploadBlock);
  const idx = semanticIndex();
  if (!p.includes(idx)) throw new Error("planner-roles: semantic index not found");
  p = p.replace(idx, rolesSemanticIndex());
  if (p.includes(`\n${DERIVED_RULE}`)) p = p.replace(`\n${DERIVED_RULE}`, "");
  p = dropLine(p, RELATED_HEAD);
  if (!uploadBlock) {
    p = dropLine(p, ATTACHED_HEAD);
    p = dropLine(p, ATTACHED_JOIN_HEAD);
  }
  // The JSON shape gains needsComposer.
  p = p.replace('  "matchReason": "<one sentence>"\n}', '  "matchReason": "<one sentence>",\n  "needsComposer": "<only when no registered metric answers it as the READING states — what is missing; omit otherwise>"\n}');
  const at = p.indexOf(CONTRACT_HEAD);
  if (at < 0) throw new Error("planner-roles: contract ask not found");
  return `${p.slice(0, at)}\n${ROLES_PLANNER_RULES}\n${p.slice(at)}`;
}

/** The static part of the roles planner prompt (no per-question block) — for size measurement. */
export function rolesPlannerStatic(destination: Destination, storeList: string): string {
  return rolesStaticPart(destination, storeList);
}
