// Free check (no LLM): the BOARDS index as the planner sees it, and the board reads
// a general question would get. Run from artifacts/api-server like board-numbers-check.mts.
import { writeFileSync } from "node:fs";
import { loadBoardIndex, readBoards, renderBoardIndex } from "../../../artifacts/api-server/src/features/ask/board-index.ts";

const slugs = (process.argv[2] ?? "sales-hourly,product-catalogue,network-pulse").split(",");
const out = process.argv[3] ?? "board-index.md";
const wk = await import("../../../artifacts/api-server/src/features/materializations/worker.ts");
await wk.startMaterializationWorker();
const store = await import("../../../artifacts/api-server/src/features/boards/board-store.ts");
await store.seedBuiltinBoards().catch(() => undefined);
const index = await loadBoardIndex(undefined);
const plan = renderBoardIndex(index, "plan");
const t0 = Date.now();
const reads = await readBoards(slugs, index, undefined);
const ms = Date.now() - t0;
writeFileSync(out, `## Index (${plan.length} chars)\n\n\`\`\`\n${plan}\n\`\`\`\n\n## Reads of ${slugs.join(", ")} (${reads.length} chars, ${ms} ms)\n\n\`\`\`\n${reads}\n\`\`\`\n`);
console.log(plan);
console.log(`\nreads: ${reads.length} chars in ${ms} ms`);
process.exit(0);
