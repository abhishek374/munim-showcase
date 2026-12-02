/**
 * Generates SEMANTIC.md (repo root) from SEMANTIC_LAYER — the founder-facing,
 * human-readable rendering of the same dictionary the agent uses. Never
 * hand-edit the output. Regenerate: pnpm --filter @workspace/api-server run docs:semantic
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SEMANTIC_LAYER,
  NOT_CAPTURED,
  isComputable,
  type MetricSpec,
  type MetricDef,
  type TableDef,
} from "../src/features/ask/semantic-layer/schema.js";

function renderSpec(spec: MetricSpec): string {
  switch (spec.kind) {
    case "simple": {
      const parts = [`${spec.aggregation}(${spec.table}.${spec.column})`];
      if (spec.filters?.length) {
        const f = spec.filters.map((flt) => `${flt.column} ${flt.op} ${JSON.stringify(flt.value)}`).join(", ");
        parts.push(`WHERE ${f}`);
      }
      if (spec.preAggregate) {
        parts.push(
          `pre-aggregated: ${spec.preAggregate.aggregation} grouped by [${spec.preAggregate.groupBy.join(", ")}], then outer ${spec.aggregation}`,
        );
      }
      if (spec.sameWeekdayWindowDays) {
        parts.push(`same-weekday window: trailing ${spec.sameWeekdayWindowDays}d`);
      }
      return parts.join(" — ");
    }
    case "ratio":
      return `${renderSpec(spec.numerator)} ÷ ${renderSpec(spec.denominator)}`;
    case "store_attr":
      return `store attribute: ${spec.attr} (from config, not a CSV)`;
    case "not_computable":
      return `NOT COMPUTABLE — ${spec.reason} (unblocked by: ${spec.unblockedBy})`;
  }
}

function renderMetric(m: MetricDef): string {
  const lines = [
    `#### ${m.displayName} (\`${m.name}\`)`,
    "",
    `- **Unit:** ${m.unit}`,
    `- **Formula:** ${m.formulaDescription}`,
    `- **Baseline rule:** ${m.baselineRule}`,
    `- **Computable:** ${isComputable(m) ? "yes" : "no"}`,
    `- **Spec:** ${renderSpec(m.spec)}`,
  ];
  if (m.role === "reference") {
    lines.push("- **Role:** reference series — the comparator an actual is measured against; RCA never investigates it while an actual is in the plan");
  }
  if (m.unmeasured?.length) {
    lines.push(`- **Not measurable (declared):** ${m.unmeasured.map((u) => `${u.factor} — ${u.reason}`).join("; ")}`);
  }
  if (m.alternates?.length) {
    // The same measure on another data layer (MetricDef.alternates) — the
    // preferred spec above, then where else it can be computed, freshest last.
    lines.push(
      `- **Also on:** ${m.alternates.map((a) => `${a.table} [${a.layer}] — ${renderSpec(a.spec)}${a.note ? ` (${a.note})` : ""}`).join("; ")}`,
    );
  }
  return lines.join("\n");
}

function renderTable(key: string, t: TableDef): string {
  const lines = [
    `### ${t.name}`,
    "",
    t.description,
    "",
    `- **Grain:** ${t.grain}`,
    `- **Use when:** ${t.useWhen}`,
    ...(t.alwaysFilter ? [`- **Always filter:** ${t.alwaysFilter}`] : []),
    ...(t.gotchas?.length ? [`- **Gotchas:** ${t.gotchas.join(" · ")}`] : []),
    ...(t.sampleQuestions?.length ? [`- **Ask it like:** ${t.sampleQuestions.map((q) => `"${q}"`).join(" · ")}`] : []),
    `- **Real source:** ${t.realSource ?? "not a CSV — config/derived"}`,
    `- **Layer:** ${t.layer}${t.derivedFrom?.length ? ` — derived from ${t.derivedFrom.join(", ")}` : ""}${t.refresh ? ` · refresh ${t.refresh}` : ""}`,
    `- **Date column:** ${t.dateColumn ?? "none — no time axis"}`,
    `- **Dimensions:** ${t.dimensions.length ? t.dimensions.join(", ") : "none"}`,
    "",
    "**Columns**",
    "",
    "| Column | Type | Meaning |",
    "|---|---|---|",
    ...t.columns.map((c) => `| ${c.name} | ${c.type} | ${c.meaning.replace(/\|/g, "\\|")} |`),
  ];
  if (t.metrics.length) {
    lines.push("", "**Metrics**", "");
    lines.push(...t.metrics.map(renderMetric).map((s) => s + "\n"));
  } else {
    lines.push("", "_No metrics defined on this table yet._");
  }
  return lines.join("\n");
}

/**
 * Derived queries (2-Oct-2026): what Ask may compute that is NOT in the
 * dictionary above, and how it stays honest. Static prose — the grammar's
 * authority is artifacts/data-service/derived_query.py.
 */
