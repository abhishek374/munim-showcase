# Feature: Boards

Custom dashboard boards with metric cards.

## Pages
- `/` — home board view.
- `/boards/new` — board creation.
- `/boards/:id` — board detail.
- `/metrics` — metric catalog. A metric change/creation request lives on the
  metric's own row there (`/api/semantic-layer/dictionary/:id/requests`,
  `features/ask/routes/semantic-layer.ts`) — not a `boards` feature route.
  Below the table, "Suggested from Ask" (`components/SuggestedFromAsk.tsx`,
  hidden when empty) lists the formulas Ask Munim had to compose because no
  metric was named for them (`GET /api/semantic-layer/metric-requests/suggested`),
  each with a one-click pre-filled request (`POST /api/semantic-layer/metric-requests`).
  Requesting registers nothing — see "The rawSpec promotion queue" in
  `docs/features/ask.md` for the approve-first loop.

## Ownership paths
- Frontend: `artifacts/web/src/features/boards/`
- Backend: `artifacts/api-server/src/features/boards/` — boards, cards routes.
- Routes (paths unchanged): `/api/boards/*`, `/api/cards/*`.

## Capability gating (brand deployments)

A brand folder (`MUNIM_BRAND_DIR`, d2c brand contract §1) may carry a
`capabilities.json` saying per `table.metric` whether the brand's data feeds it
(`yes` / `partial` / `no`; a metric missing from the file is `no`). Hidden,
never zero:

- **Loader:** `api-server/src/lib/capabilities.ts` — `getCapabilities()`,
  `isMetricAvailable(key)`. No env / no file = `null` = legacy: nothing is
  hidden and every gate below is a pass-through (live Munim runs this way).
- **Rules:** `lib/board-grammar/src/capability-gating.ts` (shared by API and
  web). A tile is visible iff every `TileSpec.metrics` / `LEGACY_TILE_METRICS`
  entry is yes/partial and any brand flag it needs is set (store-grain tiles
  need `has_physical_stores`; target tiles, store pace and inputs vs target,
  need `has_targets`). A board is visible iff a non-actions tile is.
  The WIP board always stays (it is the "Add to a board" landing spot).
- **Config pages:** `CONFIG_PAGE_FLAGS` in the same file. Config · Targets
  needs `has_targets`: without it the sidebar entry and the Config card are
  dropped and `/targets` redirects to `/config` (`visibleConfigItems`,
  `useHasTargets`). The target metrics (`targets.*`, `mtd_pace`) are gated by
  their own `no` status. The demo (legacy) keeps all of it.
- **Boards:** `features/boards/tile-gate.ts` (`getBoardSpec` returns the gated
  spec), `board-capabilities.ts` (board/tile visibility, the v3 endpoints a
  hidden board or tile reads, `GET /api/capabilities`). `board-store.ts` drops
  hidden built-ins from lists, 404s their detail and does not seed them.
- **Sales Deep Dive:** `SalesBoard.tsx` hides tiles by tileRef and the Retail
  column / segment / panels when `has_physical_stores` is false
  (`web/src/features/boards/capabilities.ts` hooks).
- **Sales words (5-Oct-2026):** one vocabulary, `salesVocabulary(noStores)` in
  `lib/board-grammar/src/sales-vocabulary.ts` (web: `useSalesVocabulary()`).
  With `has_physical_stores` false: Bills → Orders, Avg bill → AOV, the
  Network column → "All channels", the `trading` section label (board kicker,
  board browser) → "Sales", and no staff / roster advice (weekday, forward and
  forecast-accuracy actions). The Sales snapshot pulse PNG uses the same words
  and, like the tile, drops the Website group for a one-channel brand. Legacy
  and the demo keep the chain's words.
