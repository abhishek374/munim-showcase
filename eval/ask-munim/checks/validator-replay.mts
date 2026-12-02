/**
 * validator-replay.mts — replay the answer validator's C6 internal-consistency
 * checks over recorded eval transcripts. NO LLM, NO network, NO data service.
 *
 * Why this exists: each of the four checks added on 15-Sep (and the four red
 * flags added 16-Sep — checks 5-8) can only cost money (a finding is a Gemini
 * revise pass, ~1.5¢ and +30s) or save face. Before shipping them we need to
 * know how often they fire on answers we have already seen and judged — and,
 * for every firing, whether the answer was actually wrong. Precision is the
 * whole game; recall is not measured here.
 *
 * WHAT CAN AND CANNOT BE REPLAYED. A transcript records the ANSWER payload
 * (answer, supportingData, tableData, chartData, cards), the executed
 * `lastMetricCalls` (dateRange grammar included), and the findings the run
 * itself produced. It does NOT record the gathered metric results — the
 * GATHERED REAL DATA block the validator grounds numbers against is not
 * serialised. So:
 *   · checks 1, 2, 3, 5 and 6 read the answer's own table and prose → fully replayed;
 *   · checks 4 and 7 read lastMetricCalls (dateRange included) and, for 4, the
 *     store roster → fully replayed for 7; for 4, "the entity is named in this
 *     turn's own evidence" cannot be tested (no gathered block), which makes
 *     the replay STRICTER than production — every finding it reports would
 *     also be reported live, and production may report fewer;
 *   · check 8 is ADVISORY in production (never a finding — see checkLargeSwings'
 *     doc) and is replayed here purely for visibility into how often it WOULD
 *     fire, same as the others, but its hit count is not a precision measure
 *     the way 1-7's are: it costs nothing when it fires;
 *   · the grounding checks (does-not-trace) cannot be re-run at all, so the
 *     BEFORE column is taken from the findings the run itself recorded.
 * Three knock-on gaps, all in the safe direction (fewer findings, not more):
 * check 1's "fewer rows than the dimension has groups" top-N skip and check 2's
 * no-summary-row path both need gathered group counts and are inert here;
 * check 7 cannot see whether the CURRENT window's last day has actually
 * settled (settlingDays never reaches the API server at all — see check 7's
 * own doc in answer-validator.ts) in production either, so there is no gap
 * specific to replay there.
 *
 * The store roster comes from scripts/gen_v3_dimensions.py — the generator that
 * defines the eleven stores — so the replay needs nothing running.
 *
 * Run (repo root):
 *   npx tsx eval/ask-munim/checks/validator-replay.mts [runDir ...]
 * With no arguments every eval/ask-munim/runs/2026-09-1*  directory is replayed.
 * Extra directories (e.g. uncommitted runs in another worktree) may be passed
 * as arguments; they are replayed in addition.
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import {
  checkTotalRow,
  checkShareColumn,
  checkAverageOfAverages,
  checkEntityAttribution,
  checkFlatBreakdown,
  checkDegenerateRates,
  checkComparisonWindows,
  checkLargeSwings,
  findRatioColumns,
  numericRows,
  parseStoreRoster,
  type ValidatorCall,
} from "../../../artifacts/api-server/src/features/ask/answer-validator.js";

const REPO = process.cwd();

// ── The store roster, read out of the generator that defines it ──────────────
function storeRoster(): Map<string, string> {
  const src = readFileSync(join(REPO, "scripts/gen_v3_dimensions.py"), "utf-8");
  const lines = [...src.matchAll(/\(\s*"(s\d+)"\s*,\s*"([^"]+)"/g)].map(
    ([, id, name]) => `  ${name} (store_id: ${id}; zone)`,
  );
  if (lines.length < 5) throw new Error("could not read the store roster out of scripts/gen_v3_dimensions.py");
  return parseStoreRoster([lines.join("\n")]);
}

// ── Transcript loading (same shapes gap-fixes-assert.mjs handles) ────────────
function transcriptDirs(base: string): string[] {
  const out: string[] = [];
  for (const cand of [join(base, "transcripts"), base]) {
    if (existsSync(cand) && readdirSync(cand).some((f) => f.endsWith(".json"))) out.push(cand);
  }
  // run-bank.mjs nests per-config: <run>/<config>/transcripts/*.json
  if (existsSync(base)) {
    for (const entry of readdirSync(base)) {
      const nested = join(base, entry, "transcripts");
      if (existsSync(nested) && statSync(nested).isDirectory()) out.push(nested);
      const deeper = join(base, entry, "graph", "transcripts");
      if (existsSync(deeper) && statSync(deeper).isDirectory()) out.push(deeper);
    }
  }
  return [...new Set(out)];
}

interface Resp {
  answer?: string;
  supportingData?: string | null;
  tableData?: Record<string, unknown>[] | null;
  cards?: { answer?: string; tableData?: Record<string, unknown>[] | null }[] | null;
  lastMetricCalls?: ValidatorCall[];
  review?: { validatorFindings?: string[]; residualFindings?: string[] };
  iterations?: { findings?: string[]; residualFindings?: string[] };
}

function responsesOf(t: Record<string, unknown>): Resp[] {
  const turns = (t.turns as { response?: Resp }[] | undefined) ?? [];
  const fromTurns = turns.map((x) => x.response).filter((r): r is Resp => Boolean(r));
  if (fromTurns.length) return fromTurns;
  const single = t.response as Resp | undefined;
  return single ? [single] : [];
}

function recordedFindings(r: Resp): string[] {
  return [
    ...(r.review?.validatorFindings ?? []),
    ...(r.review?.residualFindings ?? []),
    ...(r.iterations?.findings ?? []),
    ...(r.iterations?.residualFindings ?? []),
  ];
}

function kindOf(f: string): string {
  if (/does not trace/i.test(f)) return "grounding";
  if (/column keys|identical key set|non-finite/i.test(f)) return "format";
  if (/every metric call failed/i.test(f)) return "all-calls-failed";
  return "other";
}

// ── The eight checks, run over one recorded answer ────────────────────────────
const CHECK_NAMES = [
  "1 total-row",
  "2 share-sum",
  "3 avg-of-avgs",
  "4 attribution",
  "5 flat-breakdown",
  "6 degenerate-rates",
  "7 windows",
  "8 swings(advisory)",
] as const;
type CheckName = (typeof CHECK_NAMES)[number];

/**
 * "Zero findings" only means something if the checks could have fired. These
 * count the answers each check actually LOOKED at — a table with a summary
 * row, a table with a share column, an answer whose rows prove a ratio
 * column, prose attributing a figure to a real store name — so a run of
 * zeroes can be read as "nothing was wrong" rather than "nothing was
 * examined".
 */
