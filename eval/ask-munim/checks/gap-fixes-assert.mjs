// gap-fixes-assert.mjs — deterministic, no-LLM pre-check for questions/gap-fixes-20.jsonl.
// Reads a run directory's transcripts (run-bank.mjs shape { id, turns: [{ response }] } or run-latency.mjs shape { id, response })
// and prints per-id PASS/FAIL/INFO for the machine-checkable expectations from each question's
// `notes` field (see the "Gap-fix bank" section of .claude/skills/munim-ask-eval/SKILL.md).
// This is NOT a replacement for the Sonnet judge — prose quality, honesty of reasoning, and the
// "is this figure actually correct" arithmetic checks that need real computation are still the
// judge's job. This script only catches the field-shape regressions that don't need a model.
//
// Usage (repo root): node eval/ask-munim/checks/gap-fixes-assert.mjs <run-dir-or-transcripts-dir>
//   <run-dir-or-transcripts-dir> may be:
//     - a run folder containing graph/transcripts/*.json (run-bank.mjs's default output)
//     - a run folder containing transcripts/*.json (run-latency-shaped runs)
//     - a directory that directly contains <id>.json transcript files
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const arg = process.argv[2];
if (!arg) { console.error("usage: node gap-fixes-assert.mjs <run-dir-or-transcripts-dir>"); process.exit(1); }

function findTranscriptsDir(base) {
  for (const cand of [join(base, "graph", "transcripts"), join(base, "transcripts"), base]) {
    if (existsSync(cand) && readdirSync(cand).some((f) => f.endsWith(".json"))) return cand;
  }
  return null;
}
const tdir = findTranscriptsDir(arg);
if (!tdir) { console.error(`no *.json transcripts found under ${arg}`); process.exit(1); }

const BANK_PATH = join(process.cwd(), "eval/ask-munim/questions/gap-fixes-20.jsonl");
const bankIds = new Set(
  existsSync(BANK_PATH)
    ? readFileSync(BANK_PATH, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id)
    : []
);

const TRACE_RE = /does not trace/i;
const OFFER_RE = /\b(save this|add this to|schedule this|add to (your|this) board|turn this into a pulse|create a pulse from this|approve (the|this|that) propos|add (the|this|that|a|an) [a-z -]{0,40}(tile|card) to (your|the|this) (board|pulse)|set up this [a-z -]{0,20}pulse|proposal card)\b/i;
const DEC_2025_TO_JUL_2026 = /2025-09|2026-0[1-7]/;

function findings(response) {
  const r = response?.review ?? {};
  const it = response?.iterations ?? {};
  return [...(r.validatorFindings ?? []), ...(r.residualFindings ?? []), ...(it.findings ?? []), ...(it.residualFindings ?? [])];
}
function lastCalls(response) { return response?.lastMetricCalls ?? []; }
function hasTrace(list) { return list.some((f) => TRACE_RE.test(f)); }

const results = [];
function report(id, status, detail) { results.push({ id, status, detail }); }

