#!/usr/bin/env node
/**
 * Ask Munim eval — LATENCY battery runner.
 *
 * Measures TIME, not answer quality. No LLM judge. Reuses run-bank.mjs's
 * login/thread/ask plumbing but drives each question `--repeat` times, each
 * repeat in a FRESH thread (never reusing a thread across repeats, so no
 * repeat benefits from conversation-history shortcuts), keeps the median
 * client-side elapsedMs per question, and APPENDS one row per question per
 * run to eval/ask-munim/latency-ledger.csv — a durable, appendable record
 * so today's pandas baseline and a later DuckDB run sit side by side.
 *
 * Usage:
 *   MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-latency.mjs \
 *     --out eval/ask-munim/runs/<date>-latency-<label> \
 *     --run-id "<date>-laptop-pandas-baseline" \
 *     [--api http://localhost:8089] [--repeat 3] [--warmup 1] \
 *     [--bank eval/ask-munim/questions/latency-10.jsonl] [--ids id1,id2]
 *     [--data-service-commit <sha>] [--api-commit <sha>]
 *
 * Output:
 *   <out>/transcripts/<id>-r<rep>.json   — one raw transcript per repeat
 *   <out>/summary.json                   — per-question median/min/max + run metadata
 *   eval/ask-munim/latency-ledger.csv     — one row appended per question (this run)
 *
 * LOCAL servers only (refuses a non-localhost --api).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from "node:fs";
import { longFetch as fetch, describeError } from "./long-fetch.mjs"; // built-in fetch gives up at 300 s whatever the signal says
import { join } from "node:path";
import { newThread as freshThread } from "./fresh-thread.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean),
);
const API = args.api ?? process.env.API_BASE ?? "http://localhost:8089";
const OUT = args.out;
const REPEAT = Number(args.repeat ?? 3);
const WARMUP = Number(args.warmup ?? 1);
const BANK = args.bank ?? "eval/ask-munim/questions/latency-10.jsonl";
const ONLY = args.ids ? new Set(args.ids.split(",")) : null;
const EMAIL = process.env.MUNIM_EVAL_EMAIL;
const PASSWORD = process.env.MUNIM_EVAL_PASSWORD;
// --engine agent sends `x-ask-engine: agent` on every ask (the bounded tool
// loop, agent-engine.ts); anything else runs the graph. Recorded in the run
// summary and the ledger row so the two engines separate in every query.
const ENGINE = args.engine ?? process.env.ASK_ENGINE ?? "graph";
const ENGINE_HEADERS = ENGINE === "agent" ? { "x-ask-engine": "agent" } : {};
const RUN_ID = args["run-id"] ?? `${new Date().toISOString().slice(0, 10)}-latency`;
const DATA_SERVICE_COMMIT = args["data-service-commit"] ?? process.env.DATA_SERVICE_COMMIT ?? "unknown";
const API_COMMIT = args["api-commit"] ?? process.env.API_COMMIT ?? "unknown";
const LEDGER = args.ledger ?? "eval/ask-munim/latency-ledger.csv";

if (!OUT) { console.error("--out <run folder> is required"); process.exit(1); }
if (!API.includes("localhost") && !API.includes("127.0.0.1")) { console.error(`Refusing: API must be localhost, got ${API}`); process.exit(1); }
if (!EMAIL || !PASSWORD) { console.error("MUNIM_EVAL_EMAIL / MUNIM_EVAL_PASSWORD required"); process.exit(1); }

const questions = readFileSync(BANK, "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((q) => !ONLY || ONLY.has(q.id));

mkdirSync(join(OUT, "transcripts"), { recursive: true });

let cookie = "";
async function login() {
  const r = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!r.ok) throw new Error(`login ${r.status}`);
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
}
// Fresh server-side thread per repeat — see fresh-thread.mjs (the threeway
// run's three latency streams all landed lat-wf-recent r0 on one thread).
const newThread = (ctx) => freshThread({ api: API, cookie, ctx: ctx ?? null });
async function ask(body) {
  const t0 = Date.now();
  const r = await fetch(`${API}/api/ask`, { method: "POST", headers: { "content-type": "application/json", cookie, ...ENGINE_HEADERS }, body: JSON.stringify(body), signal: AbortSignal.timeout((process.env.GEMINI_SERVICE_TIER || "flex") === "flex" ? 1_800_000 : 180_000) }); // Flex: minutes per Gemini call
  const elapsedMs = Date.now() - t0;
  const json = await r.json().catch(() => ({ error: `non-JSON ${r.status}` }));
  return { status: r.status, elapsedMs, json };
}

// One repeat of one question: fresh thread, single seed turn (no follow-up
// chaining — this bank is single-turn by design, see latency-10.jsonl's
// followUpDepth:0). Returns { elapsedMs, httpStatus, chainEndedEarly }.
async function runOnce(q, rep, { label }) {
  let threadId = null;
  let chainEndedEarly = null;
  let turn = null;
  try {
    threadId = await newThread(q.ctx ?? null);
    const { status, elapsedMs, json } = await ask({ question: q.question, context: q.ctx ?? null, threadId });
    turn = { elapsedMs, httpStatus: status };
    if (status >= 400 || json.failed) chainEndedEarly = `HTTP ${status}${json.reason ? ` (${json.reason})` : ""}`;
    const transcript = { id: q.id, rep, label, question: q.question, ctx: q.ctx ?? null, threadId, response: json, elapsedMs, httpStatus: status, chainEndedEarly, generatedAt: new Date().toISOString() };
    writeFileSync(join(OUT, "transcripts", `${q.id}-${label}-r${rep}.json`), JSON.stringify(transcript, null, 2));
  } catch (err) {
    chainEndedEarly = `error: ${describeError(err)}`;
    turn = { elapsedMs: null, httpStatus: null };
  }
  return { ...turn, chainEndedEarly };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

await login();

// Throwaway warm-up pass — not recorded in the ledger or summary, just run
// so the service's first-touch cache/JIT cost isn't counted as "latency".
if (WARMUP > 0) {
  console.log(`--- warm-up pass (${WARMUP}x, discarded) ---`);
  for (let w = 0; w < WARMUP; w++) {
    for (const q of questions) {
      const r = await runOnce(q, `warmup${w}`, { label: "warmup" });
      console.log(`warmup  ${q.id.padEnd(16)} ${r.elapsedMs != null ? (r.elapsedMs / 1000).toFixed(1) + "s" : "ERR"}${r.chainEndedEarly ? `  [${r.chainEndedEarly}]` : ""}`);
    }
  }
}

console.log(`--- measured pass (${REPEAT}x) ---`);
const perQuestion = [];
for (const q of questions) {
  const reps = [];
  for (let rep = 0; rep < REPEAT; rep++) {
    const r = await runOnce(q, rep, { label: "measured" });
    reps.push(r);
    console.log(`rep${rep}    ${q.id.padEnd(16)} ${r.elapsedMs != null ? (r.elapsedMs / 1000).toFixed(1) + "s" : "ERR"}${r.chainEndedEarly ? `  [${r.chainEndedEarly}]` : ""}`);
  }
  const ok = reps.filter((r) => r.elapsedMs != null && !r.chainEndedEarly);
  const ms = ok.map((r) => r.elapsedMs);
  const anyEarly = reps.find((r) => r.chainEndedEarly)?.chainEndedEarly ?? null;
  const lastStatus = reps[reps.length - 1]?.httpStatus ?? null;
  perQuestion.push({
    questionId: q.id,
    cachePath: q.notes ?? "",
    medianMs: median(ms),
    minMs: ms.length ? Math.min(...ms) : null,
    maxMs: ms.length ? Math.max(...ms) : null,
    httpStatus: lastStatus,
    chainEndedEarly: anyEarly,
    reps: ms,
  });
}

const summary = {
  runId: RUN_ID,
  dateUtc: new Date().toISOString(),
  api: API,
  engine: ENGINE,
  dataServiceCommit: DATA_SERVICE_COMMIT,
  apiCommit: API_COMMIT,
  repeat: REPEAT,
  warmup: WARMUP,
  bank: BANK,
  questions: perQuestion,
};
writeFileSync(join(OUT, "summary.json"), JSON.stringify(summary, null, 2));

// Append to the CSV ledger — create with header if it doesn't exist yet.
const header = "runId,dateUtc,dataServiceCommit,apiCommit,engine,questionId,cachePath,medianMs,minMs,maxMs,httpStatus,chainEndedEarly\n";
if (!existsSync(LEDGER)) writeFileSync(LEDGER, header);
const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const rows = perQuestion
  .map((p) =>
    [RUN_ID, summary.dateUtc, DATA_SERVICE_COMMIT, API_COMMIT, ENGINE, p.questionId, p.cachePath, p.medianMs, p.minMs, p.maxMs, p.httpStatus, p.chainEndedEarly ?? ""]
      .map(csvEscape)
      .join(","),
  )
  .join("\n");
appendFileSync(LEDGER, rows + "\n");

console.log(JSON.stringify({ runId: RUN_ID, engine: ENGINE, questions: perQuestion.map((p) => ({ id: p.questionId, medianMs: p.medianMs, minMs: p.minMs, maxMs: p.maxMs })) }, null, 1));
console.log(`Ledger updated: ${LEDGER}`);
