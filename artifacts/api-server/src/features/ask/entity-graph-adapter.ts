/**
 * Ask v2 (workstream C) — the one place workstream C reads workstream B's
 * entity graph (semantic-layer/entity-graph.ts, docs/features/entity-graph.md).
 *
 * The resolver, the metric composer, the knowledge-graph retrieval and the
 * spec editor import the graph from here, so the two workstreams meet in one
 * file. Until feat/entity-graph was merged this file served the same contract
 * from a small fallback; now it re-exports B's module. Join resolution and
 * value lookup are CODE: the LLM names endpoints, never keys.
 */
import { isComputable, type TableDef } from "./semantic-layer/schema.js";
import { findValues as findValuesSync } from "./semantic-layer/entity-graph.js";

export {
  getEntityGraph,
  resolveJoinPath,
  describeEntity,
  realTable,
  ENTITY_PATH_GRAMMAR,
  type Cardinality,
  type Cond,
  type EntityKey,
  type EntityEdge,
  type EntityGraph,
  type JoinStep,
  type JoinPath,
  type EntityColumn,
  type EntityDescription,
  type ValueMatch,
} from "./semantic-layer/entity-graph.js";

/** The stored values of "table.column" near a word (exact, case, spelling cluster, synonym, fuzzy) — from the generated dictionaries. */
export async function findValues(column: string, query: string, limit = 10): Promise<ReturnType<typeof findValuesSync>> {
  return findValuesSync(column, query, limit);
}

/** Whether a semantic table has at least one metric the loaded brand can compute. */
export function hasComputableMetric(t: TableDef): boolean {
  return t.metrics.some(isComputable);
}
