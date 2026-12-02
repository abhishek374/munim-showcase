/**
 * Semantic-layer / metric-registry drift check.
 *
 * Diffs Python's metric_registry.REGISTRY keys (data-service/metric_registry.py)
 * against schema.ts's registry-kind MetricSpec `fn` references
 * (semantic-layer/schema.ts). Every algorithmic board metric is meant to be
 * reachable from both, so a board tile and Ask Munim can never disagree — this
 * catches exactly the gap the `munim-add-metric` skill exists to prevent (a
 * Python registry function with no semantic-layer entry), and the mirror
 * mistake (a schema.ts entry pointing at a Python function that doesn't exist
 * or was renamed, which would 400 at runtime instead of failing a check).
 *
 * Second check (6-Sep): every Python registry entry whose `board` field names a
 * tile ("inventory-aging:stat-band", "web-flow:search (opportunity table)") must
 * be DECLARED on that tile's `metrics` in board-specs.ts — that declaration is
 * what the Metric Dictionary's "Used in", the lineage sheet and Munim's metric
 * context read. A Python `board` naming a tile that does not exist on the
 * board is accepted when ANY tile on that board declares the metric (the
 * field is free text: "web-flow:payments" for the payment-funnel tile).
 *
 * This is a DETECTOR, not a generator — see munim-add-metric's "On automating
 * this away" section for why registration itself stays a human-approved step.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SEMANTIC_LAYER } from "../src/features/ask/semantic-layer/schema.js";
import { CUSTOMERS_CAME_BACK, REPEAT_CUSTOMER_COUNT_SHARE } from "../src/features/ask/semantic-layer/customer-return.js";
import { SHOPIFY_IDENTITY_METRICS, SHOPIFY_SESSION_METRICS } from "../src/features/ask/semantic-layer/shopify-sessions.js";
import { SHOPIFY_METRICS } from "../src/features/ask/semantic-layer/shopify-metrics.js";
import { COMPOSER_METRICS } from "../src/features/ask/semantic-layer/composer-metrics.js";
import { BOARD_SPECS, LEGACY_TILE_METRICS } from "../src/features/boards/board-specs.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const dataServiceDir = path.join(repoRoot, "artifacts", "data-service");
// A worktree checkout has no venv: fall back to whatever `python` resolves to (as check-column-values does).
const venvCandidate = path.join(dataServiceDir, ".venv", "Scripts", "python.exe");
const venvPython = fs.existsSync(venvCandidate) ? venvCandidate : "python";

function pythonRegistry(): Record<string, string | null> {
  const out = execFileSync(
    venvPython,
    [
      "-c",
      "import json, metric_registry; print(json.dumps({k: (v.get('board') if isinstance(v, dict) else None) for k, v in metric_registry.REGISTRY.items()}))",
    ],
    { cwd: dataServiceDir, encoding: "utf8" },
  );
  return JSON.parse(out.trim()) as Record<string, string | null>;
}

/** fn → "table.name" refs of the schema metrics that call it. */
function schemaRefsByFn(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const table of Object.values(SEMANTIC_LAYER.tables)) {
    for (const metric of table.metrics) {
      if (metric.spec.kind !== "registry") continue;
      const list = out.get(metric.spec.fn) ?? [];
      list.push(`${table.name}.${metric.name}`);
      out.set(metric.spec.fn, list);
    }
  }
  return out;
}

/** Python `board` field → { slug, tile } or null for ask-only / board-level. */
function parseBoardField(field: string | null): { slug: string; tile: string | null } | null {
  if (!field) return null;
  const m = /^([a-z0-9-]+)(?::([a-z0-9-]+))?/.exec(field.trim());
  if (!m || m[1] === "ask-only") return null;
  return { slug: m[1]!, tile: m[2] ?? null };
}

