/**
 * gen:metric-sources / check:metric-sources — write (or verify)
 * artifacts/data-service/semantic/metric_sources.json: for EVERY metric of the
 * brand-mode semantic layer, the physical tables (and, for simple / ratio specs,
 * the columns) it reads. d2c's capability builder reads its own vendored copy to
 * decide a metric's status from the data a brand actually has, so a new metric is
 * available when its data is there — no hand-kept list to forget (6-Oct-2026).
 *
 * Built in brand mode over the test-fixtures/brand-shopify folder (no
 * capabilities.json there, so the capability gate is a no-op and every metric
 * keeps its real spec). Registry functions' tables come from
 * semantic/registry_inputs.json (data-service scripts/gen_registry_inputs.py).
 *
 *   pnpm --filter @workspace/api-server run gen:metric-sources
 *   pnpm --filter @workspace/api-server run check:metric-sources   # exit 1 when stale
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

process.env["MUNIM_BRAND_DIR"] = resolve(process.cwd(), "test-fixtures/brand-shopify");
const { semanticLayerNow, rawTableName } = await import("../src/features/ask/semantic-layer/schema.js");

const SEMANTIC = resolve(process.cwd(), "../data-service/semantic");
const registry = JSON.parse(readFileSync(resolve(SEMANTIC, "registry_inputs.json"), "utf-8")) as {
  functions: Record<string, string[]>;
};

type Spec = Record<string, unknown>;
const layer = semanticLayerNow();
const physical = (name: string): string => {
  const t = layer.tables[name];
  return (t?.realSource && rawTableName(t.realSource)) || name;
};

function reads(spec: unknown, tables: Set<string>, cols: Set<string>): void {
  if (!spec || typeof spec !== "object") return;
  const s = spec as Spec;
  if (s.kind === "registry" && typeof s.fn === "string") {
    for (const t of registry.functions[s.fn] ?? []) tables.add(t);
  }
  if (typeof s.table === "string") {
    const t = physical(s.table);
    tables.add(t);
    if (typeof s.column === "string") cols.add(`${t}.${s.column}`);
  }
  for (const v of Object.values(s)) if (v && typeof v === "object") reads(v, tables, cols);
}

const metrics: Record<string, unknown> = {};
for (const t of Object.values(layer.tables).sort((a, b) => a.name.localeCompare(b.name))) {
  for (const m of [...t.metrics].sort((a, b) => a.name.localeCompare(b.name))) {
    const tables = new Set<string>();
    const cols = new Set<string>();
    const spec = m.spec as unknown as Spec;
    reads(spec, tables, cols);
    const entry: Record<string, unknown> = { kind: spec.kind, tables: [...tables].sort(), columns: [...cols].sort() };
    if (spec.kind === "registry") {
      entry.fn = spec.fn;
      if (!(String(spec.fn) in registry.functions)) entry.unknownFunction = true;
    }
    if (spec.kind === "not_computable") entry.reason = spec.reason ?? null;
    metrics[`${t.name}.${m.name}`] = entry;
  }
}

const out = resolve(SEMANTIC, "metric_sources.json");
const text = JSON.stringify({ version: 1, metrics }, null, 1) + "\n";
if (process.argv.includes("--check")) {
  const cur = existsSync(out) ? readFileSync(out, "utf-8").replace(/\r\n/g, "\n") : null;
  if (cur !== text) {
    console.error(`check:metric-sources — ${out} is stale: run pnpm --filter @workspace/api-server run gen:metric-sources`);
    process.exit(1);
  }
  console.log("OK — metric_sources.json matches the brand-mode semantic layer.");
} else {
  writeFileSync(out, text, "utf-8");
  console.log(`wrote ${out} (${Object.keys(metrics).length} metrics, ${text.length.toLocaleString()} chars)`);
}
