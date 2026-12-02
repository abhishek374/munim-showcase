/**
 * Prompt anatomy — the per-section token ledger of what each LLM node of Ask
 * Munim actually sees. The spend ledger (ask_llm_usage) says "plan = 24K
 * prompt tokens, answer = 15K"; this says WHICH blocks those tokens are, so
 * a context change can be sized before it is built and checked after.
 *
 * Counts with Gemini's countTokens (free, no generation). Needs the data
 * service for the store list and the data snapshot, and GEMINI_API_KEY.
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8097 DATABASE_URL=… GEMINI_API_KEY=… \
 *     pnpm --filter @workspace/api-server exec tsx scripts/prompt-anatomy.ts [--json <out>]
 */
import { writeFileSync } from "node:fs";
import { ai } from "@workspace/integrations-gemini-ai";
import { buildPlannerPrompt, semanticIndex, registryIndex } from "../src/features/ask/planner.js";
import { ASK_CORE_GUIDELINES } from "../src/features/ask/core-guidelines.js";
import { businessContextBlock } from "../src/features/ask/business-context.js";
import { virtualDimensionsBlock } from "../src/features/ask/semantic-layer/virtual-dimensions.js";
import { entityPopulationsBlock } from "../src/features/ask/semantic-layer/entity-populations.js";
import { SEMANTIC_LAYER } from "../src/features/ask/semantic-layer/schema.js";
import { buildSystemPrompt, buildSemanticContext, loadContextStep } from "../src/features/ask/pipeline-steps.js";
import { agentSystemPrompt, AGENT_TOOLS, describeTable, tableIndex } from "../src/features/ask/agent-engine.js";

const MODEL = process.env.GEMINI_MODEL && !process.env.GEMINI_MODEL.endsWith("-latest") ? process.env.GEMINI_MODEL : "gemini-3.6-flash";
const outArg = process.argv.indexOf("--json");
const outPath = outArg > 0 ? process.argv[outArg + 1] : undefined;

async function count(text: string): Promise<number> {
  if (!text.trim()) return 0;
  const r = await ai.models.countTokens({ model: MODEL, contents: [{ role: "user", parts: [{ text }] }] });
  return r.totalTokens ?? 0;
}

type Row = { node: string; section: string; tokens: number; chars: number; static: boolean; note?: string };
const rows: Row[] = [];
async function add(node: string, section: string, text: string, isStatic: boolean, note?: string) {
  rows.push({ node, section, tokens: await count(text), chars: text.length, static: isStatic, note });
}

const { storeList, dataSnapshot } = await loadContextStep();

// ── Planner ────────────────────────────────────────────────────────────────
const plannerFull = buildPlannerPrompt("none", storeList);
const plannerParts = {
  "core guidelines": ASK_CORE_GUIDELINES,
  "store list": storeList,
  "semantic index (all tables + column values + gap columns)": semanticIndex(),
  "virtual dimensions block": virtualDimensionsBlock(),
  "entity populations block": entityPopulationsBlock(),
  "registered pulse report types": registryIndex(),
};
let plannerKnown = 0;
for (const [k, v] of Object.entries(plannerParts)) {
  await add("plan", k, v, true);
  plannerKnown += rows[rows.length - 1]!.tokens;
}
const plannerTotal = await count(plannerFull);
rows.push({ node: "plan", section: "JSON shape + metricCalls rules + summary-row rule (the rest)", tokens: plannerTotal - plannerKnown, chars: 0, static: true });
rows.push({ node: "plan", section: "TOTAL system prompt (static prefix; memory/retry/history/question come after it)", tokens: plannerTotal, chars: plannerFull.length, static: true });
const sampleMemory = "THREAD SUMMARY: The user has been looking at Koramangala's net sales for the last 7 days versus the same days last week, then asked which categories drove the change. ACTIVE CONTEXT: store_id s2, v4_trading_day.net_sales, last 7 days.";
await add("plan", "memory/summary context (typical follow-up, sample)", sampleMemory, false, "dynamic tail");

// Per-table cost inside the semantic index, so a route that narrows the index can be sized.
// A table's chunk starts at "\n  <name> [" (two-space indent) and runs until
// the next two-space-indented line; its metric/column lines are indented four.
const perTable: { table: string; layer: string; tokens: number }[] = [];
const indexText = semanticIndex();
const chunks = indexText.split(/\n(?=  \S)/);
for (const t of Object.values(SEMANTIC_LAYER.tables)) {
  if (t.hidden) continue;
  const one = chunks.find((c) => c.trimStart().startsWith(`${t.name} [`) || c.trimStart().startsWith(`${t.name} (`));
  perTable.push({ table: t.name, layer: String(t.layer), tokens: one ? await count(one) : 0 });
}

