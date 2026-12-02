/**
 * One arm of a switch test, through askQuestion() directly — the same graph
 * /api/ask runs, without booting the api-server: no login, no schedulers, no
 * WhatsApp connection, no conversation thread. Writes run-bank-shaped
 * transcripts, so the judges and summarize-run.mjs read them unchanged.
 *
 * A harness flag is read when its module is imported, so ONE PROCESS IS ONE
 * ARM: the caller sets the flags in the environment (start from the [env]
 * block of fly.intelligence-prod.toml and change only the switch under test)
 * and names the arm with --arm. See run-direct.sh.
 *
 *   node --env-file=<MAIN>/.env --env-file-if-exists=<MAIN>/.env.local --import tsx \
 *     eval/ask-munim/run-direct.mts --repo <checkout> --bank <questions.jsonl> --out <dir> --arm <label> \
 *     [--ids a,b] [--repeat 1] [--workers 2] [--cap 60] [--raw 1] [--standard-for rca]
 *
 * Attachments: a bank line's `attachments: [repo-relative paths]` are served
 * from local-object-store.mjs (a worktree has no storage credentials), so the
 * download, the parser, the fence and the upload registration are all real.
 *
 * --cap is cents for this arm: no new question starts once the arm has spent it.
 *
 * --standard-for <categories> (comma-separated bank categories, e.g. "rca")
 * runs those questions with every Gemini call on the STANDARD tier
 * (request-tier.ts runWithRequestTier), the rest on GEMINI_SERVICE_TIER (Flex
 * for accuracy runs). Batch-4 (5-Oct-2026): r2 and r3 — long RCA chains — came
 * back 503 three times each with Flex busy on every chain model; the standard
 * tier costs about twice as much per token, so it is opt-in per category. The
 * transcript records the tier each question ran on.
 *
 * --raw 1 records, on each transcript, what the answer model WROTE beside what
 * shipped: `rawAnswers` holds one entry per answer-prompt call (the first
 * draft and any rewrite) with the model's own JSON fields and the rows the
 * GATHERED REAL DATA block showed it. Comparing rawAnswers[].answer with
 * turns[0].response.answer says whether the model or the code after it
 * changed the prose (checks/switch-on-assert.mjs `rankedList` reads both).
 */
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { EVAL_BUCKET, startLocalObjectStore } from "./local-object-store.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1]] : [])).filter((p) => p.length),
) as Record<string, string>;
for (const need of ["repo", "bank", "out", "arm"]) if (!args[need]) throw new Error(`--${need} is required`);
const REPEAT = Number(args.repeat ?? 1);
const CAP_CENTS = Number(args.cap ?? 60);
const WORKERS = Number(args.workers ?? 2);
const ONLY = args.ids ? new Set(args.ids.split(",")) : null;
const STANDARD_FOR = new Set((args["standard-for"] ?? "").split(",").map((c) => c.trim()).filter(Boolean));
/**
 * The user the uploads are owned by — a uuid because the spend ledger's
 * user_id column is one, and never a real account. One per arm, so a table
 * the ON arm registered (it lives 24h on the data service) is not there for
 * the OFF arm to find.
 */
const EVAL_USER = `00000000-0000-4000-8000-${Buffer.from(args.arm!).toString("hex").padEnd(12, "0").slice(0, 12)}`;

const MIME: Record<string, string> = {
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

const questions = readFileSync(args.bank!, "utf8")
  .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, any>)
  .filter((q) => !ONLY || ONLY.has(q.id));

// Storage stand-in first: the S3 client reads its endpoint on first use.
const files: Record<string, string> = {};
for (const q of questions) {
  for (const rel of (q.attachments ?? []) as string[]) files[`private/eval/${basename(rel)}`] = join(args.repo!, rel);
}
const store = Object.keys(files).length ? await startLocalObjectStore(files) : null;
if (store) {
  process.env.S3_ENDPOINT = store.endpoint;
  process.env.S3_ACCESS_KEY_ID = "eval-local";
  process.env.S3_SECRET_ACCESS_KEY = "eval-local";
  process.env.S3_REGION = "us-east-1";
  process.env.PRIVATE_OBJECT_DIR = `/${EVAL_BUCKET}/private`;
}

