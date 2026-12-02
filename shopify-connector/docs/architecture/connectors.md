# Connectors and the data model

Status: **starting design** (25-Sep-2026). It is written to be challenged:
change it here when a real API contradicts it, and record why.

The product is only as good as three things: how easily a merchant connects,
how honestly the sources are joined, and how the numbers settle over time.
This document covers all three.

## 1. Flow

```
 merchant clicks "Connect"          per tenant, per source, on a schedule
 ───────────────────────▶  auth  ─▶  pull(cursor)  ─▶  raw/  ─▶  canonical/  ─▶  aggregate/  ─▶  metric registry  ─▶  page + Ask
                           (OAuth/     incremental,     append-   normalised,     daily rollups     one computation
                            API key)   idempotent       only,     joined via
                                                        replayable identity_map   
```

- **Raw** is append-only JSON/Parquet exactly as the API returned it, under
  `raw/tenant=<id>/source=<src>/stream=<s>/dt=YYYY-MM-DD/run=<run_id>.parquet`
  (`dt` = the record's cursor date, not the pull date). Nothing
  downstream is trusted that can't be rebuilt from raw.
- **Canonical** tables are source-agnostic (an order is an order, whichever
  checkout took it). They are rebuilt from raw and carry `tenant_id` and
  `source`.
- **Aggregate** tables are daily rollups for the page. The metric registry
  reads aggregates first, then canonical, and raw never.
- A **manifest** per tenant records, for every table, its rows, date range,
  last successful pull, `settling_days` and source. This is the data version
  that caches key on (see `reference/munim/data/v3/manifest.sample.json`).

## 2. The adapter interface

Every source implements the same interface. A new source is a new folder, not
a special case in shared code.

```python
class Connector(Protocol):
    source: str                                                # "shopify", "meta", "shipments.indiapost"
    auth_kind: Literal["oauth", "api_key"]
    def test(self, creds: Creds) -> TestResult: ...            # shown in onboarding: scopes ok? account id?
    def discover(self, creds: Creds) -> list[StreamSpec]: ...  # streams: primary key, cursor field, settling_days
    def pull(self, creds: Creds, stream: str, since: Cursor, until: datetime) -> Iterator[RawBatch]: ...
    def normalise(self, stream: str, raw: DuckDBRelation) -> dict[str, DuckDBRelation]: ...  # canonical table -> rows
```

The full contract (`StreamSpec`, `connector_state`, the `connection` table,
landing and the checklist) is in the `add-connector` skill. This document
covers the design, and the skill covers the mechanics.

Every connector must satisfy the following:

- **Incremental, never a full dump each day.** Each stream has a mode
  (`StreamSpec.mode`): `incremental` streams pull by `updated_at` and re-read only a
  small overlap behind the cursor (`[cursor − overlap_days, now]`, 2 days for Shopify:
  a refund or a return bumps the order's `updatedAt`, so the overlap only covers clock
  skew and late commits); `full_refresh` streams (a catalog) and `snapshot` streams
  (stock levels, shipping rules) read everything, which is small. `settling_days` is
  only the "still settling" label. The first pull of an incremental stream is its full
  history (a bulk export), and a payload change (`StreamSpec.version`) re-backfills it.
  Tables, grain and keys: `docs/architecture/canonical-tables.md`.
- **Idempotent.** Re-running the same window produces the same canonical rows.
  Dedupe on `(tenant_id, source, source_id)` and keep the latest `updated_at`.
- **Rate-limited, with backoff.** Shopify uses a cost-based GraphQL bucket, and
  Meta uses per-ad-account usage headers. Respect them. A tenant's backfill
  must not starve other tenants' daily pulls.
- **Honest about gaps.** A failed pull marks that tenant/source/day as
  `stale` in the manifest. The page shows "Meta data is 2 days old", never a
  silent zero.
- **Credentials are encrypted at rest** (`CREDENTIALS_KEY`), scoped to the
  tenant, and never logged or sent to the LLM. OAuth refresh happens inside
  the connector.

## 3. Sources (v1)

| Source | Auth | Entities pulled | settling_days | Notes |
|---|---|---|---|---|
| **Shopify** | OAuth app (Admin GraphQL API) | built: orders (+ `note_attributes`, lines, discounts, shipping lines, refunds with lines, returns with lines, customer id), products/variants/inventory items, locations, daily inventory-level and shipping-rule snapshots, customers (ids + order counts), store visits via ShopifyQL (`sessions`: daily and hourly funnel, landing page × UTM, channel × device). Next: fulfillments | orders/refunds 15 by default, per tenant in `settling.py` (label and the Munim export's first cutoff guess); re-read overlap 2 days | `note_attributes` is where GoKwik writes UTMs, landing URL, payment provider. Verify the ShopifyQL API surface for the app's API version before depending on it. |
| **GoKwik** | API key (merchant) | checkout orders, payment mode (COD/prepaid), RTO-risk flags, abandoned checkouts | 14 | Much of GoKwik's value is already on the Shopify order. Start from `note_attributes` and add the GoKwik API only for what isn't there (abandoned checkouts, COD risk). |
| **Meta Ads** | OAuth (Marketing API) | insights at ad level × day: spend, impressions, clicks, purchases, purchase value; campaign/adset/ad names | 28 | Meta restates attributed results for weeks. Store the attribution setting with the row. Meta's own purchase count is a *claim*; the order-matched count is the truth. |
| **Payment gateway** | API key | payments, refunds, settlements (UTR, fees, tax) | 45 | One adapter per gateway (`payments/razorpay`, `payments/easebuzz`, ...) into the same canonical tables. |
| **Shipments** | per carrier | shipments, status events | 30 | Generic `ShipmentProvider`, section 4. India Post is the first adapter. |

## 4. Shipments: the generic interface

Brands switch carriers and aggregators often, so shipping is the source most
likely to multiply. Every carrier normalises into the same two tables.

```python
class ShipmentProvider(Connector, Protocol):
    carrier: str                                                    # "indiapost"
    def track(self, creds: Creds, awbs: list[str]) -> Iterator[RawTrackingEvent]: ...
    STATUS_MAP: dict[str, ShipmentStatus]                           # carrier text/code -> canonical
```

Canonical tables (full columns are in the `add-connector` skill):

```
shipment_events  tenant_id, carrier, awb, event_time, raw_status, status, location, remark
shipments        derived from shipment_events, never pulled separately: order_id, awb, carrier,
                 payment_mode, cod_amount, dest_pincode, created/picked_up/delivered/rto_* timestamps,
                 current_status, attempts, is_final
ShipmentStatus   created | picked_up | in_transit | out_for_delivery | delivered | delivery_failed |
                 rto_initiated | rto_in_transit | rto_delivered | lost | cancelled
```

- `STATUS_MAP` is the only carrier-specific logic downstream of `pull`. It is
  a reviewed table with a test per phrase. An unmapped phrase is logged and
  kept as `raw_status`, never guessed.
- The carrier adapter only *tracks*. The AWB list comes from Shopify
  fulfillments (`tracking_number`, `tracking_company`). Poll non-final AWBs
  only, until `is_final` or 45 days. India Post tracks by the 13-character
  article number and returns free-text statuses. Verify its API access
  (bulk-customer API vs public tracking) before building the adapter.
- A second carrier is a new folder plus a `STATUS_MAP`, nothing else.
- RTO is a canonical status, not a per-carrier flag, so the RTO rate means the
  same thing whichever carrier shipped.

## 5. Joining the sources: `identity_map`

The one table that makes this product more than four dashboards side by side.
It is built in the normalise step, so metrics never re-derive a join:

```
identity_map     tenant_id, order_id, key_type, key_value, source, confidence, matched_by
                 key_type ∈ gokwik_order | checkout_token | payment_id | settlement_id | awb |
                            utm_source | utm_campaign | utm_content (= Meta ad id) | utm_term (= adset id) | landing_url
```

- Built from the most reliable key available for each pair:
  - Shopify ↔ GoKwik: the GoKwik ids written into `note_attributes`.
  - Shopify ↔ payment: the gateway reference on the order transaction.
  - Shopify ↔ shipment: the fulfillment tracking number. An AWB is unique per
    carrier, not globally.
  - Order ↔ ad: `utm_content` / `utm_term` from `note_attributes`. During
    onboarding, check that the tenant's Meta URL parameters set
    `utm_content={{ad.id}}`.
- `confidence` is `exact` or `inferred`, and inferred matches are shown as
  inferred.
- Unmatched rows are a first-class number: "412 of 2,739 orders have no ad
  attribution". They are never dropped and never guessed.

## 6. What the one page shows (v1 metric tree)

Leading question: **"Is my business making money, and where is it leaking?"**

- **Sales:** orders, gross sales, net sales (after refunds and RTO), AOV,
  new vs repeat.
- **Acquisition:** spend, order-matched ROAS (not Meta's claim), CAC,
  cost per order by campaign/adset/ad, and share of orders with no
  attribution.
- **Funnel:** sessions → add-to-cart → orders. Conversion is recomputed as
  orders ÷ sessions, never Shopify's reported checkout conversion, which is
  wrong under GoKwik. Bot/junk sessions are flagged.
- **Payments:** prepaid vs COD mix, settled vs pending, gateway fees, and
  settlement lag.
- **Delivery:** RTO rate (by pincode, payment mode, campaign), delivery time,
  and shipping cost per order.
- **Contribution:** net sales − COGS − ad spend − shipping − gateway fees −
  RTO loss. Each input is marked `not_computable` with its unblocker until its
  source is connected.

Every metric is either computable, with a spec, or `not_computable`, with the
source that would unblock it. There is no third state.

## 7. Onboarding flow (the "easy to integrate" goal)

1. Install the Shopify app (OAuth). This alone is enough to show a first
   page: sales, funnel, and attribution from `note_attributes`.
2. Each further source is one card: "Connect Meta", "Add GoKwik key",
   "Add payment gateway", "Add shipping". Each shows `test_connection` status
   and the metrics it unlocks.
3. Backfill full history (a Shopify bulk export) in the background, and show the page as soon as the last
   7 days land.
4. Before the first real customer, time a merchant from "Install" to seeing
   their page. The target is under 10 minutes for Shopify + Meta.

## 8. Decisions from the first build (26-Sep-2026, Shopify orders end to end)

- **Shopify auth v1 = a Dev Dashboard app's Client ID + Client secret** (client
  credentials grant). Shopify stopped issuing legacy custom-app `shpat_` tokens on
  1-Jan-2026, and the connector exchanges id + secret at
  `https://{shop}/admin/oauth/access_token` for a 24-hour token, cached in memory and
  re-minted once on a 401. **This only works when the app and the store are in the
  same Shopify organisation.** A merchant's store in another org needs the OAuth
  install flow, which is the follow-up for real customers. A legacy `shpat_` token is
  still accepted. Both shapes are stored as one opaque encrypted secret. Without
  `read_all_orders`, Shopify returns only 60 days of orders, so onboarding flags it
  as a missing recommended scope.
- **API version pinned to `2026-07`.** One exception: the `shop_policies` stream sends
  `returnPolicyProfiles` (structured return windows) with `2026-10`, the first version
  that serves it (`queries.RETURN_RULES_VERSION`, a per-call `version` on the transport);
  if it errors, the policy text is still read. Moving everything to 2026-10 was checked on
  4-Oct-2026 against the 2026-10 release notes: none of its breaking changes touches a field we read
  (`ProductVariant.barcode` is deprecated there, not removed), so it is a separate,
  goldens-checked bump. REST `note_attributes` is `customAttributes`
  in GraphQL. Net sales reads `currentSubtotalPriceSet`, which reflects refunds, returns
  and edits and includes tax when `taxesIncluded` (typical for GST-inclusive Indian
  stores). **Decided 27-Sep-2026:** net sales follows Shopify's definition (excludes
  tax, reversals dated when processed). The metric does not match it yet; the three gaps
  and the work are in `.agents/specs/product-evolution-plan.md` section 5.2.
  **Superseded 1-Oct-2026** by the founder's definition in section 10.
- **`normalise` returns SQL** over a `raw_<stream>` view rather than a DuckDB relation.
  The pipeline (`services/data/sync.py`) owns the connection, the view and the atomic write.
- **Canonical is rebuilt from all raw on every sync.** It is simple and replayable.
  Switch to rebuilding only the settling window when raw grows large.
- **Credentials** are an AES-256-GCM envelope in `connections.secret_ciphertext`
  (tenant + source bound as AAD), not an external secret manager yet. The API decrypts
  per call and passes the token to the internal-only data service
  (`x-internal-token`); the data service never stores it.
- **One store per tenant** in v1: raw is keyed by tenant + source, so a second store
  would mix into the first. The API refuses it (409).
- **Syncs are synchronous** ("Sync now", plus one automatic first backfill after
  connect) **and daily** (1-Oct-2026): an in-process scheduler in the API
  (`apps/api/src/features/connections/scheduler.ts`) syncs every active store once a
  day after 02:00 shop time, one store at a time, through the same code as the button.
  One API machine (the toml pins it); `SYNC_SCHEDULER=off` disables the timer. On Fly the
  timer is off because the API machine suspends when idle (2-Oct-2026): prod's clock is a
  GitHub Actions schedule (`.github/workflows/sync-prod.yml`, hourly) calling
  `POST /api/internal/sync` and polling it until the pass ends; dev has no schedule.
- **Fixture store** (`munim-demo.myshopify.com`) is a deterministic stand-in that answers
  the same GraphQL documents. It powers the demo, the tests and the goldens with no
  Shopify account. Its orders are synthetic.

## 9. Open questions (resolve with real API access)

- ~~Is ShopifyQL available at the needed API version?~~ Yes at 2026-07 (seen live 1-Oct-2026),
  but only with protected customer data level 2; see section 11.
- Which GoKwik merchant APIs exist beyond what is already on the Shopify order?
- India Post: API access model, rate limits, status vocabulary.
- Meta: does the Purchase event fire for GoKwik orders (CAPI)? This decides
  whether Meta's ROAS is worth showing next to the order-matched one.
- Scheduler: in-process (decided 1-Oct-2026, extended in section 11). Revisit with a
  database lock or an external tick if the API ever runs on more than one machine.

## 10. Decisions from the stream build (1-Oct-2026)

- **Net sales = line sales after discounts, excluding tax, before refunds** (founder,
  1-Oct; matches Munim's `net_sales_inr`). Refunds are their own metric, dated when
  processed; turnover = what customers paid (incl. tax and shipping), before refunds. The
  per-line arithmetic is the `net_sales` column of canonical `order_lines`.
- **Full history by bulk export.** With `read_all_orders`, the first orders pull is a
  `bulkOperationRunQuery` (async, no cost cap, JSONL re-nested by `__parentId`); daily
  pulls page by `updatedAt`. A bulk export allows at most five connections, only Node
  types and no connection inside a list, so refund lines and return lines (and line items
  past the first five on a paged order) come from one sized follow-up query of aliased
  `order(id:)` blocks. Both paths produce the same record shape; a test pins that.
- **Query cost is computed offline** (`connectors/shopify/cost.py`, Shopify's documented
  rules): page sizes are derived from it, the fixture refuses anything over 1,000 points,
  and a `MAX_COST_EXCEEDED` from the real API halves the page instead of failing.
- **Protected customer data degrades, never fails**: only `customer { id }` is asked
  for; if Shopify refuses it, orders land without it and the manifest says why.
- **Capability gating**: registry metrics declare `needs` (source + stream); a tenant
  without them gets `not_computable` naming the missing stream.

## 11. Store visits and per-stream schedules (1-Oct-2026)

**ShopifyQL, seen live** on the dev test store (munim-rehearsal, API 2026-07, the public app's
token): `shopifyqlQuery(query:)` exists and its response type is `{ parseErrors: [String!]!,
tableData { columns { name dataType displayName ... } rowMetadata rows: JSON } }`. With
`read_reports` granted but **no protected customer data level 2**, Shopify refuses the field:
"Required access: `read_reports` access scope. Also: Level 2 access to Customer data including
name, address, phone, and email fields". So level 2 must be requested on the app (a
custom-distribution app declares it in the Dev Dashboard; the public app needs Shopify's
review) before any store returns visits. The dataset's column and dimension names
(`sessions_with_cart_additions`, `landing_page_path`, `utm_*`, `referrer_*`,
`session_device_type`, `human_or_bot_session`, `pageviews`, `bounce_rate`) and the `rows` shape
are from Shopify's docs and the store audit, not yet seen live: the fixture answers them, and
the connector degrades (an unknown optional column is dropped with a manifest note, an
unknown breakdown dimension skips that table with a note, only the day totals failing fails
the stream).

**Tables:** `sessions_daily`, `sessions_hourly`, `sessions_landing_daily`,
`sessions_channel_daily`, and (7-Oct-2026) `sessions_flags_daily`, `search_funnel_daily`,
`web_vitals_daily`, `visitors_windows` (grain, rules and the mapping to Munim's web board are in
`canonical-tables.md`). The flags, search_conversions and web_performance queries were checked
live on PilotStore's admin report editor before they were written. Metrics: `sessions`, `cart_sessions`, `orders_per_session` (orders ÷
sessions, the GoKwik-safe conversion), `cart_to_order_rate`.

