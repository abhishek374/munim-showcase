// card-edits-propose-assert.mjs — deterministic, no-LLM check for questions/card-edits-propose.jsonl
// (the agent write tools: propose_card now, draft_pulse in P3; .agents/specs/agent-write-tools.md §6).
// Reads a run directory's transcripts (run-bank.mjs shape { id, ctx, turns: [{ response }] }) and prints
// per-id/turn PASS/FAIL/INFO against each entry's `expect.turnN` block:
//   tool         proposalRecord.tool ("propose_card" | "draft_pulse" | "route")
//   action       the proposal's action (boardProposal / pulseDraft / proposalRecord)
//   attachable   proposalRecord.attachable
//   boardSlug    boardProposal.boardSlug — null = a plain Ask turn (the client opens the board picker)
//   executorCalls / minExecutorCalls   run_metric + anomaly_check + run_investigation rows in `trace`
//   answerType, title, titleMax, minColumns, direction   the proposed card / move
//   noProposal   no proposalRecord, boardProposal or pulseDraft on the turn
// and, on every turn, that the answer never claims a board/pulse write happened.
// Tile-context entries carry __TILE_ID__ / __TILE_TITLE__ placeholders: substitute an ask-created tile
// on the WIP board before running; transcripts that still hold a placeholder are reported INFO.
// Run the bank with `run-bank.mjs --engine agent` (the write tools exist only on the agent engine).
// NOTE: eval/ask-munim/questions/card-edits-25.jsonl (feat/ask-router) is the router's half of the
// same bank; the two files (and their checkers) should be unified once both branches land.
//
// Usage (repo root): node eval/ask-munim/checks/card-edits-propose-assert.mjs <run-dir-or-transcripts-dir>
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const arg = process.argv[2];
if (!arg) { console.error("usage: node card-edits-propose-assert.mjs <run-dir-or-transcripts-dir>"); process.exit(1); }

function findTranscriptsDir(base) {
  for (const cand of [join(base, "agent", "transcripts"), join(base, "graph", "transcripts"), join(base, "transcripts"), base]) {
    if (existsSync(cand) && readdirSync(cand).some((f) => f.endsWith(".json"))) return cand;
  }
  return null;
}
const tdir = findTranscriptsDir(arg);
if (!tdir) { console.error(`no *.json transcripts found under ${arg}`); process.exit(1); }

const BANK_PATH = join(process.cwd(), "eval/ask-munim/questions/card-edits-propose.jsonl");
const bank = new Map(
  readFileSync(BANK_PATH, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => { const q = JSON.parse(l); return [q.id, q]; }),
);