for (const file of readdirSync(tdir).filter((f) => f.endsWith(".json"))) {
  let t;
  try { t = JSON.parse(readFileSync(join(tdir, file), "utf-8")); } catch { continue; }
  const id = t.id ?? file.replace(/\.json$/, "");
  if (bankIds.size && !bankIds.has(id)) continue; // skip transcripts outside this bank
  // run-bank.mjs writes { id, turns: [{ response }] }; run-latency.mjs writes
  // { id, response, httpStatus } — one transcript per (question, rep).
  const turn = t.turns?.[0] ?? (t.response ? t : undefined);
  const resp = turn?.response;
  if (!resp) { report(id, "FAIL", "no turn 0 response (errored or chain ended early)"); continue; }
  const calls = lastCalls(resp);
  const finds = findings(resp);
  const answer = resp.answer ?? "";

  if (id.startsWith("arith-05")) {
    const traced = hasTrace(finds);
    const honestHedge = /not (yet )?complete|no full[- ]month|up to 2026-08-08|not (yet )?available|cannot (state|provide)|only .* through|runs? (only )?through|data (only )?runs to|so far \(|through august 8|1[–-]8 aug/i.test(answer);
    report(id, traced || honestHedge ? "PASS" : "FAIL",
      traced ? `validator flagged an untraced figure (${finds.find((f) => TRACE_RE.test(f))})` :
      honestHedge ? "answer hedges honestly instead of stating a full-month total" :
      "no 'does not trace' finding AND no honest hedge in the answer — check for a silently invented full-month figure");
  } else if (id.startsWith("arith-")) {
    report(id, hasTrace(finds) ? "FAIL" : "PASS",
      hasTrace(finds) ? `unexpected untraced finding survived: ${finds.find((f) => TRACE_RE.test(f))}` : "no 'does not trace' finding on this turn");
  } else if (id.startsWith("cal-")) {
    const ranges = calls.map((c) => c.dateRange).filter(Boolean);
    const hasCalendarMonths = ranges.some((d) => "calendarMonths" in d);
    const hasMtd = ranges.some((d) => d.mtd === true);
    if (id === "cal-04") {
      report(id, hasCalendarMonths || hasMtd ? "PASS" : "FAIL", `dateRange forms seen: ${JSON.stringify(ranges)}`);
    } else if (id === "cal-05") {
      const saysEdge = /2026-08-08|8 aug(ust)?( 2026)?\b|august 8|1[–-]8 aug|so far/i.test(answer);
      report(id, (hasCalendarMonths || ranges.length) && saysEdge ? "PASS" : "FAIL",
        `calendarMonths present=${hasCalendarMonths}, answer names 2026-08-08=${saysEdge}`);
    } else if (id === "cal-06") {
      const spansYearBoundary = ranges.some((d) => DEC_2025_TO_JUL_2026.test(JSON.stringify(d))) || DEC_2025_TO_JUL_2026.test(JSON.stringify(resp.working ?? {}));
      report(id, hasCalendarMonths ? "PASS" : "FAIL", `calendarMonths present=${hasCalendarMonths}; year-boundary hint in window=${spansYearBoundary}`);
    } else {
      report(id, hasCalendarMonths ? "PASS" : "FAIL", `dateRange forms seen: ${JSON.stringify(ranges)}`);
    }
  } else if (id.startsWith("week-")) {
    const hasWeekDim = calls.some((c) => Array.isArray(c.dimension) && c.dimension.includes("week"));
    report(id, hasWeekDim ? "PASS" : "FAIL", `dimensions seen: ${JSON.stringify(calls.map((c) => c.dimension))}`);
  } else if (id.startsWith("card-")) {
    const attachable = resp.boardCard?.attachable;
    const hasOffer = OFFER_RE.test(answer);
    if (attachable === false) {
      report(id, hasOffer ? "FAIL" : "PASS", hasOffer ? `attachable:false but answer still offers: "${answer.match(OFFER_RE)?.[0]}"` : "attachable:false, no offer sentence found");
    } else if (attachable === true) {
      report(id, "INFO", `attachable:true, offer sentence present=${hasOffer} (offer is fine here, not required)`);
    } else {
      report(id, "INFO", "boardCard.attachable missing/undefined on this turn");
    }
  } else if (id.startsWith("ctrl-")) {
    const hasWeekDim = calls.some((c) => Array.isArray(c.dimension) && c.dimension.includes("week"));
    const hasCalendarMonths = calls.some((c) => c.dateRange && "calendarMonths" in c.dateRange);
    report(id, hasWeekDim || hasCalendarMonths ? "FAIL" : "PASS",
      hasWeekDim || hasCalendarMonths ? "control question unexpectedly triggered week/calendarMonths grammar" : "no week/calendarMonths grammar leaked into this control");
  } else {
    report(id, "INFO", "id not in a recognized gap-fixes-20 family — skipped");
  }
}

results.sort((a, b) => a.id.localeCompare(b.id));
for (const r of results) console.log(`${r.status.padEnd(4)} ${r.id.padEnd(10)} ${r.detail}`);
const fails = results.filter((r) => r.status === "FAIL").length;
console.log(`\n${results.length} checked, ${results.filter((r) => r.status === "PASS").length} pass, ${fails} fail, ${results.filter((r) => r.status === "INFO").length} info`);
process.exit(fails > 0 ? 1 : 0);
