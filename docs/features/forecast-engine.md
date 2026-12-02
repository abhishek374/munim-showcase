# Forecast engine

One demand forecast for legacy and brand data (3-Oct-2026). Replaces the legacy
LightGBM model (`scripts/forecast_model.py`, now retired) and the d2c exporter's
"expected sales" (median of the last four same weekdays, no longer written by
the exporter).

## Where it lives

| Path | Role |
|---|---|
| `artifacts/data-service/forecast_factors.py` | Which factors a tenant's data supports (`detect`): status per factor — used / available / absent / unreliable / too_short / not_modelled |
| `artifacts/data-service/forecast_engine.py` | The model: `run(data_dir)` → rolling-origin paths (1..30 days) per series, conformal bands, SKU shares |
| `artifacts/data-service/forecast_monthly.py` | The monthly forecast: the engine's 30 days, then a projection of its level with the calendar added back; current year by month + next 12 months, network and channel; its own rolling-origin monthly backtest sets the bands |
| `artifacts/data-service/derived_forecast.py` | Publishes `forecast_sku_day`, `forecast_store_day`, `forecast_network_day`, `forecast_network_horizon`, `forecast_month`, `forecast_month_backtest` (with orders and AOV columns when the folder has order data); appends `forecast_vintage/` |
| `artifacts/data-service/metrics/forecast_accuracy.py` | Accuracy tile + registry: 7/30-day windows, SKU groups, and **by days ahead** (1/7/14/30, replayed and live); revenue in rupees, orders in orders (`forecast_orders_*`) |
| `artifacts/data-service/metrics/forecast_month.py` | Next 12 months tile + registry (`forecast_month_*`, `forecast_year_net_sales`, `forecast_month_orders`) and the daily orders / AOV forecast (`forecast_orders`, `forecast_aov`) |
| `scripts/score_frozen_forecast.py` | `freeze` a published forecast (vintage + sha256); `score` it once its days have passed |
| `.claude/skills/munim-forecast-onboarding/SKILL.md` | Onboarding a brand's forecast: factors, backtest, gates, review, publish, tiles, failure modes |
| `artifacts/data-service/scripts/build_derived.py` | Runs the three FIRST (the Sales aggregates read `forecast_sku_day`); the d2c exporter runs this for brand folders |
| `scripts/backtest_forecast.py --engine` | Rolling-origin backtest at h = 1 / 7 / 28 against every baseline, network + SKU groups, band coverage |
| `scripts/backtest_forecast.py --measures` | Orders, AOV, orders × AOV revenue and direct revenue at 1 / 7 / 14 / 30 days ahead vs the naive baselines, with Diebold-Mariano tests |
| `artifacts/data-service/tests/test_forecast_orders.py` | The orders / AOV forecast: published columns, causality, net sales untouched, orders = `agg_trading_day.bills` |
| `artifacts/data-service/tests/test_forecast_engine.py` | Coherence, determinism, causality, step-up, weekday, bands, cold start, factor detection, level shifts (a step is one; a slope and an ended spike are not), the damped-trend member |

## The model, in one paragraph

Per store and for the network: an ensemble of a 7-day level (in money), two
momentum members and two seasonal-naive members, each on top of three
"event variants" of a factor regression (joint Prophet-like trend + weekday +
occasion fit, centred-median residuals, none). Weekday shape is James-Stein
shrunk. Members are weighted per horizon by (best MAE / MAE)^4 over their own
last 84 days of errors. Stores are scaled to the network forecast. SKUs get the
store forecast split by volume-adaptive smoothed rates (fast 3-day / slow
28-day half-life), with a category launch-rate cold start and a 90-day dead
rule; largest-remainder rounding keeps SKU → store → network exactly coherent.
80% bands: adaptive conformal on the engine's own past errors. numpy + pandas
only; deterministic. Since 3.2.0 (4-Oct-2026) the ensemble also detects
level shifts and carries a damped-trend member (below).