- **Pulses** (`pulse/pulse-visibility.ts`), **action scans**
  (`actions/capability-filter.ts`), **materialization warm-up**
  (`materializations/consumer-catalog.ts`, `board-catalog.ts`), **Ask**
  (`ask/capability-gate.ts`: unavailable metrics become `not_computable` with
  the contract's unblocker) and the **Metric Dictionary** route follow the same
  rule. Tests: `*capabilit*.test.ts`, `pulse-visibility.test.ts`, against the
  fixture `api-server/src/lib/capabilities.pilotstore-shopify.fixture.json`.
- **Web sessions on a brand (2-Oct-2026):** with a brand folder,
  `fact_web_event.sessions`, `cart_sessions`, `checkout_sessions`,
  `website_conversion_rate` and `cart_to_purchase_rate` keep their names but
  read Shopify's hourly session counts plus the orders
  (`ask/semantic-layer/shopify-sessions.ts` → data service
  `metrics/shopify_sessions.py`), clamped to the days the sessions cover
  (`meta.window.clampedToCoverage`, stated on the Ask label). The Web Flow
  stat band then declares only those plus the order metrics and is served from
  the same counts (`/web-flow/stat-band`, `source: "shopify_sessions"`).
  "Why net sales moved" (`web-flow:rca`, 20-Nov-2026) shows too: in brand mode
  `fact_order_line.net_sales_identity` / `net_sales_gap_contribution` read
  `shopify_net_sales_identity` — online net sales = sessions × conversion
  (orders ÷ sessions) × AOV, the last day and the last 7 days against the 28
  days before, a Divisia split shared with the Pixel identity
  (`web_flow.divisia_identity`). Three drivers: Shopify cannot count purchasing
  sessions for an off-Shopify checkout, so that term is 1 and not shown.
  `/web-flow/rca` returns `funnel: null` (the L1 funnel table is the Pixel's)
  and the tile hides it. d2c marks the identity `partial` when the brand has
  sessions (capabilities.py `METRIC_SOURCES_OVERRIDE`). The Pixel tiles and
  the board's summary tile stay hidden (the summary's items are Pixel
  exposures), and only the stat-band and rca endpoints are read; the Web Flow
  pulse adapters build without the summary and the funnel. Tests:
  `boards/brand-web-flow.test.ts`, `pulse/adapters/web-flow-brand.test.ts`,
  web `WebFlowTiles.brand.test.tsx`, `ask/brand-gaps.test.ts`, data service
  `tests/test_brand_gaps.py`, `tests/test_shopify_net_sales_identity.py`.

## Data freshness — unsynced time is never ₹0 (brand deployments, 4-Oct-2026)

d2c refreshes a brand folder after every sync and writes `freshness` into
`capabilities.json` (d2c `munim-brand-contract.md` §1, §1b): `data_through` is
the instant the sales are complete up to; anything after it is "not synced
yet". No `freshness` block, or legacy mode: everything below is off and every
response is unchanged.

- **One reader**: the data service's `brand.freshness()` (re-read when the file
  changes). It is served on `/data/version` as `freshness`; the api-server
  records it from there (`lib/freshness.ts`, via `fetchDataVersion`).
- **Live tiles** (`hourly/today`, `products/status`): the cut is the hours that
  have both happened and been synced. A synced past day is shown whole
  (`nowHour` 24, `dayComplete`), never cut at the wall clock (which read a
  whole day as ~₹0 "so far" just after midnight). An hour that happened after
  `data_through` is `unsynced` (actual null) and draws as a grey "not synced
  yet" column; the tiles add "Data as of …; later hours are not synced yet".
- **Board header** (`SnapshotFreshness`): "Data as of 1 Oct · synced 2 Oct
  08:53 · after 2 Oct 00:00 not synced yet", from snapshot-status `freshness`.
- **Pulse cards**: the footer reads "Sent by … · data as of 1 Oct"
  (`card-blocks.ts` / `report-renderer.ts` `drawFooter`).
- **Ask**: an answer whose window reaches the last synced day while the clock
  is past the data ends with the as-of sentence and carries `dataAsOf`
  (`ask/data-as-of.ts`, applied after the graph — planner and validator
  untouched).
