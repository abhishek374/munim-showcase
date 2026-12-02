---
name: munim-forecast-onboarding
description: Onboard a new brand's demand forecast on Munim (brand mode, MUNIM_BRAND_DIR) — factor detection, the rolling-origin backtest and its success gates (beat the naive baselines at 1/7/30 days ahead, 80% band coverage near 80%, the monthly projection against the run rate), the Gemini review gates with their cost cap, publishing (build_derived, vintages, capabilities), the forecast tiles check, the frozen forward test, and the known failure modes (growth step-ups, festivals, sparse SKUs, a short calendar). Use whenever a brand's forecast is built for the first time, its data is regenerated, the engine (forecast_engine.py / forecast_monthly.py) changes, or someone asks "can this brand trust its forecast?".
---

# Munim — onboarding a brand's forecast

The forecast is one engine for every tenant (`docs/features/forecast-engine.md`):
`forecast_engine.py` (daily, 30 days, network / store / SKU, conformal 80%
bands), `forecast_monthly.py` (the current year by month + the next 12 months),
published by `scripts/build_derived.py`. Nothing is tuned per brand by hand:
the factors a brand's data supports are DETECTED, the ensemble weights LEARN
from its own errors, and the bands CALIBRATE on its own misses. Onboarding is
proving that this worked for the brand — in numbers, before the brand sees a
forecast — and writing down where it did not.

PilotStore (3/4-Oct-2026) is the worked example throughout: one web store,
~1,300 SKUs, 877 days of which only ~9 months at today's scale, a 4x step-up in
July 2026. Reports: `<d2c repo>/Claude outputs/forecast-engine/` and
`.../forecast-v3/`.

## 0 — Setup (a copy, never the live folder)

- Your own worktree of Munim on the forecast branch; system Python with
  pandas/numpy/duckdb/fastapi (the data-service venv may lack pytest).
- Copy the brand folder (`C:/munim-brands-v2/t_<brand>`) to a work folder and
  build there: `build_derived.py` rewrites tables and appends a vintage. Never
  build in the live brand folder or on Fly; the exporter publishes that.
- No LLM spend except the review gates in §4 (state the cost first).

## 1 — Factor detection

```bash
cd artifacts/data-service
python -c "import forecast_engine as fe; i = fe.load(r'<copy>/v3'); print(i.factors.table())"
```

Every factor gets a status (`used / available / absent / unreliable /
too_short / not_modelled`). Check, and write down:

| Factor | What to check | PilotStore |
|---|---|---|
| level_trend, weekday | 14 / 28 selling days | used |
| occasions | `dim_date` + `dim_occasion` run **≥ 30 days** past the last sale (the daily horizon) and, for the monthly forecast, **≥ 13 months** | used, but the calendar stops 28 days out (2026-10-29) and has no 2027 dates — follow-up for the exporter |
| holiday, payday | flags present in `dim_date` | used |
| month | 730 days of MATERIAL sales (not just history) | too_short (≈ 9 months material) |
| sessions | ShopifyQL funnel present and unthrottled | absent until the throttle fix |
| discounts, launches, stock-outs, ad spend | available; off by default (`Config.use_drivers`) — no backtest gain | available |
| fresh/repeat share | not_modelled: known only after the day | not_modelled |

A factor marked `used` on thin evidence is the first suspect when a backtest
looks wrong. The per-occasion effect needs two seasons at material volume
(`Config.min_instances`); below that only pooled pre/peak/post effects apply.

## 2 — Build and backtest

```bash
cd artifacts/data-service
python scripts/build_derived.py --dir <copy>/v3              # ~30 s brand, ~6 min legacy
cd ../..
python scripts/backtest_forecast.py --engine --monthly --data <copy>/v3 --out <dir>
#   engine_<mode>.md   daily: h = 1/7/14/28/30 x windows, baselines, SKU groups,
#                      the 30-day total, and the ONBOARDING GATES table
#   monthly_<mode>.md  monthly: 1..12 months ahead vs run rate / seasonal naive
python scripts/backtest_forecast.py --measures --data <copy>/v3 --out <dir>
#   measures_<mode>.md orders, AOV, orders x AOV and direct revenue at 1/7/14/30 days, DM tests
```