const ELIGIBLE_NAMES = CHECK_NAMES;

const TOTAL_ROW_PROBE =
  /^\s*(?:grand\s+)?(?:total|overall|combined|network|all|sub[-\s]?total)(?:\s+(?:total|stores?|skus?|categories|items|products|channels|zones|days|weeks|months))?(?:\s*\([^)]*\))?\s*:?\s*$/i;
const SHARE_COL_PROBE = /share|%\s*of/i;
// Mirrors answer-validator.ts's private RATIO_COL_RE — that file has no
// export for it (only the checks that read it), so the replay's eligibility
// probe keeps its own copy, same as SHARE_COL_PROBE above already does.
const RATIO_COL_PROBE =
  /%|\bavg\b|average|\bmean\b|\bper\b|\brate\b|ratio|margin|price|\babv\b|\baov\b|bill\s*value|conversion|yield|sell[-\s]?through/i;
const NAMED_ENTITY_PROBE =
  /\b([A-Z][\w&'-]*(?:\s+[A-Z][\w&'-]*){0,3})\s*\(\s*(?:₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%)\s*\)/g;
// Mirrors answer-validator.ts's private COMPARISON_CUE_RE (checks 7 and 8).
const COMPARISON_CUE_PROBE =
  /\bvs\.?\b|\bversus\b|compared?\s+to|\bchange\b|\bgrowth\b|grew|declin\w*|dropp?ed|\bdrop\b|surge[ds]?|jump(?:ed)?|\bswing\b|week[- ]on[- ]week|month[- ]on[- ]month|\bwow\b|\bmom\b|year[- ]on[- ]year|\byoy\b|up from|down from/i;

function probeLabel(row: Record<string, unknown>): string {
  for (const v of Object.values(row)) {
    if (typeof v === "string" && v.trim() && !/^-?[\d,]+(?:\.\d+)?$/.test(v.trim()) && !/^₹/.test(v.trim())) return v.trim();
  }
  return String(Object.values(row)[0] ?? "").trim();
}

