# Feature: Analytics

Targets and the v3 read-through proxy. The network / stores / drops /
inventory / campaigns pages and their `/api/*` proxies were retired in the
four-board consolidation and, on 8-Sep-2026, deleted together with the
data service's legacy CSV universe they fronted.

## Pages
- `/targets` — target tracking (`artifacts/web/src/features/analytics/pages/Targets.tsx`).
- Board pages (Sales, Inventory & Cash, Product & Catalogue, Web Flow) live in
  `features/boards` and read `/api/v3/*` through `features/analytics/api-v3.ts`.

## Forecast accuracy (Sales Deep Dive, 3-Oct-2026)
- Tile `network-pulse:forecast-accuracy` (`components/ForecastAccuracy.tsx`),
  under "What moved it" after the forward chart. It reads
  `/api/v3/forecast/accuracy` (`useV3ForecastAccuracy`): network WAPE / MAPE /
  bias / band over the last 7 and 30 days against the "same weekday last
  week" benchmark, and per-SKU WAPE by sales group (top 10 / bottom 10 /
  rest). Data service `metrics/forecast_accuracy.py`; the same functions are
  the `forecast_accuracy.*` registry metrics Ask answers from.
- What it scores differs by mode: legacy = the LightGBM model's backtest
  folds; brand = the d2c exporter's seasonal naive. Offline backtest and
  baselines: `scripts/backtest_forecast.py`. A brand sees the tile only when
  its capabilities.json lists the `forecast_accuracy.*` metrics.

## Ownership paths
- Frontend: `artifacts/web/src/features/analytics/` — `api-v3.ts` (v3 hooks),
  `pages/Targets.tsx`, `components/SnapshotFreshness`, `lib/`.
- Backend: `artifacts/api-server/src/features/analytics/` — `routes/targets.ts`
  (+ `data/targets.ts`) and `routes/v3.ts` (pure proxy to the data service's
  `/data/v3/*`, wrapped by the materializations read-through cache).
- Routes: `/api/targets/*`, `/api/v3/*`.

## Where the old surfaces went
- Pulse reports (R1–R9) and the digest read the data service's
  `/data/v3/pulse/*`, `/data/v3/stores*`, `/data/v3/drops*` and
  `/data/v3/campaigns*` directly (`features/pulse/data-service-adapter.ts`,
  `features/digest/digest-service.ts`).
- Ask Munim's prompt snapshot and dimension resolver read `/data/v3/stores`,
  `/data/v3/stores/compare`, `/data/v3/drops`, `/data/v3/campaigns`
  (`features/ask/stores.ts`, `pipeline-steps.ts`, `dimension-resolver.ts`).
- Every number on those surfaces is the same computation the boards and the
  semantic layer use (v4_trading_day specs, metric_registry, agg_drop_status /
  drop_daily, agg_campaign / campaign_send) — see `artifacts/data-service/main.py`
  "Pulse / prompt endpoints on the v3 universe".

## Important behavior — do not change
- Data is deterministic (the committed `data/v3` universe) — same inputs
  produce the same numbers. Do not introduce randomness.
- `data/v3` is the ONLY data directory; there is no `DATA_DIR` any more.

## Verification
```sh
pnpm run check:analytics
```
