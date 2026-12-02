/**
 * Router probe — would a cheap "what kind of question is this?" step in front
 * of the planner be accurate enough, and what does it cost? Runs every bank
 * question through a ~1K-token classifier on one or more models, compares the
 * label with what past runs recorded (plan.intent) and with the two code
 * heuristics (isCausalQuestion / isComparisonQuestion), and prints agreement,
 * cost and latency. No planner, no executor, no answer — the router alone.
 *
 *   GEMINI_API_KEY=… pnpm --filter @workspace/api-server exec tsx scripts/router-probe.ts \
 *     --questions <questions-with-intent.json> --models gemini-3.5-flash-lite,gemini-3.6-flash --out <json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { ai, ThinkingLevel } from "@workspace/integrations-gemini-ai";
import { SEMANTIC_LAYER } from "../src/features/ask/semantic-layer/schema.js";
import { isCausalQuestion, isComparisonQuestion } from "../src/features/ask/answer-validator.js";
import { usageFromResponse, summarizeUsage } from "../src/features/ask/llm-usage.js";
// The node's own prompt (router-prompt.ts) — one prompt, so this probe
// measures exactly what the graph's router node sends.
import { ROUTER_SCHEMA, routerSystemPrompt, routerTableIndex, routerUserTurn, type RouterLabel } from "../src/features/ask/router-prompt.js";
// The ONE taxonomy's code rules — the ranking / trend expectation and the heuristic column read them.
import { fallbackQuestionType } from "../src/features/ask/question-type.js";

type Q = { id: string; bank: string; category: string | null; question: string; ctx: string[] | null; recordedIntent: string[] | null };
type Label = RouterLabel;

const arg = (name: string, dflt?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : dflt;
};
const questions = JSON.parse(readFileSync(arg("questions")!, "utf8")) as Q[];
const models = (arg("models", "gemini-3.5-flash-lite,gemini-3.6-flash") as string).split(",");
const outPath = arg("out");
const concurrency = Number(arg("concurrency", "4"));

// --compact: one short line per table (first sentence of its description)
// instead of the full USE WHEN rule — tests whether the router needs the
// long form to tell needs_new_data from lookup. A probe-only variant: the
// node always sends the full index (routerTableIndex).
const compact = process.argv.includes("--compact");
const tableIndex = compact
  ? Object.values(SEMANTIC_LAYER.tables)
      .filter((t) => !t.hidden)
      .map((t) => `- ${t.name}: ${(t.description.split(/(?<=\.)\s/)[0] ?? t.description).slice(0, 110)}`)
      .join("\n")
  : routerTableIndex();

const SYSTEM = routerSystemPrompt(tableIndex);
const SCHEMA = ROUTER_SCHEMA;

function expected(q: Q): Label[] {
  const cat = q.category ?? "";
  const text = q.question;
  const causal = isCausalQuestion(text) || ["root-cause", "open-rca", "causal"].includes(cat);
  const comparison = isComparisonQuestion(text);
  if (/(build|add|create|make|put|pin|set up)[^.?]{0,60}(board|tile)/i.test(text) || cat === "create-board") return ["board_edit"];
  if (cat === "create-pulse" || cat === "create-alert" || /(pulse|alert|schedule|every (day|morning|week)|daily report|weekly report|anchor report|send (me|it|this))/i.test(text)) return ["pulse"];
  if (causal && comparison) return ["comparison", "why"];
  if (causal) return ["why"];
  if (cat === "formula") return ["needs_new_data", "lookup"];
  if (comparison) return ["comparison", "lookup"];
  // ranking / trend (16-Sep): the shared code rules' shape; lookup stays acceptable as the second choice.
  const shape = fallbackQuestionType({ question: text }).type;
  if (shape === "ranking" || shape === "trend") return [shape, "lookup"];
  return ["lookup", "comparison"];
}
function heuristic(q: Q): Label {
  if (isCausalQuestion(q.question)) return "why";
  if (isComparisonQuestion(q.question)) return "comparison";
  const shape = fallbackQuestionType({ question: q.question }).type;
  return shape === "ranking" || shape === "trend" ? shape : "lookup";
}

async function classify(model: string, q: Q) {
  const t0 = Date.now();
  // Bank questions are first turns: no PREVIOUS ANSWER block (so never edit_previous).
  const contents = [{ role: "user" as const, parts: [{ text: routerUserTurn(q.question) }] }];
  const call = (withThinking: boolean) =>
    ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: SYSTEM,
        responseMimeType: "application/json",
        responseSchema: SCHEMA,
        ...(withThinking ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
      },
    });
  let res;
  try {
    res = await call(true);
  } catch (e) {
    if (String(e).includes("INVALID_ARGUMENT") || String(e).includes("thinking")) res = await call(false);
    else throw e;
  }
  const ms = Date.now() - t0;
  const parsed = JSON.parse(res.text ?? "{}") as { label?: string; why?: string };
  const usage = usageFromResponse("router", model, res);
  return { label: (parsed.label ?? "lookup") as Label, why: parsed.why ?? "", ms, usage };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]!);
      }
    }),
  );
  return out;
}

const systemTokens = (await ai.models.countTokens({ model: models[0]!, contents: [{ role: "user", parts: [{ text: SYSTEM }] }] })).totalTokens;
console.log(`router system prompt: ${systemTokens} tokens · ${questions.length} questions · models ${models.join(", ")}\n`);

const results: Record<string, unknown> = { at: new Date().toISOString(), systemTokens, models: {} as Record<string, unknown> };
for (const model of models) {
  const rows = await pool(questions, concurrency, async (q) => {
    try {
      const r = await classify(model, q);
      return { id: q.id, bank: q.bank, category: q.category, question: q.question, expected: expected(q), heuristic: heuristic(q), ...r };
    } catch (e) {
      return { id: q.id, bank: q.bank, category: q.category, question: q.question, expected: expected(q), heuristic: heuristic(q), label: "ERROR" as const, why: String(e).slice(0, 120), ms: 0, usage: undefined };
    }
  });
  const ok = rows.filter((r) => r.label !== "ERROR");
  const agree = ok.filter((r) => (r.expected as string[]).includes(r.label)).length;
  const heurAgree = ok.filter((r) => (r.expected as string[]).includes(r.heuristic)).length;
  const strictAgree = ok.filter((r) => r.label === r.expected[0]).length;
  // Priced by the ledger's own table (flash rate for any "flash" model — it
  // has no lite entry, so a flash-lite call is OVER-priced here, ~3× list).
  const cents = summarizeUsage(ok.map((r) => r.usage).filter((u): u is NonNullable<typeof u> => Boolean(u))).estimatedCostCents;
  const outTok = ok.reduce((s, r) => s + (r.usage?.outputTokens ?? 0), 0);
  const prompt = ok.reduce((s, r) => s + (r.usage?.promptTokens ?? 0), 0);
  const cached = ok.reduce((s, r) => s + (r.usage?.cachedTokens ?? 0), 0);
  const thought = ok.reduce((s, r) => s + (r.usage?.thoughtTokens ?? 0), 0);
  const msSorted = ok.map((r) => r.ms).sort((a, b) => a - b);
  const p = (f: number) => msSorted[Math.min(msSorted.length - 1, Math.floor(f * msSorted.length))] ?? 0;
  const confusion: Record<string, Record<string, number>> = {};
  for (const r of ok) {
    const e = r.expected[0]!;
    (confusion[e] ??= {})[r.label] = ((confusion[e] ??= {})[r.label] ?? 0) + 1;
  }
  console.log(`== ${model}`);
  console.log(`  answered ${ok.length}/${rows.length} · agrees with expected ${agree} (${Math.round((100 * agree) / ok.length)}%) · strict first-choice ${strictAgree} · code heuristics agree ${heurAgree} (${Math.round((100 * heurAgree) / ok.length)}%)`);
  console.log(`  cost ${cents.toFixed(2)}¢ total, ${(cents / ok.length).toFixed(3)}¢ per call · prompt ${Math.round(prompt / ok.length)} tok/call · output ${Math.round(outTok / ok.length)} tok/call (${Math.round((100 * cached) / Math.max(1, prompt))}% cached) · thought ${Math.round(thought / ok.length)} tok/call · latency p50 ${p(0.5)} ms, p90 ${p(0.9)} ms`);
  console.log("  confusion (expected → labelled):");
  for (const [e, m] of Object.entries(confusion)) console.log(`    ${e.padEnd(15)} ${Object.entries(m).map(([l, n]) => `${l}:${n}`).join("  ")}`);
  console.log("  disagreements:");
  for (const r of ok.filter((r) => !(r.expected as string[]).includes(r.label))) console.log(`    ${r.id.padEnd(22)} got ${r.label.padEnd(14)} expected ${r.expected.join("|").padEnd(22)} ${r.question.slice(0, 80)}  [${r.why}]`);
  console.log();
  (results.models as Record<string, unknown>)[model] = { agree, strictAgree, heurAgree, n: ok.length, cents, prompt, cached, thought, p50: p(0.5), p90: p(0.9), confusion, rows };
}
if (outPath) {
  writeFileSync(outPath, JSON.stringify(results, null, 1));
  console.log(`wrote ${outPath}`);
}