function eligibility(r: Resp, roster: Map<string, string>): Set<CheckName> {
  const hit = new Set<CheckName>();
  const tables = [r.tableData, ...(r.cards ?? []).map((c) => c.tableData)];
  for (const rows of tables) {
    if (!rows?.length) continue;
    if (rows.some((row) => TOTAL_ROW_PROBE.test(probeLabel(row)))) hit.add("1 total-row");
    if (Object.keys(rows[0]!).some((k) => SHARE_COL_PROBE.test(k))) hit.add("2 share-sum");
    if (findRatioColumns(numericRows(rows)).length) hit.add("3 avg-of-avgs");
    const body = rows.filter((row) => !TOTAL_ROW_PROBE.test(probeLabel(row)));
    if (body.length >= 3) hit.add("5 flat-breakdown");
    for (const key of Object.keys(rows[0]!)) {
      if (!RATIO_COL_PROBE.test(key) && !SHARE_COL_PROBE.test(key)) continue;
      if (body.filter((row) => String(row[key] ?? "").includes("%")).length >= 3) hit.add("6 degenerate-rates");
    }
  }
  const prose = [r.answer ?? "", r.supportingData ?? "", ...(r.cards ?? []).map((c) => c.answer ?? "")].join("\n");
  for (const m of prose.matchAll(NAMED_ENTITY_PROBE)) {
    if (roster.has(m[1]!.trim().toLowerCase())) hit.add("4 attribution");
  }
  const withWindow = (r.lastMetricCalls ?? []).filter((c) => c.dateRange && Object.keys(c.dateRange).length);
  if (withWindow.length >= 2 && COMPARISON_CUE_PROBE.test(prose)) hit.add("7 windows");
  if (COMPARISON_CUE_PROBE.test(prose) && [...prose.matchAll(/([\d,]+(?:\.\d+)?)\s*%/g)].some((m) => parseFloat(m[1]!.replace(/,/g, "")) > 50)) {
    hit.add("8 swings(advisory)");
  }
  return hit;
}

/**
 * Reachability probe: corrupt what each check reads and confirm it fires.
 * Check 1 — inflate the summary row's first additive cell by 12%.
 * Check 2 — deflate the first share cell to seven points below its value.
 * Check 3 — state the unweighted mean of a proved ratio column as "the
 *           average", which is the mistake the check exists to catch.
 * Check 4 — drop the turn's store coverage, i.e. ask whether the attribution
 *           would have fired had the plan not measured that store.
 * Check 5 — copy one body row's numeric cell onto two others (≥3 identical).
 * Check 6 — force a ratio/share column's body cells to alternating 0%/100%.
 * Check 7 — synthesize a same-shape twin call with a different lastNDays and
 *           a comparison sentence, i.e. ask whether the check would have
 *           fired had the plan actually asked for unequal windows.
 * Check 8 — a synthetic sentence with a bare >50% change cue and no caveat.
 * Without this, a clean replay cannot be told apart from a check that is
 * structurally unable to fire on the shapes these answers actually produce.
 */