const { askQuestion, buildActiveContextBlock } = (await import(
  pathToFileURL(join(args.repo!, "artifacts/api-server/src/features/ask/ask-service.ts")).href
)) as { askQuestion: (question: string, opts: Record<string, unknown>) => Promise<unknown>; buildActiveContextBlock?: (a: unknown[]) => string | undefined };
// A bank line with "followUp" (4-Oct-2026) is a two-turn thread: the second
// question gets what /api/ask gives a follow-up — history, the active context
// block and the previous answer (routes/ask.ts) — built from the first turn's
// response with the checkout's own helpers.
const { previousAnswerFrom } = (await import(
  pathToFileURL(join(args.repo!, "artifacts/api-server/src/features/ask/router.ts")).href
)) as { previousAnswerFrom?: (a: unknown, q?: string) => unknown };

// --standard-for: the checkout's own request-tier switch, so the tier is the one that checkout's Gemini client reads.
const { runWithRequestTier } = STANDARD_FOR.size
  ? ((await import(pathToFileURL(join(args.repo!, "artifacts/api-server/src/features/ask/request-tier.ts")).href)) as { runWithRequestTier: <T>(tier: "standard", fn: () => T) => T })
  : { runWithRequestTier: undefined };
/** The tier a bank question runs on: standard for a --standard-for category, else the environment's. */
const tierOf = (q: Record<string, any>) => (STANDARD_FOR.has(String(q.category)) ? "standard" : (process.env.GEMINI_SERVICE_TIER ?? "(unset)"));
function onTier<T>(q: Record<string, any>, fn: () => T): T {
  return runWithRequestTier && STANDARD_FOR.has(String(q.category)) ? runWithRequestTier("standard", fn) : fn();
}

// --raw: wrap the shared client the way policy.ts does, outside it. The job a
// call belongs to rides in AsyncLocalStorage, because two workers may be
// answering the same question at once.
interface RawAnswer {
  answer: unknown; answerType: unknown; chartType: unknown; supportingData: unknown; tableData: unknown; chartData: unknown;
  gathered: { label: string; rows: unknown[] }[];
}
const rawJob = new AsyncLocalStorage<{ rawAnswers: RawAnswer[] }>();
/** The series results of a GATHERED REAL DATA block: each "[dN] label:" line and the JSON rows under it. */
function gatheredRowsOf(prompt: string): RawAnswer["gathered"] {
  const at = prompt.indexOf("GATHERED REAL DATA");
  if (at < 0) return [];
  const out: RawAnswer["gathered"] = [];
  for (const line of prompt.slice(at).split("\n").slice(1)) {
    const head = /^\[d\d+\] (.*?):?$/.exec(line);
    if (head) out.push({ label: head[1]!, rows: [] });
    else if (out.length && line.startsWith("  {")) {
      try { out[out.length - 1]!.rows.push(JSON.parse(line)); } catch { /* not a row */ }
    } else if (out.length && line.trim() && !line.startsWith("  ")) break;
  }
  return out.filter((g) => g.rows.length);
}
if (args.raw) {
  const { ai } = (await import(
    pathToFileURL(join(args.repo!, "lib/integrations-gemini-ai/src/index.ts")).href
  )) as { ai: { models: Record<string, any> } };
  const send = ai.models.generateContent.bind(ai.models);
  ai.models.generateContent = async (params: any) => {
    const response = await send(params);
    const prompt = String(params?.config?.systemInstruction ?? "");
    const job = rawJob.getStore();
    // the answer prompt, and only it, carries the numbered RESPONSE RULES
    if (job && prompt.includes("\nRESPONSE RULES\n")) {
      const gathered = gatheredRowsOf(prompt);
      try {
        const o = JSON.parse(response.text ?? "") as Record<string, unknown>;
        job.rawAnswers.push({ answer: o.answer, answerType: o.answerType, chartType: o.chartType, supportingData: o.supportingData, tableData: o.tableData, chartData: o.chartData, gathered });
      } catch {
        job.rawAnswers.push({ answer: response.text, answerType: "unparsed", chartType: null, supportingData: null, tableData: null, chartData: null, gathered });
      }
    }
    return response;
  };
}

