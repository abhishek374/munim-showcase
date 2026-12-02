#!/usr/bin/env node
/**
 * Anomaly gate v2 — the code-checkable `expect` half of the eval (no judge).
 *
 * Reads run-bank transcripts (<run>/graph/transcripts/<id>.json) for a bank
 * that carries an `expect` object per question and prints, per question:
 * pass/fail of every expectation, plus the numbers the report needs —
 * latency, ¢, LLM calls (with the gate's own two named), executor calls the
 * gate made, whether RCA ran, the gate verdict and route. Writes
 * <run>/expect-summary.json.
 *
 *   node eval/ask-munim/checks/anomaly-gate-expect.mjs --run <dir> --mode off|on \
 *     [--bank eval/ask-munim/questions/anomaly-gate-10.jsonl] [--policy deviation|strict]
 *
 * `expect` grammar (all optional; `on` applies only in --mode on, `byPolicy`
 * inside it picks the block for --policy):
 *   windowIncludes, outcome [..], outcomeNot, answerMentionsAny [..],
 *   answerMustNotMatch (regex), gateStatus, gateScopeFlagged, gateVerdict [..],
 *   gateRoute, gateRouteReason, rcaReason, gateTest [..], gateVolume,
 *   gateBaselinePresent, flaggedSliceKeysAny [..], noFlaggedSlices,
 *   investigateIncludesAny [..]; `turn2` applies the same grammar to the
 *   second turn (a scripted follow-up).
 *
 * Router expectations (ASK_ROUTER=on runs; card-edits-25.jsonl) — checked in
 * either --mode, read from response.route:
 *   expectSkippedPlanner (bool) — the answer that shipped came from the
 *   previous answer's re-executed calls; routeLabelIn [..];
 *   expectOverturnIfSkipped — when the router labelled edit_previous and the
 *   code guard passed, the answer/validator net must have overturned the skip.
 *   A run with the flag off has no `route`: expectSkippedPlanner:true fails
 *   there by design (the bank measures the router).
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean));
const RUN = args.run;
const MODE = args.mode ?? "on";
const POLICY = args.policy ?? "deviation";
const BANK = args.bank ?? "eval/ask-munim/questions/anomaly-gate-10.jsonl";
if (!RUN) { console.error("--run <dir> is required"); process.exit(1); }

const bank = Object.fromEntries(readFileSync(BANK, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).map((q) => [q.id, q]));
const dir = join(RUN, "graph", "transcripts");
if (!existsSync(dir)) { console.error(`no transcripts at ${dir}`); process.exit(1); }

function flatten(expect) {
  // Merge the mode/policy-specific blocks into one flat expectation set.
  const out = { ...expect };
  delete out.on; delete out.turn2;
  if (MODE === "on" && expect.on) {
    const on = { ...expect.on };
    const byPolicy = on.byPolicy; delete on.byPolicy;
    Object.assign(out, on);
    if (byPolicy?.[POLICY]) Object.assign(out, byPolicy[POLICY]);
  }
  return out;
}

function check(exp, turn) {
  const res = turn?.response ?? {};
  const inv = res.investigation ?? null;
  const gate = inv?.gate ?? null;
  const answer = String(res.answer ?? "");
  const results = [];
  const add = (name, ok, detail) => results.push({ name, ok, detail });
  if (exp.windowIncludes) add(`window includes ${exp.windowIncludes}`, Boolean(inv?.window?.includes(exp.windowIncludes)), inv?.window ?? "no investigation");
  if (exp.outcome) add(`outcome in ${JSON.stringify(exp.outcome)}`, exp.outcome.includes(inv?.outcome), inv?.outcome ?? "no investigation");
  if (exp.outcomeNot) add(`outcome ≠ ${exp.outcomeNot}`, Boolean(inv) && inv.outcome !== exp.outcomeNot, inv?.outcome ?? "no investigation");
  if (exp.answerMentionsAny) {
    const a = answer.toLowerCase();
    const hit = exp.answerMentionsAny.find((s) => a.includes(s.toLowerCase()));
    add(`answer mentions one of ${JSON.stringify(exp.answerMentionsAny)}`, Boolean(hit), hit ?? "none");
  }
  if (exp.answerMustNotMatch) {
    const re = new RegExp(exp.answerMustNotMatch, "i");
    const m = answer.match(re);
    add(`answer must not match /${exp.answerMustNotMatch}/`, !m, m ? m[0] : "clean");
  }
  // The router step (ASK_ROUTER=on) — independent of the gate mode.
  const route = res.route ?? null;
  const routeDetail = route
    ? `label=${route.label} skipped=${route.skippedPlanner}${route.guard ? ` · guard: ${route.guard}` : ""}${route.skipOverturned ? ` · overturned by ${route.skipOverturned}: ${route.overturnReason ?? ""}` : ""}`
    : "no route (ASK_ROUTER off?)";
  if (exp.expectSkippedPlanner !== undefined) add(`skippedPlanner=${exp.expectSkippedPlanner}`, Boolean(route?.skippedPlanner) === exp.expectSkippedPlanner, routeDetail);
  if (exp.routeLabelIn) add(`route label in ${JSON.stringify(exp.routeLabelIn)}`, exp.routeLabelIn.includes(route?.label), routeDetail);
  if (exp.expectOverturnIfSkipped) {
    const skipRan = route?.label === "edit_previous" && /^every term is covered/.test(route?.guard ?? "");
    add("a skip that needed new data was overturned", !skipRan || Boolean(route?.skipOverturned), routeDetail);
  }
  if (MODE === "on") {
    const s = gate?.evidence?.scope ?? null;
    if (exp.gateStatus) add(`gate status ${exp.gateStatus}`, gate?.evidence?.status === exp.gateStatus, gate?.evidence?.status ?? "no gate");
    if (exp.gateScopeFlagged !== undefined) add(`gate scope flagged=${exp.gateScopeFlagged}`, Boolean(s) && s.flagged === exp.gateScopeFlagged, s ? `flagged=${s.flagged} dev=${s.deviationPct} band=${s.baseline?.noiseBandPct}` : "no scope");
    if (exp.gateVerdict) add(`gate verdict in ${JSON.stringify(exp.gateVerdict)}`, exp.gateVerdict.includes(gate?.triage?.verdict), gate?.triage?.verdict ?? "no gate");
    if (exp.gateRoute) add(`gate route ${exp.gateRoute}`, gate?.route?.route === exp.gateRoute, gate?.route ? `${gate.route.route} (${gate.route.reason})` : "no gate");
    if (exp.gateRouteReason) add(`gate route reason ${exp.gateRouteReason}`, gate?.route?.reason === exp.gateRouteReason, gate?.route?.reason ?? "no gate");
    if (exp.rcaReason) add(`investigation.rcaReason ${exp.rcaReason}`, inv?.rcaReason === exp.rcaReason, inv?.rcaReason ?? "none");
    if (exp.gateTest) add(`gate test in ${JSON.stringify(exp.gateTest)}`, exp.gateTest.includes(s?.test), s?.test ?? "no scope");
    if (exp.gateVolume) add(`gate volume ${exp.gateVolume}`, s?.volume === exp.gateVolume, s?.volume ?? "no scope");
    if (exp.gateBaselinePresent) add("gate baseline chosen", Boolean(s?.baseline?.chosen), s?.baseline?.chosen ?? "none");
    const flagged = (gate?.evidence?.rows ?? []).filter((r) => r.flagged && r.level === "slice");
    if (exp.flaggedSliceKeysAny) add(`flagged slices include one of ${JSON.stringify(exp.flaggedSliceKeysAny)}`, flagged.some((r) => exp.flaggedSliceKeysAny.includes(String(r.key))), flagged.map((r) => `${r.dimension}=${r.key}`).join(",") || "none");
    if (exp.noFlaggedSlices) add("no flagged slices", flagged.length === 0, flagged.map((r) => `${r.dimension}=${r.key}`).join(",") || "none");
    if (exp.investigateIncludesAny) {
      const keys = (gate?.triage?.investigate ?? []).map((i) => String(i.key));
      add(`triage.investigate includes one of ${JSON.stringify(exp.investigateIncludesAny)}`, keys.some((k) => exp.investigateIncludesAny.includes(k)), keys.join(",") || "none");
    }
  }
  return results;
}

function metrics(turn) {
  const res = turn?.response ?? {};
  const inv = res.investigation ?? null;
  const gate = inv?.gate ?? null;
  const calls = res.usage?.calls ?? [];
  return {
    ms: turn?.elapsedMs ?? null,
    serverMs: res.timing?.totalMs ?? null,
    cents: res.usage?.estimatedCostCents ?? null,
    llmCalls: calls.length,
    llmNodes: calls.map((c) => c.node).join("+"),
    gateCents: Number(calls.filter((c) => c.node === "slice-select" || c.node === "anomaly-triage").reduce((sum, c) => sum + (c.totalTokens ?? 0), 0)),
    gateExecutorCalls: gate?.evidence?.calls ?? null,
    gateMs: gate?.evidence?.ms ?? null,
    rcaRan: inv ? inv.outcome !== "not-an-anomaly" : false,
    dimsScanned: inv?.dimensionsScanned?.length ?? 0,
    outcome: inv?.outcome ?? null,
    verdict: gate?.triage?.verdict ?? null,
    verdictBy: gate?.triage?.by ?? null,
    route: gate?.route ? `${gate.route.route}/${gate.route.reason}` : null,
    rcaReason: inv?.rcaReason ?? null,
    stages: res.timing?.stages ?? null,
    failed: res.failed ?? false,
  };
}

const summary = { run: RUN, mode: MODE, policy: POLICY, bank: BANK, questions: [] };
let pass = 0, fail = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const t = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const q = bank[t.id];
  if (!q) continue;
  const seed = t.turns?.[0];
  const exp = flatten(q.expect ?? {});
  const results = check(exp, seed);
  const m = metrics(seed);
  const entry = { id: t.id, question: q.question, results, metrics: m, turns: t.turns?.length ?? 0, chainEndedEarly: t.chainEndedEarly ?? null };
  if (q.expect?.turn2 && t.turns?.[1]) {
    const exp2 = flatten(q.expect.turn2);
    entry.turn2 = { results: check(exp2, t.turns[1]), metrics: metrics(t.turns[1]) };
  }
  summary.questions.push(entry);
  const all = [...results, ...(entry.turn2?.results ?? [])];
  const ok = all.every((r) => r.ok);
  if (all.length) (ok ? pass++ : fail++);
  console.log(`\n${ok ? "PASS" : "FAIL"} ${t.id} — ${q.question}`);
  for (const r of all) console.log(`   ${r.ok ? "✓" : "✗"} ${r.name} → ${r.detail}`);
  console.log(`   · ${m.ms} ms · ${m.cents ?? "?"}¢ · LLM ${m.llmCalls} [${m.llmNodes}] · gate calls ${m.gateExecutorCalls ?? "-"} (${m.gateMs ?? "-"} ms) · rca ${m.rcaRan ? "ran" : "skipped"} (${m.dimsScanned} dims) · verdict ${m.verdict ?? "-"}${m.verdictBy ? `/${m.verdictBy}` : ""} · route ${m.route ?? "-"}${m.failed ? " · FAILED TURN" : ""}`);
  if (entry.turn2) console.log(`   turn 2: ${entry.turn2.metrics.ms} ms · ${entry.turn2.metrics.cents ?? "?"}¢ · rca ${entry.turn2.metrics.rcaRan ? "ran" : "skipped"} · route ${entry.turn2.metrics.route ?? "-"}`);
}
summary.pass = pass;
summary.fail = fail;
const qs = summary.questions;
const avg = (k) => { const v = qs.map((q) => q.metrics[k]).filter((x) => typeof x === "number"); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
summary.totals = { questions: qs.length, pass, fail, avgMs: avg("ms"), avgCents: avg("cents"), avgLlmCalls: avg("llmCalls"), rcaRan: qs.filter((q) => q.metrics.rcaRan).length };
console.log(`\n${MODE}${MODE === "on" ? `/${POLICY}` : ""}: ${pass} pass, ${fail} fail of ${qs.length} · avg ${Math.round(summary.totals.avgMs ?? 0)} ms · avg ${(summary.totals.avgCents ?? 0).toFixed(2)}¢ · avg LLM calls ${(summary.totals.avgLlmCalls ?? 0).toFixed(1)} · RCA ran on ${summary.totals.rcaRan}/${qs.length}`);
writeFileSync(join(RUN, "expect-summary.json"), JSON.stringify(summary, null, 2));
