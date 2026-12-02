# `artifacts/data-service/semantic/` — the executable half of the semantic layer

`schema.ts` is the *declarative* half Ask plans against. This directory is the
*executable* half: SQL that defines how a table is built, checked in next to
`manifest.py`, exactly as the architecture doc's §5.3 "Transformation" section
asks for ("where a piece of logic must be shared by many functions, express it
once as a DuckDB view or macro created at startup in
`artifacts/data-service/semantic/` — SQL files checked in").

## What is in here

| File | Defines |
|---|---|
| `store_day.sql` | The shared store-day CTE chain (`bounds`, `money`, `bills`, `fcast`, `store_day`) every Sales aggregate starts from. Not a statement on its own — it is spliced into the four below as `{store_day}`. |
| `agg_trading_day.sql` | `agg_trading_day` — store / channel / network rows, ratios and weekday baselines. |
| `agg_trading_hour.sql` | `agg_trading_hour` — the store-day totals split across trading hours. |
| `agg_store_league_day.sql` | `agg_store_league_day` — physical stores only, with the store dimension attached. |
| `agg_trading_period.sql` | `agg_trading_period` — the eight named periods × three scopes. |

`artifacts/data-service/derived_sales.py` is the only reader: it substitutes
the `{table}` placeholders with a `read_parquet(...)` / `read_csv_auto(...)`
source resolved through `v3.table_path`, binds the three date parameters, and
runs the statement on `engine.run_sql`.

## Rules

* **One definition.** These files are the definition of the four Sales
  aggregates — `scripts/gen_aggregates.py` calls them, it does not restate
  them, and the published Parquet in `data/v3` is their output. See
  `docs/features/derived-sales-tables.md`.
* **Placeholders are table names, never values.** Every value travels as a
  `?` binding (`engine.run_sql`'s contract). A `{name}` placeholder resolves
  through `derived_sales._source`, which only ever emits a path that
  `v3.table_path` produced.
* **Every statement takes the same three bindings**, in this order:
  `scan_lo`, `scan_hi`, `out_lo` — the window of source rows to read, and the
  first day to emit. `out_lo > scan_lo` is how the weekday baseline gets its
  trailing history without emitting it (`derived_sales.BASELINE_LOOKBACK_DAYS`).
