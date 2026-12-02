# Munim data architecture — review and recommendation (7-Sep-2026)

**Status:** recommendation for founder decision. Read-only review of the worktree
at `claude/quirky-hermann-964757` (HEAD `8a962aa`, "Data service: 8GB on
shared-cpu-4x"). Nothing in the codebase was changed for this document; one
measurement was run locally and is reproduced in §2.3. Note on provenance: at
review time the working tree carried the **uncommitted** 7-Sep memory round
(≈560 changed lines: `metrics/web_flow.py`'s shared base frame, compact dtypes,
bounded cache and shallow returns; the "Memory discipline" section of
`docs/features/metric-frame-caching.md`; small edits to `main.py`/`v3.py`/
`web_flow_routes.py`; `scripts/mem_probe.py`), produced in the same session
that commissioned this review. HEAD `8a962aa` has the earlier `file_sources`
keying but none of that round. Figures quoted from it (≈1.7 GB settled,
≈1.2 GB counted warm set, 2.6 GB peak) are that round's `mem_probe.py`
numbers and hold once it lands.

**The one-paragraph answer.** The 5 GB was not Parquet and not "pandas is slow";
it was *whole-table decodes held resident, multiplied by a per-column-list frame
cache that deep-copied on every hit*, and the 7-Sep round already removed most of
it (≈1.7 GB settled, per `docs/features/metric-frame-caching.md`). What remains
is structural: the service's compute model is "decode the table into RAM, then
reduce", so resident memory scales with *table size × number of distinct frames*,
and at 4–5× today's volume that model puts the Web Flow base frame alone at
≈3 GB. The recommendation is **not** a database server and **not** a warehouse.
It is: keep the data service as the single compute boundary, put **DuckDB
in-process over the same Parquet files** underneath the existing `/data/metric`
executor and the shared frame builders (measured: 50–80 ms and <10 MB per
question on the 3.3 M-row event fact, identical numbers to pandas), decouple the
data files from the Docker image so refresh is a file publish rather than a
deploy, and let **Neon Postgres keep the serving role it already has**
(materialization snapshots) plus a small metric-result cache. Alternatives lose
on the one axis that matters for a one-founder team: they all require rewriting
the 78 registered Python metric functions before anything gets better; this
path improves 81 of 163 semantic metrics (the `simple`/`ratio` ones; counts
after the 8-Sep legacy retirement, was 151 of 186) with zero metric changes and lets the
rest migrate one function at a time.

---

## 0. Decisions taken (8-Sep-2026, founder review)

1. **Phase 0 is "data out of git and out of the image"**: Parquet in the
   Tigris bucket, one folder per table, one `dt=` partition per day, a
   `manifest.json` with per-partition versions (§5.3, §4b.3 (2)). The
   synthetic generators write to the same layout first, so nothing waits on
   a real source. Datasets stop being committed to git.
2. **`settling_days = 7` for every source** — events included, because the
   partition column is the event's own date and late-arriving events can
   carry dates several days back. Cancellations are appended as their own
   records, never edits, so they do not restate history. (§4c)
3. **Skip the pandas-only horizon step**; go straight to the engine change.
4. **Live first, cache as fallback only.** The unsettled part of a window is
   always attempted live; a cached value is served only if live compute
   fails, and then marked "as of". (§4c decision (b))
5. **Live + cached combination is built into the executor** (the single
   funnel — `metric_registry.run` / `_run_spec`), not into Ask alone, so
   boards, pulses, RCA and Ask share one implementation; Ask consumes the
   provenance marker to phrase "today live, the rest settled". Founder's
   instinct was Ask-side; recorded as executor-side with Ask consuming, to
   avoid a second copy of the split logic.
6. **Two data services stay** (dev and prod), so a logic change is deployed
   to dev and tested without any path to prod; dev auto-suspends when idle
   (`fly.data-dev.toml`, 7-Sep), so the cost is near zero.
7. **First real source is email, not webhooks/`dlt`-Shopify**: a report
   arrives by email, its attachment is parsed and landed as a raw partition,
   the same staging step follows. Shopify webhooks and the `dlt` pipeline
   (§5.3) come after. Open: the report's format, which decides the parser.

8. **Metric caching is selective, cost-driven, default live** (8-Sep, second
   pass). With DuckDB a simple aggregate answers live in ~50 ms; reading 28
   cached days + 2 live days would be slower and more complex. So: every
   metric runs live by default; only metrics whose measured cost crosses the
   §4.1 threshold opt into the answer cache, and only the decomposable ones
   among those use the §4c split. Tables are not held in memory at all under
   DuckDB (dimension tables may be loaded as in-memory DuckDB tables); the
   settling window now only drives partition versioning and refresh, not a
   cache size.
9. **Order of work**: legacy CSV universe → v3 NOW (code only; `brand_reach`
   removed outright, campaigns onto `agg_campaign`/`comms_send`, cohorts as
   a small v3 weekly aggregate, pulse adapter / digest / dimension resolver
   re-pointed, then routes, handlers, specs, hooks and files deleted); then
   DuckDB (still Phase 0); data out of git into the bucket, `dlt`, and the
   email source are Phase 1, gated by cost and need. See §6.

## 1. What is actually there (grounding)

### 1.1 Data plane today

| Layer | What | Where |
|---|---|---|
| Source of truth | 32 Parquet + ~18 CSV files, **139 MB total on disk**, committed to git (`git ls-files data/v3` = 50 files) and **baked into the Docker image** (`COPY data/ /app/data/`) | `data/v3/`, `artifacts/data-service/Dockerfile` |
| Biggest tables (row counts from Parquet footers, 7-Sep) | `fact_web_event` 3,339,877 rows × 25 cols, 83 MB (120 tracked days ≈ 27.8 K events/day); `fact_web_event_item` 2.23 M; `_customer_visits` 1.02 M; `inventory_snapshot` 748 K; `fact_order_line` 621 K; `sales_sku_day` 546 K; `fact_site_probe_minute` 518 K; `forecast_sku_day` 471 K | `data/v3/*.parquet` |
| How files are produced | Seeded generator scripts, run by hand, output committed: `scripts/gen_dimensions.py` → `gen_facts.py` → `gen_aggregates.py` → `gen_web_flow.py` (+ `gen_returns.py`, `gen_price_history.py`, `gen_stock_movement.py`, `forecast_model.py`, `fix_*.py`, `artifacts/data-service/scripts/build_agg_stockout_day.py`). Every `to_parquet` writer in the repo is one of these 16 scripts. | `scripts/`, `git log -- data/v3` (last data commit 5-Sep) |
| How often | Whenever a feature needs new columns — 25 data commits since 18-Aug, none on a schedule. A "refresh" is: run script → commit → merge to `main` → GitHub Actions rebuilds both Fly images (`.github/workflows/deploy-prod.yml`). There is no hourly or daily data path at all; the scheduler's own comment says "Data today is static demo data, so most ticks find a COMPLETE generation already". | `artifacts/api-server/src/features/materializations/scheduler.ts` |
| Data version | `sha256(namespace/filename + sha256(file bytes))` over every CSV/Parquet in `data/` and `data/v3/`, memoised by `(size, mtime_ns)`, **plus a hash of the service's own `*.py` sources** so a calculation change invalidates like a data change. 10 s TTL; the 409 middleware recomputes it before and after every pinned request. | `artifacts/data-service/main.py` `_compute_data_version`, `_compute_version`, `require_pinned_data_version` |

### 1.2 Compute today — three cache layers, all in one Python process

1. **Raw tables** — `v3.py`'s `_V3Cache.get()`: `pd.read_parquet` of the *whole*
   table, held for 24 h or until the file's `(size, mtime_ns)` changes; returns the
   shared frame with no copy (`.agents/memory/v3-shared-frames.md`).
2. **Derived frames** — per board, independently implemented: `web_flow.py`'s
   `@_cached_frame(sources=…, file_sources=…)` (≈13 builders, byte-budgeted at
   `WEB_FLOW_FRAME_CACHE_MB` — 3072 on pandas, 1024 on DuckDB, where the warm
   set is a third the size; LRU + single-flight), `v3.py`'s
   `_inventory_base()` / `_compute_transfers()`, `product.py`'s `_base()`.
3. **Endpoint payloads** — *outside* the service: the api-server's materialization
   layer stores every board/pulse endpoint response as an immutable snapshot keyed
   `(canonical_key, data_version)` in Neon (`materialization_snapshot`) with bytes
   in object storage (`artifacts/api-server/src/features/materializations/{schema,store,object-store}.ts`,
   `docs/features/materializations.md`). **This already is a result cache** — for
   whole endpoint payloads, board-side.

Two executors read those frames:

- **Registry functions** — 78 entries in `metric_registry.REGISTRY`, each a
  Python function `(dimension, filters, date_range)`; board routes call them via
  `_run()` (`web_flow_routes.py`) and Ask calls them via `/data/metric`
  `kind:"registry"`. This is the "one computation" mechanism
  (`metric_registry.py` docstring; `~/.claude/skills/munim-add-metric/SKILL.md`).
- **Generic executor** — `main.py` `_run_simple`: load table → virtual dims →
  date window (`date_window.resolve_window`) → filters → optional one-hop join →
  `groupby().agg()`. Pure mask→group→aggregate over a whole in-memory table.

The TypeScript semantic layer (`artifacts/api-server/src/features/ask/semantic-layer/schema.ts`,
declared **186 metric specs: 125 `simple`, 26 `ratio`, 79 `registry`,
7 `not_computable`** when this was written (7-Sep); after the legacy CSV
universe was retired on 8-Sep it declares **163: 51 `simple`, 30 `ratio`,
78 `registry`, 4 `not_computable`** (counted by `scripts/schema_specs.py`). Ask's planner (Gemini, temperature 0) emits ≤8 typed
`metricCalls`; `metric-tool.ts` `executeMetricCalls` POSTs them to `/data/metric`
in parallel with **no cache of any kind** on the Node side; an RCA investigation
is ≈40 such calls (`rca-engine.ts`, `~/.claude/.../munim-rca-concurrency-ceiling.md`).

### 1.3 Hosting

- Data service: `fly.data-prod.toml` = **shared-cpu-4x, 8192 MB**, one uvicorn
  process, proxy concurrency 4 soft / 8 hard, always-on. History in the file's
  own comments: OOM at 1024 → 2048 → 4096 MB; the 7-Sep probe measured 3.2 GB
  after warm-up, 4.96 GB after one Web Flow pass, 5.9 GB at four concurrent passes
  (`artifacts/data-service/scripts/mem_probe.py`). After the memory round the doc
  reports ≈1.7 GB settled and ≈2.6 GB boot peak.
- api-server: `fly.intelligence-prod.toml` shared-cpu-2x / 2048 MB; Neon Postgres
  in us-east-2 (32 Drizzle tables + the four materialization tables); Tigris S3
  for payload bytes and uploads (`src/lib/object-storage.ts`).
- Dev and prod share the Neon DB and bucket (memory: `munim-prod-outage-7sep`,
  `munim-shared-neon-snapshot-poisoning`).

### 1.4 Prior decisions this document must respect

- **Two-universe rule** (`v3.py` docstring): a board takes every number from one
  universe; `data/v3` and the legacy `data/*.csv` never mix. The legacy CSVs are
  still served (`reader.py`, `KNOWN_TABLES`) as a "dual-run" fallback.
- **One computation, never two** (`munim-add-metric` skill; `metric_registry.py`).
- **Live-tier architecture, 21-Aug** (memory `munim-future-plans`): split by
  *freshness class* — cold plane = Parquet + pandas, hot plane = 4–6 narrow
  "today probes" against a prod read replica, composed as *live actual vs
  precomputed expected*, 30–90 s cache in front.
- **DuckDB verdict, 21-Aug** (same memory): "STAY on Python/Pandas at GB scale…
  when Pandas eventually strains, the answer is DuckDB on the existing Parquet…
  NOT a Postgres server." Filed as B2 "SQL pilot as DuckDB-on-Parquet (only when
  Pandas actually strains)". **Important for §2:** that verdict was reached in a
  strategy conversation on the axis of *compute speed at GB scale* and
  *premature optimisation*; it was never benchmarked, and it did not consider
  resident memory, decode cost, or the GIL — the three things that actually hurt
  between 3-Sep and 7-Sep.

---

## 2. Question 1 — root cause of the 5 GB

**Verdict: the compute/caching model, not the format, and not the dataset design.**
Precisely, four compounding causes, in order of weight (all measured in
`docs/features/metric-frame-caching.md` §"Memory discipline" and
`docs/features/v3-table-dtypes.md`):

| Cause | Evidence | Share of the 4.96 GB after one board pass |
|---|---|---|
| **Per-column-list frame cache with deep copies.** Every distinct `(columns, start)` a builder asked for was its own separately-decoded 3.3 M-row frame, and every hit returned a full `.copy()`. | `_frame_cache` held 4.5 GB in 41 entries; nine were full-window `fact_web_event` column sets (673 + 489 + 461 + 410 + 299 + 203 MB …) | ≈ 2.5–3 GB |
| **Object dtypes surviving decode.** `event_id` utf8 → 3.3 M Python `str` (194 MB), `event_date` date32 → 3.3 M `datetime.date` (134 MB); every copy paid again; every `.astype(str)` allocated ≈200 MB. | Same doc; the earlier 2.56 GB→733 MB `_categorize` fix in `gen_web_flow.py` is the same class of problem one layer down | ≈ 0.7–1 GB across copies |
| **Whole-table residency in `_V3Cache`.** The full 25-column `fact_web_event` (733 MB) + `fact_web_event_item` (196 MB) stayed resident for the process lifetime because a few call sites (two `sources=` declarations and one `event_date.max()`) loaded the table just to compute a key or a date. | Same doc, rule 1 | ≈ 0.9 GB |
| **pyarrow's allocator not returning pages.** ≈370 MB stayed resident after a decode until `release_unused()` was called. | `_release_arrow_pool` docstring (958 → 587 MB) | ≈ 0.3–0.4 GB |

What it was **not**:

- **Not Parquet.** The on-disk format is doing its job: 83 MB for 3.3 M rows,
  dictionary encoding that round-trips to `category`, footer statistics that
  give "latest date" without a scan (`_fact_web_event_latest_date`), row-group
  predicate pushdown that the 5-Sep round used. Every memory number above is
  *after* decode, in pandas' representation. §2.3 shows the same file answering
  the same questions in <10 MB with a different engine.
- **Not the star schema.** The tables are correctly grained (event / item /
  order-line / snapshot / day-aggregate), reconciled by construction
  (`gen_web_flow.py` docstring), and small. A warehouse would hold the same
  tables.
- **Only partly the caching *design*.** Dependency-keyed invalidation
  (`sources=` → `id(get_table(t))`, `file_sources=` → `(size, mtime_ns)`) is
  correct and worth keeping. What was wrong was the *unit* being cached — whole
  frames instead of results — and the copy semantics. The 7-Sep fixes (one base
  frame + shallow column selection, compact dtypes, byte budget, single-flight)
  are the right fixes *within* the pandas model.

**Why it is still structural after the fix.** The model is "materialise the
table in RAM, then reduce". Resident memory = Σ(base frames) + Σ(derived
frames that survive the budget) and scales linearly with row count. The settled
1.7 GB today becomes ≈3 GB for the base frame alone at 4–5× volume (§5.1), before
`_journey_session_compact`, `_enriched_funnel_events`, Inventory's SKU×store base
and Product's `sales_sku_day` copy. That is again an 8–16 GB machine for a
workload whose *outputs* are a few hundred small JSON payloads per data version.
And because one interpreter holds it, concurrency is serialised by the GIL
(`munim-rca-concurrency-ceiling`: Node-side parallelism bought ~15 % wall-clock;
`--workers 3` helped but each worker holds its own frames — memory × N).

### 2.3 The measurement that reframes the DuckDB question

Run 7-Sep on this laptop (`duckdb 1.5.5`, `pandas 2.2.3`, `pyarrow 25.0.1`),
same file `data/v3/fact_web_event.parquet`, three representative board/Ask
questions, RSS via psutil. Script kept in the session scratchpad
(`duck_vs_pandas.py`); it is 80 lines and worth checking into
`artifacts/data-service/scripts/` alongside `mem_probe.py`.

| | pandas (7-Sep discipline: column-projected pyarrow read of the 22 base columns, compact dtypes, then pandas groupbys) | DuckDB in-process, SQL over `read_parquet(...)`, `memory_limit='1GB'`, no cache |
|---|---|---|
| Load / resident cost | 1.71 s, **+627 MB RSS** for the base frame (process steady 795 MB) | none — **+6–10 MB RSS** total across all queries (process steady 292 MB) |
| Q1 sessions & purchases by device, last 7 days | 0.67 s (after load) | **0.07 s cold, 0.05 s warm** |
| Q2 sessions per day, all 120 days | 0.24 s | **0.08 s** |
| Q3 view→cart→purchase by utm_source, last 28 days | 0.65 s | **0.07 s** |
| Numbers | desktop 9,936 / mobile 48,547 sessions; 793,280 total | identical |

The 21-Aug evaluation compared "pandas vs a SQL server" on throughput at GB
scale and concluded low value. It never compared *resident memory per
question* — which is where DuckDB wins by two orders of magnitude on this exact
workload, because it streams row groups through a vectorised engine and never
materialises the table in the process. That is the axis the 7-Sep incident was
on.

---

## 3. Question 2 — a real engine instead of pandas over Parquet?

### 3.1 The workload, stated honestly

- **Boards:** 5 boards + 1 WIP, **43 default endpoints + 9 filter variants**
  (`board-catalog.ts`), materialised once per data version by ≤2 workers, then
  served from Neon/Tigris snapshots. Pulses reuse the same snapshot namespace
  (`consumer-catalog.ts`). Compute happens *per data version*, not per page
  view.
- **Ask Munim:** ≤8 `/data/metric` calls per question, ≈40 per RCA
  investigation, arbitrary `(metric, dimension, filters, dateRange)`, expected
  in seconds. Every call recomputes from cached frames; nothing is memoised at
  the result level.
- **Volumes:** §5.1. Today 3.3 M events / 120 days; the whole universe is
  139 MB on disk. At 5×: ≈17 M events per 120 days, ≈0.4 GB Parquet; with two
  years of retention ≈100 M events, ≈2.5 GB.
- **Team:** one founder; every additional always-on service is a real cost in
  attention, not just dollars (memory `munim-fly-migration` lists seven bugs from
  moving two services).

### 3.2 Decision matrix

Scores 1 (bad) – 5 (good) *for this team and workload*; weight in brackets.

| Criterion | (a) Status quo pandas + discipline | (b) DuckDB in-process over the same Parquet | (c) Neon Postgres as analytical store + pre-aggregated marts | (d) Column-store warehouse (ClickHouse Cloud / MotherDuck / BigQuery) | (e) **Hybrid: DuckDB-over-Parquet for facts, Postgres for serving** |
|---|---|---|---|---|---|
| Correctness / one-computation rule [×3] | 4 — the registry works; risk is in every new heavy board repeating the frame-cache class of bug | 5 — same registry functions, same executor entry points; engine swap is invisible to callers; golden fixtures already exist for parity | 2 — two engines *during* migration (Python registry + SQL marts) and marts are a second definition of each number unless the registry is rewritten first | 2 — same problem as (c) plus a network boundary; UDF/registry logic must be re-platformed | 5 — as (b); Postgres only stores *results*, never recomputes |
| Memory / cost at 1× [×2] | 3 — ≈1.7 GB settled / 2.6 GB peak; needs 4 GB+ VM; 8 GB currently provisioned | 5 — process fits in <1 GB; `memory_limit` is a hard, enforced ceiling; 1–2 GB VM | 3 — Neon compute must grow to scan 3 M-row facts; always-on compute cost; contention with the app's OLTP load on the *same* database dev and prod share | 2 — smallest ClickHouse Cloud / BigQuery footprints cost more per month than the whole Fly bill today; MotherDuck is the cheapest | 5 |
| Memory / cost at 5× [×3] | 1 — base frame ≈3 GB, total ≈6–8 GB, 16 GB VM; GIL still serialises | 5 — constant RSS; scan time ×5 (≈0.3–0.5 s per question), still sub-second | 3 — feasible with indexes on marts but raw-fact scans on a row store are slow; would push to a dedicated Neon project/branch | 5 — this is what they are for | 5 — DuckDB handles facts; Postgres holds ≈KB-sized results |
| Hourly refresh feasibility [×3] | 1 — data is in the Docker image; refresh = commit + deploy (≈10 min build, cold warm-up 20–60 s, 2.6 GB peak); per-table reload also drops every derived frame | 4 — once files live outside the image (§5.2), a new day-partition + manifest is picked up in seconds; a full 52-endpoint pass is ≈1–2 min | 4 — incremental `INSERT` into marts is natural | 4 | 4 |
| Ask ad-hoc latency [×2] | 3 — 50–700 ms warm; cold after a version change: seconds to 10 s (journeys), 45–60 s upstream timeouts seen on dev | 5 — 50–100 ms cold for any simple/ratio metric; heavy registry functions depend on their rewrite | 3 — 10–30 ms for a mart hit, but a question the marts didn't anticipate is a raw-fact scan on Postgres | 3 — 100–500 ms per call over the network, ×8–40 calls per question | 5 |
| Operational simplicity (one founder) [×3] | 4 — one process, no new service, but a recurring memory firefight | 5 — `pip install duckdb`; no server; same Fly app | 2 — Neon already shared by dev+prod, tests hit the live DB; analytics load on it is a new failure mode; requires read replica or branch discipline | 1 — new vendor, credentials, egress, cost alerts; a second place data lives | 4 — no new service; Postgres gains one table and a GC job |
| Migration effort from today's code [×3] | 5 — none | 5 for 151 simple/ratio metrics (executor-only change); 3 for the 78 registry functions (one at a time, optional) | 1 — rewrite all 78 functions as SQL models before parity; re-point 125 simple specs to mart columns | 1 — same as (c) plus dialect and connectivity | 5 / 3 as (b) |
| **Weighted total (/95)** | **56** | **89** | **46** | **41** | **90** |

### 3.3 Recommendation and why the alternatives lose

**Choose (e), in the narrow form: (b) + the Postgres serving layer you already
have.** No separate warehouse, no analytical schema in Neon.

- **(a) loses** on the two criteria that are about to matter — 5× volume and
  hourly refresh — and it loses *again every time a new heavy board ships*: the
  3-Sep dev OOM, the 4-Sep "10th tile recomputing", the 7-Sep prod OOM were the
  same class of bug three times in five days. The discipline in
  `metric-frame-caching.md` is correct but it is a rulebook every contributor
  must obey; an engine that never materialises the table removes the rule.
- **(c) loses** because the repo's own rules argue against it. The founder's
  earlier verdict ("NOT a Postgres server") was right for the wrong reason: the
  real problem is that Neon is the *shared OLTP database* of dev and prod
  (`munim-tests-hit-live-db`, `munim-prod-outage-7sep`), so putting 17 M-row
  fact scans on it either contends with sign-in and boards or requires a
  second compute, and pre-aggregated marts are a second definition of every
  number unless the 78 registry functions are rewritten first — the one
  migration the founder said not to do at once. Postgres *is* the right place
  for results, which is (e).
- **(d) loses** on operational cost for a team of one and on latency shape:
  Ask issues 8–40 small calls per question; a network round trip per call to a
  warehouse is worse than 50 ms in-process. It is also premature by two orders
  of magnitude — 139 MB today, ≈2.5 GB at 5× with two years of history, both
  comfortably single-node DuckDB. **MotherDuck is the named escape hatch**: it
  runs the same SQL as in-process DuckDB, so if one VM is ever outgrown the
  migration is a connection string, not a rewrite. Do not pay for it now.
- **(b) alone is an engine, not an architecture.** It fixes memory and Ask
  latency but not refresh (data still in the image), not durability of expensive
  results across restarts/workers, and not multi-source ingestion. (e) adds
  those three things using pieces that already exist.

---

## 4. Question 3 — cache results, not frames?

The founder's proposal — *query a live store and cache only metric results keyed
by `(metric, args, dataVersion)`* — is the right shape, and half of it is
already built:

- **Endpoint-level results are already cached this way** for boards and pulses:
  `materialization_snapshot(canonical_key, data_version)` in Neon, bytes in
  Tigris, immutable, single-flight jobs, 409-fenced against mid-read version
  changes (`docs/features/materializations.md`). That is a result cache keyed by
  dataVersion; it is just at endpoint grain and only reachable from the
  api-server.
- **Metric-level results are not cached anywhere.** Ask and RCA recompute every
  call; a board route calling `_run("net_sales", …)` and Ask calling
  `/data/metric {kind:"registry", fn:"net_sales"}` with the same args do the
  same work twice. The frame caches exist to make that recompute tolerable.

### 4.1 What "results, not frames" takes here

**Where the cache lives.** Two tiers, both keyed
`sha256(fn | canonical(dimension, filters, dateRange) | dataVersion)`:

1. **In-process LRU in the data service**, wrapping `metric_registry.run()` and
   `_run_spec()` — the single funnel both board routes and Ask already pass
   through. Small values (a scalar or a ≤120-row series, a few KB), so a
   10,000-entry cap is ≈ tens of MB. Replaces the *reason* for holding frames.
   Single-flight per key, as `_frame_inflight` does today.
2. **Durable tier in Neon**, table `metric_result(key text pk, fn text,
   data_version text, args jsonb, value jsonb, computed_ms int, computed_at
   timestamptz)`, written through by the data service for any result whose
   `computed_ms` exceeds a threshold (say 250 ms — the transfers greedy loop,
   journeys, opportunity scores; never a 50 ms DuckDB aggregate). Read on LRU
   miss. Survives restarts and is shared across `uvicorn --workers N`, which is
   the only configuration in which parallel RCA actually pays
   (`munim-rca-concurrency-ceiling`). DDL must go through
   `artifacts/api-server/src/lib/ensure-schema.ts` + `STARTUP_SCHEMA_VERSION`
   (standing rule `munim-schema-change-ensure-schema`), even though the writer is
   Python.

**Not Redis.** It would be a third always-on service for one founder, for
values Neon already stores fine; Fly iad → Neon us-east-2 is ≈10–15 ms, which is
irrelevant next to a 250 ms+ computation and never on the path of a cheap one.

**Invalidation.** None — `dataVersion` is in the key, rows are immutable, and a
nightly job deletes rows whose `data_version` is not the current one (same
policy the snapshots need). Keep folding `_compute_version()` (hash of the
service's `*.py`) into `dataVersion` exactly as `main.py` does now, so a
formula change is a new key. Under §5 the dataVersion becomes the hash of a
*manifest* (per-table versions; per-partition under §4b.3 (2)) rather than of
file bytes, so a table that did not change does not invalidate metrics that
never read it — the `inputs: [...]` list every registry entry already declares
is what makes per-table keying possible, and the `lookback` of §4b.3 (1) is
what makes per-partition keying possible.

**How a board pass and Ask share it.** They already share the entry point:
`web_flow_routes._run` → `metric_registry.run`; Ask → `/data/metric` →
`_run_spec` → `metric_registry.run`. Put the cache *inside* `metric_registry.run`
(and around `_run_simple`) and the first caller for a data version — usually the
materialization worker at 06:00 IST or on version change — pays; Ask at 09:00
hits. This is the "one computation" rule made literal: one computation *per
data version*, not just one implementation.

### 4.2 Recommendation

Do it, but in the order that removes the most memory first:

1. Engine swap (§3) makes simple/ratio metrics cheap enough that they need *no*
   cache — fewer invalidation paths, not more.
2. In-process result LRU around `metric_registry.run` for registry functions;
   shrink `WEB_FLOW_FRAME_CACHE_MB` as builders move to DuckDB.
3. Durable `metric_result` tier only when going to `--workers N` or when a
   cold start after a data version change is observed to hurt Ask.

---

## 4c. Cached or live? The rule lives in the metric dictionary

Founder's requirement (8-Sep): caching a metric answer must never mean serving
a stale "today". Which dates come from the cache and which are computed live
is a property of the METRIC and its source, declared once in the semantic
layer, applied by the executor for every caller (boards, pulses, Ask, RCA) so
the three can never drift apart.

**Declaration.** Each metric spec in `semantic-layer/schema.ts` gains a
freshness class: `settling_days` — how many trailing days of the metric's
answer are still liable to change. Web sessions/events settle at end of day
(`settling_days: 1` — today unsettled, yesterday final); order lines that
can see returns or edits settle later (`settling_days: 3–7`, founder's call
per source); forecasts, targets and dimension attributes never change
(`settling_days: 0`). The registry entry mirrors it next to `inputs` and
`lookback`, and `check:metric-registry` asserts the two agree.

**Executor rule** (inside `metric_registry.run` / `_run_spec`, the single
funnel of §4.1):

1. Resolve the requested window exactly as today (`date_window`).
2. Cut it at the settling boundary = `latest_partition_date − settling_days`.
3. The settled part is served from cached PER-DAY answers (the metric-day
   cube of §4 — `metric × day × declared dimensions`); the unsettled part is
   computed live over only the recent day partitions (at 5× volume, one day
   of events is ≈140 K rows — milliseconds in DuckDB).
4. Combine only when the metric decomposes by day: SUM/COUNT specs and
   `ratio` specs stored as numerator + denominator per day. A metric that
   does not decompose — a distinct count across days, a median/quantile, the
   algorithmic registry functions (journeys, opportunity score, transfers) —
   is computed fully live whenever any part of its window is unsettled, and
   cached WHOLE (keyed on the window) once the whole window has settled.
5. A missing cached day is computed live and written back; no request ever
   waits on a warm cache.

So "today so far" is always live, "last 7 days" is six cached days plus
today live, "last month" is entirely cached — and the caller never chooses.

**No drift, by construction.** A cached day is not a second implementation:
it is the same metric function run on that one day's partition, keyed by
`(metric, args, partition version, compute_version)`. A formula change
changes `compute_version` and discards every cached day of that metric; a
restated partition (a late order, a return) changes that day's version and
discards only that day. The horizon parity test of §4b.3 gains a case that
recomputes random cached days live and requires equality to 1e-9.

**Decisions for the founder.** (a) `settling_days` per source table — the
only numbers to set (events 1; orders 3–7; POS per its export; snapshots 1).
(b) When live compute of the unsettled part FAILS: serve the settled part
plus the last cached value of the unsettled part with an explicit
"as of <time>" marker (recommended — the answer card already carries
`X-Data-As-Of`), or fail the request.

## 4b. Demand-driven data horizon and refresh planning

Founder's proposal, folded in after §4 was written: *most metrics need only a
trailing window; history older than that does not change from one day to the
next; so the service should neither hold nor refresh whole tables. Compute, per
source table, the horizon its consumers need and the deadline by which they
need it, and load/refresh exactly that.* Verdict up front: **right, and worth
the most in the status-quo pandas service, where it is the last big memory
lever that needs no engine change; under §5's DuckDB target it stops being a
memory lever and becomes a refresh-cost, cold-read-latency and correctness
lever.** §4b.4 says where it pays and where it does not.

A note on citations: `metrics/web_flow.py` was being edited in this worktree
while this section was written (uncommitted; symbols moved by ≈16 lines between
two reads), so web_flow references below are by symbol, with the line number
from the last read. Everything else was stable.

### 4b.1 What the Web Flow board actually needs — inventory of lookbacks

| Consumer (symbol in `metrics/web_flow.py`) | Window | Lookback beyond the window | Days of `fact_web_event` needed |
|---|---|---|---|
| Route defaults: `_event_window` (L2248, "no date_range and no default = the whole 120-day Pixel window"); `web_flow_routes.py` passes `{lastNDays: 7}` (L156–158), `30` (L181, L391), `1/7` (L321) | 1 / 7 / 30 | — | 30 |
| `funnel_revenue_exposure` (L704), `search_revenue_exposure` (L2056), the payment/checkout `*_by_period` gap metrics | 1–7 default | `BASELINE_TRAILING_DAYS = 28` (L602) immediately before the window | 35 |
| `product_opportunity_score` (L1671) via `_opportunity_windows` (L1632) | 30 default, floored at `OPP_MIN_EVIDENCE_DAYS = 3` | 28-day baseline ending the day before the evidence window | **58** |
| `_sku_funnel_frame` (L1413) | 30, or explicit `{start, end}` | — | 30 (58 when called for the opportunity baseline) |
| Journeys: `JOURNEY_WINDOWS = (7, 14, 28)`, `JOURNEY_MAX_DAYS` (L3034–3035); `_journey_raw_frame` (L3259) reads through `_read_fact_web_event_window` (L3232) | 7 / 14 / 28 | — | 28 — already read with pyarrow predicate pushdown, never the whole file |
| `web_kpi_baseline` → `_weekday_baseline(occurrences=4)` (L1030) | one as-of day | 4 same weekdays strictly before as-of | 29 (+ any `lastNDays` shift of as-of) |
| `_PERIOD_KEYS` rows (L2740) via `_period_mask` (L2743) on the mobile and payments tiles: `last_30d_avg`, `last_month_avg` = the previous *calendar* month | as-of | previous month can start ≈61 days before a month-end as-of | **≈61** |
| `web_conversion_window` via `_window_dates` (L1075) — the full `{lastNDays, offsetPeriods, offsetDays}` grammar, built for the actions look-back scan | n | see the caveat below | 63 for `windowDays: 7`; **168 for `windowDays: 28`** |

So the board proper needs **≈60 days** of `fact_web_event`. The 120 the file
holds (`WEB_TRACKING_DAYS = 120`, `scripts/gen_web_flow.py` L55; window
2026-04-11..2026-08-08 from L56 and `start = end - timedelta(days=WEB_TRACKING_DAYS - 1)`
L275) is the synthetic generator's tracked window, not a requirement any
consumer states. One exception and one caveat:

**The exception — "since the beginning" facts.** `_with_new_vs_returning`
(L605) classifies a session by the client_id's *first-ever* occurrence in
whatever frame it is handed: `first_seen = fwe.groupby("client_id").occurred_at.transform("min")`,
with `window_start = fwe.occurred_at.min()` anchoring a 7-day grace band
(`UNKNOWN_FIRST_SEEN_GRACE_DAYS = 7`, L601). Truncate the frame to 60 days and
every client first seen in days 61–120 flips from "returning" to "new" (or
"unknown" inside the grace band). The grace band exists precisely because the
120-day file already truncates history — its docstring says so. Consumer:
`_enriched_funnel_events` → `funnel_revenue_exposure` with
`dimension=["new_vs_returning"]`. The fix is not "keep the whole table":
first-seen-per-client is a **compact derived aggregate** — one row per
client_id, tens of thousands of rows against 3.3 M events — maintained
incrementally (a new day's partition can only *add* clients not yet present)
and versioned like any table. The general rule this document adopts: **any
"since the beginning" fact becomes a small derived aggregate; the raw window
stays short.**

**The caveat — declared demand already exceeds the file.** The actions
look-back scan (`features/actions/scan/registry.ts` `callsFor`, L125–147,
`HISTORY_WINDOWS = 4` L37) asks for this window plus four prior
(`dateRange: {lastNDays: n, offsetPeriods: k}`), and for a `trailing`
expectation adds `{lastNDays: 28, offsetDays: n * (k + 1)}`. The Web Flow
policies in `semantic-layer/schema.ts` (≈L3298–3313) declare `windowDays: 7`
and `windowDays: 28` with `expected: {kind: "trailing", days: 28}` — 63 and
**168** days respectively. The 168-day one runs off the end of the 120-day file
today (its oldest windows are simply empty). So the horizon computation must
treat declared demand as an upper bound and *report unmet demand*, not silently
size the horizon to it.

**Other metrics with the same full-history dependence** (grep for `.min()`
over date columns, cumulative sums, first-seen logic across `metrics/*.py`,
`v3.py`, `product.py`, `virtual_dims/`):

| Where | Pattern | What the horizon rule does with it |
|---|---|---|
| `_daily_kpi_series` (web_flow L968): `start = ed.min()`; `_hourly_cumulative_kpi_series` (L997): `fwe_cut.date.min()` | a daily heartbeat series over the whole tracked window; its consumers (`_weekday_baseline`, `_window_dates`) read ≤ 29–63 days of it | not a true dependency — make it a per-day aggregate (`agg_web_kpi_day`) built per partition, like `agg_trading_day`; horizon then equals the consumers' |
| `virtual_dims/customer.py` `derive_customer_type` (L18–39): fresh = the customer's first-ever transaction date, `transform("min")` L37; `metrics/input_metrics.py` `_customer_network_daily` (L146–152) deliberately runs it on the *full* `customer_visits` table "to find each customer's true first purchase" | first-seen; feeds `repeat_customer_share` on the Sales Inputs board | derived `customer_first_visit` (one row per customer_id), maintained incrementally |
| `product.py` `_maturity_pane` (L407–408): `first_sale = ssd[units > 0].groupby("sku_id")["_d"].min()`; `data_start = ssd["_d"].min()` (L495, L792) gates milestone eligibility; `_base()` (L69–107) loads all of `sales_sku_day` (546 K rows / 540 days) | first-sale date and SKU age from day one | derived `sku_first_sale`; the d5/d15/d30 curves need the days *after* first sale, not the whole table |
| `metrics/pricing.py` `days_since_last_price_change` (L52–60) | latest `fact_price_change` event per SKU over all history | "latest state", not "since the beginning"; the table is dimension-sized — keep it whole |
| `v3._inventory_base` (L974: latest snapshot + 7/15/30-day velocity); `metrics/inventory.py` `STOCKOUT_VELOCITY_LOOKBACK_DAYS = 28` (L140, applied L171); `RETURN_EXPOSURE_WINDOW_DAYS = 28` (`v3.py` L884); `stock_movement._window` default 28 (L49); `input_metrics.BASELINE_LOOKBACK_WEEKS = 4` (L46) | bounded trailing windows | ≤ 30 + 28 = 58 days of `inventory_snapshot` / `sales_sku_day` — the 748 K-row SKU × store × day snapshot shrinks the most in relative terms |
| `product._top_n_to_share` cumsum (L131–138) | cumulative *within* the window | not a history dependency |

### 4b.2 Demand is already declared — mostly

- **Ask and the actions scan declare windows completely.** The grammar
  `{lastNDays, offsetPeriods, offsetDays, mtd, start, end}` is typed in
  `features/ask/metric-tool.ts` (L35–45, `DATE_RANGE_KEYS` L58) and validated
  identically in `artifacts/data-service/date_window.py` (L6–14, `_ALLOWED_KEYS`
  L24); `shift_days` (L105) already computes how far back a call reaches.
  `simple` specs add `sameWeekdayWindowDays` and `baselineWindow`
  (`semantic-layer/schema.ts` L59–67; e.g. L1433 `sameWeekdayWindowDays: 28`).
- **Board tiles declare metrics, not windows.** `features/boards/board-specs.ts`
  carries `metrics: [...]` per tile (Web Flow tiles at L484–601) — the
  "Used in" declaration the dictionary relies on — but the windows live in
  the Python route defaults cited above and in endpoint query strings
  (`materializations/board-catalog.ts`: `sales/categories days=65` L62,
  `products/movers rankDays=30` L63; the nine `web-flow/*` endpoints at
  L96–105 carry none).
- **Pulses declare their deadline precisely.** `PulseDef.cadence / cron /
  sendTime / timezone` (`features/pulse/pulse-registry.ts` L231–239): `inv`
  07:00 IST (L441–443), `brief` and `product` 08:00 (L328–329, L375–376),
  `live` hourly 10–20 (L282). Their cards declare `endpoint + params` (L297),
  so their windows are the board routes' windows.
- **Boards' deadline** is `DAILY_DUE_HOUR_IST = 6`, hourly 10–21
  (`materializations/scheduler.ts` L78–80); `consumer-catalog.ts` knows only
  `daily | hourly` (L33–34).
- **Registry entries declare `inputs`** (tables) per function
  (`metric_registry.py`, e.g. L35) but `run()` (L916–921) neither reads nor
  enforces them, and nothing declares a lookback.

Consequence: demand is computable from declarations for Ask and the actions
scan, and only by *observation* for boards and pulses — which is fine, because
the materialization worker already executes every board and pulse endpoint
once per data version, so observing it costs nothing extra.

### 4b.3 The mechanism

**(1) A declared `lookback` on every metric.** Each `REGISTRY` entry gains
`"lookback": {"default_window": 7, "baseline_days": 28, "history": None}`
(`"history": "first_seen:client_id"` for the exception class), next to the
`inputs` it already declares; a `simple`/`ratio` spec's lookback is derived
from its grammar (`sameWeekdayWindowDays`, `baselineWindow`, offsets), so
`schema.ts` needs no new field. Enforced the way `sources=` / `file_sources=`
are — by something that fails visibly when the declaration is wrong, since
`_cached_frame`'s own docstring (L231) names under-declaration as "the one way
this cache can go silently stale": (a) `_cached_frame` gains `horizon_days=`
so a builder states the window it reads and the loader hands it no more; (b) a
**horizon parity test** in `artifacts/data-service/tests/` runs every registry
function at its default window against the full fixture and against a fixture
truncated to `default_window + baseline_days`, values equal to 1e-9 — an
under-declared lookback fails the test instead of going quietly wrong; (c)
`check:metric-registry` (memory `munim-metric-dictionary-usage`) asserts the
declaration exists, as it does for the tile ↔ Python field tie today.

**The lookback is a set of windows, not one number** (founder's correction,
7-Sep). `default_window + baseline_days` is the common case, but the
declaration must be derived from the metric's actual date filters, and
several metrics need more than one window on the same table: a monthly
retention metric needs the PRIOR month's active base and the CURRENT month's
activity (two disjoint windows, and the base is defined on the earlier one);
a same-weekday baseline needs four specific days, not a contiguous span; an
`offsetPeriods` comparison needs the window and its shifted twin. So the
shape is `"lookback": {<table>: [<window>, <window>, ...]}` where each window
is expressed in the existing dateRange grammar (`lastNDays`, `offsetDays`,
`offsetPeriods`, `sameWeekdayWindowDays`, a calendar-period key), and the
planner's horizon for a table is the union of every consumer's windows. The
"since the beginning" facts (first-seen per client, first purchase per
customer, first sale per SKU) are not windows at all: they become derived
tables the ingestion step maintains incrementally, and the metric declares
the derived table, not raw history. The horizon parity test in (b) then
truncates the fixture to the declared union, not to a single span.

**(2) A per-day partition manifest; dataVersion becomes a vector.** The
`manifest.json` of §5.3 lists, per table, per `dt=` partition,
`{version: sha256(bytes), rows}`; a table's version is the hash of its
partition versions; the scalar `dataVersion` = hash of all table versions +
`compute_version` is **kept** for the 409 middleware
(`main.py` `require_pinned_data_version`, L2443) and the snapshot keys, so
nothing in `materializations/` changes shape. The result cache of §4.1 keys on
an *effective version* instead:
`hash(fn | canonical(args) | versions of the partitions that [start − lookback, end] overlaps | compute_version)`.
A rewritten "yesterday" partition changes the effective version of every
result whose interval includes yesterday and of none of the 28-day baseline
results computed from immutable days. The derived since-the-beginning tables
(`first_seen_client`, `customer_first_visit`, `sku_first_sale`) are manifest
entries too — single small files rebuilt incrementally by the ingestion job.
Under DuckDB the same vector says which partition files a query reads
(`read_parquet([...dt list...])`, not a glob). *In the pandas interim:*
`_web_event_base` (L472, "~450MB resident") is read through the pushdown path
`_read_fact_web_event_window` (L3232) already uses, at `start = latest − 59`;
`file_sources`' `(size, mtime_ns)` of one file (checked at L185) becomes the
tuple over the partition files read; nothing else in `_cached_frame` moves.
One shape risk to carry: today a filtered read keeps the *whole file's*
categorical dictionaries (the note above `_WEB_EVENT_BASE_COLS`, L355–360);
per-day files each carry their own, so `groupby(observed=False)` output can
change shape — the dimension-spine fix in §7 applies here as well.

**(3) A refresh planner — and what changes versus the scheduler.** Today any
change of the scalar dataVersion makes the version lane
(`scheduler.ts` `checkVersionArrival`, L338–362) recompute *every* required key
of *every* consumer, in static priority order (`priorities.ts`), latest-by
06:00 IST. The planner adds one input and one rule. The input is a **demand
ledger** the data service writes during each materialization pass —
`(consumer, endpoint, fn or spec, resolved window, tables, partitions read)` —
produced by instrumenting `metric_registry.run` and `_run_spec`, the single
funnel §4.1 already leans on; from it, per table, `horizon = max over
consumers of (end − start + lookback + shift)`, and per consumer the deadline
(`PulseDef.cron/sendTime`; board 06:00; hourly lane 10–21). The rule: on a
manifest change, enqueue only the keys whose *effective* version changed,
ordered by deadline (07:00 `inv` before 08:00 `brief`), then pre-warm the
metric-grain results for each tile's declared `metrics[]` at their default
windows so Ask at 09:00 hits the §4 cache. The pulse freshness gate
(`features/pulse/scheduler.ts` L273–295, L765–772) stays as the correctness
backstop — a pulse still refuses to send from an incomplete generation; the
planner's job is to make that gate never fire. New: the ledger (a JSON per
generation in Tigris to start — no Neon DDL), a demand → plan function beside
`consumer-catalog.ts`, effective-version keys in `enqueueJobIfSnapshotMissing`.
Not new: window claiming, generations, snapshots, the version lane itself.
Because the ledger is observed, a brand-new tile's demand is known only after
its first pass; the version lane still covers that pass, so nothing is missed,
only un-prioritised once.

**(4) Ask Munim outside the declared horizon.** The window resolves as
normal; the executor sees `start < horizon_start` and takes a **cold path**:
DuckDB reads the older partitions directly (Tigris via `httpfs`, or the
volume) for that one query, streams under `memory_limit`, and retains nothing
but the small result in the LRU — never resident. In the pandas interim the
cold path is `_read_web_event_columns(columns, start=…)` (L443) bypassing
`_frame_cache` (or capped at one entry). The response carries
`X-Data-Horizon: cold` so the answer card can say "read from archive, N s";
the demand ledger records the question, so a cold question asked repeatedly
becomes an argument to widen the horizon. Since-the-beginning metrics answer
from their derived tables regardless of the window asked, so they are never
cold and never wrong at the edge.

**(5) Expected memory, 1× and 5×, 60-day horizon versus whole table** — the
pandas model, using this document's own numbers: `_web_event_base` ≈450 MB
resident (its docstring) / +627 MB RSS measured in §2.3 for 120 days; the
full 25-column decode 733 MB; settled ≈1.7 GB and warm set ≈1.2 GB after a
board pass (`docs/features/metric-frame-caching.md` L216). Row count scales
linearly with days.

| | Whole table (120 d) | 60-day horizon |
|---|---|---|
| Base frame, 1× | ≈450 MB (RSS +627 MB) | ≈225 MB (RSS ≈+315 MB) |
| Settled RSS after a board pass, 1× | ≈1.7 GB | ≈1.0–1.1 GB — the journeys frames are already 28-day and do not shrink; `_customer_visits` and the product base only shrink once bounded too |
| Base frame, 5× | ≈2.3–3 GB (§2) | ≈1.1–1.6 GB |
| Settled, 5× | ≈6–8 GB (§3.2, 5× row) | ≈3–4 GB |
| DuckDB (§5), either horizon | ≈0.5–1 GB RSS regardless; a 5× question scans ≈400 MB of Parquet for 120 days, ≈200 MB for 60 | same RSS |

The horizon halves the pandas numbers; it does not change their slope. That is
exactly why it is the interim step and §5 remains the target.

### 4b.3b The scalable rule: raw rows only inside the settling window

Founder's correction (8-Sep) to the 168-day discussion above: do not size
horizons per table and do not trim policies to fit a file. Settled history
must never be answered by re-reading raw rows at all. The rule, table- and
metric-agnostic:

1. **Raw rows are read for exactly three reasons:** (a) to build a day's
   aggregates the first time that day appears or is restated — bounded by the
   source's `settling_days` (§4c); (b) to answer the UNSETTLED part of a live
   question — those same few days; (c) to backfill a newly defined metric
   once across history. Nothing else, boards included.
2. **Everything settled is served from the aggregated layer** — the
   metric-day cube of §4 (`metric × day × declared dimensions`, additive
   components stored for ratios). A window of any length is a sum over
   cached days, so its cost is independent of raw-table size; the actions
   scan's 168-day demand is 168 rows of small numbers per SKU, not a scan.
   A board tile whose window is entirely settled is a pure cube read; the
   materialization worker recomputes only tiles whose window touches an
   unsettled or restated day.
3. **Non-decomposable metrics** (distinct sessions across a window, medians,
   the algorithmic registry functions): either cached per window once the
   window has settled (§4c step 4), or precomputed per day at the grains the
   lookback declarations show the product actually uses (7/14/28/30 days —
   §4b.1). Precompute the fixed grains; whole-window cache for the rest.
4. **Retention splits into two easy answers:** aggregates are kept
   indefinitely (tiny); raw day partitions live in the bucket and are read
   only for reasons 1(a)–(c). The "resident horizon" of §4b.3 therefore
   shrinks to the settling window; the 120-day file is just the synthetic
   dataset's history and needs no policy of its own.
5. **Demand beyond retained history** answers "no data for these days" with
   the answer marked (`X-Data-As-Of` / a `missingDays` field), never an error
   and never a silent zero; the demand ledger records it.

This supersedes the trim recommendation for the 168-day policy: nothing is
trimmed, the four history windows read the cube. The remaining founder
decisions in §4b are (i) the `settling_days` per source (shared with §4c) and
(ii) whether the pandas-only interim horizon step (§6 step 2a) is worth doing
before the engine change.

### 4b.4 The trade-off, stated honestly

- **Under DuckDB the horizon barely matters for memory** — the engine streams
  row groups and never holds the table (§2.3). It still buys three things:
  (i) *refresh cost and invalidation granularity* — partition-vector keys are
  what make an hourly manifest publish cheap; with today's scalar dataVersion a
  one-day rewrite invalidates every snapshot of every board and re-runs all 52
  endpoints; (ii) *Ask latency on cold partitions* — a 120-partition question
  over Tigris pays first-byte per file (§7, third bullet); the horizon is the
  boundary between "resident or volume-synced, 50 ms" and "cold, seconds", and
  it should be set by observed demand, not guessed; (iii) *correctness of
  since-the-beginning metrics* — the derived-aggregate rule fixes
  `new_vs_returning` and `customer_type`, which are wrong at the window edge
  today under *either* engine, and it must land before any horizon
  truncation.
- **Where it pays most:** the status-quo pandas service, this month. Bounding
  `_web_event_base` to 60 days is the last large memory lever that needs no
  engine change (≈ −400 MB settled at 1×, ≈ −2 GB at 5×), and the
  `inventory_snapshot` / `sales_sku_day` bases shrink by more in relative
  terms. Second: refresh planning once data leaves the image (Phase 2) —
  without partition-scoped invalidation, hourly ingestion re-materialises the
  whole catalog every hour.
- **Where it pays least:** as the long-term memory strategy. It halves a
  number whose slope is the problem; §3's decision stands.
- **Costs:** a declaration that must be kept honest (the parity test is the
  guard, and `_cached_frame`'s history shows why a rulebook alone is not);
  per-day files bring the dictionary / `observed=False` shape risk into every
  board, not just journeys; and the actions scan's 168-day demand has to be
  either honoured (horizon 168 for `fact_web_event`, or those windows served
  cold) or trimmed at the policy — a founder decision, flagged here rather
  than made.

---

## 5. Question 4 — target architecture

### 5.1 Volume assumptions (explicit)

| Table / stream | Today | ×5 (planning figure) | Cadence | Notes |
|---|---|---|---|---|
| Web events (`fact_web_event`) | 3.34 M / 120 d ≈ 28 K/day, 83 MB | ≈140 K/day; 17 M / 120 d ≈ 0.4 GB; 2-yr retention ≈100 M rows ≈ 2.5 GB Parquet | hourly | Shopify Web Pixel / analytics export; day-partitioned |
| Event items | 2.23 M | ≈11 M / 120 d | hourly | child of events |
| Orders / order lines (Shopify Admin API + webhooks) | 621 K lines / 540 d | ≈3 M lines / 540 d; ≈6 K lines/day | hourly (webhooks give minutes) | authoritative sales ledger |
| POS sales (`sales_sku_day` grain today) | 546 K rows | ≈2.7 M rows/yr | hourly during trading hours | source system TBD; expect a per-bill line export |
| Inventory snapshot | 748 K (SKU × store × day) | ≈3.7 M / yr | daily (hourly only if the POS exposes on-hand live) | |
| Customers / visits | 1.02 M visits, 45 K customers | ≈5 M / 225 K | daily | |
| Dimensions (SKU SCD2, store, date, vendor) | <1 MB | <5 MB | daily | |
| Founder's Postgres databases | unknown | assume ≤10 M rows total | daily | read via DuckDB `postgres` scanner or nightly extract |
| **Whole universe on disk** | **139 MB** | **≈1–3 GB** | | comfortably single-node |

Working-set rule of thumb under the target: DuckDB scans the partitions a
question touches; a 7-day question on ×5 events reads ≈25 MB of Parquet, a
120-day one ≈400 MB, both streamed under `memory_limit`. Process RSS is
dominated by the result LRU and Python overhead, ≈0.5–1 GB, on a 2 GB VM.

### 5.2 Diagram

```mermaid
flowchart LR
  subgraph SRC[Sources]
    SH[Shopify Admin API + webhooks<br/>orders · customers · products]
    PX[Shopify Web Pixel / analytics<br/>events]
    POS[POS / store system<br/>bills · on-hand]
    PG[(Founder's Postgres DBs)]
  end

  subgraph ING[Ingestion — Python job, Fly Machine or GitHub Actions cron]
    L[land raw → Tigris<br/>raw/&lt;source&gt;/&lt;table&gt;/dt=YYYY-MM-DD/*.parquet]
    S[stage → typed, deduped, SCD2 dims<br/>staging/&lt;table&gt;/dt=…/*.parquet]
    A[aggregates → agg_trading_day etc.<br/>existing gen_aggregates logic, per day]
    M[manifest.json<br/>per-table version + row counts + max date]
    L --> S --> A --> M
  end

  subgraph DS[Data service — FastAPI, one Fly app, 2 GB]
    D[(DuckDB in-process<br/>views over Tigris/local Parquet)]
    R[metric_registry — 78 Python fns<br/>frames now = SQL results]
    X[/POST /data/metric<br/>simple · ratio · registry/]
    V[/GET /data/version<br/>= hash of manifest + code/]
    C[result LRU<br/>key = fn+args+dataVersion]
    X --> R --> D
    X --> D
    R --> C
  end

  subgraph API[api-server — Node, Neon Postgres, Tigris]
    MAT[materialization worker<br/>snapshots per canonical_key + dataVersion]
    ASK[Ask Munim planner → ≤8 metric calls<br/>RCA ≈40 calls]
    MR[(metric_result<br/>durable tier, optional)]
    SNAP[(materialization_snapshot<br/>+ payload bytes in Tigris)]
  end

  UI[Boards · Pulses · WhatsApp digest]

  SH --> L
  PX --> L
  POS --> L
  PG --> L
  M -.new version.-> V
  D <-.reads.-> S
  D <-.reads.-> A
  V --> MAT
  MAT --> X
  MAT --> SNAP --> UI
  ASK --> X
  C <--> MR
  ASK --> UI
```

### 5.3 Layer by layer

**Ingestion — custom Python with `dlt` for the API sources, not a hosted ELT
tool.** Reasons: the destinations are Parquet files in a bucket the repo already
owns; Fivetran/Airbyte Cloud price per row/connector and land into a warehouse
you would then have to extract from; `dlt` has a maintained Shopify source
(orders/customers/products, incremental by `updated_at`) and writes Parquet to
S3-compatible storage natively, with schema evolution and state kept in the
bucket. POS and the founder's Postgres are plain `pandas`/`pyarrow` or DuckDB
`postgres_scanner` extracts on a cursor column. Pattern: **landing raw
(immutable, as received) → staging (typed, deduped, SCD2 applied) → marts/aggs
(today's `agg_*` tables, built per day, not whole-history)**. Incremental loads
rewrite only the affected `dt=` partition(s); a Shopify order edited three days
later rewrites three days' partitions — cheap at these sizes. Each run ends by
writing `manifest.json` atomically (write to a temp key, then copy), listing
every table's version hash, row count and max date. Run as a Fly Machine on a
cron (hourly for events/orders/POS, daily for the rest) or as a GitHub Actions
schedule like `schedule-tick.yml`; secrets stay in Fly.

**Ingestion, additions after §4b.3b/§4c (8-Sep).** Every source declares
its `settling_days` in the pipeline config (events 1, Shopify orders 3–7,
Meta insights ~7 because conversions attribute late, snapshots 1); a run
rewrites only the partitions inside that window plus any partition the
source reports as changed. Sources beyond Shopify use the same tool: Meta
via `dlt`'s verified Facebook Ads source (campaigns, ad sets, insights by
day → one campaign-day fact joined to the existing campaign dimension),
the founder's own Postgres databases via the SQL-database source, the POS
via the SQL, filesystem or REST-API source depending on what it exposes.
The same job maintains the derived since-the-beginning tables (first seen
per client, first purchase per customer, first sale per SKU — §4b.1) and,
as the last step of each run, the **day-aggregate layer** (§4b.3b): the
metric-day cube for every settled day it produced, built by running the
same metric functions per day, so settled history is never re-read from
raw rows afterwards.

**Storage/format — Parquet in Tigris, Hive-partitioned by day for facts,
single files for dims/aggs.** Keep the star schema and the dtype discipline
(`docs/features/v3-table-dtypes.md`) — DuckDB reads dictionary columns just as
happily, and pandas fallbacks still benefit. Target 64–256 MB per file, one row
group per ≈1 M rows so predicate pushdown on `event_date` prunes. The day
partition is also the unit of the manifest's version vector and of the horizon
rule (§4b.3 (2)): what is resident or volume-synced is the demand-derived
horizon, and older partitions are read cold on demand (§4b.3 (4)). The data
service either reads Tigris directly through DuckDB `httpfs` (simplest) or
syncs the current manifest's files to a Fly volume on version change (faster
scans, one more moving part) — start with direct reads and measure. **Delete
`COPY data/ /app/data/` from the Dockerfile**; the image becomes code only, and
`git` stops carrying data. The generator scripts stay as the *synthetic* source
for dev and demos, writing to the same layout.

**Transformation — Python metric functions stay the contract; SQL becomes how
they are implemented.** Do not adopt dbt now. dbt would introduce a second
metric definition language next to `schema.ts` + `metric_registry.py`, and the
one-computation rule is enforced today by *function identity* (the tile and Ask
call the same Python), which dbt models do not give. Instead:

- The `simple` + `ratio` specs (81 after the retirement) are already declarative; `_run_simple`
  compiles them to one DuckDB `SELECT … WHERE … GROUP BY` (virtual dimensions
  become CTEs; `sameWeekdayWindowDays`/`baselineWindow` become window
  expressions). Zero changes to `schema.ts`.
- Each of the 78 registry functions keeps its signature
  `(dimension, filters, date_range)` and its `inputs: [...]`. Its body moves
  from "pull frames, reduce in pandas" to "one SQL statement (or a small
  pipeline of CTEs) returning the *already-reduced* frame, then finish in
  pandas". The greedy transfer loop and journey-role logic stay Python over a
  few-thousand-row result. Migrate in the order of frame size: Web Flow first.
- Where a piece of logic must be shared by many functions (the funnel stage
  definitions, the "ranged and selling" rule in `v3.stockout_rows`), express it
  once as a DuckDB **view or macro** created at startup in
  `artifacts/data-service/semantic/` — SQL files checked in next to
  `manifest.py`. That directory becomes the semantic layer's *executable* half;
  `schema.ts` stays the *declarative* half Ask plans against, and
  `check:metric-registry` continues to tie the two.

**Serving — same API shape, with the §4c split inside the executor.** A
request's window is cut at the metric's settling boundary: the settled part
is read from the day-aggregate layer, the unsettled part is computed live
by DuckDB over the recent partitions, and the two are combined only for
metrics that decompose by day (others compute whole and cache once
settled). Callers — boards, pulses, Ask, RCA — never choose; the dictionary
does. `/data/v3/*` board endpoints, `/data/metric`,
`/data/version`, the 409 middleware and the materialization worker are all kept.
`dataVersion` becomes `sha256(manifest.json bytes + compute_version)`; the
manifest additionally exposes per-table versions so the result cache (§4) and
`_cached_frame`'s `file_sources` keying survive unchanged in spirit; its
per-partition versions give the result cache its effective-version key
(§4b.3 (2)).

**Freshness signalling.** The chain already exists and needs no redesign:
manifest write → `/data/version` changes within 10 s → scheduler's `version`
lane opens a generation (`scheduler.ts`) → worker recomputes required keys
(under §4b.3 (3): only those whose effective version changed, ordered by
consumer deadline) → `board_generation` completes → boards flip, pulses pin
the version. Two
additions: `X-Data-As-Of` should come from the manifest's per-table max date
(so an hourly orders table and a daily inventory table each report their own
as-of), and the "hot plane" from the 21-Aug decision becomes *unnecessary as a
separate system* if orders/POS land hourly — the "Now strip" is just a metric
with `dateRange {lastNDays:1}` over an hourly-refreshed partition, composed
against the precomputed baseline exactly as that decision prescribed.

**Cost estimate (monthly, order of magnitude — verify on the vendors'
calculators before budgeting).**

| Item | Today | Target |
|---|---|---|
| Data service VM | shared-cpu-4x / 8 GB ≈ $45–60 | shared-cpu-2x / 2 GB ≈ $10–15 (×2 if a second worker) |
| Ingestion compute | none | Fly Machine scheduled, minutes/hour ≈ $3–8 |
| Object storage | Tigris, MBs | 5–20 GB with history ≈ $1–3 |
| Neon | current plan | unchanged; `metric_result` is MBs |
| Warehouse | none | none (MotherDuck ≈ $25+ only if ever needed) |
| **Net** | | **lower than today**, because the 8 GB VM goes away |

## 6. Phases (brief)

**Phase 0 — code only, no new infrastructure.**
Retire the legacy CSV universe (everything onto v3; `brand_reach` removed).
Put DuckDB under the executor and the heavy Web Flow builders behind an
engine flag with the parity harness; pandas stays only for procedural
last-mile work on reduced results. Metric caching only where measured cost
warrants it, default live (§0.8). Exit: every board and card renders on the
dev app, route bodies unchanged, memory probe re-run.

**Phase 1 — data and sources.**
Data out of git and the image: Parquet in the bucket, one partition per day,
a manifest with per-partition versions and `settling_days = 7` per source;
the service reads the manifest for its data version, so a refresh is a file
publish, not a deploy. Then the day-aggregate layer and the refresh planner
over the existing version lane. First real source by email (report
attachment → raw partition → staging); Shopify via `dlt`, Meta via its
Facebook Ads source, POS and the founder's databases via the SQL/REST
sources after that. Gated by cost and need, in that order.

Everything else in this document is reference for those two phases, not a
separate deliverable.

**Status and next steps (8-Sep-2026).** Phase 0's first half is done: the
legacy CSV universe is retired on dev (`00d8a01`), every board and card
renders, two pre-existing card bugs found on the walk are fixed. What is
left, in order, each its own branch with the parity harness as the gate
(retired 8-Sep evening with the pandas engine — see step (4) below; the gate
is now the committed goldens, `scripts/goldens.py`):

- *Phase 0 remainder — DuckDB.* (1) `METRIC_ENGINE` flag; simple/ratio specs
  compiled to SQL over `read_parquet`; parity over the eval bank's metric
  calls and the 46 catalog endpoints. (2) The heavy Web Flow builders
  (`_web_event_base`, `_enriched_funnel_events`, journeys, `_sku_event_join`)
  return reduced frames from SQL; `WEB_FLOW_FRAME_CACHE_MB` lowered;
  `mem_probe.py` re-run. (3) Inventory and Product builders when next
  touched. Exit: the "no pandas over fact tables" guard extends to every
  fact table; settled RSS under 1 GB.

  **Landed on `feat/duckdb-engine` (8-Sep).** Step (1) is done and the parity
  gate exists: `engine.py` + `metric_sql.py` compile every `simple`/`ratio`
  spec whose table is a Parquet file to one `SELECT` over `read_parquet` —
  filters, the whole `dateRange` grammar, dimensions, `month`, `preAggregate`,
  `sameWeekdayWindowDays` (occasion exclusion and thin-pool fallback
  included), both virtual-dimension kinds. `scripts/parity.py` ran all 81 of
  them over a 1,050-call grid under each engine: **1,049 answers identical, 0
  mismatches**, the one exception an AVG differing in its sixteenth
  significant digit; **2,677 s / 1,300 MB peak on pandas against 95 s / 701 MB
  on DuckDB**, and all 46 board-catalog endpoint bodies byte-identical flag-off
  against flag-on. The 27 metrics that fall back do so for structural reasons
  — a v3.py derived table or a CSV has no Parquet file to read — not for
  correctness ones. Full run in `docs/features/duckdb-parity-2026-09-08.md`;
  the engine's contract is in `docs/features/metric-frame-caching.md`
  ("Engine").

  **Step (2) landed on `feat/duckdb-webflow-builders` (8-Sep).** Every Web
  Flow builder that read `fact_web_event` through the pandas base frame now
  answers from one statement (or a small CTE pipeline) over `read_parquet`:
  the session funnel, journeys, the three technical-experience builders, the
  five payment ones, the search funnel and its baseline, the two KPI series
  and the net-sales identity. With the flag on, **no board route builds
  `_web_event_base`, `_enriched_funnel_events`, `_web_event_item_frame` or
  `_sku_event_join` at all** — asserted, not hoped, by
  `tests/test_no_fact_table_in_pandas.py`, which walks the nine routes with
  the builders instrumented. The frame cache after a board pass falls 988 MB →
  263 MB and `WEB_FLOW_FRAME_CACHE_MB`'s default follows it to 1024 under
  DuckDB (3072 under pandas, unchanged). `fact_order_line` went the same way —
  its four Web Flow shapes (window totals, per-date totals, the table's own
  max date, net sales per online order) are one statement each — so the only
  fact table the board pass still decodes is `fact_site_probe_minute` (17 MB).
  `mem_probe.py`, same nine routes:

  | | boot | warm | seq | seq peak | conc | overall peak |
  |---|---|---|---|---|---|---|
  | pandas | 1016 | 1283 | 1452 | 1811 | 1459 | 2016 MB |
  | duckdb | 189 | 517 | 821 | 903 | 778 | 914 MB |

  **Settled RSS is 778 MB and the peak is 914 MB — both under the "1 GB"
  exit**, and it is the peak that OOM-kills a Fly VM. The gate is
  `scripts/webflow_parity.py`: 546/546
  registry-grid calls identical, 49/49 builder frames identical cell for cell,
  15/15 route bodies byte-identical, and no fallbacks — that last check
  exists because a builder that raises and runs pandas instead agrees with
  pandas perfectly, which is the one failure a two-engine comparison cannot
  see (it hid a `_quantile_metric_sql` that never executed a statement).

  What still reduces in pandas on that pass: `fact_site_probe_minute` alone
  (518K rows, 17 MB), named in the allowlist. Inventory and Product builders
  are step (3). The flag still defaults to `pandas`; flipping `DEFAULT_ENGINE` is
  a founder decision, not a code change.

  **Step (3) landed on `feat/duckdb-all-builders` (8-Sep evening) — Phase 0
  step 3 is complete.** The nine-route Web Flow pass was one board of six;
  a pass over all 48 board-catalog endpoints still decoded five more facts.
  Ranked by what they held (`memory_usage(deep=True)`, one in-process pass):
  `fact_order_line` 88.8 MB, `inventory_snapshot` 34.4, `customer_visits`
  31.1, `sales_sku_day` 29.2, `forecast_sku_day` 25.2,
  `fact_site_probe_minute` 17.3, then `agg_trading_hour` 5.4 and `footfall`
  3.3. Every one above 100,000 rows is now a reduced read through the new
  `sql_reduce.frame` helper — one statement over
  `read_parquet(engine.parquet_source(t))`, a pandas tail over a
  few-thousand-row result, and a recorded fallback. The same pass now holds
  **10.0 MB** of decoded tables against 238.6, and its largest is
  `agg_trading_hour` at 77,195 rows.

  `scripts/mem_probe.py --catalog` (all 48 endpoints, sequential then 4-way
  concurrent):

  | | boot | warm | seq | seq peak | conc | overall peak | seq time |
  |---|---|---|---|---|---|---|---|
  | pandas | 915 | 1177 | 1760 | 2056 | 1802 | 2298 MB | 56.7s |
  | duckdb | 198 | 487 | 825 | 906 | 900 | 931 MB | 28.6s |

  **The whole service now settles at 900 MB and peaks at 931 — the §6 exit
  condition, for every board rather than one.** The "no pandas over fact
  tables" guard extends with it: `tests/test_no_fact_table_in_pandas.py` runs
  the 48-endpoint pass with the flag on and fails if any table over 100,000
  rows was decoded, or if any converted builder recorded a fallback. The
  threshold is a row count, not a list of names, and it also now catches
  `_cache.get("fact_…")` — the spelling v3.py used, which let it decode
  `fact_order_line` while the scan called it clean.

  `scripts/board_parity.py` is the gate for the registry functions and frame
  builders outside Web Flow, the sibling of `webflow_parity.py`: 222
  registry calls, 142 builder probes, one catalog pass per engine with all 48
  bodies compared byte for byte, and a FAIL on any recorded fallback.

  What deliberately stays pandas, each for a stated reason: the `dim_*` CSVs
  and the other small ones (a dimension, and DuckDB's CSV type inference is
  not pandas'); `fact_price_change` (209 rows); `agg_trading_hour` (77,195)
  and `footfall` (65,315), both read as full-history frames, both under the
  guard's bar, 8.7 MB together; and two derived builders, `campaign_send`
  and `agg_customer_week` — a per-recipient conversion-window join and a
  per-visit gap history with a 78-week trailing scan, neither a
  one-statement shape, both Ask-path only and off every board route.

  **Step (4), the same evening: the pandas engine is retired. Phase 0's exit
  condition is met.** The flag flipped to `duckdb` in the morning; the
  fallback list was what still kept the pandas path alive as "the contract",
  so it was closed rather than lived with. Measured before: **491 fallback
  calls over 60 reasons** across a 1,102-call grid (the 1,050-call spec grid,
  the Ask battery's 35 distinct metric-call shapes, 17 join shapes). After:
  **zero**, with all 1,102 answers and error strings identical.

  Four causes. 190 calls were "the table is not a single Parquet file" —
  `engine.relation()` now resolves EVERY v3 table to SQL, a CSV or small
  derived frame copied once into the in-memory DuckDB and `campaign_send`
  (319,596 rows) as a view over its definition. 61 were never fallbacks at
  all: the compiler declined, pandas ran and raised its own 400, and the
  caller got that — those raise the same 400 directly now. The one-hop join
  compiles, both of its guards being one aggregate over the right-hand
  dimension rather than the pandas validation they were argued to be. And
  `campaign_send`'s detail route stopped decoding 319,596 rows to answer for
  one campaign.

  With nothing needing pandas, `METRIC_ENGINE` stopped being a switch (read
  and ignored with a startup warning for one release, because it is set in
  `fly.data-dev.toml` and may be a Fly secret), and the pandas bodies went:
  1,897 lines, including `_web_event_base` (347 MB), `_enriched_funnel_events`
  (198 MB), `_web_event_item_frame` (108 MB) and `_sku_event_join`. Four
  builders that were still whole-table pandas had to become SQL for the new
  `v3.PANDAS_ROW_LIMIT` to hold — `product_journey_role`,
  `product_stock_context` (`merge_asof` → `ASOF LEFT JOIN`),
  `agg_customer_week`'s read of the 1M-row visit fact, and
  `/customers/segments`.

  That limit is what turns "no pandas over fact tables" from a guard test into
  an invariant: `_V3Cache` REFUSES a table at or over 100,000 rows and names
  the alternative. A row count, not a list of names.

  `scripts/mem_probe.py --catalog` on the final tree, all 48 endpoints:

  | phase | settled | peak |
  |---|---|---|
  | boot (ready 1.5 s, first answer +0.05 s) | 200 MB | 236 MB |
  | warm-up settled (27 s) | 490 MB | 883 MB |
  | one sequential pass | 792 MB | 980 MB |
  | 4 concurrent passes | 892 MB | 908 MB |
  | 8 concurrent passes | 920 MB | 1,033 MB |

  Against **1,828 MB settled / 2,284 MB peak** on pandas the same morning. The
  8-concurrent column is new: with the GIL no longer the ceiling it is worth
  knowing, and it says the machine absorbs ~384 requests in flight for
  +141 MB. Sizing is proposed in `fly.data-dev.toml` (applied: 3072 MB,
  `DUCKDB_MEMORY_LIMIT=768MB`, `DUCKDB_THREADS=2`) and `fly.data-prod.toml`
  (commented, for the founder: the same env, 3072 MB, and concurrency back to
  the 16/32 that was halved after an OOM at 5.9 GB resident — the same load is
  1.0 GB now).

  The parity harness went with the engine it compared against
  (`scripts/parity.py`, `webflow_parity.py`, `board_parity.py`). Its verdict
  was captured first and is committed instead: 48 catalog bodies byte for
  byte, a 60-call metric grid, 768 registry calls, 38 compiler-feature cases
  (`scripts/goldens.py`, `tests/test_goldens.py`,
  `tests/test_metric_compiler.py`). Anything that moves a number moves a
  fixture in the same commit.
- *Phase 1 — data and sources.* (1) Bucket layout + `manifest.json` (per
  partition version, rows, max date); generators write there; the service
  reads the manifest for `dataVersion`; Dockerfile drops `COPY data/`.
  *Manifest half done 8-Sep* (`docs/features/data-manifest.md`): per-table
  sha256/rows/dates/`settlingDays` published by `scripts/build_manifest.py`,
  read by `/data/version`, `dataVersion` unchanged by construction,
  `v3.table_files` as the partition seam; bucket and partitions still open.

  **`data/v3` became one format on 8-Sep** (`feat/v3-one-format`): five files
  nothing read were deleted and the last thirteen CSVs were converted in place
  from the exact pandas frames the service already held, so DuckDB reads every
  table natively and no CSV parsing, `read_csv_auto` dtype guessing or
  line-ending behaviour is left anywhere — the goldens stayed byte-identical
  through it. That removes two of the bucket step's dependencies before it
  starts: a bucket object needs one reader, and `dataVersion` can no longer
  differ between a Windows checkout and the Linux image.

  **Also landed 8-Sep on `feat/derived-sales-schema`, ahead of the bucket:** the
  four Sales aggregates and `dim_customer.first_purchase_date` are no longer
  hand-built frames but SQL in `artifacts/data-service/semantic/`, run through
  DuckDB and published by `scripts/build_derived.py`
  (`docs/features/derived-sales-tables.md`) — the §5.3 "Transformation"
  direction ("SQL becomes how they are implemented", views and macros checked
  in under `semantic/`) applied to the tables that most needed it, since
  `agg_trading_day` was built from an unpublished `sales_line` intermediate and
  had drifted 15% from `sales_sku_day` behind `fix_margins.py`. The same
  callables take a date window, so the §4c unsettled tail is `build(start=…)`
  rather than a second implementation, and the reconciliation checks that would
  have caught the drift now run in the suite.
  (2) `settling_days = 7` per source in the manifest; effective-version
  keys in the read-through so a restated day invalidates only what touched
  it. (3) Day-aggregate layer for the metrics whose measured cost warrants
  it (start with the RCA's 40-call set), executor split per §4c. (4) Email
  source: inbox pickup, attachment parser, raw partition, staging; then
  `dlt` Shopify, Meta, POS, own DBs. Each source: reconciliation report as
  the exit test.

## 7. Risks and open questions

- **DuckDB semantics vs pandas semantics.** `groupby(observed=False)` over
  categoricals emits empty groups that SQL will not (`v3-table-dtypes.md`'s
  phantom-row bug in reverse). The parity harness in step 1 is the guard; where
  a tile deliberately shows zero-rows-for-every-category, the SQL needs an
  explicit dimension spine (`dim_date`, `dim_store` cross join).
- **Windows dev loop.** DuckDB wheels are fine on Windows; `httpfs` against
  Tigris from a laptop needs the same S3 credentials the api-server has in
  `.env` (`munim-worktree-env`: worktrees have no `.env`).
- **Reading Tigris directly vs a local volume.** Fly iad ↔ Tigris is fast, but
  first-byte latency per file matters when a question touches 120 partitions;
  measure before choosing; a volume sync keyed by manifest version is the
  fallback.
- **Legacy CSV universe.** `reader.py`'s five CSVs remain pandas; Phase 0 must
  not accidentally route a legacy-table spec through DuckDB (the two-universe
  rule is enforced by `_metric_table_df`'s v4-first resolution today — keep it).
- **GIL and DuckDB.** DuckDB releases the GIL during query execution, so the
  single-process service gains real parallelism for the SQL part; the pandas
  tail of each registry function does not. `--workers` becomes less necessary,
  not more.

---

## Appendix — files this review is based on

Data service: `artifacts/data-service/{v3.py, main.py, metric_registry.py, product.py, reader.py, web_flow_routes.py, date_window.py, Dockerfile, requirements.txt}`, `artifacts/data-service/metrics/{web_flow.py, inventory.py, input_metrics.py, pricing.py, stock_movement.py}`, `artifacts/data-service/virtual_dims/customer.py`, `artifacts/data-service/semantic/manifest.py`, `artifacts/data-service/scripts/{mem_probe.py, build_agg_stockout_day.py}`, `artifacts/data-service/tests/test_web_flow_perf_regression.py`.
Docs: `docs/features/{metric-frame-caching.md, v3-table-dtypes.md, materializations.md, ask.md}`, `SEMANTIC.md`, `README.md`.
api-server: `src/features/materializations/{schema.ts, store.ts, object-store.ts, data-version.ts, board-catalog.ts, consumer-catalog.ts, scheduler.ts, generations.ts}`, `src/features/ask/{metric-tool.ts, planner.ts, rca-engine.ts, metric-context.ts, seed-metric-dictionary.ts}`, `src/features/ask/semantic-layer/{schema.ts, metrics-registry.ts}`, `src/features/boards/board-specs.ts`, `src/features/pulse/{pulse-registry.ts, scheduler.ts}`, `src/features/actions/scan/registry.ts` (§4b), `src/lib/object-storage.ts`.
Hosting: `fly.data-prod.toml`, `fly.data-dev.toml`, `fly.intelligence-prod.toml`, `.github/workflows/{deploy-prod.yml, schedule-tick.yml}`.
Generators: `scripts/{gen_dimensions.py, gen_facts.py, gen_aggregates.py, gen_web_flow.py (WEB_TRACKING_DAYS, §4b.1), gen_returns.py, gen_price_history.py, forecast_model.py}` and the other nine `to_parquet` writers.
Prior decisions: `.agents/memory/{v3-shared-frames.md, v3-board-load-performance.md, snapshot-consistency.md, ask-demo-snapshot.md}`, `~/.claude/projects/…/memory/{munim-future-plans.md, munim-rca-concurrency-ceiling.md, munim-schema-change-ensure-schema.md, munim-tests-hit-live-db.md, munim-prod-outage-7sep.md}`, `~/.claude/skills/munim-add-metric/SKILL.md`.
