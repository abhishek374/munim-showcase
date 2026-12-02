/**
 * Render the public demo's sample cards (features/demo/boards.ts DEMO_CARDS), branded "GG Gifts",
 * to demo-fixtures/pulse/<file>.png. The demo's Pulse tab and the Munim Intelligence website show
 * these images. Nothing is sent anywhere.
 *
 * Each card's own declared sources are read straight from the data service (not through the
 * snapshot cache, which needs Postgres), turned into its model by the card's real adapter and drawn
 * by its real renderer, so a demo card is exactly the card a subscriber gets.
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8187 npx tsx scripts/render-demo-pulse.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env["NODE_ENV"] = "test";
process.env["DATA_SERVICE_URL"] ??= "http://127.0.0.1:8187";
process.env["MUNIM_CARD_BRAND"] = "GG Gifts";
process.env["MUNIM_CARD_DOMAIN"] = "sample store";
// lib/db refuses to load without a URL even though this path never queries. A dead local port:
// any accidental query fails fast here and can never reach the shared Neon database.
process.env["DATABASE_URL"] = "postgres://demo:demo@127.0.0.1:1/none";

const { findCard, renderPulseCard } = await import("../src/features/pulse/pulse-registry.js");
const { buildCardModel } = await import("../src/features/pulse/card-models.js");
const { DEMO_CARDS } = await import("../src/features/demo/boards.js");

const base = process.env["DATA_SERVICE_URL"]!.replace(/\/$/, "");
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../demo-fixtures/pulse");
mkdirSync(outDir, { recursive: true });

let failed = 0;
for (const c of DEMO_CARDS) {
  try {
    const found = findCard(c.pulse, c.card);
    if (!found) throw new Error(`pulse ${c.pulse}/${c.card} not found in the registry`);
    const { card } = found;
    const sources = await Promise.all(
      (card.source ?? []).map(async (s) => {
        const params = (s.params ?? {}) as Record<string, string | number>;
        const query = new URLSearchParams(
          Object.entries(params).map(([k, v]) => [k, String(v)] as [string, string]).sort(([a], [b]) => a.localeCompare(b)),
        ).toString();
        const r = await fetch(`${base}/data/v3/${s.endpoint}${query ? `?${query}` : ""}`);
        if (!r.ok) throw new Error(`data service ${r.status} for ${s.endpoint}`);
        return { endpoint: s.endpoint, params, canonicalKey: `${s.endpoint}?${query}`, data: (await r.json()) as unknown };
      }),
    );
    const png = renderPulseCard(card.renderer!, buildCardModel(card.renderer!, sources));
    if (png.length < 1000) throw new Error("PNG suspiciously small — the render likely failed");
    writeFileSync(path.join(outDir, `${c.file}.png`), png);
    console.log(`rendered ${c.file} (${card.renderer}, ${png.length} bytes)`);
  } catch (err) {
    failed++;
    console.error(`✗ ${c.file}: ${err instanceof Error ? err.message : String(err)} — kept the old file`);
  }
}
process.exit(failed ? 1 : 0);