**A fourth stream mode, `window`**, for pre-aggregated figures the source restates: every pull
re-reads whole days (last 3 + today); canonical keeps, per partition and day, the latest run
that read it. A partition added to a connector after a store's first backfill holds less
than its depth: sync passes each partition's earliest day in raw (`windows_read`), and a
partition never read, or read only from a later day than its depth reaches, reads its full
depth once, then joins the routine re-read. It is source-agnostic: Meta insights (attribution restated for ~28 days) use
the same mode with a longer overlap. Borrowed ideas: Singer tap-shopify's lookback window and
dlt's "replace by partition" merge, built on our own raw → canonical pipeline (no new
dependency).

**Per-stream schedules.** Each `StreamSpec` has `every_hours` (orders and sessions 6, catalog,
locations, stock, shipping rules and customers 24); the data service publishes it on
`/connectors/<source>/streams` and the API scheduler (`features/connections/scheduler.ts`) is
source-agnostic:

- slots at 02:00 shop time + the store's offset, then every `every_hours`; a stream is due when
  it has no success since its latest slot and no attempt within min(3 h, half its cadence);
- each store gets a stable offset in a 120-minute spread (FNV hash of tenant/source), so many
  stores do not fire at 02:00;
- all of a store's due streams run as ONE job, in the connector's order, through the same
  `connectionsService.sync` as "Sync now" (the daily streams' slot is also a 6-hourly slot, so
  they ride along); `sync_runs.stream` is `all` or the names synced;
