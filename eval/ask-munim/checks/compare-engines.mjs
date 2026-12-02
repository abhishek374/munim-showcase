// compare-engines.mjs — side-by-side readout of two run-latency runs of the same
// bank on two Ask engines (graph vs agent). No LLM: reads the transcripts and
// prints per-question latency, cost, tokens, review outcome, the agent's stop
// reason and tool trace, then a summary. Quality is the judge's job; this is
// the mechanics and the money.
//
//   node eval/ask-munim/checks/compare-engines.mjs <run-dir-A> <run-dir-B> [--answers]
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

const [dirA, dirB] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const showAnswers = process.argv.includes("--answers");
if (!dirA || !dirB) { console.error("usage: compare-engines.mjs <run-dir-A> <run-dir-B> [--answers]"); process.exit(1); }

function load(dir) {
  const t = existsSync(join(dir, "transcripts")) ? join(dir, "transcripts") : dir;
  const out = new Map();
  for (const f of readdirSync(t).filter((x) => x.endsWith(".json"))) {
    const j = JSON.parse(readFileSync(join(t, f), "utf8"));
    const r = j.response ?? j.turns?.[0]?.response;
    if (!r) { out.set(j.id ?? f, { id: j.id ?? f, failed: true, httpStatus: j.httpStatus }); continue; }
    const u = r.usage ?? {};
    out.set(j.id ?? f, {
      id: j.id ?? f,
      engine: r.timing?.engine ?? "?",
      ms: r.timing?.totalMs ?? j.elapsedMs ?? null,
      cents: u.estimatedCostCents ?? 0,
      prompt: u.promptTokens ?? 0,
      cached: u.cachedTokens ?? 0,
      out: u.outputTokens ?? 0,
      thought: u.thoughtTokens ?? 0,
      llmCalls: (u.calls ?? []).length,
      nodes: (u.calls ?? []).map((c) => c.node).join(","),
      findings: r.review?.validatorFindings?.length ?? 0,
      residual: r.review?.residualFindings?.length ?? 0,
      design: r.review?.designFindings?.length ?? 0,
      passes: r.review?.passes ?? null,
      intent: r.intent,
      inv: r.investigation?.outcome ?? "-",
      type: r.answerType,
      card: r.boardCard?.attachable,
      failed: r.failed === true,
      metricCalls: (r.lastMetricCalls ?? []).length,
      stop: r.agent?.stop,
      turns: r.agent?.turns,
      toolCalls: r.agent?.toolCalls,
      // result.trace (15-Sep) is the shared shape on both engines now;
      // result.agent.trace is the same array on an agent-engine run — fall
      // back to it for an older transcript saved before result.trace existed.
      trace: r.trace ?? r.agent?.trace ?? [],
      answer: r.answer ?? "",
      stages: r.timing?.stages ?? {},
    });
  }
  return out;
}

const A = load(dirA);
const B = load(dirB);
const ids = [...new Set([...A.keys(), ...B.keys()])].sort();
const nameA = basename(dirA), nameB = basename(dirB);
const pad = (s, n, right = false) => { s = String(s ?? ""); return s.length >= n ? s : right ? " ".repeat(n - s.length) + s : s + " ".repeat(n - s.length); };
const row = (r) => r ? `${pad(Math.round((r.ms ?? 0) / 1000) + "s", 5, true)} ${pad(r.cents.toFixed(2) + "¢", 6, true)} ${pad(r.prompt, 7, true)} ${pad(Math.round((100 * r.cached) / Math.max(1, r.prompt)) + "%", 4, true)} ${pad(r.llmCalls, 2, true)} ${pad(r.findings + "/" + r.residual + "/" + r.design, 6)} ${pad(r.metricCalls, 2, true)} ${pad(r.inv, 14)} ${pad(r.stop ? `${r.stop} ${r.turns}t/${r.toolCalls}c` : "", 16)}` : pad("(missing)", 70);

console.log(`A = ${nameA}\nB = ${nameB}\n`);
console.log(`${pad("id", 16)} ${pad("", 1)}${pad("time", 5, true)} ${pad("cost", 6, true)} ${pad("prompt", 7, true)} ${pad("cach", 4, true)} ${pad("llm", 2, true)} ${pad("f/r/d", 6)} ${pad("mc", 2, true)} ${pad("investigation", 14)} ${pad("stop", 16)}`);
for (const id of ids) {
  const a = A.get(id), b = B.get(id);
  console.log(`${pad(id, 16)} A ${row(a)}`);
  console.log(`${pad("", 16)} B ${row(b)}`);
  if (b?.trace?.length) for (const t of b.trace) console.log(`${pad("", 18)}  step ${t.step} ${t.tool}(${t.args}) ${t.ok ? "ok" : "ERR"}${t.evidence ? " " + t.evidence : ""} ${t.ms}ms`);
  if (a?.trace?.length) for (const t of a.trace) console.log(`${pad("", 18)}  step ${t.step} ${t.tool}(${t.args}) ${t.ok ? "ok" : "ERR"}${t.evidence ? " " + t.evidence : ""} ${t.ms}ms`);
  if (showAnswers) {
    console.log(`${pad("", 18)}A: ${(a?.answer ?? "").slice(0, 300).replace(/\s+/g, " ")}`);
    console.log(`${pad("", 18)}B: ${(b?.answer ?? "").slice(0, 300).replace(/\s+/g, " ")}`);
  }
}

function summary(name, m) {
  const rs = [...m.values()].filter((r) => !r.failed && r.ms != null);
  const med = (xs) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0);
  const stops = {};
  for (const r of rs) if (r.stop) stops[r.stop] = (stops[r.stop] ?? 0) + 1;
  return `${pad(name, 34)} n=${rs.length} failed=${[...m.values()].filter((r) => r.failed).length} median ${Math.round(med(rs.map((r) => r.ms)) / 1000)}s p90 ${Math.round(([...rs.map((r) => r.ms)].sort((x, y) => x - y)[Math.floor(0.9 * (rs.length - 1))] ?? 0) / 1000)}s · avg ${avg(rs.map((r) => r.cents)).toFixed(2)}¢ · prompt ${Math.round(avg(rs.map((r) => r.prompt)))} (${Math.round((100 * rs.reduce((s, r) => s + r.cached, 0)) / Math.max(1, rs.reduce((s, r) => s + r.prompt, 0)))}% cached) · llm calls ${avg(rs.map((r) => r.llmCalls)).toFixed(1)} · findings ${rs.reduce((s, r) => s + r.findings, 0)} residual ${rs.reduce((s, r) => s + r.residual, 0)} design ${rs.reduce((s, r) => s + r.design, 0)} · revised ${rs.filter((r) => (r.passes ?? 1) > 1).length}${Object.keys(stops).length ? ` · stops ${JSON.stringify(stops)}` : ""}${rs.some((r) => r.turns != null) ? ` · turns ${avg(rs.filter((r) => r.turns != null).map((r) => r.turns)).toFixed(1)} tool calls ${avg(rs.filter((r) => r.toolCalls != null).map((r) => r.toolCalls)).toFixed(1)}` : ""}`;
}
console.log(`\n${summary("A " + nameA, A)}\n${summary("B " + nameB, B)}`);
