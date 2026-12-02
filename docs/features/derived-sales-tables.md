# Derived Sales tables

**8-Sep-2026.** The four Sales aggregates and `dim_customer.first_purchase_date`
are *derived* from published tables by SQL checked into
`artifacts/data-service/semantic/`. Nothing computes them a second time.

## Why

`agg_trading_day` (and `agg_trading_hour`, `agg_trading_period`,
`agg_store_league_day`) were built by `scripts/gen_aggregates.py` from an
intermediate `sales_line` frame that was **never published** — it exists nowhere
on disk or in git. Two things followed:

1. **They could not be rebuilt.** The generator would not run.
2. **They were stale.** `scripts/fix_margins.py` rewrote discount and COGS on
   `sales_sku_day` and ended with "then re-run gen_aggregates.py", which never
   happened. Store-day gross sales and units still reconciled, but network
   discount read ₹8.7 Cr against the SKU fact's ₹69 Cr and net sales ₹379 Cr
   against ₹319 Cr. 30 semantic specs and the Sales board read the aggregate
   while the SKU/category registry functions read `sales_sku_day`, so Ask Munim
   could answer "net sales" 15% apart depending on which table a question
   resolved to.

The published `sales_sku_day` is the truth. The aggregate now follows it by
construction.

## What is derived from what

| Table | Definition | Sources |
|---|---|---|
| `agg_inventory_day` | `semantic/agg_inventory_day.sql` (9-Sep-2026) | `inventory_snapshot` (latest snapshot), `dim_sku` (is_current, `occasion_tag` → perishable) |
| `agg_trading_day` | `semantic/agg_trading_day.sql` | `sales_sku_day` (money, units), `footfall` (bills, physical stores), `fact_order_line` (bills, `web`), `forecast_sku_day` |
| `agg_trading_hour` | `semantic/agg_trading_hour.sql` | the same store-day totals, plus `footfall` / `fact_order_line` for the hour shape |
| `agg_trading_period` | `semantic/agg_trading_period.sql` | the same store-day totals |
| `agg_store_league_day` | `semantic/agg_store_league_day.sql` | the same store-day totals + `dim_store` (current rows) |
| `dim_customer.first_purchase_date` | `semantic/dim_customer.sql` | `fact_customer_visit` |

`semantic/store_day.sql` is the shared CTE chain the four Sales statements open
with, so "what a store sold on a day" has exactly one definition:

* **money and units** — `sales_sku_day` summed to store-day.
* **bills** — `footfall`'s hourly counts summed to the day for the eleven
  physical stores (`footfall` has no `web` rows), and distinct online
  `fact_order_line.order_id` per `order_date` for `web`. Both reproduce the
  previous published values exactly.
* **forecast** — `forecast_sku_day` rolled up per store-day. The stored column
  used to be ~29% higher (an older forecast run `gen_aggregates.py` never picked
  up); it now matches `forecast_store_day` and `forecast_network_day` cell for
  cell.

Grain rows are unchanged: one per store (including `web`), the two channels
`STORES` and `web`, and `NETWORK`. Ratios, `gross_profit_inr` and the two
weekday baselines carry the same formulas as before, with one correction — the
baseline partitions by `(grain_level, store_id, weekday)`.

**Since the level change (6-Oct-2026, founder decision).** A member whose sales
jumped to a new level — located on its own daily net sales by
`change_points.detect`, the detector the anomaly gate's regime and RCA's locate
step use — has a floor: the last day of the most recent change. Its weekday
baseline uses only days on or after the floor (the four-weekday frame stays;
days before the floor inside it count for nothing). While fewer than two same
weekdays exist since the change, the baseline is the mean of the preceding
seven days since the change, as the gate's `trailing_7` candidate; with fewer
than three of those it is NULL — no baseline yet, never a figure from the old
level. Two columns say which: `baseline_since` (the floor date) and
`baseline_basis` (`weekday` / `level` / NULL). `derived_sales.build` runs the
one statement twice — the whole history with no floors to locate the changes
(`derived_sales.level_floors`), then the asked window with the floors in the
`derived_level_floors` table. A universe with no located change is byte for
byte what it was, plus the two columns. On PilotStore the floor is 17-Jul-2026
(the 9–17 Jul step-up, ×6): Friendship Day's window read ₹5.58L against a
₹2.67L baseline from June and early July before this; after it the baseline is
from the new level. The pandas original
partitioned by `(store_id, weekday)` alone, which put `web`'s store row and its
identical channel row in one series and made every web baseline a median over
each day counted twice (486 of 540 rows wrong; the first baseline fired four
days early).