function mutationProbe(r: Resp, roster: Map<string, string>): Set<CheckName> {
  const fired = new Set<CheckName>();
  const tables = [r.tableData, ...(r.cards ?? []).map((c) => c.tableData)];
  for (const rows of tables) {
    if (!rows?.length) continue;
    const idx = rows.findIndex((row) => TOTAL_ROW_PROBE.test(probeLabel(row)));
    if (idx >= 0) {
      for (const key of Object.keys(rows[idx]!)) {
        const raw = rows[idx]![key];
        const n = typeof raw === "number" ? raw : Number(String(raw ?? "").replace(/[^\d.-]/g, ""));
        if (!Number.isFinite(n) || n === 0 || String(raw).includes("%")) continue;
        const copy = rows.map((row) => ({ ...row }));
        copy[idx]![key] = typeof raw === "number" ? n * 1.12 : String(raw).replace(String(n), (n * 1.12).toFixed(2));
        if (checkTotalRow(copy, "probe", []).length) fired.add("1 total-row");
      }
    }
    for (const key of Object.keys(rows[0]!)) {
      if (!SHARE_COL_PROBE.test(key)) continue;
      const bodyIdx = rows.findIndex((row) => !TOTAL_ROW_PROBE.test(probeLabel(row)));
      if (bodyIdx < 0) continue;
      const raw = rows[bodyIdx]![key];
      const n = Number(String(raw ?? "").replace(/[^\d.-]/g, ""));
      if (!Number.isFinite(n) || n < 7) continue;
      const copy = rows.map((row) => ({ ...row }));
      copy[bodyIdx]![key] = `${(n - 7).toFixed(1)}%`;
      if (checkShareColumn(copy, "probe", []).length) fired.add("2 share-sum");
    }
    for (const ratio of findRatioColumns(numericRows(rows))) {
      const stated = ratio.scale === 100 ? `${ratio.unweighted.toFixed(1)}%` : Math.round(ratio.unweighted).toLocaleString("en-US");
      if (checkAverageOfAverages(`The average was ${stated}.`, "probe", [ratio]).length) fired.add("3 avg-of-avgs");
    }
    // Check 5 — copy one body row's numeric, non-percent cell onto two other
    // body rows so three DIFFERENT entities share one value.
    const body5 = rows.filter((row) => !TOTAL_ROW_PROBE.test(probeLabel(row)));
    if (body5.length >= 3) {
      for (const key of Object.keys(rows[0]!)) {
        const raw = body5[0]![key];
        const n = typeof raw === "number" ? raw : Number(String(raw ?? "").replace(/[^\d.-]/g, ""));
        if (!Number.isFinite(n) || Math.abs(n) < 100 || String(raw).includes("%")) continue;
        const copy = rows.map((row) => ({ ...row }));
        const idxs = rows.map((row, i) => (body5.includes(row) ? i : -1)).filter((i) => i >= 0).slice(0, 3);
        for (const i of idxs) copy[i]![key] = raw;
        if (checkFlatBreakdown(copy, "probe").length) fired.add("5 flat-breakdown");
        break;
      }
    }
    // Check 6 — a ratio/share column's body cells forced to 0%/100% only.
    if (body5.length >= 3) {
      for (const key of Object.keys(rows[0]!)) {
        if (!RATIO_COL_PROBE.test(key) && !SHARE_COL_PROBE.test(key)) continue;
        if (!body5.every((row) => String(row[key] ?? "").includes("%"))) continue;
        const copy = rows.map((row) => ({ ...row }));
        let flip = false;
        for (const row of copy) {
          if (!TOTAL_ROW_PROBE.test(probeLabel(row))) {
            row[key] = flip ? "100.0%" : "0.0%";
            flip = !flip;
          }
        }
        if (checkDegenerateRates(copy, "probe").length) fired.add("6 degenerate-rates");
      }
    }
  }
  const prose = [r.answer ?? "", r.supportingData ?? "", ...(r.cards ?? []).map((c) => c.answer ?? "")].join("\n");
  const uncovered = {
    roster,
    narrowText: "",
    cardText: "",
    coverage: { all: false, ids: new Set<string>() },
    alreadyFlagged: new Set<string>(),
    gatheredNames: new Set<string>(),
  };
  if (checkEntityAttribution(prose, "probe", uncovered).length) fired.add("4 attribution");

  // Check 7 — synthesize a same-shape CURRENT/BASELINE pair (shift 0 and
  // shift > 0, an actual before/after relationship) with different lastNDays,
  // paired with a synthetic comparison sentence (the real prose may not have
  // one at all, so a synthetic sentence is the only way to ask "would the
  // check fire IF the plan and the prose lined up this way").
  if (r.lastMetricCalls?.length) {
    const base = r.lastMetricCalls[0]!;
    const current: ValidatorCall = { ...base, dateRange: { lastNDays: 7 } };
    const baseline: ValidatorCall = { ...base, dateRange: { lastNDays: 14, offsetDays: 14 } };
    if (checkComparisonWindows([current, baseline], ["This week's figure changed vs last week."]).length) fired.add("7 windows");
  }
  // Check 8 — a bare >50% change cue with no caveat in the same sentence.
  if (checkLargeSwings("Net sales grew 62.4% versus the period before.", "probe").length) fired.add("8 swings(advisory)");
  return fired;
}