/** Tiles that must declare a registry metric but don't. */
function undeclaredTileMetrics(registry: Record<string, string | null>): string[] {
  const refsByFn = schemaRefsByFn();
  const declared = new Map<string, Set<string>>(); // tileKey → refs
  const byBoard = new Map<string, Set<string>>(); // slug → refs declared anywhere on it
  const add = (slug: string, key: string, metrics: string[]) => {
    declared.set(key, new Set(metrics));
    const b = byBoard.get(slug) ?? new Set<string>();
    for (const r of metrics) b.add(r);
    byBoard.set(slug, b);
  };
  for (const spec of Object.values(BOARD_SPECS)) for (const t of spec.tiles) add(spec.slug, t.key, t.metrics ?? []);
  for (const [key, t] of Object.entries(LEGACY_TILE_METRICS)) add(key.slice(0, key.indexOf(":")), key, t.metrics);

  const problems: string[] = [];
  for (const [fn, field] of Object.entries(registry)) {
    const target = parseBoardField(field);
    if (!target?.tile) continue;
    const refs = refsByFn.get(fn) ?? [];
    if (refs.length === 0) continue; // the first check reports this one
    const key = `${target.slug}:${target.tile}`;
    const onTile = declared.get(key);
    const ok = onTile
      ? refs.some((r) => onTile.has(r))
      : refs.some((r) => byBoard.get(target.slug)?.has(r));
    if (!ok) problems.push(`  - ${fn}  (Python board "${field}") → declare ${refs.join(" or ")} in metrics: [] on ${onTile ? key : `a ${target.slug} tile`}`);
  }
  return problems.sort();
}

function schemaRegistryFns(): string[] {
  const fns = new Set<string>();
  for (const table of Object.values(SEMANTIC_LAYER.tables)) {
    for (const metric of table.metrics) {
      if (metric.spec.kind === "registry") fns.add(metric.spec.fn);
    }
  }
  // Brand-mode overlays (2-Oct-2026): metrics added to the layer only when a
  // brand folder is loaded, kept out of schema.ts so the legacy prompt and the
  // Python schema parser stay byte-identical. Ask can query them in brand
  // mode, so they count as present.
  for (const m of [CUSTOMERS_CAME_BACK, REPEAT_CUSTOMER_COUNT_SHARE, ...Object.values(SHOPIFY_SESSION_METRICS), ...Object.values(SHOPIFY_IDENTITY_METRICS), ...Object.values(SHOPIFY_METRICS).flat(), ...Object.values(COMPOSER_METRICS).flat()]) {
    if (m.spec.kind === "registry") fns.add(m.spec.fn);
  }
  return [...fns].sort();
}

const registry = pythonRegistry();
const pyKeys = new Set(Object.keys(registry));
const tsFns = new Set(schemaRegistryFns());

const missingFromSchema = [...pyKeys].filter((k) => !tsFns.has(k)).sort();
const missingFromRegistry = [...tsFns].filter((k) => !pyKeys.has(k)).sort();
const undeclared = undeclaredTileMetrics(registry);

if (missingFromSchema.length === 0 && missingFromRegistry.length === 0 && undeclared.length === 0) {
  console.log(`OK — ${pyKeys.size} registry metric(s), all present on both sides and declared on their tiles.`);
  process.exit(0);
}
if (undeclared.length > 0) {
  console.error(
    "\nmetric_registry.py names a board tile that does NOT declare the metric in board-specs.ts " +
      "(the Metric Dictionary's \"Used in\" and Munim's metric context would miss it):\n" +
      undeclared.join("\n") +
      "\n",
  );
}

if (missingFromSchema.length > 0) {
  console.error(
    "\nRegistered in metric_registry.py but MISSING from schema.ts (not queryable via Ask, " +
      "board and Ask can silently drift apart):\n" +
      missingFromSchema.map((k) => `  - ${k}`).join("\n") +
      `\n\nFollow the munim-add-metric skill's checklist (step 1.4) to add a ` +
      `{ kind: "registry", fn: "${missingFromSchema[0]}" } entry under the right table.\n`,
  );
}
if (missingFromRegistry.length > 0) {
  console.error(
    "\nschema.ts references a registry fn with NO metric_registry.py entry " +
      "(broken — 400s at runtime instead of failing here):\n" +
      missingFromRegistry.map((k) => `  - ${k}`).join("\n") +
      "\n",
  );
}
process.exit(1);