- **Live (hourly, d2c `munim-export.md` "Live (hourly)")**: a brand whose
  `freshness` carries `live` also has today's part day, synced hourly, in
  `v3/live_sales_hourly.parquet` (+ `live_session_funnel_hourly.parquet`), up to
  (not incl.) `live.through`, a whole hour. `brand.Freshness` reads it
  (`live_through`, `live_day`, `live_hours`; `as_of()` adds `liveThrough`;
  `notSyncedFrom` moves to the live edge). Only the live surfaces read the files:
  `hourly/today` plays the live day as today (actuals from the live file, plan and
  band from `forecast_store_day`'s row for the day, shape and yesterday from the
  settled hours; response `live: {day, through}`) and the Web Flow stat band
  (`shopify_sessions.stat_band`: the live day cut at the slice's own sessions edge,
  against the same hours of earlier same weekdays; `live`). Labels: "live, by
  10:00" on the hourly tiles, "Live: today to 10:00, synced hourly and
  provisional" under them, "today live to 2 Oct 10:00" in the board header and
  "live to ..." on pulse footers and the Web Live Watch title. Every settled table,
  window, forecast and Ask answer still ends at `data_through`.
  `tests/test_brand_live.py`.
- **Refresh**: `POST /api/brand/refresh` (bearer `MUNIM_BRAND_REFRESH_TOKEN`)
  installs a delivered export (`MUNIM_BRAND_SOURCE`, data service
  `/data/brand/install`) or reloads in place (`/data/brand/reload`), then drops
  the brand, capabilities and data-version caches. `scripts/build_derived.py
  --changed` rebuilds only the derived tables a refresh's changed inputs reach.
- **Derived on Munim (4-Oct-2026)**: d2c's prod has no Munim checkout, so it
  delivers the base tables only (`current.json` `"derived": "munim"`, plus
  `changed`). The data service installs the delivery and builds our derived
  tables in the new folder before the swap (`brand_build.py`; see its header).
  - It links in our live derived files, then plans: FULL without
    `.munim/installed.json`, after a derived-code change, or with a derived table
    missing; else `--changed <tables differing from the last install>
    --rebuild dim_sku dim_customer --previous <live v3>`. When nothing a builder
    reads changed (e.g. the live slice), only the manifest is rewritten.
  - `build_derived.py` runs in the service's own Python, with the forecast and
    its vintage.
  - It reconciles `capabilities.json` (d2c `capabilities.compose`, line for line):
    a metric whose derived table came out empty is downgraded, and
    `has_forecast` is set.
  - Then it swaps `v3/` and reloads. One build per brand at a time (409).
  - `POST /data/brand/install` answers 202 `{runId}`, and `GET
    /data/brand/build/{runId}` reports the build (`docs=true` adds the installed
    JSON files).
  - The API answers d2c 202 at once. Its `GET /api/brand/refresh/:runId` (same
    bearer) reports the build. When the build is ok, the API writes its own
    copies of brand.json and capabilities.json and drops its caches (from a
    background poll or that GET, once).
  - PilotStore timings (laptop): full 17.7 s, one new day 16.7 s, live slice 0.3 s.
    A delivery without `derived` installs synchronously, as before.
- **Semantic notes travel with the delivery (7-Oct-2026)**: d2c also delivers
  `semantic_overlay.json` and `business_context.md` (its context builder's
  current, reviewed versions; never drafts). **d2c is their source of truth:
  fix a gotcha or the context there, not by hand in our brand folder.**
  - The data service validates them (size cap 4 MB / 256 KB, UTF-8, the overlay
    a JSON object in `SemanticOverlay`'s shape); a bad one is skipped (`notes`
    in the install result) and ours kept, and the data still installs.
  - A delivery without a note never removes ours. Our `dimension_mappings` /
    `value_aliases_curated` are kept when the delivered overlay lacks them.
  - A copy edited here since the last delivery (sha256 not in
    `.munim/notes.json`) is backed up to `.munim/overlay-backups/` and the
    replacement logged. The API writes its own copy the same way (it reads
    both files), then the usual cache reset makes Ask read them at once.
  - No derived-code change: no forced full build.
- Tests: data service `tests/test_brand_freshness.py`,
  `tests/test_brand_install.py`, `tests/test_build_derived_incremental.py`,
  `tests/test_brand_build.py` (a base-only delivery equals a full local build
  on a copy of PilotStore, `MUNIM_TEST_GG_BRAND`);
  api-server `lib/freshness.test.ts`, `routes/brand-refresh.test.ts`.

## Channels — what "Overall" breaks into (3-Oct-2026)

