/**
 * Throwaway render-verification for the "Profit per store" pulse card (R9).
 *
 * Runs OUTSIDE vitest (never run api-server vitest — the repo .env
 * DATABASE_URL is the shared prod Neon) — a plain tsx script instead, same
 * escape hatch pulse.test.ts already relies on: NODE_ENV=test makes
 * renderReportCard() skip the materialization/data-version-pin path (which
 * would otherwise touch Postgres) and makes data-service-adapter's
 * fetchJson() call `fetch(DATA_SERVICE_URL + path)` directly — no DB, no
 * Object Storage worker. DATA_SERVICE_URL points at the throwaway
 * data-service on port 8110 started for this verification.
 *
 * Run: DATA_SERVICE_URL=http://127.0.0.1:8110 npx tsx scripts/verify-profit-card.ts
 */
process.env.NODE_ENV = "test";
process.env.DATA_SERVICE_URL = process.env.DATA_SERVICE_URL ?? "http://127.0.0.1:8110";

import { writeFileSync } from "node:fs";
import { renderReportCard } from "../artifacts/api-server/src/features/pulse/report-renderer.js";
import { getAllStoreProfitPulsesData } from "../artifacts/api-server/src/features/pulse/report-builder.js";
// Digest builder step needs live Gemini creds (narrateCard) unreachable from
// this sandbox — skipped by default; set RUN_DIGEST=1 to also exercise it
// (falls back to fallbackNarration on a Gemini network failure, but the
// import/first call still blocks on a real network attempt with no key).
const RUN_DIGEST = process.env.RUN_DIGEST === "1";

async function main() {
  console.log(`DATA_SERVICE_URL=${process.env.DATA_SERVICE_URL}`);

  // 1. The adapter's own view model — what the card and the digest builder
  //    both consume.
  const rows = await getAllStoreProfitPulsesData();
  if (!rows) throw new Error("getAllStoreProfitPulsesData returned null");
  console.log(`\nfetched ${rows.length} store profit rows, top 3 by gross profit:`);
  for (const r of rows.slice(0, 3)) {
    console.log(
      `  ${r.storeName.padEnd(16)} profit=${r.grossProfitYesterday} vsBaseline=${r.grossProfitVsBaselinePct}% margin=${r.marginPct}% trend7=${JSON.stringify(r.profitTrend7d)}`,
    );
  }

  // 2. The WhatsApp PNG fit (report-renderer.ts, the "table" vizType branch,
  //    grain "store-day-profit").
  const png = await renderReportCard("R9");
  const outPath = "scratch-profit-card.png";
  writeFileSync(outPath, png);
  console.log(`\nrendered R9 PNG: ${png.length} bytes -> ${outPath}`);
  if (png.length < 1000) throw new Error("PNG suspiciously small — render likely failed silently");

  // 3. The digest React rendition (DigestCardDraft) — network rollup +
  //    worst/best-2 drivers + 7-day sparkline. Needs live Gemini creds.
  if (RUN_DIGEST) {
    const { buildProfitPerStoreCard } = await import(
      "../artifacts/api-server/src/features/digest/digest-service.js"
    );
    const draft = await buildProfitPerStoreCard();
    if (!draft) throw new Error("buildProfitPerStoreCard returned null");
    console.log("\ndigest card draft:");
    console.log(JSON.stringify(draft, null, 2));
  } else {
    console.log("\n(skipped digest builder step — set RUN_DIGEST=1 with a real GEMINI_API_KEY to exercise it)");
  }

  console.log("\nOK — profit-per-store card verified via the real renderer code path.");
}

main()
  .then(() => process.exit(0)) // renderReportCard schedules a midnight-IST
  // flush timer that otherwise keeps the process (and this script) alive
  // for hours after the real work is done.
  .catch((err) => {
    console.error("VERIFY FAILED:", err);
    process.exit(1);
  });