## Level shifts and the damped trend (3.2.0, 4-Oct-2026)

For brands that grow in steps (PilotStore: Dec 2025, Mar 2026, a 4x step in
July 2026). `forecast_engine.Config`:

- **Level shift** (`shift_detect`): at every origin, a step + common slope fit
  in logs over the last 112 days, on the series with the centred variant's
  calendar effects taken out (a festival the calendar explains is not a shift);
  the best split must move the level >= 1.5x (`shift_min_ratio`) with F >= 36,
  and the newest week must still sit at the new level (a spike that ended is
  not a shift). A ramp splits near its start, so up to two further splits
  inside the post-shift days (>= 1.25x, `shift_refine`) re-anchor on its end.
  Steady growth is a slope, not a shift (test).
- After a shift: member errors are weighted only from origins after it
  (`shift_weights`; a horizon with under a week of such errors borrows the
  longest horizon that has them); the joint factor regression gets a free step
  at it (`shift_in_joint`) so the step is not spread over the occasion terms.
- **Damped trend** (`damped_trend = "ets"`): per event variant, Holt's damped
  trend in logs (smoothing from a fixed 3x3 grid by one-step error, phi 0.95)
  on top of the 7-day level, from 8 days ahead (`dt_from`), fitted on the last
  56 days or only the post-shift days (none with fewer than 28). AOV gets no
  trend member (`aov_trend`): it made AOV worse at 30 days on both tenants.

Backtest (`Claude outputs/forecast-trend/`): PilotStore orders 30 days ahead over
the last 90 days 46.1% -> 44.9% WAPE (Diebold-Mariano vs 3.1.0 p = 0.03), net
sales 44.7% -> 44.2% (p = 0.05), 1 day ahead orders 16.6 -> 16.3 (p = 0.05);
legacy unchanged within noise (no significant change in any cell). It still
does NOT beat the 7-day mean at 30 days on PilotStore (orders 44.9 vs 44.8, net
44.2 vs 42.6): about half of that error is from forecasts made before the
July step, which no method without planned inputs can see (all within 0.3 pt
of each other there). The diagnosis: the engine was also ~1.5-3 pt worse than
the 7-day mean on the August-September plateau at 30 days (its event-aware
and seasonal-naive members are worse there, and the error-based weights
cannot tell them apart while every recent error is from the step); 3.2.0
closes part of that gap.

Chronos-Bolt (small and base, zero-shot) was benchmarked on the same origins
and did not earn a place: best at 1 day ahead on PilotStore (not significant),
-60 to -70% bias at 30 days, far worse on legacy; +1.2 to 1.9 GB on the image.

## Orders and AOV (4-Oct-2026)

The engine also forecasts the NUMBER OF ORDERS — per store and for the
network, the same ensemble and conformal bands, stores scaled top-down to the
network — and the network's AOV (net sales per order) as a series of its own.
Orders are `agg_trading_day.bills`: footfall bills for physical stores,
distinct online order ids for `web` (`forecast_engine.daily_orders`, pinned to
`agg_trading_day` by a test). Published as `forecast_orders` / `lower_80_orders`
/ `upper_80_orders` on the store, network and horizon tables and the vintages,
`forecast_aov_inr` on the network and horizon tables, and `*_orders` columns on
`forecast_month` (expected orders by month) and `forecast_month_backtest`.
Orders are not split to SKUs. A folder without order data gets none of these.

**Revenue stays the direct net-sales forecast.** Orders × AOV was backtested
against it (`backtest_forecast.py --measures`, Diebold-Mariano on absolute
error): it was never significantly better at 1 / 7 / 14 / 30 days ahead on
PilotStore or on legacy (its only lower mean errors: PilotStore 14 days ahead over
the last 30 / 90 days, p = 0.10 / 0.86), and significantly worse in places (PilotStore 1 and 30 days ahead over
all history, p = 0.02 / 0.03; legacy 7 days ahead over a year, p = 0.05).
`Config.revenue = "orders_x_aov"` publishes the product instead (stores scaled
to it) if a later backtest says so; both paths are always in `Result.paths`
(`net_direct`, `net_oxa`).