const FLAGS = ["ASK_UPLOAD_TABLES", "ASK_PLAN_DEPENDENT_STEPS", "ASK_STANDING_CONTEXT_MARKER", "ASK_ROUTER",
  "ASK_DESIGN_REVIEW", "ASK_AGENT_ON_GAPS", "ASK_GATE_V2", "ASK_VALUE_DISCOVERY", "ASK_DERIVED_QUERIES", "ASK_AGENT_ON_UNAVAILABLE", "GEMINI_SERVICE_TIER",
  // the rulebook arms (rulebook-config.ts): A = patches on / rulebook off, B = answer / patches off, C = answer+planner / patches off
  "ASK_RULEBOOK", "ASK_RULEBOOK_LEGACY_PATCHES", "ASK_RULEBOOK_PROMPT", "ASK_ISSUE_CHECK"];
const flags = Object.fromEntries(FLAGS.map((f) => [f, process.env[f] ?? "(unset)"]));

const outDir = join(args.out!, "transcripts");
mkdirSync(outDir, { recursive: true });

const jobs = questions.flatMap((q) => Array.from({ length: REPEAT }, (_, rep) => ({ q, rep })));
let spent = 0;
let stopped = false;
const summary: Record<string, unknown>[] = [];

function attachmentsOf(q: Record<string, any>) {
  return ((q.attachments ?? []) as string[]).map((rel) => ({
    objectPath: `/${EVAL_BUCKET}/private/eval/${basename(rel)}`,
    name: basename(rel),
    mimeType: MIME[extname(rel).toLowerCase()] ?? "application/octet-stream",
    size: statSync(join(args.repo!, rel)).size,
  }));
}

