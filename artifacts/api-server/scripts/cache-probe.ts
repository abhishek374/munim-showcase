/**
 * Cache probe — does the answer prompt's static head actually hit Gemini's
 * implicit prefix cache? Builds the REAL answer system prompt (buildSystemPrompt)
 * for three different questions (different plan tables, different gathered
 * blocks) and sends them one after another with a tiny output cap; prints
 * cachedContentTokenCount per call. The first call primes; the second and
 * third show what the shared prefix buys. Costs three ~11K-token calls.
 *
 *   GEMINI_API_KEY=… DATA_SERVICE_URL=… DATABASE_URL=… \
 *     pnpm --filter @workspace/api-server exec tsx scripts/cache-probe.ts [--model gemini-3.6-flash]
 */
import { ai } from "@workspace/integrations-gemini-ai";
import { buildSystemPrompt, loadContextStep } from "../src/features/ask/pipeline-steps.js";

const i = process.argv.indexOf("--model");
const MODEL = i > 0 ? process.argv[i + 1]! : "gemini-3.6-flash";
const { storeList, dataSnapshot } = await loadContextStep();

const cases = [
  {
    q: "How did the network trade yesterday?",
    tables: ["v4_trading_day"],
    gathered: "GATHERED REAL DATA (computed by the data service for THIS question)\n[d0] Net Sales (₹), 2026-08-08: 27336582 (= ₹2.73Cr)\n[d1] Bills, 2026-08-08: 15902\n[d2] Net Sales (₹), same day last week, 2026-08-01: 66299967 (= ₹6.63Cr)",
  },
  {
    q: "Which category sold most at Koramangala last week?",
    tables: ["sales_sku_day", "products"],
    gathered: "GATHERED REAL DATA (computed by the data service for THIS question)\n[d0] Net Sales (₹) by category, s2, last 7 days: Candles & Fragrance: 412000; Drinkware: 388000; Home Decor: 301000; Greeting Cards: 122000",
  },
  {
    q: "What's the checkout drop-off by device this week?",
    tables: ["native_session_funnel_hourly", "fact_web_event"],
    gathered: "GATHERED REAL DATA (computed by the data service for THIS question)\n[d0] Sessions by device, last 7 days: mobile: 61230; desktop: 12480\n[d1] Checkouts by device, last 7 days: mobile: 1840; desktop: 610",
  },
];

console.log(`model ${MODEL}`);
for (const [n, c] of cases.entries()) {
  const system = buildSystemPrompt(storeList, dataSnapshot, undefined, `PLANNER\nRelevant tables: ${c.tables.join(", ")}`, undefined, undefined, c.tables, c.gathered);
  const t0 = Date.now();
  const r = await ai.models.generateContent({
    model: MODEL,
    contents: [{ role: "user", parts: [{ text: `QUESTION: ${c.q}` }] }],
    config: { systemInstruction: system, maxOutputTokens: 24, responseMimeType: "application/json" },
  });
  const u = r.usageMetadata ?? {};
  console.log(`call ${n + 1}: prompt ${u.promptTokenCount} tokens, cached ${u.cachedContentTokenCount ?? 0} (${Math.round((100 * (u.cachedContentTokenCount ?? 0)) / (u.promptTokenCount ?? 1))}%), ${Date.now() - t0} ms — ${c.q}`);
}
