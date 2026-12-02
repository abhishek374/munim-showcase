---
name: munim-add-table
description: How to onboard a new table (or extend an existing one) into the Ask Munim semantic layer (`schema.ts`), so the planner LLM can reliably query it — including columns nobody's written a named metric for yet. Use whenever a new `data/v3` Parquet/CSV table gets declared as a `TableDef`, or an existing table's real columns change. Enforces the invariants the planner's automatic column-gap mechanism depends on.
---

# Munim — onboarding a table into the semantic layer

Repo: `C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim`

## Why this exists

The Ask Munim planner (`artifacts/api-server/src/features/ask/planner.ts`) doesn't see every
real column of every table by default — it sees a curated `dimensions` list, declared metrics,
and prose. For any column a question needs that ISN'T covered by a named metric, the planner
has to emit a `rawSpec` naming the real table/column from memory. A function called
`coveredColumns()` in `planner.ts` automatically computes, per table, which real columns are
NOT reachable via a dimension or a metric spec, and surfaces just that gap list (name + type)
into the prompt — this is fully automatic, computed fresh from the schema every time, never a
hand-maintained list. **But it's only as good as the `TableDef` fields it reads.** An incomplete
or wrong field here doesn't fail loudly — it just makes a whole class of questions on that table
unreliable, discovered only when someone happens to ask one (9-Sep-2026: this is exactly how
`products.unit_cost`, `fact_order_line.cogs_inr`, and `fact_order_line.order_date` were found —
live, one at a time, over a full day of debugging, not by review).

## Start from the draft (27-Sep-2026)

Every table in `data/v3/manifest.json` with no `TableDef` already has a DRAFT one
under `.agents/drafts/tabledefs/<table>.ts.md` (written by
`scripts/draft_tabledefs.py`, which runs as the last non-blocking step of every
`regenerate_universe.py --publish`; `python scripts/draft_tabledefs.py --tables
<table> --force` refreshes one by hand). It is a profile rendered into the
`TableDef` shape — columns typed, ids / dimensions (with their value names) / free
text / date axis / placeholders flagged, `metrics: []`, layer and lineage from the
manifest — and **it is not authoritative**: every `meaning`, `description`,
`useWhen`, `grain` and `gotchas` line is a TODO, and the figures that justify each
flag sit in `<table>.profile.json` next to it, deliberately kept out of the draft
body. Copy the block into `schema.ts` only after re-reading the profile
(`python scripts/profile_table.py <table>`) and walking the checklist below
against it; then delete the draft. See `.agents/drafts/tabledefs/README.md`.

## Checklist — every `TableDef` you add or edit

1. **`columns: ColumnDef[]` must list EVERY real column, not just the commonly-queried ones.**
   A column left off this list isn't a "gap column" (which at least gets surfaced automatically)
   — it's invisible everywhere, a silent, total blind spot. If you're not sure whether a column
   is ever going to be asked about, include it anyway; the cost is a few extra tokens in the gap
   block, not a maintenance burden (nobody edits this by hand per-question).

2. **`realSource` must be the actual resolvable table name the data service can load — never
   a display/semantic name.** This was the exact `products` (semantic name) vs `dim_sku` (real
   table) bug: the planner guessed the semantic name for a `rawSpec.table` value and got a 400.
   `rawTableName()` (schema.ts) strips the path/extension for you — the semantic table's `name`
   field and its real table name are allowed to differ, and OFTEN do (`v4_trading_day` →
   `agg_trading_day`, `order_lines` → `sales_category_day`), so don't assume they match.

3. **`dateColumn` must be set to the table's real date column if it has one** — and that SAME
   column must also be in `dimensions` if the table has more than one row per day. Declaring
   `dateColumn` only enables dateRange *filtering*; it does nothing for a day-by-day *breakdown*
   unless the column is also a declared dimension. (`fact_order_line.order_date` was declared as
   `dateColumn` but missing from `dimensions` — every "sales by day" question on it 400'd.)
   Tables that are already one-row-per-day (most `agg_*`/`v4_*` aggregates) don't need this,
   since there's nothing to group by within a day.

4. **Any enum-typed column needs `enumValues` populated.** Beyond documentation value, this is
   what lets the planner (and, once wired, the executor) catch a wrong filter value — e.g.
   `reason: "promotion"` when the real values are `["seasonal_markdown", "clearance", ...]` —
   as a retryable plan error instead of a silent `value: null` that reads exactly like a
   legitimate "no data" answer.

5. **Declare a real `MetricDef` (see `munim-add-metric`) for anything commonly asked about
   directly** — a metric gets a proper label, standing filters, baseline rules, and governance.
   Leaving a column to always resolve via a guessed `rawSpec` is fine and expected for
   occasional/obscure columns (that's what the gap mechanism is FOR) — it is not fine for a
   table's primary, frequently-asked-about numbers, which deserve a governed metric.

6. **If the table is genuinely a derived/rolled-up view of another table already in the
   semantic layer, say so explicitly in `description` or `useWhen`**, and name the source table.
   There is currently no structured `derivedFrom` field — this is prose-only, so be deliberate
   about writing it (a reconciliation note like `fact_returns`' *"Derived one-way from
   fact_order_line's own refunded_quantity... so the two can never disagree"* is the standard to
   match), since a silently-undocumented derivation is how two tables answering "the same"
   question can quietly disagree without anyone noticing until a user does.

## After adding the table

- `cd artifacts/api-server && npx tsc --noEmit -p .` — TypeScript enforces the `TableDef` shape,
  not its content; a clean typecheck does NOT mean the fields above are actually complete.
- Ask a few real, ordinary-phrasing questions against the table that deliberately DON'T match
  any declared metric — a column-level question, a day-by-day breakdown if applicable, a filter
  on an enum column — and confirm the FIRST planning attempt succeeds (no replan needed). If it
  needs a replan, that's a live signal one of the checklist items above is incomplete, not
  something to shrug off as "the retry caught it anyway."

## See also

- [[munim-add-metric]] — the metric-level checklist (this skill is table-level; do both when a
  new table also needs its first governed metrics).
- `artifacts/api-server/src/features/ask/planner.ts`'s `coveredColumns()`/`semanticIndex()` —
  the actual mechanism this checklist keeps fed correctly.

## The three interview fields (added 15-Sep-2026)

Every `TableDef` may carry `alwaysFilter` (one line: the filter every query must
apply unless the question asks otherwise), `gotchas` (the mistakes a new analyst
makes with this table) and `sampleQuestions` (two or three, phrased the way a store
owner asks). They are rendered into the planner's semantic index, the answer node's
semantic block and `SEMANTIC.md`, so fill them from what
`scripts/profile_table.py` (skill `munim-profile-table`) and the first live
questions reveal — non-unique names, snapshot-vs-series, which column is the date,
synthetic-data limits. Each seeded table costs roughly 100–150 static (cached)
planner tokens; keep them to the traps that have actually bitten.
