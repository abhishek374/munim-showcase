# Metric frame caching (Data Service)

## The rule

A board endpoint often needs several DERIVED values that all come from the
same expensive underlying computation — a big table join, a multi-column
merge, a greedy/iterative algorithm over a mid-size frame. When that's true,
build the shared frame **once, memoised**, and let every derived value read
from it directly (a cheap filter/groupby/slice) — never let each derived
value trigger its own from-scratch rebuild of the same frame, whether those
rebuilds happen as N calls inside one endpoint handler or as 1 call each
across N sibling endpoints on the same board.

This started as a *compute-sharing* concern, not a memory-saving one. The
raw-table cache in `v3.py`'s `_V3Cache` (`get_table()`) already avoids
re-reading parquet/CSV files from disk — but a board's real cost is usually
not the disk read, it's what happens *after*: the join, the SCD2 filter +
merge, the per-row/per-group loop that turns a raw table into the frame a
metric actually reads. That work needs its own cache layer, one level up
from the raw table. Since 7-Sep-2026 the same layer is also where the
service's resident memory is decided — see "Memory discipline" at the end;
a cached frame that is built the wrong way costs hundreds of MB for the
process lifetime, and the Web Flow board once held nine of them.

## Canonical example

`artifacts/data-service/metrics/web_flow.py`'s `_cached_frame` decorator
(function of that name, near the top of the file) memoises a
DataFrame-building function by its exact arguments AND the identity of the
v3 raw table(s) it reads — see "Dependency-keyed, not blind TTL" below for
how. Several registry-exposed functions in that file (e.g.
`funnel_revenue_exposure`, `funnel_stage_table`, `product_opportunity_score`)
each derive from the SAME `@_cached_frame`-wrapped builder
(`_enriched_funnel_events()`, `_opportunity_scored_frame()`, etc.) — so a
burst of calls into those functions, whether from one endpoint handler or
several materialized endpoints on the Web Flow board, rebuilds the
underlying frame once and reuses it until a source table it declared
actually changes.

`web_flow_routes.py`'s `web_flow_mobile_experience()` shows the spirit of
the fix at the call site: it still issues one `_run()` (registry dispatch)
per derived metric — that's fine, dispatch overhead is cheap — but every one
of those `_run()` calls resolves, underneath, to functions sharing one
`@_cached_frame` builder, so the *real* work happens once, not four times.

Two boards carry an equivalent, independently-implemented version of the
same idea, keyed on each source file's `(size, mtime)` rather than a TTL —
invalidates exactly when the data changes, not on a timer. These already
followed the correct discipline before this doc's own "dependency-keyed"
section below was written up (checked 2026-09-04, no changes needed):

- `artifacts/data-service/v3.py`'s `_inventory_base()` / `_inventory_base_signature()`
  — the ~1,400-row SKU×store join every Inventory endpoint reads.
- `artifacts/data-service/v3.py`'s `_compute_transfers()` — the greedy
  per-SKU transfer algorithm, memoised by `id(m)` against the (already
  memoised) `_inventory_base()` frame it's called with. Fixed 2026-09-04:
  `/stat-band`, `/summary`, and `/transfers` each called this independently;
  a materialization burst for one dataVersion ran the O(sources×sinks)
  greedy loop 3x instead of once.
- `artifacts/data-service/product.py`'s `_base()` — the Product board's
  shared load (`sales_sku_day`, 500K+ rows, plus `dim_sku`/`dim_store`/
  `sku_channel_availability`/`forecast_sku_day`). Fixed 2026-09-04: all 7
  Product endpoints called `_base()` unmemoised, each re-copying and
  re-typing the full frame (~0.15s/call once the raw tables were warm) — a
  full-board materialization burst paid that cost 7x instead of once.

## Dependency-keyed, not blind TTL — the canonical pattern going forward

Earlier versions of `_cached_frame` (through 4-Sep) keyed purely on
`(fn.__name__, args, kwargs)` for a bounded TTL (120s, then 1800s as a
stopgap) — correctness depended entirely on guessing a TTL short enough to
catch a real data change but long enough to survive a materialization burst.
Both guesses failed in practice: 120s was too short (a burst spanning
several minutes paid full cost repeatedly, .agents/memory's 2026-09-03
"10th tile always recomputing" investigation) and no TTL, however long, is
actually SAFE against staleness — it cannot distinguish "nothing changed"
from "something changed" because it never looks at the data, only the
clock.

