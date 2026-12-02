// chart-types-assert.mjs — deterministic, no-LLM check for questions/chart-types-12.jsonl
// (.agents/specs/ask-chart-types.md, 15-Sep-2026). Reads a run directory's transcripts (run-bank.mjs
// shape { id, turns: [{ response }] }) and prints per-id/turn PASS/FAIL against each entry's
// `expect.turnN` block:
//   answerType   exact
//   chartType    one of the listed types
//   series / minSeries   series count (chartSeries length, or 1 without it)
//   sortedDesc   non-dated points ordered by value (stacked: by sum), largest first
//   notChart     the turn is not a chart
// and, on EVERY chart turn, the contract: no pie/donut, values.length === chartSeries.length on every
// point, values[0] === value, finite numbers.
//
// Usage (repo root): node eval/ask-munim/checks/chart-types-assert.mjs <run-dir-or-transcripts-dir>
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const arg = process.argv[2];
if (!arg) { console.error("usage: node chart-types-assert.mjs <run-dir-or-transcripts-dir>"); process.exit(1); }

function findTranscriptsDir(base) {
  for (const cand of [join(base, "graph", "transcripts"), join(base, "agent", "transcripts"), join(base, "transcripts"), base]) {
    if (existsSync(cand) && readdirSync(cand).some((f) => f.endsWith(".json"))) return cand;
  }
  return null;
}
const tdir = findTranscriptsDir(arg);
if (!tdir) { console.error(`no *.json transcripts found under ${arg}`); process.exit(1); }

const bank = new Map(
  readFileSync(join(process.cwd(), "eval/ask-munim/questions/chart-types-12.jsonl"), "utf-8")
    .split("\n").filter(Boolean).map((l) => { const q = JSON.parse(l); return [q.id, q]; }),
);

const DATED = /^\d{4}-\d{2}-\d{2}|^\d{1,2}\s+[A-Z][a-z]{2}|^[A-Z][a-z]{2}\s+\d{1,2}|^(mon|tue|wed|thu|fri|sat|sun)/i;

export function checkTurn(e, r) {
  const fails = [];
  if (!r || typeof r !== "object") return ["no response"];
  const series = Array.isArray(r.chartSeries) && r.chartSeries.length ? r.chartSeries.length : 1;
  const pts = Array.isArray(r.chartData) ? r.chartData : [];
  if (r.answerType === "chart") {
    if (/pie|donut/i.test(String(r.chartType))) fails.push(`never-list chartType ${r.chartType}`);
    if (!pts.length) fails.push("chart with no points");
    for (const p of pts) {
      if (!Number.isFinite(p.value)) { fails.push(`non-finite value at ${p.label}`); break; }
      if (series > 1) {
        if (!Array.isArray(p.values) || p.values.length !== series) { fails.push(`point ${p.label}: values length ${p.values?.length} != ${series} series`); break; }
        if (p.values[0] !== p.value) { fails.push(`point ${p.label}: values[0] ${p.values[0]} != value ${p.value}`); break; }
        if (!p.values.every(Number.isFinite)) { fails.push(`point ${p.label}: non-finite in values`); break; }
      }
    }
  }
  if (e.answerType && r.answerType !== e.answerType) fails.push(`answerType ${r.answerType} (want ${e.answerType})`);
  if (e.chartType && !e.chartType.includes(r.chartType)) fails.push(`chartType ${r.chartType} (want ${e.chartType.join("|")})`);
  if (e.series !== undefined && series !== e.series) fails.push(`series ${series} (want ${e.series})`);
  if (e.minSeries !== undefined && series < e.minSeries) fails.push(`series ${series} (want >= ${e.minSeries})`);
  if (e.notChart && r.answerType === "chart") fails.push(`a ${r.chartType} chart for a single number`);
  if (e.sortedDesc && pts.length > 1 && !pts.every((p) => DATED.test(String(p.label)))) {
    const key = (p) => (r.chartType === "stacked_bar" && Array.isArray(p.values) ? p.values.reduce((a, b) => a + b, 0) : p.value);
    for (let i = 1; i < pts.length; i++) {
      if (key(pts[i]) > key(pts[i - 1])) { fails.push(`not sorted: ${pts[i - 1].label} ${key(pts[i - 1])} < ${pts[i].label} ${key(pts[i])}`); break; }
    }
  }
  return fails;
}

let pass = 0, fail = 0;
for (const f of readdirSync(tdir).filter((f) => f.endsWith(".json")).sort()) {
  const t = JSON.parse(readFileSync(join(tdir, f), "utf-8"));
  const q = bank.get(t.id);
  if (!q?.expect) continue;
  (t.turns ?? []).forEach((turn, i) => {
    const e = q.expect[`turn${i + 1}`];
    if (!e) return;
    const r = turn.response;
    const fails = checkTurn(e, r);
    const shape = r ? `${r.answerType}/${r.chartType ?? "-"} series=${r.chartSeries?.length ?? 1} pts=${r.chartData?.length ?? 0}` : "no response";
    if (fails.length) { fail++; console.log(`FAIL ${t.id} turn${i + 1} [${shape}] ${fails.join("; ")}`); }
    else { pass++; console.log(`PASS ${t.id} turn${i + 1} [${shape}]`); }
  });
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
