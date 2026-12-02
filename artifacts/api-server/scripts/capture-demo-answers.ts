/**
 * Capture the public demo's Agent conversations ONCE through the real Ask pipeline (R-DEMO-1):
 * each predefined question → askQuestion() → demo-fixtures/ask/<id>.json, then (founder, 29-Sep)
 * the first FOLLOW_UPS of that answer's own follow-up suggestions, asked as the next turn of the same
 * thread → ask/<id>--<n>.json. ask/index.json lists every node; a follow-up names its `parent`.
 * Visitors are then served these files; the demo never calls the LLM.
 *
 * Each saved answer also carries `steps`: the stage events Ask streamed while answering
 * ({stage, detail, at}), which the demo replays as the "thinking" the app shows live.
 *
 * A follow-up is asked the way routes/ask.ts asks a second turn in a thread: `history` is the
 * earlier question and answer text, `activeContext` is buildActiveContextBlock over the earlier
 * answer, and `previousAnswer` rides along when ASK_ROUTER is on.
 *
 * Spends LLM money (Gemini) and writes one ask_llm_run ledger row per answer to the database the
 * env files point at. It does NOT start the API server (no schedulers, no WhatsApp) and writes no
 * conversation rows. Founder approved 28-Sep (8 answers) and 29-Sep (two levels, 24 answers).
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8187 \
 *   npx tsx --env-file=<main>/.env --env-file=<main>/.env.local scripts/capture-demo-answers.ts [id ...]
 *
 * With ids: a root id re-captures that root AND its follow-ups (they come from its answer); a
 * follow-up id (`<root>--<n>`) re-asks that follow-up after the saved root answer on disk.
 * DATA_SERVICE_URL must point at a data service reading THIS worktree's data (the Meta Ads tables).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Brand the prompt before anything reads it (lib/brand.ts is read once at import).
process.env["MUNIM_BUSINESS_NAME"] = "GG Gifts";
if (!process.env["DATA_SERVICE_URL"]) throw new Error("set DATA_SERVICE_URL to the worktree's data service");

const QUESTIONS = [
  { id: "adsets-breakeven", question: "Which Meta adsets are below breakeven in the last 30 days, and how much did we spend on them?" },
  { id: "meta-last-week", question: "How did Meta ad spend and return on ad spend do last week compared with the week before?" },
  { id: "meta-vs-matched", question: "How many purchases does Meta report for the last 30 days, against the orders we can match to its ads?" },
  { id: "sales-last-week", question: "How did net sales last week compare with the week before, for retail and the website?" },
  { id: "store-behind", question: "Which store is furthest behind its sales target this month?" },
  { id: "refunds-products", question: "Which products had the most refunds in the last 30 days?" },
  { id: "frozen-stock", question: "How much cash is tied up in stock that has not sold in 60 days, and in which stores?" },
  { id: "web-share", question: "What share of yesterday's sales came from the website?" },
];
const FOLLOW_UPS = 2; // follow-ups captured under each root (one level deep)
const BUDGET_CENTS = 300; // US cents, ~Rs 250: stop before the next answer once spent

type Node = { id: string; question: string; parent?: string };
type Step = { stage: string; detail?: string; at: number };

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../demo-fixtures/ask");
mkdirSync(outDir, { recursive: true });
const only = process.argv.slice(2);

const { askQuestion, buildActiveContextBlock } = await import("../src/features/ask/ask-service.js");
const { previousAnswerFrom } = await import("../src/features/ask/router.js");
const { ASK_ROUTER } = await import("../src/features/ask/config.js");
const { numbersFor, writeBaseline } = await import("./demo-answer-numbers.js");

const indexPath = path.join(outDir, "index.json");
const prior: Node[] = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : [];
const nodes = new Map(prior.map((n) => [n.id, n]));
const childId = (root: string, n: number) => `${root}--${n}`;
const readAnswer = (id: string) => JSON.parse(readFileSync(path.join(outDir, `${id}.json`), "utf8")) as Record<string, unknown>;

let spentCents = 0;
let savedCount = 0;

/** One turn through the real pipeline; saves <id>.json + its baseline. Returns the answer or null. */
async function capture(node: Node, parent?: { question: string; answer: Record<string, unknown> }) {
  if (spentCents >= BUDGET_CENTS) {
    console.log(`budget reached (${spentCents.toFixed(2)}c) — stopping before ${node.id}`);
    return null;
  }
  const t0 = Date.now();
  const steps: Step[] = [];
  try {
    const result = await askQuestion(node.question, {
      usageContext: { source: "demo-capture" },
      onEvent: (stage, detail) => steps.push({ stage, ...(detail ? { detail } : {}), at: Date.now() }),
      ...(parent
        ? {
            history: [
              { role: "user" as const, text: parent.question },
              { role: "munim" as const, text: String(parent.answer["answer"] ?? "") },
            ],
            activeContext: buildActiveContextBlock([parent.answer]),
            ...(ASK_ROUTER ? { previousAnswer: previousAnswerFrom(parent.answer, parent.question) } : {}),
          }
        : {}),
    });
    const cents = result.usage?.estimatedCostCents ?? 0;
    spentCents += cents;
    // standingContext is internal prompt context; the live route strips it before storing too.
    const { usage: _u, askId: _a, standingContext: _s, ...answer } = result as typeof result & {
      askId?: string;
      standingContext?: unknown;
    };
    if (answer.failed) {
      console.log(`✗ ${node.id}: the pipeline returned a failed answer — not saved (${answer.failureReason ?? "?"})`);
      return null;
    }
    const json = JSON.stringify({ ...answer, steps }, null, 2);
    if (/pilotstore|pilot store/i.test(json)) {
      console.log(`✗ ${node.id}: answer names the real tenant — not saved`);
      return null;
    }
    writeFileSync(path.join(outDir, `${node.id}.json`), json + "\n");
    // The baseline demo:refresh compares against: this answer's calls replayed now (no LLM).
    writeBaseline(outDir, node.id, await numbersFor(answer));
    nodes.set(node.id, node);
    savedCount++;
    console.log(
      `✓ ${node.id} (${((Date.now() - t0) / 1000).toFixed(0)}s, ${cents.toFixed(2)}c, ${steps.length} steps, ${result.confidence ?? "?"}): ${String(result.answer).slice(0, 200).replace(/\s+/g, " ")}`,
    );
    return answer as unknown as Record<string, unknown>;
  } catch (err) {
    console.log(`✗ ${node.id}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function dropNode(id: string) {
  nodes.delete(id);
  for (const ext of [".json", ".calls.json"]) {
    const p = path.join(outDir, `${id}${ext}`);
    if (existsSync(p)) unlinkSync(p);
  }
}

for (const q of QUESTIONS) {
  const children = Array.from({ length: FOLLOW_UPS }, (_, i) => childId(q.id, i + 1));
  const rootAsked = !only.length || only.includes(q.id);
  const childrenAsked = children.filter((c) => rootAsked || only.includes(c));
  if (!rootAsked && !childrenAsked.length) continue;

  let root: Record<string, unknown> | null;
  if (rootAsked) {
    root = await capture({ id: q.id, question: q.question });
    if (!root) continue;
    // The old follow-ups answered the old root's suggestions; they are replaced below.
    for (const c of children) dropNode(c);
  } else {
    root = readAnswer(q.id);
  }
  const suggestions = (Array.isArray(root["followUps"]) ? (root["followUps"] as string[]) : []).slice(0, FOLLOW_UPS);
  for (const c of childrenAsked) {
    const n = Number(c.split("--")[1]);
    const question = rootAsked ? suggestions[n - 1] : (nodes.get(c)?.question ?? suggestions[n - 1]);
    if (!question) continue;
    await capture({ id: c, question, parent: q.id }, { question: q.question, answer: root });
  }
}

// The index: QUESTIONS order, each root followed by its follow-ups; only nodes with a saved file.
const index: Node[] = [];
for (const q of QUESTIONS) {
  if (!nodes.has(q.id) || !existsSync(path.join(outDir, `${q.id}.json`))) continue;
  index.push({ id: q.id, question: q.question });
  for (let n = 1; n <= FOLLOW_UPS; n++) {
    const c = nodes.get(childId(q.id, n));
    if (c && existsSync(path.join(outDir, `${c.id}.json`))) index.push({ id: c.id, question: c.question, parent: q.id });
  }
}
writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n");
console.log(`\nsaved ${savedCount} now, ${index.length} in the index · spent ${spentCents.toFixed(2)} US cents`);
process.exit(0);
