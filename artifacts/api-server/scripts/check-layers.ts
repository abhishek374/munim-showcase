/**
 * check:layers — schema.ts TableDef.layer / derivedFrom / refresh must equal
 * what data/v3/manifest.json publishes for the same real table (the manifest
 * is built from data-service layers.py, the one declaration). Fails on any
 * disagreement, on a semantic table with no layer, and on an alternate whose
 * table or layer is unknown. Part of `pnpm check`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SEMANTIC_LAYER, rawTableName } from "../src/features/ask/semantic-layer/schema.js";

const manifestPath = resolve(process.cwd(), "../../data/v3/manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
  tables: Record<string, { layer?: string; derivedFrom?: string[]; refresh?: string; snapshot?: boolean }>;
};
const failures: string[] = [];
const sameSet = (a: string[] = [], b: string[] = []) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

for (const t of Object.values(SEMANTIC_LAYER.tables)) {
  if (!t.layer) failures.push(`${t.name}: no layer`);
  const real = t.realSource ? rawTableName(t.realSource) : null;
  const published = real ? manifest.tables[real] : undefined;
  if (published) {
    if (published.layer !== t.layer) failures.push(`${t.name}: layer ${t.layer} but manifest says ${published.layer} for ${real}`);
    if (!sameSet(published.derivedFrom, t.derivedFrom)) failures.push(`${t.name}: derivedFrom ${JSON.stringify(t.derivedFrom ?? [])} but manifest says ${JSON.stringify(published.derivedFrom ?? [])}`);
    if (published.refresh !== t.refresh) failures.push(`${t.name}: refresh ${t.refresh} but manifest says ${published.refresh}`);
    // Semi-additivity: the data service defaults a snapshot call to its latest
    // snapshot (layers.py SNAPSHOTS); the semantic layer must say the same.
    if ((published.snapshot === true) !== (t.snapshot === true)) {
      failures.push(`${t.name}: snapshot ${t.snapshot === true} but manifest says ${published.snapshot === true} for ${real}`);
    }
  }
  for (const m of t.metrics) {
    for (const a of m.alternates ?? []) {
      const at = SEMANTIC_LAYER.tables[a.table];
      if (!at) failures.push(`${t.name}.${m.name}: alternate on unknown table ${a.table}`);
      else if (at.layer !== a.layer) failures.push(`${t.name}.${m.name}: alternate says ${a.table} is ${a.layer}, the table says ${at.layer}`);
      if (a.layer === t.layer) failures.push(`${t.name}.${m.name}: alternate on the same layer (${a.layer}) is not an alternate`);
    }
  }
}
if (failures.length) {
  console.error(`check:layers — ${failures.length} problem(s):\n  ` + failures.join("\n  "));
  process.exit(1);
}
const n = Object.values(SEMANTIC_LAYER.tables).length;
const alts = Object.values(SEMANTIC_LAYER.tables).reduce((s, t) => s + t.metrics.filter((m) => m.alternates?.length).length, 0);
console.log(`OK — ${n} semantic tables carry a layer that agrees with the manifest; ${alts} metrics declare alternates.`);
