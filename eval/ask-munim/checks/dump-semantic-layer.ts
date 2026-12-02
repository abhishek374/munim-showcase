/**
 * Dump every (table, metric) pair in the semantic layer to JSON so the filter
 * conformance check can walk the WHOLE layer instead of a hand-written list.
 */
import { SEMANTIC_LAYER } from "../../../artifacts/api-server/src/features/ask/semantic-layer/schema.js";

const out: unknown[] = [];
for (const t of Object.values(SEMANTIC_LAYER.tables)) {
  const table = t as unknown as {
    name: string; hidden?: boolean; dimensions?: string[]; dateColumn?: string | null;
    metrics: { name: string; spec?: { kind?: string }; unit?: string }[];
  };
  if (table.hidden) continue;
  for (const m of table.metrics ?? []) {
    out.push({
      table: table.name,
      metric: m.name,
      kind: m.spec?.kind ?? "unknown",
      unit: m.unit ?? null,
      dimensions: table.dimensions ?? [],
      dateColumn: table.dateColumn ?? null,
    });
  }
}
process.stdout.write(JSON.stringify(out, null, 1));
