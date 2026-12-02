/**
 * check-alternates — does every declared MetricDef.alternates entry produce the
 * SAME number as the metric's preferred spec?
 *
 * Runs each metric's spec and each of its alternates through the data
 * service's /data/metric for a grid of windows and dimensions, and compares:
 * scalars to 1e-6 relative, series row by row on the dimension key. This is
 * the precondition for the stage-2 resolver (docs/features/data-layers.md):
 * a layer may only stand in for another where the two are the same number on
 * settled days. Run it against a data service that serves the committed
 * data/v3:
 *
 *   pnpm --filter @workspace/api-server exec tsx scripts/check-alternates.ts --api http://127.0.0.1:18097   # a tunnel to dev's (AGENTS.md)
 *   pnpm --filter @workspace/api-server exec tsx scripts/check-alternates.ts            # http://127.0.0.1:8091
 *
 * Exit 1 on any disagreement. Not part of `pnpm check` (it needs a running
 * data service); the goldens gate and tests/test_derived_sales.py cover the
 * same equalities at the table level.
 */
import { SEMANTIC_LAYER, type MetricSpec } from "../src/features/ask/semantic-layer/schema.js";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter((p) => p.length),
);
const API = (args.api as string | undefined) ?? "http://127.0.0.1:8091";

const WINDOWS: ({ lastNDays: number } | { start: string; end: string })[] = [
  { lastNDays: 1 },
  { lastNDays: 7 },
  { lastNDays: 28 },
  { start: "2026-06-01", end: "2026-06-30" },
];
const DIMENSIONS: string[][] = [[], ["store_id"]];

type Result = { status: string; value?: number | null; series?: Record<string, unknown>[]; reason?: string };

async function metric(spec: MetricSpec, dimension: string[], dateRange: unknown): Promise<Result> {
  const r = await fetch(`${API}/data/metric`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spec, dimension, ...(dateRange !== undefined ? { dateRange } : {}) }),
    signal: AbortSignal.timeout(120_000),
  });
  const json = (await r.json().catch(() => ({}))) as Result;
  if (!r.ok) return { status: `http ${r.status}`, reason: JSON.stringify(json).slice(0, 160) };
  return json;
}

const close = (a: number | null | undefined, b: number | null | undefined): boolean => {
  if (a == null || b == null) return a == null && b == null;
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / scale < 1e-6;
};

function compare(a: Result, b: Result, dims: string[]): string | null {
  if (a.status !== "ok" || b.status !== "ok") return `status ${a.status} vs ${b.status}${b.reason ? ` (${b.reason})` : ""}`;
  if (!dims.length) return close(a.value, b.value) ? null : `${a.value} vs ${b.value}`;
  const key = (row: Record<string, unknown>) => dims.map((d) => String(row[d])).join("|");
  const A = new Map((a.series ?? []).map((r) => [key(r), r["value"] as number]));
  const B = new Map((b.series ?? []).map((r) => [key(r), r["value"] as number]));
  const keys = new Set([...A.keys(), ...B.keys()]);
  const bad: string[] = [];
  for (const k of keys) if (!close(A.get(k), B.get(k))) bad.push(`${k}: ${A.get(k)} vs ${B.get(k)}`);
  return bad.length ? `${bad.length} row(s) differ — ${bad.slice(0, 3).join("; ")}` : null;
}

let checked = 0;
const failures: string[] = [];
const rows: { metric: string; alternate: string; window: string; dims: string; result: string }[] = [];
for (const t of Object.values(SEMANTIC_LAYER.tables)) {
  for (const m of t.metrics) {
    if (!m.alternates?.length) continue;
    // A table with no date column (a snapshot rolled up) cannot take a window:
    // its alternates are compared on the latest state only.
    const windows: (typeof WINDOWS[number] | undefined)[] = t.dateColumn ? WINDOWS : [undefined];
    for (const w of windows) {
      for (const dims of DIMENSIONS) {
        const preferred = await metric(m.spec, dims, w);
        for (const alt of m.alternates) {
          const other = await metric(alt.spec, dims, w);
          const diff = compare(preferred, other, dims);
          checked++;
          const label = `${t.name}.${m.name} ↔ ${alt.table} [${alt.layer}]`;
          rows.push({ metric: `${t.name}.${m.name}`, alternate: `${alt.table} [${alt.layer}]`, window: JSON.stringify(w), dims: dims.join(",") || "—", result: diff ?? `same (${preferred.value ?? (preferred.series?.length ?? 0) + " rows"})` });
          if (diff) failures.push(`${label} ${JSON.stringify(w)} dims=[${dims}]: ${diff}`);
        }
      }
    }
  }
}
console.table(rows);
if (failures.length) {
  console.error(`\ncheck-alternates — ${failures.length} of ${checked} comparisons DIFFER:\n  ` + failures.join("\n  "));
  process.exit(1);
}
console.log(`\nOK — ${checked} comparisons, every alternate equals its preferred spec on every window and dimension tried (${API}).`);