## The hourly rule

> A store-day's total is split across the trading hours 10:00–20:00 in
> proportion to that store-day's **own published hourly demand** — `footfall.bills`
> for the physical stores, distinct online orders by `order_created_at` hour for
> `web` — with a largest-remainder rounding so the integers sum back to the day
> total exactly. The same rule applies to net sales, bills and units.

One rule, three measures, and it makes the table rebuildable from published
tables like the other three. The alternative considered was rescaling the
existing hourly `net_sales_inr` to the new day totals; it was rejected because
it would have kept `agg_trading_hour` an un-rebuildable artifact of the lost
`sales_line` — the exact problem this work removes — and it cannot serve a live
tail, where hourly demand arrives but a prior hourly aggregate does not.

What it preserves:

* **The sum-to-day identity**, which `schema.ts` declares for `v4_trading_hour`
  ("sums to the v4 daily total") and which every pacing card divides by.
  Guaranteed by the largest-remainder allocation, not by luck.
* **Physical hourly bills, cell for cell** — the total × `bills_h` ÷ Σ`bills_h`
  is `bills_h`, so `/data/v3/pulse/store-hourly` sees exactly what it saw.

What it changes:

* **Physical hourly net sales** track the old curve closely: r = 0.93 against the
  old per-store-day revenue share, mean |Δshare| 1.06pp, and per-hour mean shares
  within 0.03pp. What is lost is per-store-day revenue-per-bill variation, which
  no published source records.
* **`web`'s hourly curve changes materially, and for the better.** `sales_line`
  had given the online channel the same evening peak as a shop floor (peak
  18:00); the real order timestamps peak at 14:00–15:00. 84.3% of online orders
  fall inside 10:00–20:00; the shape is taken from that slice and renormalised,
  so the hour axis every consumer draws stays 10:00–20:00 and the day total is
  still the whole day's.

## How to publish

```
python artifacts/data-service/scripts/build_derived.py            # write + manifest
python artifacts/data-service/scripts/build_derived.py --dry-run  # report only
python artifacts/data-service/scripts/build_derived.py --only agg_trading_day
```

Run it after **any** generator or fix script that touches sales, footfall,
online orders, the forecast, the store dimension or the visit fact. It writes
each Parquet atomically (temp file beside the target, then `os.replace`),
reports what each table's values move by, and republishes `manifest.json` last
(see [data-manifest.md](data-manifest.md)).

`scripts/gen_aggregates.py` calls the same definition — it does not restate it —
so the full generator chain stays a single command and cannot drift from the
publish path. It points `DATA_V3_DIR` at its `--out` first, so it can never
build from `data/v3` while writing somewhere else.

## Runtime reads are unchanged

`v3.get_table("agg_trading_day")` still reads `data/v3/agg_trading_day.parquet`,
and `v3.table_path` still resolves it to that file, so the DuckDB metric path
keeps reading Parquet. The four builders are registered in `v3._DERIVED` only as
the fallback for a runtime that has the code but not the file; `get_table` and
`table_path` prefer a published file whenever one exists. Deriving per request
would decode `sales_sku_day` on every call — publishing keeps that cost at
publish time, which is where the architecture doc puts it.

`engine.run_sql` runs these statements on the process-wide DuckDB connection.
That used to need saying — `METRIC_ENGINE` governed which engine the *metric
executor* used for a `simple`/`ratio` spec and said nothing about how a table
was BUILT, and these four were SQL under either value. The distinction has
stopped mattering: the pandas engine was retired on 8-Sep-2026 and the flag is
read and ignored (`docs/features/metric-frame-caching.md`, "Engine"). What
still holds is the reason it was worth saying — these statements have no
pandas twin to fall back to, which is the point of having one definition. A
deployment without the `duckdb` wheel cannot publish these tables and, since
the retirement, cannot serve anything at all.

## The live tail

`derived_sales.build(table, start=..., end=...)` bounds the days **emitted**.
The source scan reaches `BASELINE_LOOKBACK_DAYS` (28 = 4 same-weekdays) further
back than `start`, so the weekday baseline of the first emitted day is the value
a full rebuild gives — asserted by
`tests/test_derived_sales.py::test_a_windowed_build_matches_the_full_build_on_the_days_it_emits`.