Fixed 2026-09-04: `_cached_frame` now accepts `sources=(<v3 table names>,)`,
matching `v3.py`'s `_derived_get()` convention (`_DERIVED`'s own
`(fn, sources)` tuples) and the `(size, mtime)`-keyed caches above. Every
`sources` entry is a name `v3.get_table()` understands; the wrapper folds
`tuple(id(v3.get_table(t)) for t in sources)` into the cache key alongside
the existing `(fn.__name__, args, kwargs)` key. Because `v3.py`'s own
raw-table cache (`_V3Cache.get()`) already reloads a table THE INSTANT its
file's `(size, mtime_ns)` changes — no polling delay — `id(v3.get_table(t))`
changes the moment a generator regenerates that table, and stays constant
for as long as nothing did. `_FRAME_CACHE_TTL_SECONDS` (currently 1800s)
stays only as a generous safety-net ceiling, never the primary invalidation
path for a function with a correctly-declared `sources`.

**How to declare `sources` for a new `@_cached_frame` builder**: list every
v3 table the function reads via `v3.get_table(...)` — directly, or one level
down through a plain helper it calls (trace the call graph; e.g.
`_opportunity_scored_frame` declares `dim_sku` because `_sku_funnel_frame`,
which it calls twice, reads it, plus `inventory_snapshot` from
`_network_stock_status_now()` and `fact_order_line` read directly — and
`fact_web_event`/`fact_web_event_item` as `file_sources`, since those two
are read straight off their Parquet files, never through `get_table()`; see
"Memory discipline" below). Getting this UNDER-inclusive — missing a
table the function actually reads — is the one way this cache can go
silently stale on a real data change without anyone noticing; get it right,
not approximately right. If a function's dependency set genuinely varies by
argument or is otherwise hard to pin down, it's fine to leave it TTL-only
(bare `@_cached_frame`, no `sources`) — but leave a comment explaining why,
so the next person doesn't assume it was simply forgotten. As of 2026-09-04
every `@_cached_frame` builder in `web_flow.py` (all ~13) has a static,
easily-declared `sources` tuple — none needed the TTL-only fallback.

## The symptom

An endpoint that's disproportionately slow relative to its sibling endpoints
on the same board — or one that *doesn't* get faster even though its
siblings were just called and should have warmed a shared cache — is the
tell. If tracing the endpoint's registry calls (or direct frame-builder
calls) into their function bodies shows two or more of them building the
same DataFrame from the same source table(s) with the same or trivially
compatible filters/date_range, the fix is a memoised shared builder, not a
faster individual function. Two variants to watch for:

1. **No memoisation at all** on the shared builder — every call rebuilds
   from scratch (the Product-board case above).
2. **A memoised builder exists, but callers vary their arguments** just
   enough (a slightly different `dimension`/`filters`/`date_range` per
   caller) to defeat exact-argument memoisation, even though the values
   could all be derived from one shared frame computed together. Prefer
   building the frame once with the union of what's needed and deriving
   every value from it, over hoping N slightly-different calls happen to
   collide in a cache.

## When NOT to apply this

Don't add a memoisation layer around a cheap function — a single groupby
over an already-narrow, already-cached frame, or a function called once per
endpoint with no siblings sharing its input. Reserve this for frame builders
touching a multi-thousand-row-or-larger table, or doing a real join/loop —
the kind of cost this project's own comments already flag as expensive
(`fact_web_event` at 3.5M+ rows, `sales_sku_day` at 500K+ rows, the O(n)
per-SKU transfer loop). A manufactured cache around trivial work only adds
another invalidation path to reason about for no measurable win.

## Memory discipline (7-Sep-2026)

Measured before this round, local instance over the repo's `data/v3`
(`artifacts/data-service/scripts/mem_probe.py`, psutil RSS every 100ms):
3.2GB resident once the startup warm-up settled, 4.96GB after one sequential
pass over the nine `/data/v3/web-flow/*` routes, 5.9GB peak at four
concurrent passes. In-process attribution showed where it went — none of it
was the raw-table cache doing its job:

- `_frame_cache` held **4.5GB in 41 entries**, and nine of them were
  full-window copies of `fact_web_event` columns (673MB `_enriched_funnel_
  events`, 489MB `_web_event_frame(_FUNNEL_COLS)`, 461MB payment-attempt
  columns, 410MB sku-funnel columns, 299MB `_TECH_COLS`, 203MB identity
  columns, …) — every distinct column list a builder asked for was its own
  separately-decoded 3.3M-row frame, and every hit handed the caller a full
  **deep** `.copy()` of it.
