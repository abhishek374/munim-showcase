# Entity graph and system-resolved joins (Ask v2, workstream B)

The entity graph is a declared, machine-readable map of every real table: its
grain and primary key, the entities its key columns identify (with their
aliases), the relationships between tables with cardinality, its date column
and the metrics that live on it. The **system** resolves join paths from it;
the LLM names endpoints or entity paths, never join keys.

It follows the pattern every mature semantic layer uses (Looker `relationship`,
Cube's join-path search, dbt MetricFlow entities and `customer__region` paths,
Genie and Cortex many-to-one joins): see
`.agents/specs/munim-ask-v2-plan.md` and the diagnosis it cites.

## Files

| File | What |
|---|---|
| `artifacts/api-server/src/features/ask/semantic-layer/entity-graph.ts` | The declarations (keys, curated and reviewed edges) and the contract below |
| `artifacts/data-service/semantic/entity_graph.json` | The JSON export the data service reads. Generated, committed: `pnpm --filter @workspace/api-server run gen:entity-graph`; `check:entity-graph` fails when it is stale |
| `artifacts/data-service/entity_graph.py` | Python reader: path resolution for the derived-query compiler |
| `artifacts/data-service/derived_query.py` | Compiles entity-path selects (`paths`) and the `pairs` primitive |
| `artifacts/data-service/scripts/discover_join_keys.py` | Automatic key discovery: proposes edges (names match, values overlap) into `.agents/drafts/entity-graph/proposed-edges.json` for review; never auto-trusted |
| `artifacts/data-service/value_dictionary.py` | Value dictionaries: distinct values with counts, spelling clusters, curated synonyms |

## The contract (TypeScript, `semantic-layer/entity-graph.ts`)

```ts
export type Cardinality = "many_to_one" | "one_to_one" | "one_to_many";

export interface EntityKey {
  column: string;                 // a column of this table
  entity: string;                 // what it identifies: order | order_line | customer | sku | product | store | day | ...
  role: "primary" | "foreign";
  as?: string;                    // role name when the table points at the entity in a special way ("first_order")
}

export interface EntityTable {
  table: string;                  // REAL table name (what a derived query / rawSpec names)
  semanticNames: string[];        // schema.ts TableDef keys whose realSource is this table
  layer: "raw" | "intermediate" | "aggregate" | "dimension" | null;
  grain: { entity: string; key: string[] };   // one row per <entity> (key = the columns that make a row unique)
  primaryKey: string[];           // [] when no entity key is unique (aggregates, event streams)
  keys: EntityKey[];              // every entity key column, primary and foreign
  dateColumn: string | null;      // the date axis (date / order_date / first_purchase_date ...)
  uniqueWhere?: Cond[];           // filter needed for the primary key to be unique (dim_sku: is_current = true)
  metrics: string[];              // "<semantic table>.<metric>" computed from this table
}

export interface EntityEdge {
  id: string;                     // "<from>.<name>"
  from: string; to: string;       // REAL tables
  name: string;                   // the path segment: "order", "customer", "first_order", "sku", "product", "lines", "orders"
  on: { left: string; right: string }[];      // left = column of `from`, right = column of `to`
  cardinality: Cardinality;       // from -> to. many_to_one = a lookup, safe; one_to_many = fan-out
  where?: Cond[];                 // condition on the `to` side the join always carries (is_current = true)
  source: "entity" | "curated" | "reviewed";  // generated from keys / hand-declared / accepted from discovery
}

export interface EntityGraph {
  version: 1;
  entities: Record<string, { table: string; key: string; aliases: string[] }>;  // home table of each entity; every column name that means it
  tables: Record<string, EntityTable>;
  edges: EntityEdge[];
}

export interface JoinStep { from: string; to: string; name: string; on: { left: string; right: string }[]; cardinality: Cardinality; where?: Cond[] }
export interface JoinPath {
  from: string; to: string;       // resolved REAL tables
  column?: string;                // when the target was a column
  steps: JoinStep[];              // empty when the column is already on `from`
  fanOut: boolean;                // true when any step is one_to_many: rows multiply
  note: string;                   // one line a model can read ("sales_line -> dim_sku on sku_id (N:1, is_current)")
}

getEntityGraph(): EntityGraph
resolveJoinPath(from: string, to: string): JoinPath | null
  // from: real or semantic table. to: a real/semantic table, "table.column",
  // a bare column, or an entity path "customer.first_order.product_title".
  // Picks the shortest all-many_to_one path; only when none exists does it
  // return a path through one_to_many, with fanOut: true. null = no path.
describeEntity(table: string): EntityDescription | null
  // { table, semanticNames, layer, grain, primaryKey, keys, dateColumn,
  //   columns: { name, type, meaning, key?: "primary"|"foreign" }[]   (ALL columns, keys never hidden)
  //   edges: EntityEdge[] (out), referencedBy: EntityEdge[] (in), metrics,
  //   topValues: Record<column, { value, count }[]>,                (top 10 per dimension column)
  //   stats?: { rows, distinctKeys: Record<key column, n>, profiledAt } }  (graph.db row counts — docs/features/knowledge-graph.md)
findValues(column: string, query: string, limit?: number): ValueMatch
  // column: "table.column" (real table) or a bare column name.
  // { column, distinct, matches: { value, count, score, via }[], cluster: string[] }
  // via: "exact" | "case" | "spelling" (cluster) | "synonym" (curated) | "fuzzy"

export const ENTITY_PATH_GRAMMAR: string   // the prompt text for paths and pairs (C includes it where it likes)
```

