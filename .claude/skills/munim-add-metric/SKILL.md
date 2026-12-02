---
name: munim-add-metric
description: How to add or change a metric/number anywhere in Munim (board tile, pulse, Ask-only) so it's also queryable through the semantic layer. Use whenever a new number is computed for a board, scorecard, stat-band, or pulse, or an existing metric's formula changes. Enforces "one computation, never two" — the board/pulse and Ask Munim must never be able to disagree on a number.
---

# Munim — adding a metric to the semantic layer

Repo: `C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim`

## Why this is mandatory, not optional

Every number in the app is supposed to have exactly ONE computation. If a board tile computes
a number in Python and nobody tells the semantic layer (`schema.ts`) about it, Ask Munim
either can't answer questions about it (`not_computable`) or — worse — someone re-derives it
a second way later and the two silently disagree. The semantic layer is what ties boards,
pulses, and Ask together; a metric that only exists on one board tile isn't finished.

**Discovered 2026-08-31, the hard way:** a "Stock Age" + "Inventory Days" metric pair was
added to the Inventory & Cash board (Python `v3.py` + frontend tile) with no semantic-layer
counterpart. It took a separate session and an explicit ask ("did we update the semantic
layer?") to catch it. This skill exists so that doesn't happen again.

## Step 0 — pick the right `MetricSpec` kind

`artifacts/api-server/src/features/ask/semantic-layer/schema.ts` defines `MetricSpec`. Pick one:

| Kind | When | Example |
|---|---|---|
| `simple` | A plain SUM/AVG/COUNT/MEDIAN over one real CSV column, optionally filtered/grouped. No Python code needed — pure declarative spec. | `net_sales_inr` SUM on `sales_sku_day` |
| `ratio` | Numerator ÷ denominator, each itself a `MetricSpec`. | margin % |
| `store_attr` | Static store metadata (sqft, staff_count…). | — |
| `registry` | **Almost every board-tile metric.** Any computation with conditional logic, weighting, windowing, a greedy algorithm, or multi-step math that can't be one aggregation. Reuses the board's OWN Python function — never a second implementation. | Stock Age, GMROI, transfers, dead stock |
| `not_computable` | The data genuinely doesn't exist yet. | — |

If the metric already has bespoke logic in `data-service/v3.py` (which almost any board
stat-band/scorecard/table field does), it's `registry`. Don't try to flatten it into `simple`.

## Step 1 — the `registry` checklist (the common path)

Four files, two languages, always touched together as one commit. Do them in this order:

1. **Python function** — `artifacts/data-service/metrics/<domain>.py` (e.g. `inventory.py`,
   `sales.py`). MUST call the board's own base/helper (`v3._inventory_base()`,
   `v3.frozen_rows()`, or whatever the tile's endpoint already uses) — never recompute the
   number a second, independent way. If the board code has a private (`_`-prefixed) helper
   that does exactly this math, import and reuse it; that's the established convention here
   (`metrics/inventory.py` already does `import v3` and calls `v3._inventory_base()` etc.).

2. **Python registry entry** — `artifacts/data-service/metric_registry.py`:
   ```python
   "your_metric_key": {
       "fn": _domain.your_metric_key,
       "unit": "days" | "INR" | "%" | "ratio" | "count" | "index" | ...,
       "params": [],  # dimension/filter columns this metric actually supports
       "inputs": ["inventory_snapshot", ...],  # tables it reads
       "formula": "one-sentence prose description, mirrors the board's legend text",
       "board": "board-slug:tile-key",  # or "ask-only (no board tile yet)"
   },
   ```

3. **Business target, ONLY if the metric has a threshold/target** — `data/v3/business_targets.csv`.
   **This is a DIFFERENT file from any board-domain targets CSV** (e.g. Inventory & Cash's own
   `data/v3/inventory_targets.csv`, which the Python board code reads for ITS OWN thresholds).
   The two are not synced automatically — if the board shows a target of 60 days, this file
   needs the same 60 days or the board and Ask will state different targets for the same
   metric. Add a row (`target_key,metric_table,metric_name,comparator,value,value_high,unit,scope,description`),
   then regenerate:
   ```bash
   pnpm --filter @workspace/api-server run gen:targets
   ```
   This writes `business-targets.generated.ts` — commit it, it's tracked, not derived-at-build.

4. **TypeScript schema.ts entry** — `artifacts/api-server/src/features/ask/semantic-layer/schema.ts`,
   under the matching semantic table (find the sibling metrics from the same board — they're
   grouped together). Follow the exact shape of a neighboring `registry`-kind entry:
   ```typescript
   {
     name: "your_metric_key",
     displayName: "Human Label (unit)",
     formulaDescription: "same prose as the Python registry entry's formula field",
     unit: "days",
     baselineRule: `vs the <name> target (≤${T.your_target_key.value} days)`,  // omit if no target
     spec: { kind: "registry", fn: "your_metric_key" },
   },
   ```

4b. **Declare the metric on the tile that shows it** — `artifacts/api-server/src/features/boards/board-specs.ts`:
   add `"<table>.<metric>"` to that tile's `metrics: [...]` (Sales Deep Dive tiles live in
   `LEGACY_TILE_METRICS` at the bottom of the same file). This declaration is the ONLY thing the
   Metric Dictionary's "Used in" column, the lineage sheet's "Used in", and Ask Munim's metric
   context read — pulses inherit it through their card's `sourceTileKey`. Undeclared = the
   dictionary honestly says "No board or pulse". `check:metric-registry` fails when a Python
   `board` field names a tile that does not declare the metric (added 6-Sep-2026).