function replay(r: Resp, roster: Map<string, string>): { check: CheckName; text: string }[] {
  const out: { check: CheckName; text: string }[] = [];
  const push = (check: CheckName, texts: string[]) => out.push(...texts.map((text) => ({ check, text })));
  const tables: [string, Record<string, unknown>[] | null | undefined][] = [["tableData", r.tableData]];
  (r.cards ?? []).forEach((c, i) => tables.push([`card ${i + 1} tableData`, c.tableData]));

  for (const [label, rows] of tables) {
    // groupCounts is [] — the gathered block is not in the transcript (see header).
    push("1 total-row", checkTotalRow(rows, label, []));
    push("2 share-sum", checkShareColumn(rows, label, []));
    push("5 flat-breakdown", checkFlatBreakdown(rows, label));
    push("6 degenerate-rates", checkDegenerateRates(rows, label));
  }

  const ratios = tables.flatMap(([, rows]) => findRatioColumns(numericRows(rows)));
  if (ratios.length) {
    push("3 avg-of-avgs", checkAverageOfAverages(r.answer ?? "", "answer", ratios));
    if (r.supportingData) push("3 avg-of-avgs", checkAverageOfAverages(r.supportingData, "supportingData", ratios));
    (r.cards ?? []).forEach((c, i) =>
      push("3 avg-of-avgs", checkAverageOfAverages(c.answer ?? "", `card ${i + 1} answer`, ratios)),
    );
  }

  if (r.lastMetricCalls?.length) {
    const alreadyFlagged = new Set(
      recordedFindings(r)
        .map((f) => /states "(.+?)"/.exec(f)?.[1])
        .filter((t): t is string => t !== undefined),
    );
    // narrowText/cardText/gatheredNames are empty: not recorded. The replay is
    // therefore stricter than production, never looser.
    const opts = {
      roster,
      narrowText: "",
      cardText: "",
      coverage: coverageOf(r.lastMetricCalls),
      alreadyFlagged,
      gatheredNames: new Set<string>(),
    };
    push("4 attribution", checkEntityAttribution(r.answer ?? "", "answer", opts));
    if (r.supportingData) push("4 attribution", checkEntityAttribution(r.supportingData, "supportingData", opts));
    (r.cards ?? []).forEach((c, i) =>
      push("4 attribution", checkEntityAttribution(c.answer ?? "", `card ${i + 1} answer`, opts)),
    );
  }

  const userVisibleTexts = [
    r.answer ?? "",
    r.supportingData ?? "",
    ...(r.cards ?? []).map((c) => c.answer ?? ""),
    ...(r.tableData ?? []).flatMap((row) => Object.values(row).map(String)),
  ];
  if (r.lastMetricCalls?.length) {
    push("7 windows", checkComparisonWindows(r.lastMetricCalls, userVisibleTexts));
  }
  // Check 8 is advisory in production (never a `findings` entry — see
  // checkLargeSwings' doc) and is replayed here for visibility only.
  push("8 swings(advisory)", checkLargeSwings(r.answer ?? "", "answer"));
  if (r.supportingData) push("8 swings(advisory)", checkLargeSwings(r.supportingData, "supportingData"));
  (r.cards ?? []).forEach((c, i) => push("8 swings(advisory)", checkLargeSwings(c.answer ?? "", `card ${i + 1} answer`)));

  return out;
}

/** storeCoverage is internal to the validator; mirror it over the recorded calls. */
function coverageOf(calls: ValidatorCall[]): { all: boolean; ids: Set<string> } {
  const ids = new Set<string>();
  for (const c of calls) {
    for (const d of c.dimension ?? []) if (/store/i.test(d)) return { all: true, ids };
    for (const g of c.rawSpec?.preAggregate?.groupBy ?? []) if (/store/i.test(g)) return { all: true, ids };
    for (const f of [...(c.filters ?? []), ...(c.populationFilters ?? []), ...(c.rawSpec?.filters ?? [])]) {
      if (!/store/i.test(f.column ?? "")) continue;
      const op = (f.op ?? "eq").toLowerCase();
      if (op !== "eq" && op !== "in") return { all: true, ids };
      for (const v of Array.isArray(f.value) ? f.value : [f.value]) {
        if (typeof v === "string" || typeof v === "number") ids.add(String(v).trim().toLowerCase());
      }
    }
  }
  return { all: false, ids };
}

// ── Main ─────────────────────────────────────────────────────────────────────
const roster = storeRoster();
const args = process.argv.slice(2);
const runsRoot = join(REPO, "eval/ask-munim/runs");
const runDirs = args.length
  ? args
  : readdirSync(runsRoot)
      .filter((d) => /^2026-09-1[05]-/.test(d))
      .map((d) => join(runsRoot, d))
      .filter((d) => statSync(d).isDirectory());

let totalReplayed = 0;
let totalSkipped = 0;
const totalBefore = new Map<string, number>();
const totalNew = new Map<CheckName, number>();
const totalEligible = new Map<CheckName, number>();
const totalProbe = new Map<CheckName, number>();
const rows: string[] = [];