That is the hook for the architecture doc's §4c split: the unsettled window is
`build("agg_trading_day", start=today - settling_days)`, the same definition
rather than a second one. `agg_trading_period` is anchored on the last day of
sales and always spans whatever its eight windows need, so it ignores `start`.

## Bill lines: `sales_line` (9-Sep-2026)

`sales_line` is the bill-level fact the generator always produced and never
published: one row per SKU line on a bill, 4,841,831 rows over 1,995,837
bills. It is now `data/v3/sales_line/` — nineteen monthly Parquet parts (66 MB;
one file would pass GitHub's 100 MB limit), the first partitioned table.
`v3.table_files` returns the part list, `engine.parquet_source` hands DuckDB a
list literal, the manifest carries one `sales_line` entry with `partitions`,
and `_V3Cache` refuses it like any fact (`TableTooLargeForPandas`). Nothing
else in the service had to learn about partitions, which was the point of the
seam.

It reconciles with everything above **by construction**, not by luck:

* **units, gross, COGS** — the baskets are a partition of each SKU-day's units
  at list price and unit cost, so they sum to `sales_sku_day` cell by cell.
* **discount** — `scripts/fix_margins.py` step 3 now *allocates* each
  SKU-day's `discount_inr` across its lines pro rata to line gross, with
  largest-remainder rounding, so every (date, store, sku) sums exactly. Until
  9-Sep it drew a second markdown rate per line, which matched the SKU fact
  only in expectation: network discount 0.25% off, single store-days up to 13%.
* **bills** — `footfall.bills` *is* the count of distinct `txn_id` per store
  hour, and `web` bills are `fact_order_line`'s distinct orders, so
  `COUNT(DISTINCT txn_id)` equals `agg_trading_day.bills` for every store-day.

What it adds is the **distribution** of bills, which no rollup carries: median
bill value (₹1,249 on 2026-08-08 network-wide against an ATV of ₹1,483), bills
above or below a threshold, units and lines per bill, bills by hour. The
semantic layer declares it as `sales_line` (`median_bill_value`,
`avg_bill_value`, `bill_count`, `units_per_bill`, `lines_per_bill`,
`line_net_sales`); a 28-day median answers in ~0.3 s.

### Why the visit fact and the campaign rollup were republished with it

An agent regenerating `sales_line` from `gen_facts.py` alone found it agreed
with the *pre-8-Sep* aggregate (+18.9% net, −87% discount against
`sales_sku_day`) and read that as the SKU table being wrong. It was the
regeneration that was on the old money: `gen_facts.py` writes the pre-fix
discount, and `fix_margins.py` is the step that puts both tables on the same
one. Checking that claim showed a second table that had never been re-run
through the fix either:

* `fact_customer_visit` was derived from the *old* `sales_line` partitions and
  renamed on 8-Sep, not rebuilt — its identified spend summed to 63% of current
  net sales, i.e. 53% of the old total, with the same (customer, date) keys and
  segments. Rebuilt from the reconciled lines: ₹2,018.7 M → ₹1,697.8 M
  (−15.9%), keys and `seg` unchanged, so `dim_customer.first_purchase_date`
  did not move.
* `agg_campaign` reads that fact for treated/holdout spend. Republished from
  `scripts/gen_aggregates.py`: conversions unchanged, incremental revenue and
  iROI moved (cmp02, cmp07, cmp10 changed sign). `tests/test_campaigns_v3.py`
  is what caught it.

Ask answers that moved with them: `customer_type` spend, `identified_sales`,
`identified_spend_per_customer`, `treated_avg_basket` — all about a fifth lower,
all now the same rupees the Sales board shows. The goldens were re-captured.

## Regenerating the universe

**16-Sep-2026: one entry point, `scripts/regenerate_universe.py`.** It runs
the full chain below into a *scratch* copy of `data/v3` (never the real
directory — default `%TEMP%/munim-regen-universe`), then prints a per-table
comparison (sha256, row count, schema, and a DuckDB multiset content diff)
against the committed `data/v3`. It never writes to `data/v3` unless you name
tables explicitly:

```
python scripts/regenerate_universe.py                          # compare only
python scripts/regenerate_universe.py --fresh-scratch           # discard and reseed the scratch dir first
python scripts/regenerate_universe.py --publish drop_daily agg_drop_status   # copy just these tables in, then rebuild the manifest
```

Requires a Python with `pandas`, `pyarrow`, `numpy` and `duckdb`. **Since
3-Oct-2026 the forecast is not a step of this chain:** `forecast_sku_day`,
`forecast_store_day` and `forecast_network_day` are derived tables, built by
`build_derived.py` (via `gen_aggregates.py`) with `forecast_engine.py` — one
deterministic engine for legacy and brand data (`docs/features/forecast-engine.md`).
`scripts/forecast_model.py` (LightGBM) and `scripts/rollup_forecast.py` are
retired from the chain and kept only as the record of the model it replaced.
The chain it runs, in order:

```
python scripts/gen_facts.py              --dims <scratch> --out <scratch>   # sales_sku_day, sales_line/, footfall, drop_daily, …
python scripts/fix_margins.py                             --out <scratch>   # re-cost + markdown; allocates line discount
python scripts/reconcile_web_order_lines.py              --data <scratch>  # fact_order_line discount/cogs/net -> sales_sku_day web, per date; native_sales_hourly
python scripts/gen_returns.py                             --data <scratch>  # fact_returns refund value from fact_order_line
python scripts/gen_meta_ads.py            --data <scratch> --out <scratch>  # fact_meta_ad_day spend sized off attributed net sales
python scripts/gen_customer_visits.py                      --out <scratch>   # fact_customer_visit from sales_line/
python scripts/fix_inventory.py                             --out <scratch>   # inventory_snapshot with realistic replenishment failure
python scripts/gen_aggregates.py                            --out <scratch>   # agg_campaign, agg_drop_status; calls build_derived + derived_inventory
python scripts/fix_targets.py                               --out <scratch>   # targets, from the trailing 90-day run rate
python artifacts/data-service/scripts/build_agg_stockout_day.py --dir <scratch>
python artifacts/data-service/scripts/build_manifest.py         --dir <scratch>
```

`gen_facts.py --dims` reads the dimension tables (`dim_sku`, `dim_store`,
`dim_date`, `dim_drop`, `bridge_drop_sku`, `dim_customer`) as fixed INPUTS —
this chain does not regenerate them (nor `gen_web_flow.py`'s web events,
`gen_price_history.py`, `gen_sku_cohorts.py`, `gen_attributes.py` or
`gen_stock_movement.py`'s tables, which are separate, one-off generators
outside this chain).

**28-Sep-2026: `fact_order_line`'s money follows `sales_sku_day`.**
`gen_web_flow.py` reconciles `fact_order_line` to `sales_sku_day`'s web rows
per date, but it was never in this chain, so when `fix_margins.py` rewrote
discount and cogs the order ledger kept the old ones on all 540 days (web net
sales on 2026-08-08: ₹14.9L on Web Flow, ₹11.6L on the Sales board, same 715
orders and gross). `reconcile_web_order_lines.py` now runs right after
`fix_margins.py`: it re-reconciles discount (`_money_reconcile`, bounded to
[0, gross] per line) and cogs (qty × current `unit_cost`) per date and
recomputes net and refund value — orders, lines, gross and every web event are
untouched — then rebuilds `native_sales_hourly`. `gen_returns.py` and
`gen_meta_ads.py` follow because they read the ledger's refund value and net
sales. `tests/test_web_order_line_parity.py` pins the per-date parity.

`gen_facts.py` alone is *not* the universe — its `sales_line`, `sales_sku_day`
and `forecast_sku_day` carry pre-fix values later steps overwrite. The order
above is load-bearing: `forecast_model.py` and `rollup_forecast.py` must run
before `gen_aggregates.py` (which reads `forecast_sku_day` to build the Sales
aggregates), `fix_inventory.py` before `gen_aggregates.py` (which reads
`inventory_snapshot` for `agg_inventory_day`), and `fix_targets.py` after
`gen_aggregates.py` (`targets` is built from `agg_trading_day`).

**One bug fixed to get the chain running at all:** `forecast_model.py`
concatenated `store_id + "|" + sku_id` to build each series' id. Since
`fix_margins.py` now writes `sales_sku_day` with `store_id`/`sku_id` as
`category` dtype (a later, unrelated dtype pass — see
`docs/features/v3-table-dtypes.md`), that raised `TypeError: unsupported
operand type(s) for +: 'Categorical' and 'str'`. Fixed by casting both sides
to `str` first — no value changes, just a dtype the concatenation can handle.

**What a scratch run reproduces, checked 16-Sep-2026:**

* **Bit-identical:** `sales_sku_day`, `sales_line/`, `footfall`, `drop_daily`,
  `comms_send`, `fact_customer_visit`, `inventory_snapshot`, `agg_drop_status`,
  `agg_inventory_day`, `agg_stockout_day`, and every dimension/fact this chain
  treats as an input (untouched, so naturally byte-identical).
* **Content-identical, different Parquet bytes** (same schema, same values,
  different physical encoding — acceptable): `dim_sku`, `footfall`,
  `sku_channel_availability`, `agg_trading_hour`.
* **Same content, different declared type:** `dim_campaign.sent_date` and
  `agg_campaign.sent_date` are `VARCHAR` in the committed files (written
  during the pre-8-Sep CSV era) and `DATE` in a fresh run — same calendar
  dates either way.
* **Row count and schema match; content does not (frozen — see evidence
  below):** `forecast_sku_day`, `forecast_store_day`, `forecast_network_day`;
  `agg_trading_day`, `agg_trading_period`, `agg_store_league_day` (only their
  `forecast_net_sales_inr`/`sales_index` columns, which read from
  `forecast_sku_day` — every actual-sales column is bit-identical); `targets`.

**Why those four are frozen, not just "not yet matched":**

* `forecast_sku_day` is fit by LightGBM (`forecast_model.py`,
  `MLForecast`/`LGBMRegressor(random_state=SEED)`). It is **not
  bit-reproducible even run-to-run in one environment**: two back-to-back
  scratch runs on identical inputs, identical code, identical library
  versions, differed in 3,889 of 470,540 rows (0.8%) — multi-threaded
  histogram training reorders floating-point sums regardless of the fixed
  seed. Row count (470,540) and schema (`horizon`, `price_source` included)
  match the committed file exactly; the values do not, and cannot be forced
  to without pinning `deterministic=True`/single-threaded training *and*
  reproducing whatever `lightgbm`/`mlforecast` versions built the committed
  file (unknown, unrecorded). `forecast_store_day`/`forecast_network_day` and
  the three Sales aggregates' two forecast-derived columns inherit this.
* `targets` is stale, not irreproducible. Its only git history is the 8-Sep
  CSV→Parquet conversion — it was never regenerated by `fix_targets.py`
  against the current (post-`fix_margins.py`) sales universe. Verified
  directly: replaying `fix_targets.py`'s own logic against the **currently
  committed** `agg_trading_day.parquet` (not the scratch one) still fails to
  reproduce the committed `targets.parquet` (all 216 rows differ, by 0.1–3%
  each), while it reproduces byte-identical output whether fed the scratch or
  the committed `agg_trading_day` — proof the generator is correct and
  deterministic, and the committed `targets.parquet` is simply older than the
  rest of `data/v3`. A fresh run is the right numbers for today's data;
  republishing it is a separate decision from this reproducibility check, left
  undone here.

No generator logic was changed to chase a match, beyond the one dtype bug
fix above. `agg_inventory_day` (18-Aug frozen-rollup issue) and
`agg_transfer_candidates` (dead table, deleted) were already resolved before
16-Sep — see the paragraph below.

`agg_inventory_day` looked irreproducible because the committed file was a
frozen 18-Aug rollup of a snapshot that was rewritten afterwards (₹22.85 Cr
against the snapshot's ₹23.70 Cr; Ask's `aged_stock_value` 1% under the board).
It is now derived like the Sales aggregates. `agg_transfer_candidates` had no
reader anywhere — the board and Ask compute transfers live from the snapshot
with the board's own rules — and was deleted.

However you use the chain, run it in a scratch copy, compare it with the
committed tables (`regenerate_universe.py` does both), and publish only the
tables your change owns. The `drop_daily` replenishment fix did exactly that:
it published `drop_daily` and `agg_drop_status`, then rebuilt the manifest.
If your change touches a metric's inputs, also run
`artifacts/data-service/scripts/goldens.py --check` against the published
`data/v3` afterwards (then `--capture`, with the diff in the commit) — that
pins the metric registry's *answers*, a different concern from this page's
table-level reproducibility.

## Customer

`_customer_visits.parquet` is now `fact_customer_visit.parquet` — a first-class
fact, rebuilt on 9-Sep-2026 from the reconciled `sales_line` (see above). `customer_visits` stays as an alias in `v3._FILES` so stored specs, the
eval bank and the virtual-dimension binding keep resolving.

`dim_customer.first_purchase_date` was drawn by the dimension generator
independently of any fact and disagreed with the fact's own earliest visit for
44,958 of 45,000 customers (c000001: dimension 2026-03-25, first visit
2025-03-11). It is now min(date) per customer over `fact_customer_visit`; a
customer with no visits keeps the stored value (today: none — every customer has
visits).

That equality is what lets the `customer_type` virtual dimension (fresh/repeat)
**read the dimension** instead of recomputing the minimum over the 1,024,736-row
fact on every call:

* pandas reindexes the dimension onto the visit fact's 45K *categories* and
  indexes by codes, not a million `astype(str)` lookups;
* DuckDB uses a correlated scalar subquery that decorrelates into a hash join
  against the 45K-row dimension (it was a `MIN` partitioned over the whole fact).

Both answer `repeat` for a customer missing from the dimension, so the engines
agree rather than one inventing a first purchase. `SUM(sales)` by
`customer_type` over 28 days: 1.53 s → 0.23 s on pandas, 0.23 s on DuckDB.

`web_flow`'s `new_vs_returning` is a separate, event-based rule (first seen in
the event stream, not first purchase) and is untouched.