- Two columns decoded to one Python object per row: `event_id` (utf8 →
  194MB of `str` objects) and `event_date` (date32 → 134MB of
  `datetime.date` objects), so every one of those copies paid for them
  again, and every `.astype(str)` on `event_date` allocated 3.3M new strings
  (~200MB, ~2.2s) per call.
- `_V3Cache` held the FULL 25-column `fact_web_event` (733MB) and
  `fact_web_event_item` (196MB) for the process lifetime, pulled in by a
  handful of stragglers still calling `v3.get_table("fact_web_event")` —
  including two `sources=("fact_web_event", …)` declarations that loaded the
  whole table just to compute a cache KEY, and one line in `/stat-band`
  that loaded it to read `event_date.max()`.

The rules that came out of it, all in `metrics/web_flow.py`:

1. **Never `v3.get_table("fact_web_event")` or `("fact_web_event_item")` on
   the Web Flow path.** Read through `_web_event_frame(columns, start=None)`
   / `_web_event_item_frame()`. A request for columns in
   `_WEB_EVENT_BASE_COLS` is a column *selection* of ONE shared base frame
   (`_web_event_base()`, ~22 columns, built once per data version), row-
   sliced when a trailing window is asked for; pyarrow string buffers are
   shared by the selection, the small categorical/numeric columns are copied
   (tens of MB, not hundreds). A window slice is identical to the pyarrow
   filtered read it replaced, categorical dictionaries included — pyarrow's
   row filter keeps the whole file's dictionaries (verified 7-Sep on every
   windowed column set), so `groupby(observed=False)` sees the same
   categories either way. Add a column to `_WEB_EVENT_BASE_COLS` rather than
   reading it another way. "What is the
   latest date" is `_fact_web_event_latest_date()` (Parquet footer stats),
   never a table load. Declare these tables via `file_sources=`, never
   `sources=` — a `sources` entry forces the whole table into `_V3Cache`
   just to read its `id()`.
2. **Compact dtypes at decode time** (`_compact_web_event_table`):
   `event_date` is a str **category** (3MB, `.astype(str)` is a 120-element
   conversion plus a take — ~27MB of shared pointers, 0.6s), `event_id` is
   `string[pyarrow]` (57MB, one buffer, merges ~2x faster than object keys).
   Everything else is exactly what `pd.read_parquet()` produced — the
   categorical dtypes drive `groupby(observed=False)` row sets and must not
   change. Consequences to respect: compare/`max()` dates via `.astype(str)`
   (a direct `>=` on the unordered category raises, deliberately); never use
   `event_date` as a raw groupby *key* (key on `.astype(str)`, as
   `_payment_failure_daily_series` does); `pd.to_datetime` on it needs
   `.astype(str)` first. Verified value-identical against the pre-change
   module on 31 builder/metric calls, the golden payload test, and the nine
   route bodies.
3. **Cache hits return a shallow copy** (`_frame_share`): a new DataFrame
   over the same arrays, so `out["x"] = …` on the result is safe and costs
   nothing. The one thing it does not protect against is an in-place
   *partial* write (`df.loc[mask, col] = v`, `inplace=True`) on the returned
   frame — `.copy()` first if you must, same contract as `v3.get_table()`.
   Enrichment that used to be "deep-copy the 3.3M-row frame, then merge it
   back onto itself" (`_with_landing_page`) is now built through the
   categorical codes onto a shallow copy — same values, same dtype, no
   second full frame.