- one job per store at a time (in-flight set + the `running` row's 409 + the data service's
  per-stream lock); `concurrency` stores at once, default 1 because each pull's DuckDB may take
  1 GB of the 2 GB machine; most-overdue store first; a tick never waits on another tick;
- Shopify's cost bucket is per store and the client already waits on `throttleStatus`, so a
  store's queries never exceed its bucket and stores do not compete for it.

**ShopifyQL has its own budget (2-Oct-2026).** Separate from the leaky bucket: about 1,000
points per window (~60 s), reported as `extensions.shopifyqlCost {requestedQueryCost,
maximumAvailable, currentlyAvailable, windowResetAt}` on success and as
`errors[].extensions.cost` (same fields, no `throttleStatus`) on `THROTTLED`. Cost grows with
the date range, the SHOW columns and the GROUP BY dimensions; since 30-Jan-2026 long ranges
are throttled harder (Shopify: ~20–30 days are likely to succeed). The client used to retry a
`THROTTLED` with the leaky-bucket logic: no `throttleStatus` meant 0.5–8 s backoffs, six
attempts in ~15 s, inside one window, so a store whose budget was spent always ended in "kept
throttling" (PilotStore's sessions on prod). Now (`client.py`, `shopifyql.py`):
- a `THROTTLED` / 429 waits until `windowResetAt` (or the bucket refill, or backoff from 2 s),
  never an immediate retry, up to 5 minutes per request, then `ConnectorThrottled`;
- a query whose `requestedQueryCost` exceeds `maximumAvailable` can never run: it raises
  `ConnectorCostError` at once and `pull_partition` halves that date window, down to one day;
- after a success the client waits for the window when what is left cannot cover a query like
  the last one (pacing, so the next query is not throttled at all);
- windows are read newest first, and the partitions after the day totals stop starting queries
  after 20 minutes or on a throttle, with a note (`Not read this run (...)`), so the stream
  still lands and the call ends inside the API's 45-minute timeout;
- the manifest's `lastError` names the kind (`ConnectorThrottled`, `ShopifyQLSyntaxError`,
  `ConnectorCostError`; a protected-data refusal is `status: skipped` with `notes.access`) and
  `lastErrorMessage` carries the merchant-safe message with the budget figures.

**Why not new infrastructure:** the in-process timer already gives one writer (one machine
owns the volume), the job unit is a store, and the throughput needed is small: a steady-state
job is a few paged order calls plus ~11 ShopifyQL queries, so even at 4 jobs per store a day
one worker covers hundreds of stores. A queue (or a database lock) becomes necessary only with
a second API machine or when jobs per day outgrow one worker; the `due()` / job split is the
seam where that queue would go.
