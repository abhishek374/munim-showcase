# Knowledge graph: retrieval for Ask (Ask v2 step 4)

The planner, the router and the metric composer no longer read the whole
semantic layer; they query a graph of it per question. This page covers the
graph's nodes, its persisted form (`graph.db`), hybrid search, business-function
tags, and the retrieval eval that chose the defaults.

Plan: `d2c-analytics-agent/.agents/specs/munim-ask-v2-plan.md` §2 (the retrieval layer).

## Files

| File | What |
|---|---|
| `artifacts/api-server/src/features/ask/knowledge-graph.ts` | Builds the graph from the live semantic layer and searches it (`searchKnowledge`, `metricCandidates`, `retrieveForQuestion`, `retrievalBlock`, `prepareRetrieval`) |
| `artifacts/api-server/src/features/ask/business-functions.ts` | The seven business functions and the tags of every table, metric, column and gotcha |
| `artifacts/api-server/src/features/ask/embeddings.ts` | Gemini embeddings over REST (`gemini-embedding-001`, 768 dims) and the per-question cache |
| `artifacts/api-server/src/features/ask/graph-db.ts` | `graph.db`: the SQLite schema, the writer, the run-time reader, the row counts |
| `artifacts/api-server/src/features/ask/graph-db-build.ts` | The build itself (incremental embedding, write), shared by the script and the server |
| `artifacts/api-server/src/features/ask/graph-db-runtime.ts` | The server's background build on brand load and after `POST /api/brand/refresh` |
| `artifacts/api-server/scripts/gen-knowledge-graph.ts` | `gen:knowledge-graph` / `check:knowledge-graph` |
| `artifacts/data-service/scripts/profile_key_counts.py` | Row counts and distinct key counts per table (run by the generator) |
| `artifacts/data-service/knowledge_graph.py` | The Python reader: FTS5 search, nodes, neighbours, row counts |
| `artifacts/api-server/scripts/retrieval-eval.ts` | `eval:retrieval`, the retrieval eval |
| `eval/ask-munim/retrieval/` | Question bank with gold labels (`build_questions.py` → `questions.jsonl`), the router predictions, the results |

## Nodes and edges

