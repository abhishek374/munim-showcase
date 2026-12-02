// Free check (no LLM): for every board of the brand, every tile's BOARD NUMBERS block,
// with which tiles come back with figures and which come back "unavailable".
// Run from artifacts/api-server with MUNIM_BRAND_DIR, DATA_SERVICE_URL and DATABASE_URL set.
import { writeFileSync } from "node:fs";
import { resolveCardNumbers, type CardNumbersDeps } from "../../../artifacts/api-server/src/features/ask/card-numbers.ts";
import { getBoardSpec } from "../../../artifacts/api-server/src/features/boards/board-specs.ts";
import { hiddenTileKeys, isBoardVisible } from "../../../artifacts/api-server/src/features/boards/board-capabilities.ts";
import { cardForRef } from "../../../artifacts/api-server/src/features/pulse/tile-cards.ts";

const slugs = (process.argv[2] ?? "network-pulse,sales-hourly,web-flow,product-catalogue,inventory-aging").split(",");
const out = process.argv[3] ?? "board-numbers.md";
const cm = await import("../../../artifacts/api-server/src/features/pulse/card-models.ts");
const rr = await import("../../../artifacts/api-server/src/features/pulse/report-renderer.ts");
const wk = await import("../../../artifacts/api-server/src/features/materializations/worker.ts");
await wk.startMaterializationWorker();
const hidden = new Set(hiddenTileKeys());
const report: string[] = [];
const rows: string[] = ["| board | visible | tile | hidden for brand | server model | result |", "|---|---|---|---|---|---|"];

for (const slug of slugs) {
  const spec = getBoardSpec(slug);
  if (!spec) { rows.push(`| ${slug} | ? | (no spec) | | | |`); continue; }
  const deps: CardNumbersDeps = {
    getPulse: (async () => null) as never,
    getBoardDetail: (async () => ({ slug, title: spec.title, cards: [] })) as never,
    getBoardSpec,
    resolveSources: cm.resolveSources,
    buildCardModel: cm.buildCardModel,
    buildCaption: rr.buildCaption,
    cardForRef,
  };
  for (const t of spec.tiles) {
    const rs = cardForRef(t.key, "tile").cardSpec as { renderer?: unknown; source?: unknown[] } | null;
    const hasModel = !!(rs && typeof rs.renderer === "string" && Array.isArray(rs.source) && rs.source.length);
    let result = "—";
    if (hasModel) {
      const block = (await resolveCardNumbers({ kind: "tile", ref: t.key, label: t.title } as never, deps)) ?? "";
      result = /unavailable/i.test(block) ? `UNAVAILABLE: ${block.replace(/\s+/g, " ").slice(0, 160)}` : `ok (${block.split("\n").length} lines)`;
      report.push(`### ${slug} · ${t.key} · ${t.title}\n\n\`\`\`\n${block.slice(0, 2500)}\n\`\`\``);
    } else result = "no server model (browser-only tile)";
    rows.push(`| ${slug} | ${isBoardVisible(slug)} | ${t.key} — ${t.title || "(untitled)"} | ${hidden.has(t.key)} | ${hasModel} | ${result} |`);
  }
}
writeFileSync(out, `${rows.join("\n")}\n\n${report.join("\n\n")}\n`);
console.log(rows.join("\n"));
process.exit(0);