`getEntityGraph()` is static (one JSON for both modes). A table the loaded
brand does not have is simply never reached: the data service filters by
`v3.has_table`, and `resolveJoinPath` takes an optional `available(table)`.

## Derived-query grammar additions (data service)

**Entity-path selects.** A step that reads a REAL table may list
```json
"paths": ["order.is_first_order", "product.product_title",
          {"path": "customer.first_order.product_title", "as": "first_product"}]
```
- Each segment is an edge name from the current table (`order`, `customer`,
  `first_order`, `sku`, `product`, `store`, `lines`, `orders`) or an entity /
  table name reachable through many-to-one edges; the last segment is a column.
  A column not on the reached table is found along the shortest safe path.
- The compiler adds the joins (LEFT, with each edge's `where`), checks every
  many-to-one side is unique, and names the output column after the last
  segment (or `as`).
- A path that crosses a one-to-many edge (`customer.first_order.product_title`:
  an order has many lines) **expands** the step: one row per (base row,
  distinct path value). Allowed once per step, only from a table with a primary
  key; `meta.fanOut` says so ("a customer counts once per first-order product").
- Paths resolve before `compute`/`where`, so a path column can be filtered and
  grouped like a real column.

**Joins** (explicit `joins` stay available):
- a join with any `where` and no explicit `"type"` is an INNER join;
- a join's left key may be a column an earlier join of the same step brought
  in (chains, as SQL reads them);
- a key named the same on both sides behaves like SQL `USING` (one copy);
- a join to the step's own `from` (a self-join) needs BOTH sides unique on the
  keys (aggregate both to the key first) — otherwise use `pairs`.

**`orderBy`** entries are `"col"`, `"-col"`, or `{"column", "desc": true}` /
`{"column", "direction": "asc" | "desc"}`. Any other key or direction is
rejected, never ignored.

**`pairs`** — the safe self-join for basket pairs:
```json
{"name": "pairs", "from": "order_products", "pairs": {"group": "txn_id", "item": "product_title"},
 "groupBy": ["item_a", "item_b"], "measures": [{"name": "orders", "agg": "COUNT_DISTINCT", "column": "txn_id"}],
 "orderBy": [{"column": "orders", "desc": true}], "limit": 10}
```
- the input must be unique on (group, item) — checked before the query runs;
- emits each unordered pair once (`item_a < item_b`, never an item with itself);
- the step then has only `group`, `item_a`, `item_b`; measures are COUNT /
  COUNT_DISTINCT of `group` (a measure from the left side would be multiplied);
- a pre-run size check refuses more than `DERIVED_MAX_PAIRS` (default 5M) pairs.

## Value dictionaries and aliases

Generated at build / export, never hand-typed:
- **Distinct values with counts** for every string column with at most 1,000
  distinct values.
- **Spelling clusters**: values that normalise to the same key (case, trim,
  `_`/`-`/space, punctuation, plural, word order) or differ in ONE word by a
  typo (edit distance 1 for 5+ letters, 2 for 8+; letters only, so codes like
  GG100 / GG200 stay apart). Names (`*_title`, `*_name`) cluster by case and
  punctuation only. The canonical is the most frequent spelling.
- **Curated synonyms**: traffic sources (ig / instagram / insta, fb / facebook,
  meta, google variants), paid-social media variants (`paid social`,
  `paid_social`, `paidsocial`, `paid-social`), discount codes compared
  case-insensitively.

Stored as:
- brand mode: `semantic_overlay.json` `column_values` (values, most frequent
  first), `column_value_counts` (value → count) and `value_aliases`
  (`"<table>.<column>"` → `{"<canonical spelling>": [every stored member]}`),
  written by the d2c exporter (`munim_context/value_dictionary.py`) and
  refreshable from Munim (`python scripts/build_value_dictionary.py --brand <dir>`);
- legacy mode: `semantic-layer/value-dictionary.generated.ts`.

`value-aliases.ts aliasesFor()` reads both and treats a group symmetrically:
any member finds every other member.

## Rules

- A number that needs a join and has no edge is not guessed: `resolveJoinPath`
  returns null and the caller says so.
- A proposed edge (discovery) is never used until it is copied into
  `REVIEWED_EDGES` in `entity-graph.ts` by a person.
- `findJoinPath` (one hop, used by metric-tool / anomaly-gate / value
  discovery) now delegates to the graph and keeps its return shape.

## Checks

```bash
pnpm --filter @workspace/api-server run check:entity-graph          # JSON export current
python artifacts/data-service/scripts/build_value_dictionary.py --check   # legacy value dictionary current
python -m pytest artifacts/data-service/tests/test_entity_paths.py artifacts/data-service/tests/test_value_dictionary.py
pnpm --filter @workspace/api-server exec vitest run src/features/ask/semantic-layer/entity-graph.test.ts
python artifacts/data-service/scripts/discover_join_keys.py [--brand <dir>]    # proposals -> .agents/drafts/entity-graph/
python artifacts/data-service/scripts/join_bank_compiler_check.py --brand <dir> --truth <join-bank-truth.json>
```

**Join bank through the compiler (3 Oct 2026, PilotStore `munim-brands-ggfix`, no LLM).**
The truth (`join_bank_truth.py`) reads the canonical export up to 2 Oct 08:44 IST;
the brand folder's orders end on 1 Oct. On the same window both agree exactly:

| Q | Query | Result |
|---|---|---|
| J3 repeat rate by first-order product | `customer_facts` + path `customer.first_order.product_title`, then group | 70 / 70 products exact on the same window (58 / 70 against the full truth: the 2-Oct orders add 1–13 customers to 11 products, 1 repeater to Spider Man) |
| J8 product pairs | `sales_line` + path `sku.product_title`, group by (txn, product), then `pairs` | top 10 exact on the same window; Super Hero + Anime = 175 vs 177 (the 2 extra orders were placed on 2 Oct) |
| J9 Socks + DIY kit vs Socks only | path `sku.category`, per-order flags, join `order_facts` net | 162 orders ₹810.58 vs 281 orders ₹455.69, uplift ₹354.89 — exact |

