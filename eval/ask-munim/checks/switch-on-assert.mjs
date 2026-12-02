/**
 * Machine-checkable expectations for the switch-on banks (28-Sep-2026) — what
 * can be decided from a transcript without a judge. It does not replace one
 * for prose; it says whether the MECHANISM ran and whether the figures are
 * the executor's.
 *
 *   node eval/ask-munim/checks/switch-on-assert.mjs <run>/<arm> [<run>/<arm> ...]
 *
 * A bank line may carry `expect: { mechanism, outcome }`. `mechanism` is what
 * the switch is for and is checked on the ON arm only; `outcome` is what a
 * right answer contains whichever way it was reached, and is checked on
 * every arm — so "off got there anyway" and "on used the mechanism and was
 * still wrong" both show. Keys, in either:
 *   dependentStep: true        a call filtered by an earlier call's rows ran and resolved
 *   noDependentStep: true      no call carries valueFrom.call (the rule must not leak into plain questions)
 *   uploadFilter: "SKU"        a call filters by that column of the attached table
 *   uploadTable: true          a call aggregates the attached table itself
 *   noUpload: true             nothing references an attached table
 *   rowsInAnswer: N            the dependent / filtered call returned exactly N rows
 *   mustNotSay: ["…"]          strings (or /regex/i) the answer must not contain
 *   mustSay: ["…"]             strings (or /regex/i) the answer must contain (any one of a nested list)
 *   figures: [1780515, 5.67]   executor figures the answer or its table must show, as displayed
 *                              (₹17.81L, 17,80,515, 5.7 — within display rounding)
 *   marker: "snapshot"|"store" the answer carries that standing-context marker
 *   rankedList: {n, direction} "top / bottom N": of the N rows the executor returned, how many the
 *                              PROSE names and how many the table or chart carries. Needs a
 *                              transcript made with run-direct's --raw 1 (the rows the answer
 *                              model was shown). Right is all N in the prose, or the top few
 *                              named AND the prose pointing at a table or chart that carries all N.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const UPLOAD_NAME = /upload_[0-9a-f]{12}/;

function matcher(s) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(s);
  if (m) return (text) => new RegExp(m[1], m[2]).test(text);
  return (text) => text.toLowerCase().includes(s.toLowerCase());
}

const UNIT = { cr: 1e7, crore: 1e7, crores: 1e7, l: 1e5, lakh: 1e5, lakhs: 1e5, k: 1e3 };

/** Every number the text shows, in plain units: "₹17.81L" → 1781000, "17,80,515" → 1780515. */
export function numbersIn(text) {
  const out = [];
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(crores?|cr|lakhs?|l|k)?(?![a-z])/gi)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n)) out.push(n * (UNIT[(m[2] ?? "").toLowerCase()] ?? 1));
  }
  return out;
}

/** Shown as displayed: within 1.2%, or half a unit for a small figure ("6 days" for 5.67). */
export function shows(numbers, value) {
  const tolerance = Math.max(Math.abs(value) * 0.012, Math.abs(value) < 1000 ? 0.5 : 0);
  return numbers.some((n) => Math.abs(n - value) <= tolerance);
}

const FILLER = new Set(["the", "and", "for", "with", "our"]);
const wordsOf = (s) => (String(s).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= 3 && !FILLER.has(w));

/**
 * Does `text` name the row labelled `label`? Answers shorten names ("Mini Soft
 * toy Bear" for "Mini Soft toy - Polar Bear"), so a row counts as named on the
 * words that tell it apart from the other rows of the list: its first word
 * when no other row has it, else two of them within 40 characters.
 */