5. **Regenerate docs**:
   ```bash
   pnpm --filter @workspace/api-server run docs:semantic
   ```
   Writes `SEMANTIC.md` at repo root — tracked, commit it too.

6. **If the metric's board tile already feeds a pulse card** (check
   `artifacts/api-server/src/features/pulse/adapters/*.ts` for one whose
   `pick(sources, "your-tile's-endpoint")` matches your tile's data source — e.g.
   `adapters/inventory-health.ts` reads `inventory/stat-band` + `inventory/scorecard`, the
   same endpoints `InventoryTiles.tsx` and `v3.py` use): **this is a FIFTH enumeration point,
   not automatic.** The pulse adapter declares its own LOCAL TypeScript interfaces (its own
   `StatBand`/`ScorecardPeriod`-style types, not imported from `api-v3.ts`) and its own
   hardcoded row list (a `WcMetric[]`-style array or equivalent) — adding a field to the
   backend response does NOT make it appear in the pulse until you add a matching row here too.
   Found 2026-08-31: `avg_stock_age_days` needed its own row added to
   `adapters/inventory-health.ts` even though it was already flowing through `inventory/scorecard`.
   Verify with a real request (see Step 2's pattern), not just typecheck — the adapter's local
   types will happily compile against stale field names.

7. **Optional — only if the metric should be schedulable as a NEW pulse report** (not an
   existing one's card): add a `MetricRef` to the relevant `ReportSpec` in
   `artifacts/api-server/src/features/ask/semantic-layer/metrics-registry.ts` (R1–R8). Skip
   this for a board-only or Ask-only metric, or one just added to an existing pulse card via
   step 6 — it's not required the way steps 1–6 are.

## Step 2 — verify, don't just typecheck

Typechecking proves the TS compiles; it does NOT prove the number is right or that the board
and Ask agree. Do both:

1. **Restart the data-service** — Python has no hot-reload here (`start-data-service.ps1` runs
   plain uvicorn, no `--reload`). Skipping this means you're testing stale code.
2. **Call it through the same path Ask uses**, and compare against the board's own number:
   ```bash
   curl -s -X POST http://127.0.0.1:8091/data/metric \
     -H "Content-Type: application/json" \
     -d '{"spec":{"kind":"registry","fn":"your_metric_key"}}'
   ```
   The `value` must match what the board tile shows for the same period, exactly — that's the
   whole point of routing both through one Python function.
3. If the metric supports a dimension, test one slice too (`"dimension":["store_id"]`) and
   confirm an UNSUPPORTED dimension returns an honest `NOT_COMPUTABLE`
   (`MetricUnsupported` in `metrics/errors.py`), not silently wrong/unfiltered numbers.
4. `pnpm --filter @workspace/api-server run check` (typecheck + the drift check below) —
   catches a schema.ts typo or a missing registration only after the numbers are already
   confirmed right, not instead of confirming them.

## On automating this away

**Full auto-generation is deliberately NOT how this system works — it's a design decision,
not a gap.** `metric_registry.py`'s own docstring: *"approve-first registration — turning an
ad-hoc metric into a permanent named entry here is a human-approved step, never something the
model does alone."* Picking the right `unit`, writing the `formula`/`baselineRule` prose,
deciding which `params`/dimensions are honestly supported, and choosing whether a target
belongs in `business_targets.csv` all require judgment a script shouldn't make silently.

What CAN reasonably be automated: a **detection check**, not a generator. Built 2026-08-31 —
`artifacts/api-server/scripts/check-metric-registry.ts` diffs `metric_registry.REGISTRY` keys
(Python) against `schema.ts`'s `registry`-kind `fn` values (TypeScript) and fails on any key
present in one but not the other. Wired into `pnpm --filter @workspace/api-server run check`
(`check:metric-registry` on its own). It caught a real pre-existing gap (`stockout_risk_per_day`)
on its very first run. **Run this after step 1, before step 2's manual verify** — it's instant
and catches the exact mistake this skill exists to prevent, without writing prose or picking
units on anyone's behalf (that judgment stays human).

## See also

- `munim-board-tile-template` — the board/tile UI side (shell, viz kind, card contract). Its
  "Numbers" row points here for anything beyond a plain `simple`-kind aggregation.
- [[munim-dev-loop]] for restarting the data-service and typechecking.