One rule for every board tile and pulse card, written once in
`lib/board-grammar/src/sales-channels.ts` (`salesChannelModel`). Never hardcode
"Overall / Retail / Website".

- **A channel is a group of stores that carry sales.** All PHYSICAL stores
  together are one channel, "Retail stores" (payload key `stores`). Each
  ONLINE store is a channel of its own, named from the data (`dim_store.store_name`
  / `brand.json` `stores[].name`): one online store keeps the payload key
  `web`; several are keyed `online:<store id>` — `hourly/today` then carries
  a roll-up per such key (`web` stays their sum). Other store types (a
  Shopify stocking location) are not channels.
- **Where the store list comes from.** The payload's own store rows when it
  has them (`hourly/today` `stores`), else v3 meta (`dim_store`), else (API,
  no payload rows) `brand.json` `stores`.
- **Legacy (no brand folder — live Munim, retail + web): unchanged.** Overall,
  Retail stores and Website, always broken out.
- **Brand, one channel:** the breakdown would repeat Overall, so it is not
  drawn. Overall alone, with a small note: "Overall = Online store (Shopify),
  the only channel connected" (the source from `brand.json` `source`, served
  on `GET /api/brand`). Channel switches (Sales Deep Dive's category /
  products "Show", Product Catalogue's Channel) are not drawn; 100% "web
  share" columns are dropped; the Sales snapshot draws Network only.
- **Brand, several channels:** Overall plus each channel, in order (retail
  first), named from the data. Switches whose endpoints split only retail /
  online offer "All online" when there are several online stores.

Consumers: web `features/boards/channels.tsx` (`useChannelModel(stores)`,
`useMetaChannelModel()`, `OverallNote`, `channelHue`) → Sales Live (now band,
How today is filling, The week and the month), Sales Deep Dive (Sales through
the day, Sales snapshot, category / products switches), Product Catalogue
(Catalog pulse, Top sellers, SKU maturity). API `brandChannelModel()`
(`lib/brand-profile.ts`) → the Live · Network now and Catalogue health pulse
cards (the note becomes the card's "Overall" legend line). Tests:
`api-server/src/features/boards/sales-channels.test.ts`.

## Long lists — the pagination rule (3-Oct-2026)

A board table with more than 20 data rows pages 10 at a time (numbered
controls, top rows by the tile's ranked measure / the reader's sort; summary
rows on every page). Shared, not per tile: `DataTable` pages flat bodies inside
a tile; `SectionedTable` / `FacetedTable` page per group; `RankedActionList`
pages or folds; the pager is `components/TablePager.tsx`. Pulse cards cap at
top-N + "N more". Constants `TABLE_PAGINATE_OVER` / `TABLE_PAGE_SIZE` in
`@workspace/board-grammar`. Skill: `munim-board-tile-template`, "Long lists".
Test: `web/src/features/boards/components/TablePager.test.tsx`.

Per-tile review (PilotStore-sized catalogue: ~70 categories, 4,078 SKUs, tags /
options with 100+ values):

| Board · tile | Rows on a large catalogue | Decision |
|---|---|---|
| Sales Deep Dive · Sales by category | every category (71 on PilotStore; 180+ possible) | **Paginate** (DataTable; resets on channel switch) |
| Sales Deep Dive · Best and worst products | ≤ 8 + 8 (server `limit`) | Bounded — no change |
| Sales Deep Dive · area / store / pace / profit / snapshot / charts | stores, windows, hours, weekdays | Bounded |
| Sales Live · every tile | channels, hours, stores; product status ≤ 10 + 8 | Bounded |
| Product Catalogue · Top sellers | every selling SKU | **Paginate** (RankedActionList paging, shared numbered pager) |
| Product Catalogue · Winners & losers | quadrant mode: every SKU in the quadrant (thousands) | **Paginate** each open section (SectionedTable); collapsed bands keep the top-5 fold |
| Product Catalogue · What attributes are working | per dimension: up to hundreds of values | **Drop unsold values** (count in the header note) **and paginate** per dimension (FacetedTable) |
| Product Catalogue · SKU maturity | weekly cohorts of the last 3 months (~13) | Bounded by the endpoint's cutoff |
| Product Catalogue · Catalog pulse | 7 days + 5 aggregates | Bounded |
| Product Catalogue · Demand calendar ahead / behind | occasions; drops in 95 days | Paginates through DataTable if a drop calendar exceeds 20 (an open drill pages with its row) |
| Inventory & Cash · Days of cover | Short / Aged open by default: every SKU in the band | **Paginate** each open section |
| Inventory & Cash · Stock-outs, Dead stock | SKU×store pairs | Collapsed top-5 fold; **paginate** when opened |
| Inventory & Cash · Inventory-to-sales index | every category | **Paginate** (SectionedTable flat rows) |
| Inventory & Cash · Ageing & GMROI category breakdown | every category | **Paginate** (DataTable) |
| Inventory & Cash · Transfers, Returns | ₹-ranked action lists | **Fold** under ₹10k (action list — never both). Follow-up: transfers fetch only the first 200 moves |
| Web Flow · Search, Product opportunities | every query / flagged SKU | **Paginate** through DataTable (was a hand-sliced pager, so the header sort only reordered one page) |
| Web Flow · journeys, funnel, RCA, health | top 6 / fixed stages | Bounded |
| Pulse · Category performance | every category | Top 12 + "+K more", no ₹0 rows (already, 2-Oct) |
| Pulse · weekly category share (R4 bars) | every category | **Top 10** by share, no ₹0 rows, "TOP 10 OF N" in the label |
| Pulse · contributors / gainers / decliners, misses, drop | ≤ 9 / 5 / 6 | Bounded server-side |
| Pulse · Actions across boards | per-board capped items | Bounded by boards, not catalogue |

## Tile-by-tile number check (PilotStore, 4-Oct-2026)

Every visible tile was recomputed in DuckDB from the brand's v3 parquet and
compared to the board (report: d2c `Claude outputs/board-verification/`).
Rules that came out of it:

- **A tile declares only the metrics it draws.** The Sales snapshot declared
  gross profit it never shows and vanished for a brand with no unit costs.
- **A window column with no rows is not drawn** (`analytics/lib/window-columns.ts`):
  Sales by category and Best and worst products had a "Today" column of dashes.
- **Averages divide by calendar days**: "Sales through the day" divided an
  hour's 7-day sum by the days that sold in that hour (overnight hours 2–3.5×).
- **Labels match their window**: "Next 28 days" summed the 30-day forward
  forecast (`forwardForecast28`, board-grammar); Winners & losers compared 30
  days of sales with a 29-day band.
- **No rupee rounding before a sum**: `/sales/categories` and the movers'
  daily rows carry paisa, not rupees, so small categories' averages match.
- **Two SKUs with one title get an id tail** in a list (`data-service/display_names.py`).
- **No margin, index or stock column without its inputs**: Winners & losers'
  GM contrib, the attributes Index; copy follows (`analytics/lib/sales-board-copy.ts`,
  the attributes tile's `noInventory` copy).
- **An exception is only raised when its tile calls it one** (a cohort past
  `COHORT_CURVE_EDGE_PP`), and a gap between percentages is in points.
- **Sales Live says what it shows**: once today is not synced, the board and
  now-band copy name the last synced day (`withFreshnessCopy`).
- **Fallers are products that fell, not products withdrawn**: `/products/movers`
  drops Shopify draft / archived / deleted products from fallers and sends
  `prior` + `priorSales`; Best and worst products draws a "Before" column.
- **No targets, no verdict**: a brand's `product/catalog` `targets` is null
  (the 11-store chain's catalogue targets are legacy only); the stat band,
  catalog pulse and Catalogue-health card draw no verdict colour.
- **A part month is marked**: `/forecast/monthly` rows carry `lastYearDays` /
  `lastYearPartial`; Next 12 months shows "part month · N of M days".
- **Days read "Thu 1 Oct"** on every tile (`dayRowLabel`), and an online-only
  brand's forward book says "Total" / the store's own name, not "Store".

## Important behavior — do not change
- Boards are currently in-memory (known limitation — they reset on server restart; a separate proposed task covers persistence). Do not "fix" this as a side effect of other work.

## Verification
```sh
pnpm run check:boards
pnpm --filter @workspace/api-server run test -- src/features/boards
```