4. **The cache is bounded** (`_frame_cache_sweep`, on every insert): entries
   whose `file_sources` signature no longer matches the file on disk go
   first (a regenerated table — the key can never match again), then
   TTL-expired entries (8-Sep: the 30-minute TTL now applies only to entries
   without `file_sources`; a file-keyed frame is never rebuilt by the clock),
   then least-recently-USED entries until the total is
   under `WEB_FLOW_FRAME_CACHE_MB`. The budget exists to bound Ask-driven
   variety (every distinct filters/date_range argument is its own entry), not
   to squeeze the board's own warm set — keep it comfortably above that set
   or a materialization burst thrashes, which is the exact "10th tile always
   recomputing" failure this document opened with. `frame_cache_status()`
   reports entries, bytes and the top entries.

   **The default is per-engine (8-Sep), because the warm set is.** Measured
   over the nine board routes, and over those plus every shape a user reaches
   by clicking them (the journeys windows/segments/breakdowns and the
   product-opportunities windows `scripts/webflow_parity.py` walks):

   | engine | board pass | + clicks | default |
   |---|---|---|---|
   | pandas | 988 MB | 1293 MB | 3072 MB |
   | duckdb | 263 MB | 564 MB | 1024 MB |

   1024 is the very number that thrashed under pandas (the base frame and the
   journeys frames evicted and rebuilt inside one pass, /journeys 0.15s to
   11s), and it is worth saying why it does not here: what made it too small
   was the single 347 MB `_web_event_base`, plus the 198 MB enriched funnel
   and the 108 MB item frame sitting on top of it, and with the engine on no
   board route builds any of the three. What is left is the journeys
   pipeline's own reduced frames. An explicit `WEB_FLOW_FRAME_CACHE_MB` still
   wins over both defaults.
5. **One build per key at a time** (`_frame_inflight`): a second caller for
   a key already being computed waits for that result instead of running a
   duplicate build — a four-way concurrent `/rca` burst after a data change
   used to run the same builder four times in parallel, four times the peak.

**pandas 3.0.5 (landed the same day, 7-Sep):** the trial in an isolated
virtualenv passed with zero service-code changes — 46 tests, 41 routes
byte-identical to the same code on pandas 2.2.3, 21 Ask executor requests
identical — and the new arrow-backed default string dtype shrinks the CSV
and category-dictionary columns: warm 1,529 → 1,274 MB, after the pass
1,832 → 1,497 MB, peak at 4 concurrent 2,605 → 1,922 MB. Its native
`observed=True` groupby default replaced the `pandas_observed_default.py`
monkeypatch (deleted). pandas 3 checklist items verified against this
codebase: copy-on-write (no chained assignment, `.loc` writes only on
self-built frames), default `str` dtype (the one `dtype == object` check is
the cache byte accounting, still exact), `astype(str)` on missing values
(none here), datetime resolution (no `[ns]` assumptions), removed APIs (none
used).

Re-measure with `python scripts/mem_probe.py --out <file>` from
`artifacts/data-service` after touching any of this; the before/after
numbers for this round are in the commit that introduced it and in the
`fly.data-prod.toml` sizing comment.

## Engine: DuckDB, and only DuckDB (8-Sep-2026)

Everything above bounds the cost of decoding a table into RAM. The engine
removes that step: `main.py`'s generic executor compiles a declarative spec to
ONE `SELECT … FROM read_parquet(…)` instead of loading the table and reducing
it in pandas. Measured on `fact_web_event.parquet`, the same board questions
cost **+627 MB RSS** through a pandas base frame and **+6–10 MB** through
DuckDB (`docs/design/data-architecture-2026-09.md` §2.3).

This section described a FLAG for one day. `METRIC_ENGINE=pandas | duckdb`
shipped on 7-Sep, flipped its default on 8-Sep morning after the parity gates
came back clean, and the pandas engine was deleted on 8-Sep evening once the
last executor fallback was closed. What follows is the single path.

**`METRIC_ENGINE` is still read, and ignored**, with one warning at startup,
for one release (`engine.warn_if_engine_pinned`). Not sentiment: the value was
in `fly.data-dev.toml` and may be a Fly secret on prod, and a process that
refuses to boot on an env var it no longer understands turns a stale config
into an outage during exactly the window someone would use to roll back.

**Where it lives.** `engine.py` owns the process-wide in-memory connection
(bounded `threads` / `memory_limit`, object cache on), `relation(table)` — the
ONE place a v3 table name becomes SQL, so Phase 1's bucket/manifest layout is a
change to that function and to nothing else — and `run_sql`, which takes `?`
bindings only. `metric_sql.py` is the compiler; `sql_reduce.py` is the same
seam for the Python builders, which have no spec to compile.

**Every v3 table is a relation.** This is the change that made the deletion
possible, and it closed 190 of the 253 executor fallbacks the 8-Sep grid
recorded:

| kind | how it becomes SQL |
|---|---|
| a published Parquet file (every fact, most aggregates) | `read_parquet('…')` |
| a CSV dimension (`dim_sku`, `dim_store`, `targets`, `business_targets`, …) | the pandas frame, copied once into the in-memory DuckDB |
| a small derived table (`agg_customer_week` 78 rows, `drop_sellthrough` 3,540, `sku_weekly_sales` 7,995, `sales_category_day` 51,840) | the same |
| a large derived table (`campaign_send`, 319,596 rows) | a `CREATE VIEW` over its definition — never materialised anywhere |

The CSVs and small derived frames are COPIED from the pandas frame rather than
read with `read_csv_auto`, deliberately: `pd.read_csv`'s dtype choices and
`_V3Cache`'s date normalisation ARE the contract, and a second reader making
its own reasonable choices is a changed answer with no test naming it. Every
copy is bounded by `PANDAS_ROW_LIMIT` (below), so "register the frame" can
never quietly become "decode 3.3M rows to run one GROUP BY".

**What compiles.** `kind:"simple"` and both sides of a `kind:"ratio"`: spec and
call filters (`eq`, `gte`, `lte`, `lt`, `gt`, `in`), `dateRange` in full
(including `offsetDays` / `offsetPeriods` / `mtd`, resolved by `date_window.py`
so the grammar is never re-derived in SQL), the dimension list, the derived
`month` dimension, `preAggregate`, `sameWeekdayWindowDays` with its occasion-day
exclusion and thin-pool fallback, the row-subset virtual dimension (`channel`),
`customer_type` as a correlated lookup of `dim_customer.first_purchase_date`,
and the one-hop enrichment `join`. `baselineWindow` compiles because it loops
the same compiled per-day path.

The join was the last thing added (8-Sep) and the argument against it had been
"its functional-dependency and match-rate guards are pandas-side validation,
not a query". Both guards are one aggregate over the right-hand DIMENSION —
does `on` actually determine the selected column, and did the key find a row —
memoised per data version. Neither needs a frame. The merge itself is a
`LEFT JOIN` over a deduplicated subquery inside the base CTE, and every
rejection carries `_apply_join`'s message verbatim, `{match_rate:.0%}`
included, because those strings are the api-server's contract.

**What does NOT go through the executor.** `kind:"store_attr"` reads
`config.py`, not data. `kind:"registry"` is the ~78 Python metric functions;
they read the same Parquet files through `sql_reduce.frame` and finish in
pandas over a few-thousand-row result.

**A fallback is a defect now, not a decision.** `engine.note_fallback` still
records `(key, reason)` once per reason and `GET /data/engine` still lists
them — but the list must be EMPTY, and three tests assert that it is (a full
catalog pass, the fact-table spec set, the compiler-feature cases). While both
engines existed a fallback was a legitimate recorded choice: slower, never
different. With no pandas body behind it, an entry means a builder reached a
degraded path that should have been deleted.

**The pandas answer is still the contract.** The compiler reproduces pandas'
*representation* as well as its arithmetic: `_V3Cache`'s `date` /
`snapshot_date` / `sent_date` normalisation to sliced ISO strings, `groupby`'s
NaN-key drop (`IS NOT NULL` per dimension), `sum` of an all-null group as `0.0`
rather than NULL, "no rows at all" as `None`, and a `DOUBLE` cast for an
integer dimension pandas would have read as `float64` because the column has a
null somewhere. pandas 3 groups with `observed=True`, so SQL's group set is the
same one; the categorical dictionaries in these files are written sorted
(`scripts/gen_*.py` `_categorize`), so `ORDER BY` on the keys is groupby order.
That contract now lives in the committed goldens rather than in a second
running engine — see "How to check it" below.

**One place it deliberately stopped matching.** A filter on a raw `DATE` column
compared against an ISO string. pandas compared `datetime.date` objects to a
`str`, which is elementwise `False`: the filter silently matched nothing and
the metric answered `None`. (On a `TIMESTAMP` column, which pandas reads as
`datetime64`, the same comparison parsed the string and worked.) The compiler
casts and compares, which keeps the `TIMESTAMP` behaviour identical and makes
the `DATE` case mean what it says. No board reaches it.

**`PANDAS_ROW_LIMIT` — the rule, enforced rather than observed.** `_V3Cache`
refuses to load a v3 table at or over **100,000 rows** and raises
`TableTooLargeForPandas` naming the alternative; `engine.registered_view`
honours the same limit. It is a row count, not a list of names, so a table that
grows past the line is caught the day it does rather than the day someone
notices the RSS. What `_V3Cache` legitimately still serves is the small end of
the universe: the CSV dimensions, `agg_trading_day`/`agg_trading_hour`/
`footfall`/`agg_stockout_day`, and the four derived frames under 52K rows.