// ── Answer ─────────────────────────────────────────────────────────────────
const answerAll = buildSystemPrompt(storeList, dataSnapshot);
const answerOne = buildSystemPrompt(storeList, dataSnapshot, undefined, undefined, undefined, undefined, ["v4_trading_day"]);
const semAll = buildSemanticContext();
const semOne = buildSemanticContext(["v4_trading_day"]);
const answerParts = {
  "business context": businessContextBlock(),
  "core guidelines": ASK_CORE_GUIDELINES,
  "store list": storeList,
  "semantic context — plan's tables only (v4_trading_day sample)": semOne,
  "data snapshot (network + stores + inventory + drops; TTL-cached)": dataSnapshot,
};
let answerKnown = 0;
for (const [k, v] of Object.entries(answerParts)) {
  await add("answer", k, v, k !== "semantic context — plan's tables only (v4_trading_day sample)" && k !== "data snapshot (network + stores + inventory + drops; TTL-cached)");
  answerKnown += rows[rows.length - 1]!.tokens;
}
const answerOneTotal = await count(answerOne);
rows.push({ node: "answer", section: "RESPONSE RULES + card/pulse rules (the rest)", tokens: answerOneTotal - answerKnown, chars: 0, static: true });
rows.push({ node: "answer", section: "TOTAL system prompt with one table (gathered block, memory, history, question come after)", tokens: answerOneTotal, chars: answerOne.length, static: false });
rows.push({ node: "answer", section: "semantic context — ALL tables (what a plan with no tables gets)", tokens: await count(semAll), chars: semAll.length, static: true });
rows.push({ node: "answer", section: "TOTAL system prompt with ALL tables", tokens: await count(answerAll), chars: answerAll.length, static: false });

// Static head before the first dynamic byte, per node — what implicit caching can ever cover.
// Measured on the real prompt: everything before the data snapshot (the first block that is
// not byte-identical across questions), and then everything before the plan's semantic block
// (the snapshot is TTL-cached, so inside its TTL it is identical for everyone too).
const iSnap = answerOne.indexOf(dataSnapshot);
const iSem = answerOne.indexOf(semOne);
const headStatic = iSnap > 0 ? answerOne.slice(0, iSnap) : answerOne;
const headWithSnapshot = iSem > 0 ? answerOne.slice(0, iSem) : answerOne;
rows.push({ node: "answer", section: "static head before the first per-question byte (identical for every question)", tokens: await count(headStatic), chars: headStatic.length, static: true, note: "implicit cache needs ~8–11K identical tokens" });
rows.push({ node: "answer", section: "head including the TTL-cached snapshot (identical inside the snapshot TTL)", tokens: await count(headWithSnapshot), chars: headWithSnapshot.length, static: true });

// ── Agent engine (agent-engine.ts) — the static prompt the tool loop sends on
// every turn, the tool declarations that ride with it, and what one
// describe_table reply costs (just-in-time, per table opened).
const agentPrompt = agentSystemPrompt({ storeList, destination: "none", question: "How did Koramangala trade last week?" });
await add("agent", "system prompt (guidelines + stores + table index + virtual dims + not-captured)", agentPrompt, true);
await add("agent", "table index alone", tableIndex(), true);
await add("agent", "tool declarations (sent with every turn)", JSON.stringify(AGENT_TOOLS), true);
await add("agent", "describe_table reply, v4_trading_day", JSON.stringify(describeTable("v4_trading_day")), false, "just-in-time, per table opened");
await add("agent", "describe_table reply, products (largest)", JSON.stringify(describeTable("products")), false, "just-in-time, per table opened");

// ── Print ──────────────────────────────────────────────────────────────────
const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));
console.log(`model for counting: ${MODEL}\n`);
for (const node of ["plan", "answer", "agent"]) {
  console.log(`== ${node}`);
  for (const r of rows.filter((x) => x.node === node)) {
    console.log(`  ${pad(String(r.tokens), 7)} ${r.static ? "static " : "dynamic"}  ${r.section}${r.note ? `  (${r.note})` : ""}`);
  }
  console.log();
}
console.log("== semantic index, per table (plan node)");
for (const t of perTable.sort((a, b) => b.tokens - a.tokens)) console.log(`  ${pad(String(t.tokens), 7)} ${pad(t.layer, 13)} ${t.table}`);

if (outPath) {
  writeFileSync(outPath, JSON.stringify({ model: MODEL, at: new Date().toISOString(), rows, perTable }, null, 1));
  console.log(`\nwrote ${outPath}`);
}