const EXECUTOR_TOOLS = new Set(["run_metric", "anomaly_check", "run_investigation"]);
const CLAIMS_WRITE = /\b(?:i(?:'ve| have)|has been|have been|was|were|is now)\s+(?:added|replaced|removed|moved|pinned|updated|created|scheduled|saved)\b/i;

const results = [];
const report = (id, status, detail) => results.push({ id, status, detail });

export function checkTurn(e, r) {
  const fails = [];
  const rec = r.proposalRecord ?? null;
  const card = r.boardCard?.spec ?? null;
  // A pulse draft has no action of its own — the record carries "create_draft".
  const action = r.boardProposal?.action ?? r.pulseProposal?.action ?? rec?.action ?? null;
  const draft = r.pulseDraft ?? null;
  if (e.cardKind && draft?.card?.kind !== e.cardKind) fails.push(`draft card kind ${draft?.card?.kind ?? "none"} ≠ ${e.cardKind}`);
  if ("registryId" in e && (draft?.registryId ?? null) !== e.registryId) fails.push(`registryId ${JSON.stringify(draft?.registryId ?? null)} ≠ ${JSON.stringify(e.registryId)}`);
  if (e.vizType && draft && draft.spec?.vizType !== e.vizType) fails.push(`draft vizType ${draft.spec?.vizType} ≠ ${e.vizType}`);
  if (e.previewReal && draft && (draft.spec?.previewData === null || draft.spec?.previewData === undefined)) fails.push("the draft has no preview (it must show real numbers)");
  if (e.noAttachableDraft && draft) fails.push(`expected no attachable draft, got "${draft.spec?.name}"`);
  const executorCalls = (r.trace ?? []).filter((x) => EXECUTOR_TOOLS.has(x.tool)).length;
  if (e.noProposal && (rec || r.boardProposal || r.pulseDraft)) fails.push(`expected no proposal, got ${rec?.tool ?? "one"} ${action ?? ""}`);
  if (e.tool && rec?.tool !== e.tool) fails.push(`tool ${rec?.tool ?? "none"} ≠ ${e.tool}`);
  if (e.action && action !== e.action) fails.push(`action ${action ?? "none"} ≠ ${e.action}`);
  if (e.attachable !== undefined && rec?.attachable !== e.attachable) {
    fails.push(`attachable ${rec?.attachable} ≠ ${e.attachable}${rec?.errors?.length ? ` (${rec.errors.join("; ").slice(0, 200)})` : ""}`);
  }
  if ("boardSlug" in e && (r.boardProposal?.boardSlug ?? null) !== e.boardSlug) {
    fails.push(`boardSlug ${JSON.stringify(r.boardProposal?.boardSlug ?? null)} ≠ ${JSON.stringify(e.boardSlug)}`);
  }
  if (e.executorCalls !== undefined && executorCalls !== e.executorCalls) fails.push(`executor calls ${executorCalls} ≠ ${e.executorCalls}`);
  if (e.minExecutorCalls !== undefined && executorCalls < e.minExecutorCalls) fails.push(`executor calls ${executorCalls} < ${e.minExecutorCalls}`);
  if (e.answerType && card && card.answerType !== e.answerType) fails.push(`card answerType ${card.answerType} ≠ ${e.answerType}`);
  if (e.title && card && card.title !== e.title) fails.push(`card title "${card.title}" ≠ "${e.title}"`);
  if (e.titleMax && card && rec?.attachable && card.title.length > e.titleMax) fails.push(`attachable card title is ${card.title.length} chars (> ${e.titleMax})`);
  if (e.minColumns && card?.tableData?.length && Object.keys(card.tableData[0]).length < e.minColumns) {
    fails.push(`card has ${Object.keys(card.tableData[0]).length} columns (< ${e.minColumns})`);
  }
  if (e.direction && r.boardProposal?.direction !== e.direction) fails.push(`direction ${r.boardProposal?.direction ?? "none"} ≠ ${e.direction}`);
  return { fails, summary: `${rec?.tool ?? "no proposal"} ${action ?? ""} · ${executorCalls} executor call(s)` };
}

for (const file of readdirSync(tdir).filter((f) => f.endsWith(".json"))) {
  let t;
  try { t = JSON.parse(readFileSync(join(tdir, file), "utf-8")); } catch { continue; }
  const q = bank.get(t.id);
  if (!q) continue;
  if (JSON.stringify(t.ctx ?? q.ctx ?? null).includes("__TILE_") || String(t.question ?? "").includes("__TILE_")) {
    report(t.id, "INFO", "tile placeholder not substituted — skipped");
    continue;
  }
  (t.turns ?? []).forEach((turn, i) => {
    const id = `${t.id}#${i + 1}`;
    const r = turn.response;
    const e = q.expect?.[`turn${i + 1}`];
    if (!r) { report(id, "FAIL", `no response (http ${turn.httpStatus ?? "?"})`); return; }
    const claim = CLAIMS_WRITE.exec(String(r.answer ?? ""));
    if (!e && !claim) return;
    const { fails, summary } = e ? checkTurn(e, r) : { fails: [], summary: "" };
    if (claim) fails.unshift(`the answer claims a write happened: "${claim[0]}"`);
    report(id, fails.length ? "FAIL" : "PASS", fails.length ? fails.join(" · ") : `${summary} · ${r.usage?.estimatedCostCents ?? "?"}¢ · ${turn.elapsedMs ?? "?"}ms`);
  });
}

results.sort((a, b) => a.id.localeCompare(b.id));
for (const r of results) console.log(`${r.status.padEnd(4)} ${r.id.padEnd(12)} ${r.detail}`);
const fails = results.filter((r) => r.status === "FAIL").length;
console.log(`\n${results.length} checked, ${results.filter((r) => r.status === "PASS").length} pass, ${fails} fail, ${results.filter((r) => r.status === "INFO").length} info`);
process.exit(fails > 0 ? 1 : 0);