async function runOne({ q, rep }: { q: Record<string, any>; rep: number }) {
  if (stopped) return;
  const t0 = Date.now();
  let response: Record<string, any>;
  let httpStatus = 200;
  const attachments = attachmentsOf(q);
  const events: string[] = [];
  const job = { rawAnswers: [] as RawAnswer[] };
  try {
    response = (await rawJob.run(job, () => onTier(q, () => askQuestion(q.question, {
      history: [],
      usageContext: { source: "eval", userId: EVAL_USER },
      // stage names only — a thought summary is long and is on the ledger already
      onEvent: (stage: string, detail?: string) => {
        if (stage !== "thinking") events.push(detail ? `${stage}: ${String(detail).slice(0, 160)}` : stage);
      },
      ...(attachments.length ? { attachments } : {}),
      ...(q.engine ? { engine: q.engine } : {}),
    })))) as unknown as Record<string, any>;
    if (response.failed) httpStatus = 503;
  } catch (err) {
    httpStatus = 500;
    response = { failed: true, failureReason: "threw", error: err instanceof Error ? err.message : String(err) };
  }
  let elapsedMs = Date.now() - t0;
  let cents = typeof response.usage?.estimatedCostCents === "number" ? response.usage.estimatedCostCents : 0;
  const turns: Record<string, unknown>[] = [{ question: q.question, response, elapsedMs, httpStatus, events }];
  if (q.followUp && httpStatus === 200) {
    const t1 = Date.now();
    const events2: string[] = [];
    let response2: Record<string, any>;
    let status2 = 200;
    try {
      const prev = previousAnswerFrom?.(response, q.question);
      const activeContext = buildActiveContextBlock?.([response]);
      response2 = (await rawJob.run(job, () => onTier(q, () => askQuestion(q.followUp, {
        history: [{ role: "user", text: q.question }, { role: "munim", text: String(response.answer ?? "") }],
        usageContext: { source: "eval", userId: EVAL_USER },
        onEvent: (stage: string, detail?: string) => { if (stage !== "thinking") events2.push(detail ? `${stage}: ${String(detail).slice(0, 160)}` : stage); },
        ...(activeContext ? { activeContext } : {}),
        ...(prev ? { previousAnswer: prev } : {}),
      })))) as unknown as Record<string, any>;
      if (response2.failed) status2 = 503;
    } catch (err) {
      status2 = 500;
      response2 = { failed: true, failureReason: "threw", error: err instanceof Error ? err.message : String(err) };
    }
    const ms2 = Date.now() - t1;
    turns.push({ question: q.followUp, response: response2, elapsedMs: ms2, httpStatus: status2, events: events2 });
    elapsedMs += ms2;
    cents += typeof response2.usage?.estimatedCostCents === "number" ? response2.usage.estimatedCostCents : 0;
    if (status2 >= 400) httpStatus = status2;
  }
  spent += cents;
  if (spent > CAP_CENTS) stopped = true;
  const id = REPEAT > 1 ? `${q.id}-r${rep + 1}` : q.id;
  // ASK_RULEBOOK: each turn's rulebook flags and the action taken (response.review.rulebook holds the full record)
  const rulebookOf = (r: Record<string, any>) => {
    const rb = r?.review?.rulebook;
    if (!rb) return null;
    const one = (x: Record<string, any>) => ({
      phase: x.phase, outcome: x.outcome, skipped: x.skipped ?? null, decision: x.decision ?? null, action: x.action ?? null,
      flags: (x.flags ?? []).map((f: Record<string, any>) => ({ rule: f.rule, p: f.p, route: f.route, sentence: f.sentence, ...(f.source ? { by: f.source } : {}) })),
      dropped: x.dropped ?? [], revision: x.revision ?? null, replan: x.replan ?? null, jevRequests: x.jevRequests, cents: x.cents,
    });
    return { ...one(rb), ...(rb.first ? { first: one(rb.first) } : {}) };
  };
  const rulebook = turns.map((t) => rulebookOf((t as Record<string, any>).response)).filter(Boolean);
  const transcript = {
    id, sourceId: q.id, rep: rep + 1, arm: args.arm, category: q.category, question: q.question, ctx: null,
    notes: q.notes, expect: q.expect ?? null, attachments: q.attachments ?? [], evalUser: EVAL_USER,
    turns,
    ...(rulebook.length ? { rulebook } : {}),
    ...(args.raw ? { rawAnswers: job.rawAnswers } : {}),
    chainEndedEarly: httpStatus >= 400 ? `HTTP ${httpStatus} (${response.failureReason ?? ""})` : null,
    model: process.env.GEMINI_MODEL, tier: tierOf(q), engine: "graph", env: process.env.MUNIM_ENV, flags, generatedAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, `${id}.json`), JSON.stringify(transcript, null, 2));
  const row = {
    id, httpStatus, seconds: Math.round(elapsedMs / 1000), cents: Math.round(cents * 100) / 100,
    calls: Array.isArray(response.lastMetricCalls) ? response.lastMetricCalls.length : null,
    passes: response.review?.passes ?? null, failureReason: response.failureReason ?? null,
    ...(rulebook.length ? { rulebook: rulebook.map((x: any) => `${x.first ? `${x.first.outcome}→` : ""}${x.outcome}${x.flags.length ? ` [${x.flags.map((f: any) => f.rule).join(",")}]` : ""}`).join(" | ") } : {}),
  };
  summary.push(row);
  console.log(JSON.stringify(row));
}

const queue = [...jobs];
await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, async () => {
  while (queue.length && !stopped) await runOne(queue.shift()!);
}));

writeFileSync(join(args.out!, "generation.json"), JSON.stringify({
  arm: args.arm, env: process.env.MUNIM_ENV, flags, model: process.env.GEMINI_MODEL, repeat: REPEAT, standardFor: [...STANDARD_FOR],
  answers: summary.length, spentCents: Math.round(spent * 100) / 100, stoppedOnCap: stopped,
  storageRequests: store?.requests ?? [], rows: summary,
}, null, 2));
console.log(`ARM ${args.arm}: ${summary.length} answers, ${spent.toFixed(2)} cents${stopped ? " — STOPPED on the cap" : ""}`);
// The spend ledger's writes are fire-and-forget; give them time to land, then leave (the pg pool keeps the loop alive).
await new Promise((r) => setTimeout(r, 8000));
await store?.close();
process.exit(0);