**Accuracy is in the forecast's own measure**: revenue in rupees (error AND
the 80% band — the window table scored the band on units until 4-Oct-2026),
orders in orders against `agg_trading_day.bills`, SKUs in units.

## Rows

`horizon = 'backtest'`: each past day's forecast made the evening before (what
the accuracy tile and `forecast_*` registry metrics score). `horizon =
'forward'`: the 30 days after the last sale (28 until 4-Oct-2026; days 1..28 are
unchanged by the longer horizon — every member, weight and band is per
horizon). `method = munim-local-ensemble`, `model_version = 3.2.0` (3.1.0 until the level-shift round, 4-Oct-2026),
`price_source = share_of_store_forecast`. Store and network rows carry the 80%
band in units AND net sales (`lower_80_net_sales_inr` / `upper_80_net_sales_inr`).

## Forecast history (vintages) and accuracy by days ahead (4-Oct-2026)

- `forecast_vintage/forecast_vintage_<origin>.parquet` — every published
  forward forecast (network, store, SKU), with `origin_date` (the last day of
  sales it saw), `published_on` and `days_ahead`. Append-only: one partition
  per origin, never rewritten (`derived_forecast.append_vintage`, run by
  `build_derived.py` after the tables). Layer: raw.
- `forecast_network_horizon` — the backtest replayed at every lead time: each
  origin's 1..30-day network forecast and bands, from the days before it only.
- "Accuracy by days ahead" (the Forecast accuracy tile, registry
  `forecast_horizon_*`, `naive_horizon_wape`, `forecast_live_*`): network WAPE,
  bias, band coverage at 1/7/14/30 days ahead over the last 90 target days —
  replayed now, and live from the vintages as their days arrive.

## The monthly forecast (4-Oct-2026)

`forecast_month`: every month of the current year and the next 12, network and
channel (stores / web, scaled to the network). Expected = actual to date +
forecast. Days 1..30 are the daily engine's path; later days project its level
(the path with weekday and calendar effects taken out) and add back the joint
factor regression's occasion effects (past the published calendar: the
calendar month's average effect, flagged `calendar_covered = false`), the
weekday shape and — only with 12+ months of material sales — shrunk
month-of-year residuals. No trend (a damped trend lost in the backtest). Bands:
log-symmetric, sigma per months ahead from the rolling-origin monthly backtest
(`forecast_month_backtest`), errors only from origins in the same regime (28-day
level ≥ 25% of today's) in the last year, never below a floor (wide under 12
months of material sales).

## Do not change without a backtest

Any change to `Config` defaults, the members or the factor regression moves the
goldens (`tests/fixtures/golden-*`, legacy pins in `test_forecast_accuracy.py`).
Run `python scripts/backtest_forecast.py --engine --data <v3> --out <dir>` on
legacy and on a brand folder, before and after, and tune only on windows that
end before the last 30 days.

## Checks

```bash
cd artifacts/data-service
python -m pytest tests/test_forecast_engine.py tests/test_forecast_accuracy.py tests/test_goldens.py -q
python scripts/build_derived.py --dir <brand>/v3        # a brand folder, ~20 s
```

The frozen forward test: the forecast Munim published for PilotStore on
3-Oct-2026 is frozen at `C:/munim-brands-v2/t_pilot/forecast_frozen/`
(sha256 sidecar); score it after 2026-11-05 with
`scripts/score_frozen_forecast.py score`.

Runtime: PilotStore (1 store, ~1,300 SKUs, 877 days) ~10 s; legacy (12 stores,
1,386 store×SKU series, 540 days) ~80 s on a laptop, single-threaded.