Development rule: tune only on windows that end before the last 30 days
(`--end <date>`); ablate with `--cfg '{"weight_power": 6}'`. A Config change
moves the goldens for every tenant — it needs both tenants' backtests before
and after, never one brand's.

## 3 — Success gates

The engine table prints them; all are on network net sales.

| Gate | Pass | PilotStore (4-Oct) | Legacy |
|---|---|---|---|
| Beats the best naive (last week / 7-day mean), 1 day ahead, last 90 and 365 days | engine WAPE < best naive | PASS 18.0 vs 18.8; 23.9 vs 24.9 (3.2.0) | PASS 4.6 vs 50.3 |
| Same, 7 days ahead | | FAIL 24.0 vs 23.9 (last week); PASS 30.3 vs 30.6 | PASS |
| Same, 30 days ahead | | **FAIL** 44.2 vs 42.6 (7-day mean); 47.7 vs 46.1 (3.1.0: 44.7, 48.0) | PASS 5.8 vs 52.1 |
| 80% band coverage, 1 / 7 / 30 days ahead, last 365 days | 70–90% | PASS 86 / 84 / 83 | PASS 77 / 75 / 79 |
| Monthly, 1 month ahead, last 12 month-end origins | projection WAPE < run rate | PASS 28.6 vs 32.1 | PASS 4.1 vs 33.6 |
| ORDERS (4-Oct): beats the best naive in orders, 1 / 7 / 30 days ahead, last 90 and 365 days | engine WAPE < best naive | 3.2.0: 1 day PASS 16.3 vs 17.0, 20.4 vs 21.4; 7 days FAIL 25.1 vs 23.8 (last week), PASS 29.3 vs 29.5; 30 days **FAIL** 44.9 vs 44.8, 47.6 vs 47.2 (7-day mean) (3.1.0: 46.1, 48.5) | PASS at every lead (4.8 vs 50.7 … 9.6 vs 61.6) |
| Orders × AOV vs direct revenue (Diebold-Mariano) | keep the better one as the published revenue | direct (orders × AOV never significantly better; worse at 1 and 30 days over all history, p 0.02 / 0.03) | direct (worse at 7 days over 365, p 0.05) |

A FAIL does not block publishing on its own; it decides what the brand is
told. The tiles colour the error red when it is worse than the benchmark, and
the onboarding note says plainly which lead times to plan on. Never "fix" a
gate by tuning on the window that scores it.

Read beyond the gates: bias by window (a growing brand runs persistently
low), the by-month table (does one month carry the error?), the by-phase
table (festivals), the SKU groups (top-10 median WAPE; phantom SKUs).

## 4 — Gemini review gates (optional, capped)

Two reviews, Gemini on the Flex tier only (no silent fallback to standard),
**hard cap $0.30 per onboarding run** across both, ledger kept with tokens and
cost. The API key is read into memory from the environment / `.env`, never
printed or written.

1. **Code review** — the diff (engine, monthly, publishing, metrics), asking
   for leakage (anything that reads a day after the origin), band bugs,
   reconciliation and determinism. Every finding is applied or rejected WITH
   evidence (a test, a backtest number) in `gemini_review_code.md`.
2. **Results review** — the gates table, the engine and monthly backtests, the
   factor table; asking whether the claims follow from the numbers. Disputes go
   into the report as stated limits, not into the code.

A gate passes when no unresolved high-severity finding remains. If Flex is
refused or the cap would be crossed, skip and say so; the gates in §3 do not
depend on it.

## 5 — Publish

- The d2c exporter runs `build_derived.py` for the brand folder (Munim first,
  then the exporter, then rebuild the brand).