const DERIVED_SECTION = [
  "## Derived queries — custom formulas and free-form joins",
  "",
  "Everything above is a reviewed metric. When a question defines its own measure (\"gift intensity = units per order on orders over ₹500\") or needs rows from two related facts (\"customers whose first order had a puzzle and a later one a DIY kit\", \"orders that contained both a bottle and a key holder\"), Ask composes a **derived query** instead of answering \"not available\". It is computed by the data service, labelled **custom formula — not a verified metric** in the answer with the definition used, and filed in the proposed-metric flow (`rawspec_gap`, keyed on the query's shape, shown on `/metrics` as a draft a person approves). The model never registers a metric and never does the arithmetic.",
  "",
  "**Shape** (`MetricCall.derived` in the planner, the agent's `run_custom_query` tool, `{\"kind\": \"derived\", \"query\": …}` on `POST /data/metric`): up to ASK_DERIVED_MAX_STEPS (default 12) named steps run in order, each a table the next can read —",
  "",
  "| Part | What it does |",
  "|---|---|",
  "| `from` | a real table of this tenant's universe, or an earlier step |",
  "| `dateRange` | the usual window grammar, anchored on that table's latest day (real-table steps only) |",
  "| `joins` | to a real table or an earlier step, on key columns; the right side must be unique on the key (checked before running — no fan-out), so fact-to-fact joins go through a grouped step |",
  "| `compute` / `select` | row-level columns before grouping / columns after it (ratios, shares, differences; `/` is safe division) |",
  "| `where`, `having` | conditions; `in` / `not_in` with `valueFrom: {step, column}` is a semi-join / anti-join with no size cap |",
  "| `groupBy` + `measures` | SUM, AVG, MIN, MAX, COUNT, COUNT_DISTINCT, MEDIAN, P<n>, BOOL_OR, BOOL_AND; a measure's own `where` is a conditional aggregate |",
  "| `window` | ROW_NUMBER, RANK, LAG, LEAD, FIRST/LAST_VALUE, running SUM/COUNT/MIN/MAX/AVG over `partitionBy` + `orderBy` — order sequence (1st / 2nd order) and windows relative to an entity's own date |",
  "",
  "Functions: `date_diff_days`, `add_days`, `day_of_week`, `is_weekend`, `month`, `week` (ending Saturday), `year`, `date`, `edge_date()` (the latest day on record, never the wall clock), `abs`, `round`, `coalesce`, `nullif`, `least`, `greatest`, `lower`, `upper`, `to_number`, comparisons and `and`/`or`/`not`, `if/then/else`.",
  "",
  "**Guardrails**: no SQL text from the model — every name is checked against the table it reads (or the columns an earlier step made) and quoted, every value is a bound parameter; only tables this data service serves (in brand mode the brand folder; session uploads refused; the brand capability gate applies to every table and column the query names); one read-only statement under the rawSpec time budget (`RAWSPEC_TIMEOUT_S`, 20 s) and at most `DERIVED_MAX_ROWS` (5,000) rows with the true count reported; ordered output and tie-broken windows, so the same question gives the same rows. Every output column comes back with its definition (`meta.columns`), printed under the result in the answer prompt, and the answer validator traces every figure to those rows.",
];

function render(): string {
  const tableCount = Object.keys(SEMANTIC_LAYER.tables).length;
  const metricCount = Object.values(SEMANTIC_LAYER.tables).flatMap((t) => t.metrics).length;
  const computableCount = Object.values(SEMANTIC_LAYER.tables)
    .flatMap((t) => t.metrics)
    .filter(isComputable).length;

  const lines = [
    "# Munim Semantic Layer",
    "",
    `Human-readable rendering of the same data dictionary the Ask Munim agent uses to answer questions. ${tableCount} tables, ${metricCount} metrics (${computableCount} computable from current data, ${metricCount - computableCount} honestly marked not-computable with what would unblock them).`,
    "",
    ...Object.entries(SEMANTIC_LAYER.tables).map(([key, t]) => renderTable(key, t) + "\n"),
    "## What we don't capture at all",
    "",
    "No table anywhere records these — questions about them get an honest \"we don't have that\" instead of a guess:",
    "",
    ...NOT_CAPTURED.map((s) => `- ${s}`),
    "",
    ...DERIVED_SECTION,
    "",
    "## More detail",
    "",
    "See `artifacts/api-server/src/features/ask/semantic-layer/RECONCILIATION.md` for the metric-by-metric mapping against the real CSV columns, including what's needed to unblock each not-computable metric.",
    "",
    "---",
    "",
    "_Generated from `schema.ts` — do not edit. Regenerate: `pnpm --filter @workspace/api-server run docs:semantic`_",
    "",
  ];
  return lines.join("\n");
}

const outPath = fileURLToPath(new URL("../../../SEMANTIC.md", import.meta.url));
writeFileSync(outPath, render(), "utf8");
console.log(`Wrote ${outPath}`);
