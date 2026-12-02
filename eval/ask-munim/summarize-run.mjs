#!/usr/bin/env node
/**
 * Summarize a run folder (runs/<runId>/graph/{transcripts,verdicts}) into
 * summary.json + results.csv + report.md, and compare it with the LEDGER —
 * eval/ask-munim/ledger.json = the last ACCEPTED verdict per question for the
 * current best config (model + commit). `--accept` writes this run's
 * verdicts into the ledger (do that only when this run IS the new best config).
 *
 * Usage: node eval/ask-munim/summarize-run.mjs --run eval/ask-munim/runs/<runId> [--accept] [--label "why accepted"]
 *
 * Verdict files come from judge.workflow.js (write-verdicts step) or the
 * old run-eval.workflow.js persistence.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { execSync } from "node:child_process";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean));
const RUN = args.run;
if (!RUN || !existsSync(RUN)) { console.error("--run <folder> required"); process.exit(1); }
const LEDGER = args.ledger ?? "eval/ask-munim/ledger.json";
const ACCEPT = args.accept === "true";
// Ask Munim has one engine — auto-discover whatever run subfolder(s) this run
// folder actually has (normally just "graph") rather than requiring a flag.
const engines = readdirSync(RUN, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(RUN, d.name, "transcripts"))).map((d) => d.name);
const commit = (() => { try { return execSync("git rev-parse --short HEAD").toString().trim(); } catch { return "?"; } })();

const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const csvEsc = (v) => { const s = v == null ? "" : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

const ledger = existsSync(LEDGER) ? read(LEDGER) : { config: null, updatedAt: null, questions: {} };
const summary = { runId: basename(RUN), commit, engines, byEngine: {}, vsLedger: {} };
const csv = [["engine", "id", "category", "turn", "question", "answer", "answerType", "intent", "revised", "verdict", "score", "flagged", "judgeReasoning", "serverMs", "clientMs", "cents", "threadId", "runId"].join(",")];
const md = [`# Ask Munim eval — ${basename(RUN)} (commit ${commit})`, ""];

for (const eng of engines) {
  const tdir = join(RUN, eng, "transcripts"), vdir = join(RUN, eng, "verdicts");
  const ids = readdirSync(tdir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  const byCat = {}; const rows = []; const cents = []; const lat = [];
  let better = 0, worse = 0, same = 0, unknown = 0;
  const order = { pass: 2, partial: 1, fail: 0 };
  for (const id of ids) {
    const t = read(join(tdir, `${id}.json`));
    const v = existsSync(join(vdir, `${id}.json`)) ? read(join(vdir, `${id}.json`)) : null;
    const c = byCat[t.category] ??= { total: 0, pass: 0, partial: 0, fail: 0, flagged: 0, unjudged: 0 };
    c.total++;
    if (!v) c.unjudged++; else { c[order[v.verdict] !== undefined ? v.verdict : "fail"]++; if (v.flaggedForReview) c.flagged++; }
    for (const [i, turn] of (t.turns ?? []).entries()) {
      const r = turn.response ?? {}; const u = r.usage ?? {};
      if (typeof u.estimatedCostCents === "number") cents.push(u.estimatedCostCents);
      if (typeof turn.elapsedMs === "number") lat.push(turn.elapsedMs);
      csv.push([eng, id, t.category, i + 1, turn.question, r.answer, r.answerType, r.intent, Boolean(r.iterations), v?.verdict ?? "", v?.score ?? "", v?.flaggedForReview ?? "",
        i === 0 ? v?.reasoning ?? "" : "", r.timing?.totalMs ?? "", turn.elapsedMs ?? r.elapsedMs ?? "", u.estimatedCostCents ?? "", r.threadId ?? "", r.runId ?? ""].map(csvEsc).join(","));
    }
    const prev = ledger.questions?.[id];
    let delta = "";
    if (v && prev) {
      if (order[v.verdict] > order[prev.verdict]) { delta = "▲"; better++; } else if (order[v.verdict] < order[prev.verdict]) { delta = "▼"; worse++; } else { same++; }
    } else unknown++;
    rows.push({ id, cat: t.category, turns: (t.turns ?? []).length, verdict: v?.verdict ?? "—", score: v?.score ?? "", flagged: v?.flaggedForReview ?? false, prev: prev?.verdict ?? "—", delta, why: (v?.reasoning ?? "").slice(0, 200).replace(/\n/g, " "), ended: t.chainEndedEarly });
  }
  const totals = Object.values(byCat).reduce((a, c) => ({ total: a.total + c.total, pass: a.pass + c.pass, partial: a.partial + c.partial, fail: a.fail + c.fail, flagged: a.flagged + c.flagged, unjudged: a.unjudged + c.unjudged }), { total: 0, pass: 0, partial: 0, fail: 0, flagged: 0, unjudged: 0 });
  const points = totals.pass + 0.5 * totals.partial;
  const sorted = [...lat].sort((a, b) => a - b);
  summary.byEngine[eng] = { byCategory: byCat, totals, points, avgCentsPerAsk: cents.length ? Math.round((cents.reduce((a, b) => a + b, 0) / cents.length) * 1000) / 1000 : null,
    clientMsMean: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null, clientMsMedian: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null, clientMsP90: sorted.length ? sorted[Math.floor(0.9 * (sorted.length - 1))] : null };
  summary.vsLedger[eng] = { better, worse, same, unknown, ledgerConfig: ledger.config };
  md.push(`## ${eng}`, "", `**${totals.pass} pass / ${totals.partial} partial / ${totals.fail} fail** over ${totals.total} (${points} pts; flagged ${totals.flagged}${totals.unjudged ? `; unjudged ${totals.unjudged}` : ""}) · avg ${summary.byEngine[eng].avgCentsPerAsk ?? "?"}¢/ask · client latency mean ${summary.byEngine[eng].clientMsMean ?? "?"} ms, median ${summary.byEngine[eng].clientMsMedian ?? "?"} ms, p90 ${summary.byEngine[eng].clientMsP90 ?? "?"} ms`, "",
    ledger.config ? `vs ledger (${ledger.config}): ▲ ${better} better · ${same} same · ▼ ${worse} worse · ${unknown} not in ledger` : "(no ledger yet)", "",
    "| id | category | turns | verdict | score | flagged | ledger | Δ | judge (first 200 chars) |", "|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.cat} | ${r.turns}${r.ended ? " ⚠" : ""} | ${r.verdict} | ${r.score} | ${r.flagged ? "⚑" : ""} | ${r.prev} | ${r.delta} | ${r.why.replace(/\|/g, "/")} |`), "");
  if (ACCEPT) {
    for (const r of rows) if (r.verdict !== "—") ledger.questions[r.id] = { verdict: r.verdict, score: r.score, runId: basename(RUN), engine: eng, at: new Date().toISOString() };
    ledger.config = `${eng} @ ${commit}${args.label ? ` — ${args.label}` : ""}`;
    ledger.updatedAt = new Date().toISOString();
  }
}
writeFileSync(join(RUN, "summary.json"), JSON.stringify(summary, null, 2));
writeFileSync(join(RUN, "results.csv"), "﻿" + csv.join("\n"));
writeFileSync(join(RUN, "report.md"), md.join("\n"));
if (ACCEPT) { mkdirSync(join(LEDGER, ".."), { recursive: true }); writeFileSync(LEDGER, JSON.stringify(ledger, null, 2)); console.log(`ledger updated → ${LEDGER} (${ledger.config})`); }
console.log(JSON.stringify({ runId: summary.runId, byEngine: Object.fromEntries(Object.entries(summary.byEngine).map(([k, v]) => [k, { ...v.totals, points: v.points, avgCents: v.avgCentsPerAsk, clientMsMedian: v.clientMsMedian }])), vsLedger: summary.vsLedger }, null, 1));