- `build_derived` appends the forward forecast to `forecast_vintage/` (one
  partition per origin day, append-only; the first forecast published from a
  day's data is the one kept). Never delete or rewrite a vintage: live
  accuracy by days ahead is scored on them.
- The brand's `capabilities.json` must list the forecast metrics
  (`forecast_accuracy.*`, `forecast_lead_accuracy.*`, `forecast_outlook.*`) or
  the Forecast accuracy and Next 12 months tiles stay hidden (gating:
  `board-capabilities.ts`). That list comes from the exporter.
- `dim_date` / `dim_occasion` must cover the next 13+ months for the monthly
  forecast; until then months past the calendar use the average festival
  effect of their calendar month and say "calendar estimated".

## 6 — The tiles check

Data service with `MUNIM_BRAND_DIR=<copy>`; then:

```bash
curl -s localhost:<port>/data/v3/forecast/accuracy  | python -m json.tool | head -80
curl -s localhost:<port>/data/v3/forecast/monthly   | python -m json.tool | head -60
curl -s "localhost:<port>/data/v3/forecast/network?horizon=forward" | python -c "import json,sys; r=json.load(sys.stdin)['rows']; print(len(r), r[0], r[-1])"
```

- Forecast accuracy: method `munim-local-ensemble`; 7/30-day WAPE vs
  benchmark; **By days ahead** rows 1/7/14/30 with errors rising with the
  lead; "Published forecasts" says `not yet` until a vintage reaches its day
  and the vintage count goes up one a day after go-live.
- What is coming: 30 bars and the dashed 80% range; where the range runs off
  the chart the legend says from which day.
- Next 12 months: the year total and next-12 total with ranges; a short
  history shows the wide-range note; the calendar note names the first
  estimated month.
- Registry = tile: `POST /data/metric` with `{"spec":{"kind":"registry","fn":"forecast_horizon_wape"},"dimension":["days_ahead"]}`
  and `forecast_month_net_sales` by `month` return the tile's numbers exactly.
- Screenshots at 1440 px and 390 px, both modes (brand and legacy), into
  `Claude outputs/<run>/`.

## 7 — The frozen forward test

On the day the brand's forecast is first published, freeze it; score it once
its days have passed and settled (≥ 7 days after the last target day):

```bash
python scripts/score_frozen_forecast.py freeze --data <brand>/v3 --published-on <date> \
    --out <brand>/forecast_frozen/<brand>_published_<date>.parquet      # + .json with sha256
python scripts/score_frozen_forecast.py score --frozen <that file> --data <brand>/v3 --out <dir>
```

The only test nothing could have been tuned on. PilotStore's: published
3-Oct-2026 (origin 1-Oct, 28 days, engine 3.0.0), frozen in
`C:/munim-brands-v2/t_pilot/forecast_frozen/`, score after 2026-11-05.

## 8 — Known failure modes

- **Growth step-ups.** Every forecast made before a step-up is low by the
  step (PilotStore July 2026: 4x; the 30-day-ahead WAPE over the 90 days after it
  is ~44% with −35% bias). Split the error by forecast origin
  (`Claude outputs/forecast-trend/diagnosis.md`): PilotStore's forecasts made
  before the step carry ~half of it and every method misses by ~80% there —
  only planned inputs (budget, campaign calendar) can help. Since 3.2.0 the
  engine detects the level shift (re-weights members on post-shift errors,
  reads the trend only after it); check the detected shift dates make sense. The conformal band then widens sharply at long
  leads (the upper 80% at 28–30 days ran to ~7x the forecast) because it
  calibrates on those misses; that is honest, and it narrows as the misses age
  out of the 90-day window. The monthly projection carries NO growth: for a
  growing brand its months ahead are a floor — say so.
- **Festivals.** One season of an occasion is not enough to estimate its own
  effect (it is confounded with whatever else moved — PilotStore's step-up sat
  in Friendship Day's window); pooled pre/peak/post effects carry it until a
  second season. A calendar that stops short of the horizon silently drops
  the festival from those days — check `calendar_until`.
- **Sparse SKUs.** A slow seller's WAPE above 100% is normal (one unit on a
  day the forecast spread 0.3). Judge SKUs by group medians; watch phantom
  SKUs (forecast, sold nothing — the 90-day dead rule and Shopify
  purchasability cut most) and cold starts (category median launch rate).
- **Short history.** Under a year of material sales: no month-of-year
  pattern, wide floor bands on the monthly forecast, the "short history" note
  on the tile. Do not read last year's months as seasonality when the brand
  was 20x smaller.
- **Synthetic data flatters.** Legacy (`data/v3`) is generated from the same
  calendar the engine reads; its 5% WAPE is an upper bound on skill, never a
  claim for a real brand.
- **Single channel.** A web-only brand's channel series IS the network; the
  tile shows Overall alone.

## 9 — Write it down

`Claude outputs/<brand>-forecast/report.md`: findings first (gates table,
what to plan on and what not), then the factor table, the backtest tables
(link the md files), the review gate outcome and cost, the frozen-test date,
and the follow-ups (calendar horizon, capabilities, sessions).
