---
name: munim-profile-table
description: Profile a data/v3 Parquet table BEFORE onboarding it into the Ask Munim semantic layer — grain, date axis, which string columns are dimensions vs identifiers vs text, null rates, placeholder values, numeric spread, date gaps. Use whenever a new table is about to be declared in schema.ts, a table's columns changed, or a metric answer looks wrong and you suspect the data. Runs on the system Python's DuckDB; no data service needed.
---

# Munim — profile a table before onboarding it

Adapted 15-Sep-2026 from Claude's Data plugin `/explore-data` (the parts that apply to
a Parquet star schema on DuckDB). The `munim-add-table` skill assumes you already know
a table's grain, its dimensions and its gotchas; this is how you find them out.

## Run it

```bash
python scripts/profile_table.py <table>            # e.g. sales_sku_day, sales_line (partitioned dirs work)
python scripts/profile_table.py <table> --json out.json --top 12
```

The CLI is a thin wrapper over `artifacts/data-service/table_profile.py`
(16-Sep-2026) — the same profiler that backs `GET /data/v3/profile/<table>`,
the Ask agent's runtime `profile_table` tool — so a derived or partitioned
table (`drop_sellthrough`, `sales_line`) profiles the same way here as it
would for the agent. `python` needs `duckdb`, `pandas` and `fastapi` (the
data-service's own dependencies; the system Python has had all three since
the 8-Sep-2026 DuckDB migration). `--data` points elsewhere than `data/v3` if
needed. A table over 300K rows is windowed to its latest 90 days before any
column is scanned — the printed output says so.

## Read the output in this order

1. **Rows and grain.** "grain candidates" lists columns unique per row. None means the
   grain is a combination (store × day, order × line) — say which in the `TableDef.grain`.
2. **Date axis.** The first date/timestamp column; `missing days` > 0 means the series has
   gaps that a `lastNDays` window will silently include as zero. Snapshot and dimension
   tables have none — declare `dateColumn: null`.
3. **Dimensions vs identifiers vs text.** ≤100 distinct → a dimension (and
   `column-values.generated.ts` will carry its values into the planner prompt after
   `pnpm --filter @workspace/api-server run gen:column-values`). Unique per row → an
   identifier, never a dimension. Long free text → never a dimension; a `contains`
   filter at most.
4. **Null rate over 5% (`!`).** Decide whether the metric should exclude, count, or
   surface the nulls; write it into the metric's `formulaDescription`.
5. **Placeholders.** Values like `unknown`, `N/A`, `0`, `-1` in a string column are data,
   not absence; either declare them in the metric's filter or name them as a gotcha.
6. **Numeric spread.** Negatives on a column that should not have them (quantities,
   sales) and a mean far from the median (skew) both belong in the gotchas; a metric
   whose default aggregate is AVG over a skewed column should probably be MEDIAN.

## Then

- A metric is a number; anything categorical is a virtual dimension (memory:
  munim-custom-dimensions). Do not encode a category as a metric.
- Declare the layer (raw / intermediate / aggregate / dimension) and lineage in
  `layers.py` and mirror it in `schema.ts` (`check:layers`).
- Follow `.claude/skills/munim-add-table/SKILL.md` for the TableDef, and
  `munim-add-metric` for each metric; regenerate `SEMANTIC.md` and the column values.
- For a table with no TableDef yet, `scripts/draft_tabledefs.py` has already rendered this
  profile into a DRAFT TableDef under `.agents/drafts/tabledefs/` — start there (never authoritative).
- Rebuild `data/v3/manifest.json` if the Parquet changed (memory: munim-data-manifest).
