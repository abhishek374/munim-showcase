#!/usr/bin/env node
/**
 * Ask Munim eval — zero-token GENERATOR (replaces the LLM "generator" agent).
 *
 * Drives the REAL local /api/ask for every question in the bank: login, open an
 * explicit conversation thread per question (so N questions can run in
 * PARALLEL on one account without the active-thread race), ask the seed, then
 * chain `followUpDepth` follow-ups using the product's own followUps[0] — exactly
 * what the generator SKILL.md specifies, but as a script: deterministic, free,
 * and it records client latency per turn. Judging stays with an LLM (see
 * judge.workflow.js / the munim-ask-eval skill) because "was this answer
 * useful and honest" is not mechanically checkable.
 *
 * Usage:
 *   MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-bank.mjs \
 *     --out eval/ask-munim/runs/<runId> [--api http://localhost:8080] \
 *     [--workers 5] [--ids num-01,num-02] [--bank eval/ask-munim/questions/bank.jsonl] \
 *     [--engine graph|agent]
 *
 * A bank line may carry `"attachments": ["eval/ask-munim/fixtures/<file>"]`
 * (repo-relative); the files are uploaded the way the composer does and ride
 * on the seed turn's ask body (attach-files.mjs). A presign/PUT failure skips
 * the question and lands on the transcript as `attachmentError`.
 *
 * Output: <out>/<engine>/transcripts/<id>.json in the same shape the LLM generator
 * produced (id, category, question, ctx, threadId, turns[{question, response, elapsedMs}],
 * chainEndedEarly, model, engine) + <out>/<engine>/generation.json (timing summary).
 * Each turn's `response` is the /api/ask JSON whole, including `standingContext`
 * (the data snapshot and store list the answer prompt had).
 * --engine defaults to "graph" (the workflow, and the folder name every existing
 * runs/ folder uses); "agent" sends `x-ask-engine: agent` on EVERY turn's /api/ask
 * call (the bounded tool loop, agent-engine.ts) and writes under <out>/agent/ —
 * the same switch run-latency.mjs has. LOCAL servers only.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { longFetch as fetch, describeError } from "./long-fetch.mjs"; // built-in fetch gives up at 300 s whatever the signal says
import { join } from "node:path";
import { newThread as freshThread } from "./fresh-thread.mjs";
import { readAttachmentFile, uploadAttachments } from "./attach-files.mjs";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean));
const API = args.api ?? process.env.API_BASE ?? "http://localhost:8080";
// --engine agent sends `x-ask-engine: agent` on every ask (the bounded tool
// loop, agent-engine.ts); "graph" (the default) runs the workflow. The engine
// names the output subfolder and rides on every transcript and the summary.
const ENGINE = args.engine ?? "graph";
if (ENGINE !== "graph" && ENGINE !== "agent") { console.error(`--engine must be graph or agent, got ${ENGINE}`); process.exit(1); }
const ENGINE_HEADERS = ENGINE === "agent" ? { "x-ask-engine": "agent" } : {};
const OUT = args.out;
const WORKERS = Number(args.workers ?? 5);
const BANK = args.bank ?? "eval/ask-munim/questions/bank.jsonl";
const ONLY = args.ids ? new Set(args.ids.split(",")) : null;
const EMAIL = process.env.MUNIM_EVAL_EMAIL;
const PASSWORD = process.env.MUNIM_EVAL_PASSWORD;
// gemini-2.5-flash 404s for our key ("no longer available to new users"); the app's own default.
const MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";

if (!OUT) { console.error("--out <run folder> is required"); process.exit(1); }
if (!API.includes("localhost") && !API.includes("127.0.0.1")) { console.error(`Refusing: API must be localhost, got ${API}`); process.exit(1); }
if (!EMAIL || !PASSWORD) { console.error("MUNIM_EVAL_EMAIL / MUNIM_EVAL_PASSWORD required"); process.exit(1); }

const questions = readFileSync(BANK, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((q) => !ONLY || ONLY.has(q.id));
const engineDir = join(OUT, ENGINE);
mkdirSync(join(engineDir, "transcripts"), { recursive: true });

let cookie = "";
async function login() {
  const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!r.ok) throw new Error(`login ${r.status}`);
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
}
// Every question gets its own thread — fresh-thread.mjs says why a server-side
// `fresh` thread is needed (concurrent runs on one account shared threads,
// 15-Sep on-strict, threeway and postfix runs).
const newThread = (ctx) => freshThread({ api: API, cookie, ctx: ctx ?? null });
async function ask(body) {
  const t0 = Date.now();
  const headers = { "content-type": "application/json", cookie, ...ENGINE_HEADERS };
  const r = await fetch(`${API}/api/ask`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(Number(args.timeout ?? ((process.env.GEMINI_SERVICE_TIER || "flex") === "flex" ? 1800 : 180)) * 1000) }); // Flex: minutes per Gemini call
  const elapsedMs = Date.now() - t0;
  const json = await r.json().catch(() => ({ error: `non-JSON ${r.status}` }));
  return { status: r.status, elapsedMs, json };
}

async function runQuestion(q) {
  // --depth N caps the chain for a cheaper repeat (a budgeted re-run of seeds only).
  const depth = Math.min(q.followUpDepth ?? (q.expectFollowUp === false ? 0 : 1), args.depth !== undefined ? Number(args.depth) : Infinity);
  const turns = [];
  let chainEndedEarly = null;
  let threadId = null;
  // T8b: `attachments: [repo-relative paths]` on a bank line ride on the SEED
  // turn only (attach-files.mjs: presign → PUT → the ask body's metadata). If
  // any step fails the question is SKIPPED with the error on the transcript —
  // an injection seed asked without its file would pass for the wrong reason.
  let attachments = [];
  let attachmentError = null;
  try {
    const paths = Array.isArray(q.attachments) ? q.attachments : [];
    if (paths.length) attachments = await uploadAttachments({ api: API, cookie, files: paths.map((p) => readAttachmentFile(p)) });
  } catch (err) {
    attachmentError = describeError(err);
    chainEndedEarly = `attachments: ${attachmentError}`;
  }
  try {
    if (attachmentError) throw null;
    threadId = await newThread(q.ctx ?? null);
    let question = q.question;
    for (let i = 0; i <= depth; i++) {
      const body = i === 0 ? { question, context: q.ctx ?? null, threadId, ...(attachments.length ? { attachments } : {}) } : { question, threadId };
      const { status, elapsedMs, json } = await ask(body);
      turns.push({ question, response: json, elapsedMs, httpStatus: status });
      if (status >= 400 || json.failed) { chainEndedEarly = `turn ${i + 1}: HTTP ${status}${json.reason ? ` (${json.reason})` : ""}`; break; }
      if (i < depth) {
        // A bank entry may script its own follow-up text (`followUpQuestions`,
        // one per depth) — the always-RCA probes need "dig in anyway" as the
        // literal second turn, which the product's own followUps[0] would
        // never produce. Absent → the product's suggestion, as always.
        const scripted = Array.isArray(q.followUpQuestions) ? q.followUpQuestions[i] : null;
        const next = scripted ?? (Array.isArray(json.followUps) ? json.followUps[0] : null);
        if (!next) { chainEndedEarly = `turn ${i + 1}: followUps empty`; break; }
        question = next;
      }
    }
  } catch (err) {
    if (err !== null) chainEndedEarly = `error: ${describeError(err)}`;
  }
  const transcript = {
    id: q.id, category: q.category, question: q.question, ctx: q.ctx ?? null, threadId, turns, chainEndedEarly, model: MODEL, engine: ENGINE, generatedAt: new Date().toISOString(),
    ...(Array.isArray(q.attachments) && q.attachments.length ? { attachments: attachments.map((a) => ({ name: a.name, mimeType: a.mimeType, size: a.size, objectPath: a.objectPath })), attachmentPaths: q.attachments } : {}),
    ...(attachmentError ? { attachmentError } : {}),
  };
  writeFileSync(join(engineDir, "transcripts", `${q.id}.json`), JSON.stringify(transcript, null, 2));
  const ms = turns.map((t) => t.elapsedMs);
  console.log(`${ENGINE.padEnd(7)} ${q.id.padEnd(9)} turns=${turns.length}/${depth + 1} ${ms.map((x) => (x / 1000).toFixed(1) + "s").join(" ")}${chainEndedEarly ? `  [${chainEndedEarly}]` : ""}`);
  return transcript;
}

await login();
const queue = [...questions];
const results = [];
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
  while (queue.length) results.push(await runQuestion(queue.shift()));
}));
const allMs = results.flatMap((r) => r.turns.map((t) => t.elapsedMs));
// Each answered turn's response carries `standingContext` — the data snapshot
// and store list the answer prompt had. The transcript keeps the response
// whole, so it is there for the judge (judge.workflow.js slim() keeps it). A
// server built before that field answers without it, and a judge then reads a
// true snapshot fact as invented (27-Sep, ctrl-01): say so up front.
const answered = results.flatMap((r) => r.turns).filter((t) => t.httpStatus < 400 && !t.response?.failed);
const withContext = answered.filter((t) => typeof t.response?.standingContext?.dataSnapshot === "string");
if (withContext.length < answered.length) {
  console.warn(`WARNING: ${answered.length - withContext.length} of ${answered.length} answered turns carry no standingContext — this server predates it; the judge cannot see what the answer took from the data snapshot.`);
}
const gen = {
  api: API, engine: ENGINE, model: MODEL, workers: WORKERS, questions: results.length,
  turns: allMs.length, failedTurns: results.flatMap((r) => r.turns).filter((t) => t.httpStatus >= 400).length,
  wallClockMs: Date.now() - t0,
  clientMsMean: allMs.length ? Math.round(allMs.reduce((a, b) => a + b, 0) / allMs.length) : null,
  clientMsMedian: allMs.length ? [...allMs].sort((a, b) => a - b)[Math.floor(allMs.length / 2)] : null,
  avgCents: (() => { const c = results.flatMap((r) => r.turns.map((t) => t.response?.usage?.estimatedCostCents)).filter((x) => typeof x === "number"); return c.length ? Math.round((c.reduce((a, b) => a + b, 0) / c.length) * 1000) / 1000 : null; })(),
  standingContext: { answeredTurns: answered.length, turnsWithContext: withContext.length },
  endedEarly: results.filter((r) => r.chainEndedEarly).map((r) => ({ id: r.id, why: r.chainEndedEarly })),
};
writeFileSync(join(engineDir, "generation.json"), JSON.stringify(gen, null, 2));
console.log(JSON.stringify(gen, null, 1));
