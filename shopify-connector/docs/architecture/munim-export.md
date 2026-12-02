# Munim export (`services/data/models/munim/`)

Status: **built 2-Oct-2026** (plan P1.1). Turns one tenant's canonical Shopify tables
(`canonical-tables.md`) into a Munim brand folder that the unchanged Munim data service reads.
The folder layout, `brand.json` and `capabilities.json` are fixed by
`.agents/specs/munim-brand-contract.md` §1.

```bash
cd services/data
python -m models.munim.export --tenant t_pilot --out <brands root>          # incremental when it can
python -m models.munim.export --tenant t_pilot --out <brands root> --full   # everything
```

- Output: `<root>/<tenant>/` where root is `--out`, else `$MUNIM_BRANDS_ROOT`, else
  `DATA_DIR/munim/brands`.
- **The exporter owns only `v3/`, `brand.json` and `capabilities.json`.** Everything else in
  the brand folder belongs to other workstreams and is never moved, deleted or rewritten:
  `semantic_overlay.json`, `business_context.md` (context), `owner_profile.json`, `uploads/`
  (business-profile), `business_targets.json` (Munim brand mode), `profile_prefill.json`,
  `business_context.draft.md`, `semantic_overlay.draft.json`, `.context/` (the context
  builder's cache).
- `v3/` is built in `<root>/.<tenant>.tmp-<hex>/v3`, then swapped in by rename: the old `v3/`
  goes to `<root>/.<tenant>.old-<hex>/v3` (put back if the swap fails), the new one is renamed
  in, and both leftover folders are removed. `brand.json` and `capabilities.json` are written
  to a temp file beside them and replaced.
- **Sales targets (contract §3b).** The owner's upload, `owner_profile.json` →
  `files.targets_file` (`uploads/targets_file.csv|xlsx`, relative to the brand folder), is read
  (never moved) and parsed into Munim's `targets` table: `store_id` VARCHAR (`web`), `month`
  VARCHAR `YYYY-MM`, `target_inr` BIGINT (that month's net-sales target in rupees), as read by
  Munim's `/data/v3/targets`, `target_v4`, `vs_target` and `mtd_pace_v4`. The accepted format is
  the template **`docs/architecture/targets-template.csv`**: `month, store_id (optional, default
  web), target_net_sales`. Headers are tolerant (`Month`, `Target`, `Sales target`, …), and so are
  values (`Oct 2026`, `2026-10-01`, `₹40,00,000`). Parser: `models/munim/targets.py` (pandas,
  openpyxl for xlsx).
  - Parsed: `targets` is written and `flags.has_targets` = true.
  - Fails: `targets` stays empty, `has_targets` = false, and `capabilities.json` carries
    `targets_parse_error` (the profile page shows the file as "kept as context only").
    `targets_file` echoes the path.
  - `has_targets` means only "the export wrote a non-empty `targets` table".
    `business_targets.json` holds Munim's KPI-floor overrides, not sales targets, and never
    sets it.
- `brand.json` `website` (the shop's public https domain): the connector does not read
  Shopify's `shop.primaryDomain` yet, so it comes from the manifest if a pull records it, else
  `tenants.json`, else null.
- `brand.json` `reviewed_questions`: the tenant's eval-judged EXACT preset questions from
  `models/munim/presets.reviewed.json` (presets.py; invalid or non-EXACT entries are left out),
  absent when the tenant has none. It rides in `brand.json` because only the exporter's entries
  are delivered; Munim shows only these on its data-question preset surfaces
  (`docs/review/suggested-questions.md`, "Reviewed presets").
- `export.export_brand(tenant_id)` runs after every successful sync of a store with a Munim board
  (see "Refresh" below), then the folder is delivered to the Munim instance.
- Munim is never imported. After the base tables are written, Munim's own
  `scripts/build_derived.py` runs as a subprocess (Munim's Python, `DATA_V3_DIR` = the new
  `v3/`) and builds `agg_trading_day`, `agg_trading_hour`, `agg_trading_period`,
  `agg_store_league_day`, `agg_inventory_day`, the derived `dim_customer`, and (Munim
  `feat/customer-order-product-facts`, 2-Oct) `dim_sku.product_image`, `customer_facts`
  (first order's code / UTM / category, repeat within 30/60/90/180 days, right-censored NULL)
  and `product_facts` (launch = first sale, first-30-day units and net sales), and
  `manifest.json`. `order_facts` (order sequence, code, UTM per order) is a SQL view in Munim,
  no file. The facts are computed in Munim, one definition; the export only supplies the raw
  columns.
  Each aggregate keeps one definition. Env: `MUNIM_REPO` (default: the sibling checkout
  `../Analytics Platform/Munim`), `MUNIM_PYTHON` (default: Munim's `artifacts/data-service/.venv`).

## What is written

| Munim table | From | Notes |
|---|---|---|
| `fact_order_line` | `order_lines` × `orders` (registry `ORDER_FILTER`) | `net_sales_inr` = d2c line `net_sales`, never recomputed. `discount_inr` ex tax (the line's own tax share removed); `gross_sales_inr` = net + discount ex tax. `cogs_inr` = quantity × current `unit_cost`, NULL when no cost. Refund columns from `refund_lines.net_sales_refunded` (ex tax). `order_created_at` = shop-local time. Additions (Munim 2-Oct joins), the ORDER's values on each of its lines: `discount_code` (the first code), `discount_codes` (all, comma-joined), `utm_source`, `utm_medium`, `utm_campaign` (from `orders`, i.e. GoKwik note attributes / landing UTM; NULL when the order carried none) |
| `sales_sku_day` | the same lines by order date × SKU | store `web`; SKU = Shopify variant id (`x-<sku or title>` for a deleted variant) |
| `sales_line/sales_line_YYYY-MM.parquet` | the same lines | bill = order; `hour` from shop-local `created_at`; `is_return` = a return or a `return` restock |
| `native_sales_hourly` | the same lines by shop-local hour | |
| `dim_sku`, `dim_vendor`, `sku_attribute`, `sku_channel_availability`, `sku_cohort` | `variants`, `products`, first sale | category = `product_type` (first tag, else "Uncategorised"); subcategory = product handle; list price and MRP ex tax (the variant's effective tax rate from its own lines); Munim's price bands; launch = published (or the variant's creation if later), never after its first sale; attributes are Shopify's (`product_type`, `vendor`, `tag`, `variant_option`; since 4-Oct-2026 `product_type` only where it differs from `category`, which is the product type whenever there is one, so for PilotStore the Product type facet is gone; tags merged like categories); cohorts follow Munim's rolling 7-day rule; `image_path` = the variant's own image URL, else its product's, else '' (Munim's "no image"). `product_id` + `product_title` (the product's CURRENT Shopify title; a sold-but-deleted product: its order line's title) + `product_image` (the product's featured image, else its first variant's own image; NULL when none; the same for every SKU of the product) are the product grain — a SKU is a variant |
| `dim_store` | `web` + `locations` | locations are `store_type = 'stocking'`, never `physical` |
| `inventory_snapshot` | `inventory_level_snapshot` (tracked items) | per stocking location; `days_since_last_sale` network-wide (web sales have no location) |
| `fact_returns` | `refund_lines` | one row per refund line; ties out to `fact_order_line` refund columns. `refund_tax_inr` (4-Oct-2026) = the line's refunded tax (Munim's taxes = order tax - this, on the refund date). **GoKwik refunds** (founder decision, 4-Oct-2026): an order tagged `Refund_credited` (GoKwik refunds prepaid orders itself and Shopify records no refund) with no Shopify refund line is added as one row per line, `return_id` `gk-<line>`, the line's full net value and tax, dated on the order's `updated_at` (Shopify does not date a tag; `date_basis` = 'order updated_at (tag date not available)'), `source` = 'GoKwik' (Shopify's own rows: 'Shopify refund'), no reason or disposition. An order Shopify refunded is never added from its tag. These rows are not in `fact_order_line`'s refund columns, which tie out to the 'Shopify refund' rows. capabilities.json notes them on every metric that reads returns, with `since` (Munim batch-3, 5-Oct-2026): the first GoKwik-gateway order or GoKwik-tagged return, whichever is earlier (2026-08-05 for PilotStore), so Munim says returns are counted from GoKwik-tagged orders from that day and shows the line only for windows on or after it. PilotStore, 4-Oct: 71 orders, ₹55,166.92. `restock_type` `no_restock` → `writeoff`, else `restock`; reason from `return_lines` mapped to Munim's codes (raw handle in `reason_detail`) |
| `fact_order` (4-Oct-2026) | `orders` × the counted lines × `shipping_lines` | one row per counted order (the orders `fact_order_line` holds): lines' gross / discount / net ex tax (tie out to `fact_order_line`), `shipping_inr` (shipping after shipping discounts, ex tax), `tax_inr` (`orders.tax`: lines + shipping), `total_sales_inr` = net + shipping + tax (= Shopify's `orders.total`, checked on PilotStore: 0 of 9,762 differ), `sales_channel` (Shopify `sourceName` mapped: `web` Online Store, `pos`, `shopify_draft_order` Draft Orders, `401083564033` GoKwik checkout — evidence in `tables.KNOWN_CHANNELS` — any other app id `App <id>`), `payment_method` (cod / prepaid), `payment_gateway`, `is_free_shipping`. Munim `metrics/shopify_sales.py` reads it for Shopify's Total sales breakdown, COD vs prepaid, sales channel and the returning customer rate. `fact_order_line.sales_channel` stays `online`: Munim's `store_day.sql` and `agg_trading_hour.sql` read it as online vs store |
| `fact_order_discount` (4-Oct-2026) | `order_discounts` on counted orders | one row per discount application: `discount_type` (code / automatic / manual / script), `discount_kind` (free_shipping for a shipping discount, else manual / automatic, else a code's percentage / fixed_amount), `code_key` (upper-cased: codes are case-insensitive), `allocated_inr` (as Shopify) and `allocated_ex_tax_inr` (the line part scaled by the order's ex-tax ratio; line allocations add up to `fact_order_line.discount_inr` exactly on PilotStore) |
| `fact_customer_visit`, `dim_customer` | orders with a `customer_id`, `customers` | Munim's First-time / Regular (≤ 30 days) / Returning rule |
| `native_session_funnel_hourly` | `sessions_hourly` | only when sessions are granted; `overall` rows only (device and referrer are daily in ShopifyQL); no view stage |
| `dim_date`, `dim_occasion` | the occasion calendar (`data/dim_occasion.csv`, `other_holidays.csv`): Munim's, plus the rows in "Occasions" below | Munim's `gen_dimensions.py` rule, checked equal to Munim's own `dim_date` over Munim's occasions; runs 13+ months past the last sale (see "Occasions") |
| `forecast_sku_day`, `forecast_store_day`, `forecast_network_day` | **not written by the export** since 3-Oct-2026: Munim's `build_derived.py` builds them | see "The forecast" |
| `business_targets`, `inventory_targets` | Munim's defaults, copied as data | |
| `targets` | the owner's targets upload (above) | empty when there is none or it fails to parse |
| `footfall`, `dim_drop`, `bridge_drop_sku`, `drop_daily`, `agg_drop_status`, `stock_movement`, `fact_price_change` | none | written **empty** with Munim's columns, so readers find no rows instead of a missing file |

Not written (no Shopify source): `fact_web_event`, `fact_web_event_item`,
`fact_site_probe_minute`, `native_search_daily`, `comms_send`, `dim_campaign`, `agg_campaign`,
`bridge_client_customer`, `agg_stockout_day`, `agg_attribute_day`.

Days: from the orders table's coverage start to the last **complete** shop-local day (the day
before the last orders pull). Stock snapshots run to the last pull.

Types: names and columns match Munim's files (`munim_v3_schema.json`, refreshed with
`python -m models.munim.contract --munim-v3 <Munim>/data/v3`). Money columns are DOUBLE where
Munim's synthetic files hold BIGINT rupees, so paise reach Munim. Extra columns
(`is_gift_card`, `product_id`, `vendor_name`, `restock_type`, …) are additions only.

## Refresh: after each sync, incremental (4-Oct-2026)

**Trigger.** The API's scheduler (`features/connections/scheduler.ts`), after a store's sync job
succeeds, and "Sync now" (not awaited) call the data service `POST /internal/munim/refresh`
for a tenant listed in `MUNIM_BOARDS` (`apps/api/src/features/munim/refresh.ts`). The
scheduler awaits it, so a pass, and the `sync-prod` workflow polling it, lasts until Munim
has the data. A failure is logged and never fails the sync. A data service error (HTTP 5xx or
no response) is tried once more after 30 s (9-Oct-2026); 409 and a failed Munim build are not.
One refresh per store at a time (409 otherwise). `models/munim/refresh.py` = export, then deliver.

**Incremental export** (`export.py`). The new `v3/` starts as hard links to the previous one
(a write replaces a name, never a linked file, so the live folder is never modified):

- **Cutoff** = the earliest of: the orders settling window behind the previous export's last
  day (15 days by default since 4-Oct-2026, was 60; see "Settling window"), the first new day, the first day of the earliest month
  whose canonical rows changed since the previous export (per month: row count and XOR of
  DuckDB row hashes of `orders`, `order_lines`, `refund_lines`, `return_lines`,
  `inventory_level_snapshot`; this catches a late refund, a cancellation, a deletion or a
  customer redaction outside the settling window), the order date of a refund that entered
  the window, and the first sale / snapshot of a variant whose unit cost, stock item, creation
  or publish date changed (per-variant hash; a cost edit moves `cogs_inr` on every line).
- **Day-grain tables** (`tables.INCREMENTAL_TABLES`: `fact_order_line`, `sales_sku_day`,
  `native_sales_hourly`, `inventory_snapshot`) keep the previous rows before the cutoff and
  rebuild the rest. **Partitioned writes**: `sales_line/` (one file per month, the only
  partitioned table Munim's readers take today) rewrites only the months from the cutoff's.
  The single-file facts stay single files: Munim's derived builders and `_cache.get` read
  them as one file. The other base tables are small and rebuilt whole.
- A base file replaces its link only when its bytes changed. **Munim's `build_derived.py`
  then runs with `--changed <those tables>`** (Munim `feat/data-freshness`): only the builders
  that read a changed table run, a rebuilt table whose bytes come out the same does not
  propagate, and `dim_sku` / `dim_customer` (written by both) go back to their base version
  with `--rebuild`. A Munim without `--changed` gets a full `build_derived`, which is still
  right.
- Nothing Munim reads changed (a second sync the same day: today's orders are not exported):
  `v3/` is left as it is, so Munim's data version does not move. Inputs unchanged (canonical
  files, window, code, settings): only `capabilities.json` and `brand.json` are rewritten.
- **Full rebuild** the first time, on `--full`, and when the export code, DuckDB, the timezone,
  the window's first day or the derived step changed. The weekly full rebuild (`FULL_EVERY`) was
  dropped on 4-Oct-2026: incremental is tested equal to full (below). A full rebuild carries
  Munim's `forecast_vintage/` over from the previous `v3/` (`export.KEEP_ON_FULL`): it is the
  append-only record of the forecasts Munim published, which live accuracy is scored on, and
  no rebuild can recreate it.
- State for the next run: `v3/.export/state.json` + `variant_fp.parquet` (a dot folder: Munim's
  `manifest.data_files` and `v3.table_files` never read it; delivery skips it).

**Equality** (`tests/test_munim_refresh.py`, on PilotStore's real data when present): an earlier
state exported in full, then the current data incrementally, equals a full export of the
current data. Base tables are byte-identical (also across a unit-cost edit); Munim's derived
tables are byte-identical except `customer_facts` / `product_facts`, which Munim sums in a
nondeterministic order (two FULL runs differ in the last float bit too): row-identical to 6 dp.
`forecast_vintage/` is history: the incremental folder also holds the earlier export's vintage,
and every vintage of the full one is identical in it.

**Runtimes on PilotStore** (9.8k orders, 18.8k lines; `DATA_DIR=gg-data`; a Windows laptop,
4-Oct; with other agents loading the machine every number was 3–4× higher):

| Run | Base | Derived | Total |
|---|---|---|---|
| Full | 5–9 s | 25–37 s | 32–45 s |
| Incremental, a new complete day arrived | 6 s | 43 s: the forecast reruns (it reads every sale) | 50 s |
| Incremental, a sync inside the day | 5 s | skipped | 6 s |
| Nothing changed since the last export | — | — | 1 s |

At PilotStore's size the base build is a fixed few seconds either way. The saving is Munim's
derived step (its forecast is most of a full run) on the syncs that bring no new complete day:
with 6-hourly syncs, three of every four.

**Settling window** (`services/data/settling.py`, 4-Oct-2026): orders settle **15 days** by
default (was 60). Per tenant: `tenant_settings.json` (or the env var `TENANT_SETTINGS`, the same
JSON) `{"<tenant>": {"settling_days": {"shopify/orders": 21}}}` > a value from the store's own
return policy (a hook, `policy_settling_days`, not read yet) > 15. The sync writes the resolved
days to the manifest (`settlingDays`, `settlingSource`); the export's cutoff and freshness's
`settling_from` resolve them again, so a config change applies at the next export. The window
is never what makes a number right: orders are pulled by `updated_at` (a late refund,
cancellation or RTO re-lands the order whatever its date) and the cutoff also moves back to the
first month whose canonical rows changed, so a refund on an order older than the window still
reaches Munim (`test_a_late_refund_outside_the_settling_window_reaches_the_export`: a refund on
25 Aug for an order of 31 Jul). A shorter window only makes the common incremental run cheaper.
The page's "still settling" labels are the metric registry's own (`NET_SALES_SETTLING_DAYS` 14,
refunds 2, sessions 3) and do not read this.

The store's return window as data: Shopify Admin GraphQL **2026-10** adds
`returnPolicyProfiles { returnRules { canAcceptReturns returnWindowDays
returnWindowStartingFrom } }` (`returnWindowDays` -1 = unlimited; counted from delivery, so the
settling days would be the window plus typical delivery days). It needs the
**`read_legal_policies`** scope and is not in **2026-07**, the version the connector pins. In
2026-07 there is only the free text `shop.shopPolicies` (type `REFUND_POLICY`, HTML body), same
scope. Adding the scope makes every installed merchant re-approve the app; then bump the API
version to 2026-10 and fill `policy_settling_days`.

**Run log** (`models/munim/runlog.py`, 4-Oct-2026): every export and refresh appends one JSON
line to `<brand>/v3/.export/runs.jsonl` (the exporter's dot folder: Munim never reads it,
delivery skips it; the log is copied into each new `v3/`; the last 500 runs). A failed run
writes its record too (`status` failed, `stage` export or deliver, `error`); a store with no
synced orders and no brand folder yet is not logged. Per run: `run_id`, `tenant`, `trigger`
(sync / manual / full), `started_at`, `finished_at`, `seconds`, `mode` (full / incremental /
no-change), `full_reason`, `cutoff`, `why`, `window`, `changed`; per table (`kind` base or
derived) `rows_before`, `rows_after`, `rows_replaced` (a spliced day-grain table: rows dated
from the cutoff; any other changed table: all its rows; unchanged: 0), `min_date`, `max_date`,
`bytes`, `changed`; `derived` (`ran`, the derived `tables` whose files changed, `seconds`,
`status` ok / failed / skipped / off, `error`); `delivery` (`kind`, `status`, `error`, files or
uploads, `reload`). Read it with `GET /internal/munim/runs?tenant=<id>&limit=20` (newest first;
internal token like every data-service route). `POST /internal/munim/refresh` takes `trigger`
(`sync` default, or `manual`); `full: true` logs `full`.

**Delivery** (`deliver.py`, `MUNIM_DELIVERY` JSON per tenant or `"*"`):

- `{"kind": "folder", "path": <brands root Munim reads>}`: copy into `<path>/<tenant>/` (v3/
  swapped by rename, the two JSON files replaced; nothing else there touched). A shared volume
  or a local Munim.
- `{"kind": "s3", "endpoint", "bucket", "prefix", "region"}` (Tigris / R2 / S3; keys
  `MUNIM_DELIVERY_ACCESS_KEY_ID` / `MUNIM_DELIVERY_SECRET_ACCESS_KEY`):
  `<prefix>/<tenant>/objects/<sha256>` per file content (only new contents are uploaded) and
  `<prefix>/<tenant>/current.json` (`{brand_id, export_id, generated_at, files: {path:
  {sha256, bytes}}}`) written last. Signature V4 by hand over httpx (checked against AWS's
  documented example), no SDK.
- `{"kind": "none"}`: the export already is Munim's folder (`MUNIM_BRANDS_ROOT`).
- `reloadUrl` (any kind): `POST` with `Authorization: Bearer $MUNIM_BRAND_REFRESH_TOKEN`.
  Munim's `POST /api/brand/refresh` installs from `MUNIM_BRAND_SOURCE` (the same bucket path;
  only changed files are fetched, v3/ swapped in one rename) or reloads in place, then drops
  its caches.

No entry for a tenant: nothing is delivered. Nothing is deployed by this change.

**Semantic notes travel too (7-Oct-2026).** Delivery also carries the brand's
`semantic_overlay.json` (gotchas, value dictionary, sample questions) and
`business_context.md`, as written by the context builder (`munim_context/builder.py`) in the
same brand folder. The exporter still never writes them; `deliver.brand_files` picks them up.
**d2c is now the source of truth for both: fix a note here (or in the builder), never by hand
in Munim's folder.** Rules (`deliver.py` docstring):

- Only the plain names, which by the builder's rules are the reviewed or current version;
  `*.draft.*` never travels.
- An overlay that is not a JSON object, an empty context, or a file over its cap (overlay 4 MB,
  context 256 KB) is left out and logged; Munim keeps what it has.
- No note in the folder: none delivered, and Munim never removes its copy for that.
- Content-addressed like the rest (uploaded only when changed); never in `changed`, so they
  cause no derived rebuild.
- **Backward compatible**: on s3 they are listed in their own pointer `<prefix>/<tenant>/notes.json`,
  never in `current.json` (an older Munim install refuses any other path, which would fail every
  refresh). A Munim that knows notes reads notes.json; an older one ignores it. A failure
  publishing notes is reported in the result's `notes.error` and never fails the delivery.
- Munim's install (`brand_install.py`) validates them again, swaps them in with the rest,
  keeps a hand-edited copy it replaces in `.munim/overlay-backups/`, keeps a Munim-side
  `dimension_mappings` / `value_aliases_curated` the delivery lacks, and resets the brand's
  cache so Ask reads them at once. A `folder` delivery also backs up a differing copy.

## Derived on Munim: prod has no Munim checkout (4-Oct-2026)

d2c's prod image (`Dockerfile.app`) has no Munim checkout or Python. Running
`build_derived.py` there raised `MunimNotFound` on every refresh, and the hourly live refresh
then failed with "no Munim export yet". **d2c now exports and delivers the base tables only.
Munim builds its own derived tables when it installs the delivery.**

**d2c** (`export.py`, `run_derived="auto"`, the default, also for the CLI):

- **Munim found** (`MUNIM_REPO` / `MUNIM_PYTHON`, or the sibling checkout): unchanged, the
  derived step runs here (tests, dev laptops).
- **Not found** (`"munim"`; the CLI's `--derived-on-munim` forces it):
  - `v3/` holds the base tables only: no `agg_*`, `forecast_*`, `forecast_vintage/`,
    `customer_facts`, `product_facts` or `manifest.json`. `dim_sku` and `dim_customer` are the
    base versions.
  - `state.json` records `derived: "munim"`; switching modes is a full rebuild ("derived step
    changed").
  - The run log's `derived` is `{status: "deferred", note: "derived: deferred to Munim"}`.
- `run_derived=True` insists on local and raises `MunimNotFound` without Munim.

**Delivery** (`deliver.py`, S3 only): `current.json` gains these fields:

- `"derived": "munim"`
- `"changed"`: the v3 tables whose files differ from the previous `current.json`'s; null when
  there is none
- `"previous_export_id"`

A folder or none delivery cannot defer, because Munim builds only on an install from the
bucket. It raises a `DeliveryError` that names `MUNIM_REPO`.

**Waiting for Munim's build.** `reload` accepts Munim's **202 `{runId}`** and polls
`GET <reloadUrl>/<runId>?brandId=` every 5 s until the build is ok or failed (30 min at most).
Five failed polls in a row give `unknown`. The polls also keep both Munim apps awake while the
build runs.

- The run record keeps Munim's answer as `munim_build` (in `/internal/munim/runs`).
- A failed Munim build fails the run, with stage `munim-build`.
- A 200 (an older Munim, or a delivery with derived tables) works as before.

**capabilities.json: Munim finishes it.** The tables-first rule needs the derived tables'
rows, and the forecast's existence (`has_forecast`) is decided inside Munim's engine, so
copying that lineage into d2c would be a second computation. Instead,
`capabilities.build(derived_by="munim")` does two things:

1. It writes every status as if every derived table had rows and the forecast existed.
2. It adds `derived: {by: "munim", status: "pending", tables: MUNIM_DERIVED,
   forecast_flag_table: "forecast_store_day", metrics: {<metric>: parts}}` for each metric a
   derived table or the forecast can change.

The parts of a metric are:

- its sources, in order
- the base tables that are already empty
- the gaps before and after the forecast gap
- the forecast gap itself
- `ok`

`metric_status` is now `compose(assess(...))`.

After its build, Munim's `brand_build.reconcile_capabilities` runs `compose` (a line-for-line
port) over the rows it wrote. It sets `flags.has_forecast` and marks `derived.status`
"built". `capabilities.apply_derived` is the d2c reference.

The result equals a local build's capabilities.json:

- `tests/test_munim_derived_on_munim.py` checks it on the fixture store, with every derived
  table and with the forecast tables empty.
- On PilotStore, end to end (4-Oct): d2c's deferred export, installed by Munim into an empty
  brand, equals d2c's local export.
  - All 71 table files match: byte-identical except `customer_facts` / `product_facts`,
    which are row-identical to 6 dp.
  - Every capabilities key matches except `generated_at`, `derived` and `freshness`.

`capabilities.MUNIM_DERIVED` must list what Munim's `build_derived.BUILDERS` writes; keep the
two in step.

**Munim** (`brand_build.py` in the data service; Munim `docs/features/boards.md` "Refresh"):
an install with `derived: "munim"` runs in the background, one per brand (409 otherwise).

1. It fetches the delivered files and links its live derived files into the new folder.
2. It plans the build:
   - FULL without an install record, after a derived-code change, or with a derived table
     missing;
   - otherwise `--changed <tables differing from its last install>`, `--rebuild dim_sku
     dim_customer` and `--previous <live v3>`;
   - when no builder reads anything that changed, no builder runs and only the manifest is
     rewritten.
3. It runs `build_derived.py` in its own Python and reconciles capabilities.json.
4. It swaps `v3/` in and reloads.

PilotStore on a laptop (4-Oct):

| Run | Time |
|---|---|
| Full build on install | 17.7 s |
| One new day (the forecast reruns) | 16.7 s |
| Live slice, or no change | 0.3 s |

The live slice needs no derived build: its tables are base files that no builder reads.

## Live (hourly): today's part day (4-Oct-2026)

The settled export above ends at the last complete shop-local day. A store in **`MUNIM_LIVE`**
(API env: `"*"` = every board in `MUNIM_BOARDS`, or tenant ids with a board) also gets today's
part day on its board every hour. Nothing settled is rebuilt: no settled table, no Munim derived
step, no forecast.

**1. The light pull** (`sync.py` "Live pulls", `POST /connectors/shopify/pull` with `live: true`).
Streams `orders` and `sessions` (`sync.LIVE_STREAMS`), read from `now - 26 h`
(`LIVE_LOOKBACK`: the whole shop-local day plus a margin). Orders by `updated_at`, so an order
created or changed today lands; sessions re-read whole days (yesterday and today). It lands raw
and rebuilds canonical like any pull, and leaves the regular bookkeeping alone: the cursor
(`newCursor` is the one passed in), `lastPullAt`, `status` and coverage stay the regular pull's;
it records `lastLivePullAt`, `lastLiveRunId` (or `lastLiveError`) on the stream. A stream never
pulled in full is skipped (the backfill is the regular pull's). In the API the run is
`sync_runs.stream = "live:orders,sessions"`, which the scheduler never counts as an attempt of a
regular stream (`covers`), and `connector_state` is not touched, so the 6-hourly pull stays due on
its own slots.

**2. The live slice** (`models/munim/live.py`, `POST /internal/munim/live`, `refresh.live_refresh`).
Beside the settled export, from the midnight after `last_day` (= `data_through`) up to the last
orders pull (regular or live) **rounded down to the hour** (`through`):

| File | Rows |
|---|---|
| `v3/live_sales_hourly.parquet` | `native_sales_hourly`'s columns + `store_id` (`web`), one row per hour with a sale |
| `v3/live_session_funnel_hourly.parquet` | `native_session_funnel_hourly`'s columns, to the sessions' own pull hour (only when sessions are granted) |

Same SQL as the settled tables (`tables.order_lines_sql`, `sales_hourly_sql`,
`session_hourly_sql`): one computation. A part hour is never shown (a pull at 08:53 gives
`through` 08:00), an hour before `through` with no row is a real zero, and with the edge after
every pulled order the slice equals the registry's net sales for the day to the paisa
(`test_live_slice_equals_the_registry_once_the_hour_has_passed`). The files are replaced by
name, never written into (a `v3/` file may be a hard link shared with an earlier export). No
hour after `data_through`: the files are removed and the block dropped. Then the same delivery
(`MUNIM_DELIVERY`) and reload. Run log: `mode` `live`, trigger `live`. Shares the per-tenant
refresh lock (409 while a refresh runs; 422 before the first export).

`capabilities.json` → `freshness.live` (additive; `data_through`, `last_day` and every other
key keep their meaning: the settled edge):

```json
"live": { "version": 1, "day": "2026-10-02", "from": "2026-10-02T00:00:00+05:30",
          "through": "2026-10-02T08:00:00+05:30", "pulled_at": "2026-10-02T03:23:09Z",
          "generated_at": "...Z", "tables": { "live_sales_hourly": 6, "live_session_funnel_hourly": null },
          "sources": { "shopify/orders": { "pulledAt": "...", "through": "2026-10-02T08:00:00+05:30" } } }
```

Contract rules for Munim (Munim `feat/live-hourly`): only the live surfaces read the slice
(`hourly/today`: the Sales Live board and pulse; the Web Flow stat band: Web Live Watch). They
play `live.day` as today, cut at the whole hours the slice covers, with the forecast's own row
for the day as the plan; hours after `through` are "not synced yet", never ₹0; the labels say
"live" and the board header reads "Data as of 1 Oct · today live to 2 Oct 08:00". Live figures
are provisional (refunds and cancellations still land); the settled day replaces them when the
regular export reaches it. A regular export rewrites `capabilities.json` without the block
(the slice is ignored until the next live step re-adds it, minutes later in the same pass).

**3. The clock** (`features/connections/scheduler.ts` `liveTick`). Once per shop-local hour from
HH:05 (`LIVE_OFFSET_MINUTES`) per live store: the light pull (skipped when a regular orders pull
already succeeded in this hour), then the live refresh. A failure is logged and retried at the
next tick. Every pass runs the regular stores first, then the live ones: the dev timer
(15-minute ticks) and prod's external clock, `.github/workflows/sync-prod.yml`, now hourly at
minute 35 UTC (= HH:05 IST) instead of 4 times a day; regular streams still run only on their
own slots.

**Cost** (prod, PilotStore alone). The API machine (shared-cpu-1x, 2 GB, `sin`, about $12 a month
if it ran all day, i.e. about $0.016 an hour) wakes 24 times a day instead of 4. A live pass is
the light pull plus a 1 s slice plus delivery, about 1-2 minutes, and Fly suspends the machine a
few minutes after the last poll: about 6-8 billed minutes a wake, so about 2.5-3 machine-hours a
day, **about $0.04-0.05 a day (about $1.5 a month), about $0.03 a day more than today's 4
passes**. Suspended time bills only the root filesystem. GitHub Actions: 24 runs of about 2
minutes = about 50 minutes a day (about 1,500 a month) on top of the current passes; free on a
public repository, inside the 2,000 (Free) / 3,000 (Pro) monthly minutes on a private one for
this repository alone, else $0.008 a minute (at most about $0.40 a day). Shopify calls are free
(a few GraphQL pages and four ShopifyQL queries an hour). Munim's side reloads hourly too (its
API and data machines wake for the install, and its caches recompute on the next read).

## Freshness (`capabilities.json` `freshness`, 4-Oct-2026)

`models/munim/freshness.py`, from the d2c manifest and the export window:

```json
"freshness": {
  "version": 1, "generated_at": "2026-10-02T12:00:00Z", "timezone": "Asia/Kolkata",
  "data_through": "2026-10-02T00:00:00+05:30",
  "last_day": "2026-10-01",
  "last_sync_at": "2026-10-02T03:23:09Z",
  "settling_from": "2026-09-17",
  "sources": {
    "shopify/orders":           { "lastPullAt": "2026-10-02T03:23:09Z", "lastAttemptAt": "...", "status": "fresh",
                                  "dataThrough": "2026-10-02T00:00:00+05:30", "lastDay": "2026-10-01", "settlingDays": 15 },
    "shopify/inventory_levels": { "lastPullAt": "2026-10-01T23:53:10Z", "dataThrough": "2026-10-01T23:53:10Z",
                                  "lastDay": "2026-10-02", "status": "fresh", "settlingDays": 0 },
    "shopify/sessions":         { "lastPullAt": null, "dataThrough": null, "status": "stale", "...": "..." }
  },
  "table_sources": { "fact_order_line": "shopify/orders", "inventory_snapshot": "shopify/inventory_levels", "...": "..." }
}
```

- `data_through`: the sales are complete up to, not including, this instant. The export holds
  complete shop-local days only, so it is the midnight after `last_day`.
- Per source: a dated stream (`orders`, `sessions`) reaches the midnight after its last exported
  day; a snapshot / full read (`inventory_levels`, `products`, ...) is the shop as it was at
  `lastPullAt`. A stream never pulled has `dataThrough: null`.
- `settling_from`: days from here on may still change (refunds): the tenant's orders settling
  days now (`settling.py`), the same days the export's cutoff uses, not the manifest's value
  from the last sync.
- Munim greys or notes every hour and day after `data_through` as "not synced yet", never ₹0,
  and stamps boards, pulse cards and Ask answers "Data as of". No `freshness` (an older
  export) is Munim's old behaviour.

## The forecast (the `forecast_*` tables)

Munim's, not the export's. Until 3-Oct-2026 the export wrote "expected sales" (the median of
the trailing four same weekdays); it scored 20.5% WAPE over 30 days on PilotStore, worse than
copying last week, and broke during growth. Forecasting moved into Munim's derived build so
legacy and brand data share ONE engine (`artifacts/data-service/forecast_engine.py`, Munim
`feat/forecast-engine`): `build_derived.py` writes `forecast_sku_day`, `forecast_store_day` and
`forecast_network_day` before the Sales aggregates that read them. Since Munim
`feat/forecast-v3` (6d83cbbd, 4-Oct) the daily forecast is 30 days, and `build_derived.py` also
writes `forecast_network_horizon` (accuracy by days ahead), `forecast_month` /
`forecast_month_backtest` (this year and the next 12 months by month) and appends
`forecast_vintage/` (one file per forecast origin). The export writes `dim_date` with its
occasion columns 13+ months ahead for them (see "Occasions"). With `--no-derived` there is no
forecast (and no aggregates); `capabilities.json` then sets `has_forecast` false. Ship order:
Munim's `feat/forecast-v3` before (or with) this change.

## Occasions (`data/dim_occasion.csv`, 4-Oct-2026)

**Horizon.** `dim_date` runs to the end of the 13th month after the first unsold day
(`tables.calendar_end`; last sale 1 Oct 2026 gives 30 Nov 2027), never short of the daily
forecast's 30 days and never past what the CSV covers (`occasion_calendar_end`: the day before
any code's next, unlisted instance could open its window; today 4 Jan 2028). Munim's monthly
forecast reads the occasion calendar for every day it projects; past `dim_date` it averages the
month's festival effect and flags the month `calendar_covered = false`. **Add the next year's
rows every autumn** (`test_occasion_calendar_covers_13_months_and_every_code_in_2027` names the
year).

**Munim compatibility cap** (`tables.CAP_AT_UNSEEN_OCCASION`). Munim forecast v3's
`forecast_monthly.long_calendar` raises "the long calendar's columns differ from the engine's"
when `dim_date` past the daily forecast holds an occasion code that the brand's sales history
(plus 30 days) never shows: it builds one column set per code over each range. So a brand with a
short history gets `dim_date` up to the day before the first such day (four months of history
from June: to 23 Oct 2026, the eve of Deepavali's first day), and Munim averages the rest. A
brand with a year of history (PilotStore) gets the full 13 months. Fix in Munim: build the long
calendar's columns as the engine's (drop codes the engine never saw; their coefficients are zero
anyway), then set the flag False.

**Convention.** Karnataka's holiday list (the brand is in Bengaluru) for the regional festivals
(Ugadi, Ganesh Chaturthi, Ayudha Puja, Vijayadashami, Makar Sankranti), Drik Panchang where the
list is not out yet. **Deepavali is Lakshmi Puja** (the main Diwali day; gifting peaks before
it), as in the 2025 row (20 Oct, also Karnataka's Naraka Chaturdashi holiday). Munim's 2026 row
said 10 Nov, Karnataka's Balipadyami holiday (Naraka Chaturdashi, 8 Nov, fell on a Sunday and is
not on the 2026 general list), so the CSV mixed two conventions. It is now **8 Nov 2026** (window
21 Oct - 11 Nov): the only deliberate departure from Munim's calendar (`DEPARTS_FROM_MUNIM` in
the export test; Munim's `gen_dimensions.py` should follow).

| Occasion | 2027 date | Source |
|---|---|---|
| New Year | 1 Jan 2027 (and 1 Jan 2028) | fixed; the 2027 row was missing |
| Makar Sankranti | 15 Jan 2027 (and 15 Jan 2028) | officeholidays.com Karnataka 2027; Drik Panchang: the sun enters Capricorn after sunset on 14 Jan 2027 (about 21:14 IST), observed the 15th; publicholidays.in for 2028 |
| Valentine's Day | 14 Feb | fixed |
| Ugadi | 7 Apr | officeholidays.com Karnataka 2027, Drik Panchang |
| Mother's / Father's / Friendship Day | 9 May / 20 Jun / 1 Aug | 2nd Sun May / 3rd Sun Jun / 1st Sun Aug |
| Independence Day | 15 Aug | fixed |
| Raksha Bandhan | 17 Aug | dekhopanchang, publicholidays.in |
| Ganesh Chaturthi | 4 Sep | officeholidays.com Karnataka 2027 |
| Maha Navami / Ayudha Puja | 8 Oct | Drik Panchang (Dashami tithi begins 20:31 on 8 Oct) |
| Vijayadashami | 9 Oct | Drik Panchang, officeholidays.com |
| Deepavali (Lakshmi Puja) | 29 Oct | muhuratam / dekhopanchang (Amavasya 28-29 Oct); officeholidays.com Karnataka: Naraka Chaturdashi 28 Oct, Deepavali 29 Oct |
| Kannada Rajyotsava | 1 Nov | fixed |
| Christmas | 25 Dec | fixed |

Karnataka's official 2027 list is not out yet (4-Oct-2026): recheck Sankranti (14 or 15 Jan) and
Ayudha Puja / Vijayadashami when it is. `other_holidays.csv` gains 2027's Republic Day, May Day,
Independence Day and Gandhi Jayanti, and 26 Jan 2028.

**Secret Santa / Christmas gifting** (`secret_santa`, `is_major` true, 2025-2027): the founder
named it PilotStore's next biggest sale. PilotStore's `sales_line` (rel3 export): December 2025 net
sales were 3.9x November's; daily sales ran 2-4x November's daily average from 3 Dec and 4-8x
from 13 Dec, with peaks on 15, 16, 20, 22, 25, 29 and 30 Dec and the sales-weighted centre of the
excess on 19-20 Dec; January fell back. So: **peak 20 Dec, window 8-31 Dec** (12 days before, 11
after), the same every year (office Secret Santa follows the last working weeks of December, not
a lunar date). It overlaps Christmas (major, 9-27 Dec) and New Year (minor, 25 Dec - 3 Jan).
Munim's rule is that the nearest MAJOR occasion wins a day, so **Secret Santa owns 8-22 Dec and
28-31 Dec, Christmas 23-27 Dec, New Year 1-3 Jan** (before: Christmas 9-27 Dec, New Year 28 Dec -
3 Jan). It is not swallowed (a non-major Secret Santa would have lost every day to Christmas
except 28-31 Dec), and no day is a tie (20 and 25 Dec are 5 days apart).
`test_secret_santa_owns_the_december_gifting_season` pins this. The calendar is shared by every
brand: a brand without a December gifting season gets one more occasion, whose own effect the
engine estimates only after two seasons at material volume. The 2025 row is history the engine
learns from. PilotStore's December 2024 was too small (a few orders a day) to justify a 2024 row,
and the CSV has no 2023/2024 occasions at all.

## Data incidents (`data_incidents.json`, 9-Oct-2026)

Behind `DATA_INCIDENT_REGISTER` (default off = prod). After each regular pull the detector
(`services/data/incident_detect.py`) reads the dated canonical tables it has a one-line `Check`
for (orders, sessions_daily, sessions_hourly) and records gaps, partial days, spikes / drops
(robust z on the daily total) and bot spikes in the tenant's register
(`services/data/incidents.py`, `DATA_DIR/incidents/tenant=<id>.json`). A sync note
`sessions.<partition>.incomplete` becomes a confirmed partial row. Rows merge on
(table, kind, metric) when their days overlap or touch; a person's status and cause are never
overwritten; a filled gap is resolved on the next run. The exporter writes the open and
recently resolved rows, with the Munim tables each affects, to `data_incidents.json` beside
capabilities.json (`models/munim/incidents_file.py`). Munim's Ask (behind
`ASK_DATA_INCIDENT_NOTE`) adds a code-built "Data note:" line for an incident that overlaps the
answer's window and tables. Not yet in the bucket delivery (follow-up: deliver it under
notes.json like the semantic notes).

## `capabilities.json`

**Unblockers stand alone (4-Oct-2026).** Munim shows an unblocker to the owner in a refusal, so
`capabilities.load_subset` resolves a sheet row's "as above" to the row before's text and spells
out bracket codes (`[PIX]` → "Munim's website event tracker (a pixel on the store's pages)",
`[FOOT]`, `[PG]`, `[CRM]`, `[CFG]`, `[POS]`, `[PROBE]`); `test_every_unblocker_stands_alone_in_plain_words`
holds it. `fact_returns.product_unit_return_rate` is `partial` when the store records no return
reasons (`has_return_reasons`: every reason would read "other").

Per metric, the status starts from `docs/architecture/metric-subset-shopify.csv` (plan §2)
and drops to `no` (with the unblocker) when the tenant lacks what it needs:

- **tables first (general rule):** a metric is `yes`/`partial` only if the export wrote, with
  rows, every physical table it reads: its Munim semantic table's `realSource`
  (`capabilities.TABLE_SOURCES`, derived tables resolved to their sources) plus what its
  registry function also reads (`METRIC_EXTRA_SOURCES`, e.g. the `fact_order_line.web_*`
  metrics read `fact_web_event`). `METRIC_SOURCES_OVERRIDE` replaces the sources for metrics
  Munim computes elsewhere (Munim `feat/brand-gaps` 4dea72f9): `fact_web_event.sessions`,
  `cart_sessions` and `checkout_sessions` read `native_session_funnel_hourly`, and
  `website_conversion_rate` and `cart_to_purchase_rate` read it plus `fact_order_line`. These are
  `partial` when sessions are granted; every other `fact_web_event.*` / `fact_web_event_item.*`
  metric is `no`, and `tables.fact_web_event` / `fact_web_event_item` are false (no raw-column
  reads). `v4_input_metrics.*` read `agg_trading_day`, `sales_sku_day` and `dim_sku`; footfall and
  conversion also need `footfall` rows, `in_stock_rate` needs `agg_stockout_day` (not
  exported), and `repeat_customer_share` needs `fact_customer_visit` and `dim_customer`. A metric whose table is unmapped is `no`;
- stock metrics (`v4_inventory_*`, `in_stock_rate`): `stock_reliable` (per-tenant,
  `models/munim/tenants.json`, default false; PilotStore false);
- cost metrics: unit-cost coverage of non-gift-card net sales ≥ 95% (`partial` below 100%);
- sessions (`fact_web_event.*`, `fact_order_line.web_*`): sessions granted;
- customer metrics: customer ids on orders;
- `mtd_pace`, `targets.*`: a parsed targets upload (none from Shopify);
- baselines: 14 days of orders; GMROI and turns: 28 days of snapshots; transfers: 2+ locations;
- `fact_price_change.*`: `no` by the table rule (written empty: no price history).
- forecast (Munim `feat/forecast-v3`): `forecast_lead_accuracy.*` (`forecast_horizon_wape`,
  `_bias`, `_band_coverage` and `naive_horizon_wape` read `forecast_network_horizon` +
  `sales_sku_day`; `forecast_live_wape`, `_band_coverage` and `_scored_days` read
  `forecast_vintage/` + `sales_sku_day`) and `forecast_outlook.*` (`forecast_month_net_sales`,
  `_lower_80`, `_upper_80` and `forecast_year_net_sales` read `forecast_month`;
  `forecast_month_backtest_wape` reads `forecast_month_backtest`) are listed `yes` when
  `build_derived` wrote those tables with rows, else `no` naming the missing table. (A metric
  missing from the file is `no` in Munim, so these tiles were hidden for real brands.) A live
  metric is `yes` from the first vintage; `forecast_live_scored_days` = 0 means "not scored yet".
- the orders forecast (Munim `feat/forecast-orders`, 4-Oct): `forecast_accuracy.forecast_orders_wape`,
  `_bias`, `_band_coverage` and `naive_orders_wape` read `forecast_network_day` + `forecast_store_day`
  + `agg_trading_day` (actual orders are its `bills`); `forecast_lead_accuracy.forecast_orders_horizon_*`
  and `naive_orders_horizon_wape` read `forecast_network_horizon` + `agg_trading_day`;
  `forecast_orders_live_wape` reads `forecast_vintage/` + `agg_trading_day`;
  `forecast_outlook.forecast_orders` reads `forecast_network_day` + `forecast_store_day`, `forecast_aov`
  `forecast_network_day`, `forecast_month_orders` `forecast_month` (`capabilities.ORDERS_FORECAST`).
  Tables-first like the rest: `yes` when build_derived wrote those tables with rows. The
  forecast-accuracy tile's gating list is unchanged, so an export without these keys still shows it.

`has_sessions` states its coverage: `sessions_from`, `sessions_to` and `sessions_days` (days with
hourly session rows; ShopifyQL's hourly backfill is about 35 days).

## Checks

`services/data/tests/test_munim_refresh.py`: incremental equals full on PilotStore (base with a
cost edit; base + Munim's derived tables; a sync inside the day changes nothing; a late refund
outside the 15-day window), full-rebuild rules, settling days, freshness, the run log (full /
incremental / no-change records, a failed export, a failed delivery, bounded, the tenant-scoped
route), delivery (folder, S3 with a fake bucket, Signature V4, reload), refresh.

`services/data/tests/test_munim_live.py`: the light pull keeps the cursor and the regular pull's
bookkeeping (fixture store); on PilotStore the live slice holds 2 Oct 00:00-08:00 for a pull at
08:53, leaves every settled file byte-identical, equals the registry's net sales for the day once
the edge passes every order, is dropped when nothing is after `data_through`, and is delivered
and logged; the route. API: `scheduler.test.ts` "live".

`services/data/tests/test_munim_export.py`: base tables against Munim's columns and types;
`build_derived.py` runs clean; cross-golden: `fact_order_line` net sales equals
`metric_registry.run("net_sales")` by day to the paisa, and `agg_trading_day` (BIGINT rupees
in Munim) is within ₹0.50 of it per day; bills equal orders; gross − discount = net on every
line; returns tie out; SKU forecast rows sum to the store row; Munim's `dim_date` rule
reproduced; the export reads only `tenant=<t>`.