**What it is worth, measured (8-Sep, this laptop, `data/v3`).** The parity
harness's final 1,050-call grid over all 81 `simple`/`ratio` metrics: **2,677 s
and 1,300 MB peak RSS on pandas, 95 s and 701 MB on DuckDB** — 28x the speed at
just over half the memory. The worst single call was a `baselineWindow=7` on
`fact_web_event`: **85 s → 2.4 s**, because the pandas path paid `.astype(str)`
over 3.3M `datetime.date` objects seven times over and DuckDB reads one column.

**Whole-service memory, after the retirement** (`scripts/mem_probe.py
--catalog`, all 48 board-catalog endpoints, final tree):

| phase | RSS settled | peak |
|---|---|---|
| boot (ready in 1.5 s, first answer +0.05 s) | 200 MB | 236 MB |
| warm-up settled (27 s) | 490 MB | 883 MB |
| one sequential pass | 792 MB | 980 MB |
| 4 concurrent passes | 892 MB | 908 MB |
| 8 concurrent passes | 920 MB | 1,033 MB |

For comparison, the same pass measured **1,828 MB settled / 2,284 MB peak** on
pandas the morning of the same day. The sizing those numbers argue for is
written up in `fly.data-dev.toml` (applied) and `fly.data-prod.toml`
(commented, for the founder to promote).

**The frame cache budget is one number again.** It was per-engine for a day —
3072 MB on pandas, 1024 on DuckDB — because the warm set was. One warm set now:
`FRAME_CACHE_DEFAULT_MB = 1024`, with `WEB_FLOW_FRAME_CACHE_MB` still winning.
1024 is the very number that thrashed under pandas, and the reason it does not
now is that what made it too small — the 347 MB `_web_event_base`, the 198 MB
enriched funnel and the 108 MB item frame stacked on it — no longer exists.

### The rest of the boards (8-Sep evening, Phase 0 step 3 complete)

Web Flow was one board of six. The same pass over EVERY board-catalog endpoint
still decoded five more facts, because the Inventory, Product, Sales and
input-metrics builders had never been converted. Measured before the round, one
in-process pass over all 48 endpoints, `memory_usage(deep=True)` per cached
table — the ranked list the round was planned from:

| table | rows | MB in `_V3Cache` | who decoded it |
|---|---|---|---|
| fact_order_line | 620,705 | 88.8 | `v3.return_exposure_rows` |
| inventory_snapshot | 748,440 | 34.4 | `v3._inventory_base` + 5 routes, `product_attributes`, `metrics/inventory`, `web_flow._network_stock_status_now` |
| customer_visits | 1,024,736 | 31.1 | `input_metrics._customer_network_daily` |
| sales_sku_day | 545,772 | 29.2 | `v3._inventory_base` + 6 routes, `product._base`, `input_metrics`, `metrics/inventory`, `stock_movement`, `pricing` |
| forecast_sku_day | 470,540 | 25.2 | `product._base` |
| fact_site_probe_minute | 518,400 | 17.3 | 3 site-probe registry functions + `/site-health` |
| agg_trading_hour | 77,195 | 5.4 | `/trading/hour`, `/hourly/today` |
| footfall | 65,315 | 3.3 | `input_metrics._base_daily_frame` |
| fact_returns | 12,355 | 1.9 | `v3.return_exposure_rows` |
| agg_trading_day | 8,100 | 1.3 | the Sales board |

Every one above 100,000 rows is now a reduced read (`sql_reduce.frame` — one
statement over `read_parquet(engine.parquet_source(t))`, a pandas tail over a
few-thousand-row result, and a RECORDED fallback). The same pass now holds
**10.0 MB** of decoded tables against 238.6, and the largest is
`agg_trading_hour` at 77,195 rows.

Three shapes did most of the work, and they generalise:

* **A window, not a table.** `/scorecard` and `/ageing-gmroi` read the last
  three weeks and three months of 540 snapshot days; `metrics/inventory`'s
  working-capital ratios read 7 to 30. The per-ROW predicates those callers
  applied themselves (`days_since_last_sale >= 60`, `qty_on_hand > 0`) become
  `FILTER`-ed sums, so rolling stores up to (day, SKU) loses nothing.