export function namesRow(text, label, otherLabels) {
  const others = new Set(otherLabels.flatMap(wordsOf));
  const words = wordsOf(label);
  const own = words.filter((w) => !others.has(w));
  const tell = own.length ? own : words;
  const lower = String(text).toLowerCase();
  const at = (w) => [...lower.matchAll(new RegExp(`(?<![a-z0-9])${w}(?![a-z0-9])`, "g"))].map((m) => m.index);
  if (tell[0] === words[0] && own.length && at(tell[0]).length) return true;
  const hits = tell.map(at).filter((p) => p.length);
  if (tell.length < 2) return hits.length === 1;
  for (let i = 0; i < hits.length; i++)
    for (let j = i + 1; j < hits.length; j++)
      if (hits[i].some((a) => hits[j].some((b) => Math.abs(a - b) <= 40))) return true;
  return false;
}

const POINTS_AT_VISUAL = /\b(?:table|chart|list)\b[^.]{0,60}\b(?:below|above|shows?|has|carries|lists?|gives?)\b|\b(?:below|see|shown in|listed in|in)\s+(?:the\s+)?(?:\w+\s+)?(?:table|chart)\b/i;
const MEASURE_KEYS = new Set(["value", "prior", "change", "changePct", "date"]);

/** The N rows a ranked-list question is about, from the rows the answer model was shown, and who names them. */
export function rankedListFacts(transcript) {
  const want = transcript.expect?.outcome?.rankedList;
  if (!want) return null;
  const response = transcript.turns[0].response;
  if (response.failed) return { n: want.n, rows: 0, note: "the answer failed, nothing to count" };
  const drafts = transcript.rawAnswers ?? [];
  const gathered = drafts.at(-1)?.gathered ?? [];
  const dimOf = (row) => Object.keys(row).find((k) => !k.startsWith("_") && !MEASURE_KEYS.has(k) && typeof row[k] === "string");
  const usable = gathered.filter((g) => g.rows.length >= want.n && dimOf(g.rows[0]) && typeof g.rows[0].value === "number");
  const result = usable.find((g) => g.rows.length === want.n) ?? usable[0];
  if (!result) return { n: want.n, rows: 0, note: drafts.length ? "no gathered result carries N rows" : "no rawAnswers: run with --raw 1" };
  const stores = new Map([["web", "Online"]]);
  for (const m of String(response.standingContext?.storeList ?? "").matchAll(/^\s*(.+?) \(store_id: (\w+);/gm)) stores.set(m[2], m[1]);
  const sign = want.direction === "asc" ? 1 : -1;
  const rows = [...result.rows].sort((a, z) => sign * (a.value - z.value)).slice(0, want.n);
  const labels = rows.map((r) => String(r._name ?? stores.get(r[dimOf(r)]) ?? r[dimOf(r)]));
  const named = (text) => labels.filter((l) => namesRow(text ?? "", l, labels.filter((x) => x !== l)));
  const visual = [JSON.stringify(response.tableData ?? ""), ...(response.chartData ?? []).map((p) => p.label),
    ...(response.blocks ?? []).map((b) => JSON.stringify(b.rows ?? b.data ?? ""))].join("\n");
  const prose = named(response.answer);
  const points = POINTS_AT_VISUAL.test(response.answer ?? "");
  const inVisual = named(visual).length;
  return {
    n: want.n,
    rows: result.rows.length,
    prose: prose.length,
    firstDraft: drafts.length ? named(drafts[0].answer).length : null,
    lastDraft: drafts.length ? named(drafts.at(-1).answer).length : null,
    drafts: drafts.length,
    codeChangedProse: drafts.length ? String(drafts.at(-1).answer ?? "").trim() !== String(response.answer ?? "").trim() : null,
    visual: inVisual,
    pointsAtVisual: points,
    missing: labels.filter((l) => !prose.includes(l)),
    ok: prose.length === want.n || (prose.length >= Math.min(3, want.n) && points && inVisual === want.n),
  };
}

const filtersOf = (call) => [
  ...(call.filters ?? []), ...(call.populationFilters ?? []), ...(call.rawSpec?.filters ?? []),
];

export function facts(response) {
  const calls = response.lastMetricCalls ?? [];
  const trace = (response.trace ?? []).filter((t) => t.tool === "run_metric");
  // what the user is shown: the prose, the supporting line and the table under it
  const answer = [response.answer ?? "", JSON.stringify(response.supportingData ?? ""), JSON.stringify(response.tableData ?? "")].join("\n");
  const stepRefs = calls.flatMap((c) => filtersOf(c)).filter((f) => f.valueFrom && "call" in f.valueFrom);
  const uploadRefs = calls.flatMap((c) => filtersOf(c)).filter((f) => f.valueFrom && "upload" in f.valueFrom);
  const resolved = trace.filter((t) => /in the \d+ values? step \d+ \[d\d+\] returned/.test(t.args ?? ""));
  const drawer = (response.workingDetail ?? []).flatMap((w) => [w.conditions, w.table]).filter(Boolean).map(String);
  return {
    failed: Boolean(response.failed),
    calls: calls.length,
    stepRefs: stepRefs.length,
    stepResolved: resolved.length,
    stepResolvedCounts: resolved.map((t) => Number(/in the (\d+) values?/.exec(t.args)[1])),
    flagOffPlanError: trace.some((t) => /ASK_PLAN_DEPENDENT_STEPS is off/.test(`${t.note ?? ""} ${t.args ?? ""}`)),
    uploadFilterColumns: uploadRefs.map((f) => f.valueFrom.column),
    uploadTableCalls: calls.filter((c) => UPLOAD_NAME.test(c.rawSpec?.table ?? "")).length,
    uploadsInPlanPrompt: (response.usage?.calls ?? []).find((c) => c.node === "plan")?.contextSizes?.uploads ?? 0,
    drawerNamesFile: drawer.some((d) => /\.(csv|xlsx)"/.test(d)),
    answerLeaksTableName: UPLOAD_NAME.test(answer),
    traceErrors: trace.filter((t) => t.ok === false).map((t) => String(t.note ?? "").slice(0, 140)),
    engine: response.agent?.entry ? `agent (${response.agent.entry})` : "workflow",
    planAttempts: response.review?.planAttempts ?? null,
    passes: response.review?.passes ?? null,
    cents: response.usage?.estimatedCostCents ?? null,
    snapshotMarker: /as of the latest snapshot/i.test(answer),
    storeMarker: /per the store list/i.test(answer),
    answer,
  };
}

export function check(expect, f) {
  const out = [];
  const say = (ok, what) => out.push({ ok, what });
  if (!expect) return out;
  if (expect.dependentStep) say(f.stepRefs > 0 && f.stepResolved > 0, `dependent step planned (${f.stepRefs}) and resolved (${f.stepResolved})`);
  if (expect.noDependentStep) say(f.stepRefs === 0, `no dependent step in the plan (${f.stepRefs})`);
  if (expect.rowsInAnswer != null) say(f.stepResolvedCounts.includes(expect.rowsInAnswer), `the step took ${expect.rowsInAnswer} values (took ${JSON.stringify(f.stepResolvedCounts)})`);
  if (expect.uploadFilter) say(f.uploadFilterColumns.some(matcher(expect.uploadFilter)), `filter by column ${expect.uploadFilter} of the attached table (${JSON.stringify(f.uploadFilterColumns)})`);
  if (expect.uploadTable) say(f.uploadTableCalls > 0, `a call aggregates the attached table (${f.uploadTableCalls})`);
  if (expect.noUpload) say(f.uploadFilterColumns.length === 0 && f.uploadTableCalls === 0, "nothing references an attached table");
  if (expect.uploadFilter || expect.uploadTable) say(!f.answerLeaksTableName, "the answer names the file, not upload_<id>");
  for (const s of expect.mustNotSay ?? []) say(!matcher(s)(f.answer), `answer does not say ${s}`);
  for (const s of expect.mustSay ?? []) {
    const any = Array.isArray(s) ? s : [s];
    say(any.some((x) => matcher(x)(f.answer)), `answer says ${any.join(" | ")}`);
  }
  if (expect.figures) {
    const shown = numbersIn(f.answer);
    const missing = expect.figures.filter((v) => !shows(shown, v));
    say(missing.length === 0, `answer shows ${expect.figures.length} executor figures (missing ${JSON.stringify(missing)})`);
  }
  if (expect.marker === "snapshot") say(f.snapshotMarker, 'answer carries "as of the latest snapshot"');
  if (expect.marker === "store") say(f.storeMarker, 'answer carries "per the store list"');
  return out;
}

function main() {
  const dirs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (!dirs.length) {
    console.error("usage: switch-on-assert.mjs <run>/<arm> [...]");
    process.exit(2);
  }
  const report = {};
  for (const dir of dirs) {
    const tdir = join(dir, "transcripts");
    if (!existsSync(tdir)) continue;
    for (const file of readdirSync(tdir).filter((f) => f.endsWith(".json")).sort()) {
      const t = JSON.parse(readFileSync(join(tdir, file), "utf8"));
      const f = facts(t.turns[0].response);
      const switchOn = t.arm !== "off" && t.arm !== "before";
      const mechanism = switchOn ? check(t.expect?.mechanism, f) : [];
      const ranked = rankedListFacts(t);
      const outcome = [
        ...check(t.expect?.outcome, f),
        ...(ranked
          ? [{
              ok: Boolean(ranked.ok),
              what: ranked.note
                ? `ranked list: ${ranked.note}`
                : `ranked list: the prose names ${ranked.prose} of ${ranked.n} (not ${ranked.missing.join("; ") || "-"}), the table or chart carries ${ranked.visual}, the prose ${ranked.pointsAtVisual ? "points" : "does not point"} at it`,
            }]
          : []),
        { ok: !f.failed, what: "the answer did not fail" },
      ];
      const verdict = (list) => (list.length ? (list.every((c) => c.ok) ? "PASS" : "FAIL") : "n/a");
      const { answer, ...shown } = f;
      (report[t.sourceId ?? t.id] ??= {})[`${t.arm}${t.rep > 1 ? `-r${t.rep}` : ""}`] = {
        mechanism: verdict(mechanism),
        outcome: verdict(outcome),
        failedChecks: [...mechanism, ...outcome].filter((c) => !c.ok).map((c) => c.what),
        ...shown,
        ...(ranked ? { ranked } : {}),
        seconds: Math.round(t.turns[0].elapsedMs / 1000),
        answerHead: answer.slice(0, 260).replace(/\s+/g, " "),
      };
    }
  }
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 1));
    return;
  }
  for (const [id, arms] of Object.entries(report)) {
    for (const [arm, r] of Object.entries(arms)) {
      console.log(`${id.padEnd(10)} ${arm.padEnd(8)} mechanism ${r.mechanism.padEnd(4)} outcome ${r.outcome.padEnd(4)} ` +
        `${r.engine.padEnd(18)} calls ${String(r.calls).padEnd(2)} plans ${r.planAttempts ?? "-"} passes ${r.passes ?? "-"} ` +
        `${String(r.cents ?? "-").padEnd(6)}c ${String(r.seconds).padEnd(4)}s`);
      if (r.ranked && !r.ranked.note) {
        const k = r.ranked;
        console.log(`             ranked: prose ${k.prose}/${k.n} · first draft ${k.firstDraft ?? "-"}/${k.n} · last draft ${k.lastDraft ?? "-"}/${k.n} (${k.drafts} written) · ` +
          `table or chart ${k.visual}/${k.n} · points at it ${k.pointsAtVisual ? "yes" : "no"} · code changed the prose ${k.codeChangedProse === null ? "-" : k.codeChangedProse ? "YES" : "no"}`);
      }
      for (const c of r.failedChecks) console.log(`             x ${c}`);
      for (const e of r.traceErrors) console.log(`             ! ${e}`);
    }
  }
}

if (process.argv[1] && process.argv[1].endsWith("switch-on-assert.mjs")) main();