## Customer, order and product facts (2-Oct-2026)

`derived_facts.py` + `semantic/{order_facts,customer_facts,product_facts}.sql`,
published by `scripts/build_derived.py` after the tables above, in this order:

| table | grain | from | what it adds |
|---|---|---|---|
| `dim_sku` (in place) | SKU | itself | `product_id` / `product_title` / `product_image` completed: legacy has no variant tier, so product = SKU; a brand's exporter writes Shopify's product id and title |
| `order_facts` | order (= `sales_line.txn_id`) | `sales_line` + `fact_order_line` | `order_seq`, `is_first_order` (by the source order time, else day + hour), `order_has_discount_code`, `discount_code`, `utm_source`, `utm_medium`. **A SQL view (`v3.SQL_VIEWS`), never a file** — 2M rows / 18 MB in legacy |
| `customer_facts` | customer | `order_facts` + `sales_line` + `dim_sku` | first order (id, date, net, code, UTM, main category), `orders_count`, `second_order_gap_days`, `repeat_within_30d/60d/90d/180d` |
| `product_facts` | product | `dim_sku` + `sales_line` | launch = first sale, `product_units_first_30d` / `product_net_sales_first_30d`, to-date totals |

Rules: **right-censoring** — `repeat_within_<N>d` is NULL when the first purchase
is fewer than N days before the data's last day, and a first-30-day total is
NULL while the product is younger than 30 days; never a 0. **Unknown is NULL** —
what a mode does not record reads as NULL through `semantic_sql.statement(...,
ensure=...)`, which adds an absent optional column as `CAST(NULL AS …)`:
the legacy universe has no discount codes or UTM on orders (and its web order
ids in `fact_order_line` do not match `sales_line`'s bills), so those columns
are NULL for every legacy order and customer. Brand mode: the d2c exporter
writes them on `fact_order_line` from Shopify `orders`.

Legacy figures (pinned in `tests/test_derived_facts.py`): 1,995,837 orders,
45,000 customers (first purchase == `dim_customer`'s for all), 30-day repeat
64.05%, 116 products (91 already selling on the history's first day — a re-listed title shares its launch, 2-Oct).
PilotStore brand export (1-Oct): 9,214 customers; first order with a code vs full
price, second order within 60 days: 6.61% (15/227) vs 5.16% (168/3,258) — the
DuckDB truth exactly.

## Tests

`tests/test_derived_sales.py` and `tests/test_derived_customer.py` run against
the committed `data/v3` and skip whole when it is absent:

* network rows == `sales_sku_day` day by day on net/gross/discount/COGS/units;
  store bills == the footfall day sum; web bills == distinct online orders;
  channel rows == the sum of their stores; network == the sum of every store.
* the hourly table sums to the day, and its network rows to its store rows; the
  period rows are window sums of the day table; the league is the physical store
  rows with the dimension attached.
* the weekday baselines equal the documented pandas rule, and web's two rows
  carry the same (undoubled) baseline.
* **idempotence** — each published Parquet equals a fresh run of its definition,
  and a windowed build equals the full build on the days it emits.
* `dim_customer.first_purchase_date` == the minimum visit date for every
  customer, and the dimension-based fresh/repeat rule agrees row for row with
  `visit_gaps`' answer from the fact's own ordering.
* the manifest covers exactly what was published.
* **`sales_line`** (`test_sales_line_reconciles`): the partitions sum to
  `sales_sku_day` on units/gross/discount/net/COGS for every (date, store,
  sku) cell; distinct `txn_id` per store-day equals `agg_trading_day.bills`;
  and `fact_customer_visit` equals the identified lines' (customer, date) sums.