for (const dir of runDirs.sort()) {
  const tdirs = transcriptDirs(dir);
  if (!tdirs.length) {
    console.log(`\n== ${basename(dir)}\n   no transcripts found`);
    continue;
  }
  let replayed = 0;
  let skipped = 0;
  const before = new Map<string, number>();
  const fired = new Map<CheckName, number>();
  const eligible = new Map<CheckName, number>();
  const probed = new Map<CheckName, number>();
  const newLines: string[] = [];

  for (const tdir of tdirs) {
    for (const file of readdirSync(tdir).filter((f) => f.endsWith(".json") && f !== "summary.json")) {
      let t: Record<string, unknown>;
      try {
        t = JSON.parse(readFileSync(join(tdir, file), "utf-8")) as Record<string, unknown>;
      } catch {
        skipped++;
        continue;
      }
      const id = (t.id as string | undefined) ?? file.replace(/\.json$/, "");
      const responses = responsesOf(t);
      if (!responses.length) {
        skipped++;
        continue;
      }
      for (const [ti, resp] of responses.entries()) {
        replayed++;
        for (const f of recordedFindings(resp)) {
          const k = kindOf(f);
          before.set(k, (before.get(k) ?? 0) + 1);
        }
        for (const { check, text } of replay(resp, roster)) {
          fired.set(check, (fired.get(check) ?? 0) + 1);
          newLines.push(`   [${check}] ${id}${responses.length > 1 ? ` turn ${ti}` : ""}: ${text}`);
        }
        for (const c of eligibility(resp, roster)) eligible.set(c, (eligible.get(c) ?? 0) + 1);
        for (const c of mutationProbe(resp, roster)) probed.set(c, (probed.get(c) ?? 0) + 1);
      }
    }
  }

  totalReplayed += replayed;
  totalSkipped += skipped;
  for (const [k, v] of before) totalBefore.set(k, (totalBefore.get(k) ?? 0) + v);
  for (const [k, v] of fired) totalNew.set(k, (totalNew.get(k) ?? 0) + v);
  for (const [k, v] of eligible) totalEligible.set(k, (totalEligible.get(k) ?? 0) + v);
  for (const [k, v] of probed) totalProbe.set(k, (totalProbe.get(k) ?? 0) + v);

  const beforeStr = [...before.entries()].map(([k, v]) => `${k}=${v}`).join(", ") || "none";
  const newStr = CHECK_NAMES.map((c) => `${c}=${fired.get(c) ?? 0}`).join(", ");
  console.log(`\n== ${basename(dir)}`);
  console.log(`   replayed ${replayed} answers (${skipped} skipped: no response payload)`);
  console.log(`   findings BEFORE (as recorded by the run): ${beforeStr}`);
  console.log(`   findings NEW    (the four C6 checks):     ${newStr}`);
  console.log(`   answers each check examined:              ${ELIGIBLE_NAMES.map((c) => `${c}=${eligible.get(c) ?? 0}`).join(", ")}`);
  console.log(`   of those, fired once mutated:             ${ELIGIBLE_NAMES.map((c) => `${c}=${probed.get(c) ?? 0}`).join(", ")}`);
  for (const line of newLines) console.log(line);
  rows.push(
    `| ${basename(dir)} | ${replayed} | ${skipped} | ${before.get("grounding") ?? 0} | ${before.get("format") ?? 0} | ` +
      CHECK_NAMES.map((c) => `${fired.get(c) ?? 0} / ${eligible.get(c) ?? 0}`).join(" | ") +
      " |",
  );
}

console.log("\n" + "=".repeat(78));
console.log(`TOTAL: ${totalReplayed} answers replayed, ${totalSkipped} skipped`);
console.log(`BEFORE (recorded): ${[...totalBefore.entries()].map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
console.log(`NEW    (C6):       ${CHECK_NAMES.map((c) => `${c}=${totalNew.get(c) ?? 0}`).join(", ")}`);
console.log(`EXAMINED:          ${ELIGIBLE_NAMES.map((c) => `${c}=${totalEligible.get(c) ?? 0}`).join(", ")}`);
console.log(`MUTATION PROBE:    ${ELIGIBLE_NAMES.map((c) => `${c}=${totalProbe.get(c) ?? 0}`).join(", ")}`);
console.log("\nMarkdown rows (fired / examined):");
console.log("| run | replayed | skipped | before: grounding | before: format | " + CHECK_NAMES.join(" | ") + " |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const r of rows) console.log(r);