* **A grain, not a window** — for the two frames that genuinely need the whole
  history. The Product board reads `store_id` exactly once, to derive `kind`;
  every other use is a sum or a `units > 0` test within one channel kind, and
  `units` is >= 1 in every row of sales_sku_day, so "sold somewhere" and "the
  day's sum is positive" are the same test. 545,772 rows become 103,536 and
  470,540 become 78,848.
* **A dimension as a literal.** dim_sku is 126 rows of CSV. Where a statement
  needs it — category rollups, the new-SKU launch-date rule — it rides in as a
  `VALUES` CTE rather than becoming a second file for DuckDB to read.

`_derived_get`'s memo key was itself a decode: `tuple(id(_cache.get(t)) for t
in sources)` pulled every source table into `_V3Cache` before any builder ran.
It is now each source's `(size, mtime_ns)` — the same `sources=` vs
`file_sources=` lesson as rule 1 above, in the other module that had it.

`scripts/mem_probe.py --catalog` walks all 48 endpoints (board-catalog.ts plus
the two web-flow shapes the default nine-route pass carries), sequential then
4-way concurrent:

| | boot | warm | seq | seq peak | conc | overall peak | seq time |
|---|---|---|---|---|---|---|---|
| pandas | 915 | 1177 | 1760 | 2056 | 1802 | 2298 MB | 56.7s |
| duckdb | 198 | 487 | 825 | 906 | 900 | 931 MB | 28.6s |

**The whole service, not just Web Flow, now settles and peaks under 1 GB.**

What deliberately stays in pandas: `dim_*` and the other small CSVs
(`targets`, `business_targets`, `inventory_targets`, `sku_attribute`,
`sku_cohort`, `sku_channel_availability`) — dimensions, and DuckDB's CSV type
inference is not pandas'; `fact_price_change` (209 rows); `agg_trading_hour`
(77,195) and `footfall` (65,315), both read as full-history frames by routes
that want the full history, both under the guard's 100,000-row bar and together
8.7 MB; and two derived builders, `campaign_send` (a per-recipient join with a
conversion window) and `agg_customer_week` (a per-visit gap history plus a
78-week trailing scan). Neither of the last two is a one-statement shape, both
are Ask-path only and off every board route, and the memo-key fix already stops
them decoding `customer_visits` just to decide whether to rebuild.

**How to check it.** The two-engine harness is gone with the engine it
compared against — `scripts/parity.py`, `scripts/webflow_parity.py`,
`scripts/board_parity.py` and `tests/test_duckdb_parity.py` were deleted on
8-Sep. What replaced them is a committed reference, captured from the last
build where the two engines had just been proved identical, and checked by
`scripts/goldens.py --check` / `tests/test_goldens.py`:

* **48 board-catalog bodies**, byte for byte (gzipped in
  `tests/fixtures/`, with a reviewable sha256-per-endpoint digest beside them);
* **a 60-call metric grid** — a stride sample of the full spec grid, STORED
  rather than re-derived, because a fixture whose questions move as the
  semantic layer grows is not a regression gate;
* **768 registry calls** — every `metric_registry` entry, ungrouped and then by
  each declared param, over three windows. 197 of them are legitimate refusals
  ("cannot group by X") and the error string is part of the golden;
* **38 compiler-feature cases** (`tests/test_metric_compiler.py`) — one call
  per thing `metric_sql.py` has to get right, so a compiler change fails on a
  named feature rather than somewhere inside a board body.

Anything that changes a number has to change a fixture in the same commit, and
that diff is the review. `scripts/comparison.py` holds the comparison rules
the harness used, unchanged — None vs NaN, int 5 vs float 5.0, float noise
below 1e-9, same-rows-different-order reported separately.

`tests/test_no_fact_table_in_pandas.py` is the other half, and it is the one a
golden cannot replace: a builder that quietly reverts to a whole-table decode
returns exactly the right numbers. So that file asserts the SHAPE of the work
instead — that a `v3.get_table("fact_…")` anywhere in the service is on a
one-entry allowlist with a reason, that `_V3Cache` refuses a table at or over
100,000 rows, that the executor answers every `fact_*` spec without a `fact_*`
frame entering the cache, and that a full 48-endpoint catalog pass decodes no
table over 100,000 rows and records no fallback. The threshold is a row count
rather than a list of names, so a fact added next month is covered without
editing the test; verified live by lowering it to 50,000, where it correctly
names `agg_trading_hour` and `footfall`.
