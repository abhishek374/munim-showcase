/**
 * gen:entity-graph / check:entity-graph — write (or verify) the entity graph's
 * JSON export for the data service: artifacts/data-service/semantic/entity_graph.json
 * (docs/features/entity-graph.md). Built in legacy mode: the graph is the same
 * for every brand; the data service skips tables a brand does not have.
 *
 *   pnpm --filter @workspace/api-server run gen:entity-graph
 *   pnpm --filter @workspace/api-server run check:entity-graph   # exit 1 when stale
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

delete process.env["MUNIM_BRAND_DIR"];
const { buildEntityGraph } = await import("../src/features/ask/semantic-layer/entity-graph.js");

const out = resolve(process.cwd(), "../data-service/semantic/entity_graph.json");
const text = JSON.stringify(buildEntityGraph(), null, 1) + "\n";
if (process.argv.includes("--check")) {
  const cur = existsSync(out) ? readFileSync(out, "utf-8").replace(/\r\n/g, "\n") : null;
  if (cur !== text) {
    console.error(`check:entity-graph — ${out} is stale: run pnpm --filter @workspace/api-server run gen:entity-graph`);
    process.exit(1);
  }
  console.log("OK — entity_graph.json matches the semantic layer and the key declarations.");
} else {
  writeFileSync(out, text, "utf-8");
  console.log(`wrote ${out} (${text.length.toLocaleString()} chars)`);
}