| Node | From | Edge |
|---|---|---|
| table | each real table: name, grain, `useWhen`, description | — |
| column, value | `TableDef.columns`, the column values | table —has_column→ column —holds→ value |
| metric | every metric: name, display name, formula, gotchas; `computable` for the loaded brand | table —has_metric→ metric —reads→ column |
| join | the entity graph's edges with keys and cardinality | table —joins→ join —joins→ table |
| gotcha | a table's `alwaysFilter` and `gotchas`; the brand overlay's gotchas | table —warns→ gotcha |
| sample_question | a table's `sampleQuestions`; the overlay's `sample_questions` | sample_question —asks→ metric (its best full-text match) |
| alias | value aliases and spelling clusters (overlay or the legacy generated groups; a category column's groups are its category mapping), the base traffic-source groups | column —aliases→ alias |
| context | the business context, one node per bullet, after `qualitativeContext` strips every figure | — |
| convention | the answer conventions (as-of, default window, elapsed days, rate base, no invented thresholds, driver senses, cost of a code, net vs tax) | — |
| unblocker | each NOT COMPUTABLE metric: reason and what would unblock it | metric —unblocked_by→ unblocker |

Every node carries business functions: `sales`, `customers` (and retention),
`product` (and catalogue), `marketing` (and acquisition), `inventory`,
`web_funnel`, `finance` (and discounts). Tables are declared in
`TABLE_FUNCTIONS` (a test fails when an entity-graph table is missing); a
metric, column or gotcha adds what its own name says (a discount metric on a
sales table is also finance). Conventions are neutral.

## graph.db

One per brand (`<brand folder>/graph.db`, next to `semantic_overlay.json`) and
one for legacy (`artifacts/data-service/semantic/graph.db`, next to
`entity_graph.json`; git-ignored because it carries the vectors).

```bash
pnpm --filter @workspace/api-server run gen:knowledge-graph -- --env <Munim .env>                    # legacy
pnpm --filter @workspace/api-server run gen:knowledge-graph -- --brand <dir> --env <Munim .env>      # a brand
pnpm --filter @workspace/api-server run check:knowledge-graph [-- --brand <dir>]                     # exit 1 when stale
```

Tables: `meta`, `nodes`, `edges`, `nodes_fts` (FTS5, porter), `embeddings`
(float32, unit length), `table_stats`. The rebuild is incremental, the
code-review-graph way: nothing is rewritten while `semantic_version` (every
node's text and every edge) and `data_version` (overlay, business context,
data file names and sizes) match; a rebuild re-embeds only nodes whose text
hash changed; row counts are kept while the data is unchanged. A full
PilotStore build embeds 1,648 nodes for about $0.01; legacy 1,309 nodes for
about $0.008.

At run time the in-memory graph is still built from the live semantic layer
(the source of truth). `graph.db` supplies the vectors of nodes whose text is
unchanged and the row counts. No file, no key, or an embedding call over
`ASK_RETRIEVAL_EMBED_TIMEOUT_MS` (1,500 ms) means full-text search, never an
error. Tests never read the file (`VITEST`).

**Built by the server too (4-Oct-2026).** In brand mode the API server checks
the brand's `graph.db` once boot settles and after every `POST /api/brand/refresh`
(`graph-db-runtime.ts`). When the file is missing, the semantic version changed,
or a node has no vector for its current text, it rebuilds in the background:
only new or changed nodes are embedded (`GEMINI_API_KEY`), the other vectors and
the previous row counts are carried over (the server does not profile; run the
script for fresh counts), then the in-memory graph is dropped so the next
question re-attaches the vectors. One log line per pass: nodes embedded and
reused, estimated cost. Never blocks a request; with no key a stale file is
left as is. `ASK_GRAPH_DB_AUTOBUILD=off` turns it off.

**Row counts** (`profile_key_counts.py`, through `engine.relation()`): rows and
distinct values of each key column per table. `describeEntity(table).stats`
and the composer's `describe_entity` tool return them (`rows`, `distinctKeys`).

## Search

- `bm25`: full text with light stemming and business synonyms (the v1 search).
- `embed`: cosine between the question's embedding and the stored node vectors.
- `hybrid`: reciprocal-rank fusion (k = 60) of the two lists.
- Function tags: the router's one call returns `functions` (≤ 2, validated).
  `narrow` lists the nodes of those functions (and neutral ones) first and falls
  back to the wide list when fewer than three fit; `boost` multiplies their score by 1.3.
- Rewrite: with `ASK_RETRIEVAL_REWRITE=on` the router also returns
  `searchTerms` (the question in Munim's words) and retrieval adds them to the
  query. Off by default (the eval shows no gain); off, it costs no tokens.
- Adaptive depth: the router judges 8 candidates, or 12 when the full-text
  and embedding searches disagree on the best metric (a near or none fit is
  likely). After the router, a near / none fit retrieves 18 metrics, 20
  columns and 6 gotchas instead of 12, 14 and 4.
- The question is embedded once before the router's candidates
  (`prepareRetrieval` in `router.ts`) and cached by text.

Flags (defaults from the eval): `ASK_RETRIEVAL=hybrid` (`bm25` | `embed`),
`ASK_RETRIEVAL_FUNCTIONS=narrow` (`boost` | `off`), `ASK_RETRIEVAL_REWRITE`
(off), `ASK_EMBED_MODEL=gemini-embedding-001`, `ASK_EMBED_DIMS=768`,
`ASK_RETRIEVAL_SAMPLE_LIFT=0` (a sample question lifting its metric; it did not help).

## The retrieval eval (4 Oct 2026)

```bash
pnpm --filter @workspace/api-server run eval:retrieval -- --brand C:/munim-brands-v2/t_pilot --env <Munim .env>
pnpm --filter @workspace/api-server run eval:retrieval -- --env <Munim .env>     # legacy
```

- **Questions**: 45 known questions (join bank J1–J20, the g01–g16
  head-to-head, the custom-joins probes cm01–cm04, jn01–jn04, hd01), each
  with 2 paraphrases written for the eval (marked as such): 135 queries.
- **Gold**: the registered metrics to start from, the real tables the answer
  reads, the gotchas that must reach the prompt. A gold item the mode lacks (a
  brand gotcha in legacy) is dropped for that mode.
- **Measure**: recall@5, recall@10 and MRR per kind; the mean is over the three
  kinds. Function tags come from the router model (`gemini-3.5-flash-lite`)
  given the new router lines alone; its first function was in the gold set on
  134 of 135 queries. "Today" runs the pre-step-4 `knowledge-graph.ts` from git
  (it had no gotcha nodes).
- **Spend**: node embeddings $0.018 (both modes), question embeddings $0.001,
  router predictions $0.026. About $0.045 in all.

PilotStore brand (`C:/munim-brands-v2/t_pilot`):

| Config | metrics R@5 / R@10 / MRR | tables R@5 / R@10 / MRR | gotchas R@5 / R@10 / MRR | **mean R@5 / R@10 / MRR** |
|---|---|---|---|---|
| (a0) today: v1 code, v1 nodes | 0.620 / 0.729 / 0.513 | 0.759 / 0.858 / 0.659 | — | 0.690 / 0.793 / 0.586 (no gotchas) |
| (a) BM25 | 0.605 / 0.736 / 0.504 | 0.777 / 0.898 / 0.662 | 0.614 / 0.846 / 0.440 | 0.665 / 0.826 / 0.535 |
| (a) BM25 + function tags | 0.632 / 0.761 / 0.512 | 0.795 / 0.905 / 0.685 | 0.630 / 0.829 / 0.445 | 0.686 / 0.832 / 0.547 |
| (b) embeddings | 0.744 / 0.894 / 0.656 | 0.820 / 0.914 / 0.779 | 0.768 / 0.890 / 0.491 | 0.777 / 0.899 / 0.642 |
| (b) embeddings + function tags | 0.752 / 0.894 / 0.666 | 0.825 / 0.914 / 0.788 | 0.736 / 0.841 / 0.480 | 0.771 / 0.883 / 0.645 |
| (c) hybrid | 0.752 / 0.868 / 0.654 | 0.802 / 0.936 / 0.766 | 0.772 / 0.886 / 0.535 | 0.776 / 0.897 / 0.651 |
| (c) hybrid + function tags (boost) | 0.760 / 0.881 / 0.659 | 0.832 / 0.933 / 0.771 | 0.785 / 0.902 / 0.531 | 0.792 / 0.906 / 0.654 |
| **(c) hybrid + function tags (narrow)** | 0.760 / 0.904 / 0.660 | 0.836 / 0.937 / 0.772 | 0.801 / 0.894 / 0.533 | **0.799 / 0.912 / 0.655** |
| hybrid + function tags + rewrite | 0.771 / 0.868 / 0.643 | 0.838 / 0.946 / 0.766 | 0.744 / 0.894 / 0.515 | 0.784 / 0.903 / 0.641 |

Legacy: hybrid + function tags (narrow) is again the best mean, 0.783 / 0.887 /
0.616, against BM25 0.650 / 0.785 / 0.531 and today 0.635 / 0.743 / 0.535.
Full tables (every variant, originals vs paraphrases):
`eval/ask-munim/retrieval/results-*.md`.

Read: embeddings carry most of the gain (metrics R@10 0.74 → 0.89; paraphrases
gain most). Hybrid keeps the embedding gain and ranks gotchas best. Function
tags add about 0.02 R@5 on top; narrow beats boost slightly in both modes.
The rewrite does not help once embeddings are on.

## Follow-ups

- Deploy: the API image does not carry `graph.db` yet, so prod runs full text
  until the build step (or the brand export) writes and ships it. Building it
  needs `GEMINI_API_KEY` at build time.
- The question embedding (≈ $0.000005) is not written to the LLM-usage ledger.
- Measure end-to-end on the join bank with the composer before shrinking the
  planner's static index further.
