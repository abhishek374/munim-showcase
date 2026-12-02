#!/usr/bin/env node
/**
 * Targeted regression for the "table referenced 2+ turns back" gap documented
 * in .agents/specs/CURRENT_STATE.md §2/§3.1: `buildActiveContextBlock`
 * (ask-service.ts) used to inline only the SINGLE most recent answer's
 * table/chart into a follow-up's prompt. A question whose table was shown
 * two turns back — still well within the 8-message verbatim history window —
 * degraded to prose-only recall ("that breakdown isn't itemized"), because
 * only `[...prior].reverse().find(...)` (the single latest munim answer) fed
 * ACTIVE CONTEXT.
 *
 * Design note (read before "fixing" a failing run): the model always has the
 * option to silently RE-RUN the same underlying metric query instead of
 * using memory, and the executor is deterministic (see README "Known
 * findings" — same numbers every time), so a live black-box test cannot
 * cleanly prove "the answer came from ACTIVE CONTEXT" vs "the model
 * recomputed it fresh." That's fine: the actual production bug (see the
 * README's 2026-08-15 finding, the same shape as this one) was never wrong
 * numbers — it was REFUSAL ("isn't itemized," "isn't available") despite the
 * data being fully recomputable. So this check's real signal is (a) no
 * refusal/hedge language and (b) the specific entity asked about — chosen
 * because it is NOT named anywhere in turn 1's own prose summary, only in
 * its table rows — gets a correct, confident, specific answer. Whether that
 * answer came from ACTIVE CONTEXT or a fresh recompute doesn't matter to the
 * user; both are "Munim didn't forget its own breakdown."
 *
 * Turn 1 — a question that reliably returns a per-store table where the
 *          prose only calls out the extremes (top/bottom), leaving most rows
 *          "seen" only in tableData, not prose.
 * Turn 2 — a deliberately unrelated follow-up, to push turn 1 one slot
 *          further back in activeContext's recency ordering.
 * Turn 3 — asks specifically about a store from turn 1's table that was NOT
 *          named in turn 1's prose (picked dynamically from the real
 *          response, not hardcoded) — answerable without a refusal only if
 *          turn 1's actual rows (not just its prose recap) are still
 *          reachable two turns later.
 *
 * PASS = turn 3 names the entity in question and states a value numerically
 * consistent with turn 1's real table (parsed ₹K/L/Cr-aware), with no
 * "isn't itemized / don't have that" disclaimer.
 *
 * Usage:
 *   MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node \
 *     eval/ask-munim/checks/run-active-context-decay-check.mjs [--api http://localhost:PORT] [--out path.json]
 *
 * LOCAL servers only (refuses anything but localhost/127.0.0.1).
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { longFetch as fetch, describeError } from "../long-fetch.mjs"; // built-in fetch gives up at 300 s whatever the signal says
import { dirname } from "node:path";
import { newThread as freshThread } from "../fresh-thread.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean),
);
const API_BASE = args.api ?? process.env.API_BASE ?? "http://localhost:8080";
const EMAIL = process.env.MUNIM_EVAL_EMAIL;
const PASSWORD = process.env.MUNIM_EVAL_PASSWORD;
const OUT = args.out ?? null;

if (!API_BASE.includes("localhost") && !API_BASE.includes("127.0.0.1")) {
  console.error(`Refusing to run: API_BASE must be localhost, got "${API_BASE}". Never point this at the live app.`);
  process.exit(1);
}
if (!EMAIL || !PASSWORD) {
  console.error("MUNIM_EVAL_EMAIL and MUNIM_EVAL_PASSWORD must be set.");
  process.exit(1);
}

let cookie = "";
async function login() {
  const res = await fetch(`${API_BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("login succeeded but no session cookie was returned");
  cookie = setCookie.split(";")[0];
}
// A thread no concurrent harness can be handed — see ../fresh-thread.mjs.
const newThread = (ctx) => freshThread({ api: API_BASE, cookie, ctx: ctx ?? null });
async function ask(body) {
  const t0 = Date.now();
  const res = await fetch(`${API_BASE}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
    // Flex (GEMINI_SERVICE_TIER=flex on the server under test): minutes per Gemini call.
    signal: AbortSignal.timeout((process.env.GEMINI_SERVICE_TIER || "flex") === "flex" ? 1_800_000 : 180_000),
  });
  const elapsedMs = Date.now() - t0;
  const json = await res.json().catch(() => ({ error: `non-JSON ${res.status}` }));
  if (!res.ok) throw new Error(`/api/ask ${res.status}: ${JSON.stringify(json)}`);
  return { json, elapsedMs };
}

/** ₹1.19L / ₹36.9K / ₹4.53L / ₹1.2Cr / ₹1,246.90 → a plain number, or null. */
function parseInrAmount(text) {
  const m = String(text).match(/₹\s*([\d,]+(?:\.\d+)?)\s*(Cr|L|K)?/i);
  if (!m) return null;
  const num = Number(m[1].replace(/,/g, ""));
  if (Number.isNaN(num)) return null;
  const mult = { cr: 1e7, l: 1e5, k: 1e3 }[m[2]?.toLowerCase()] ?? 1;
  return num * mult;
}
/** All ₹-amounts found in a string of prose, parsed to plain numbers. */
function allInrAmounts(text) {
  const out = [];
  const re = /₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K)?/gi;
  let m;
  while ((m = re.exec(String(text)))) {
    const v = parseInrAmount(m[0]);
    if (v != null) out.push(v);
  }
  return out;
}

/** Store/entity name column + currency-value column from a tableData row shape. */
function pickColumns(tableData) {
  if (!Array.isArray(tableData) || !tableData.length) return null;
  const row0 = tableData[0];
  const keys = Object.keys(row0);
  const nameKey = keys.find((k) => /store|name|entity|label/i.test(k)) ?? keys.find((k) => typeof row0[k] === "string" && !/₹/.test(String(row0[k])));
  const valueKey = keys.find((k) => /₹/.test(String(row0[k]))) ?? keys.find((k) => k !== nameKey);
  if (!nameKey || !valueKey) return null;
  return { nameKey, valueKey };
}

/** Fall back to chartData (label/value points, per buildActiveContextBlock) when no table came back. */
function rowsFromResponse(res) {
  if (Array.isArray(res.tableData) && res.tableData.length) return { rows: res.tableData, cols: pickColumns(res.tableData) };
  if (Array.isArray(res.chartData) && res.chartData.length) {
    const rows = res.chartData.map((p) => ({ __label: p.label, __value: typeof p.value === "number" ? `₹${p.value}` : p.value }));
    return { rows, cols: { nameKey: "__label", valueKey: "__value" } };
  }
  return { rows: [], cols: null };
}

const DISCLAIMER_PATTERNS = [
  /isn'?t itemi[sz]ed/i,
  /is not itemi[sz]ed/i,
  /don'?t have (that|this) (breakdown|data|information)/i,
  /do not have (that|this) (breakdown|data|information)/i,
  /wasn'?t (specified|provided|itemi[sz]ed)/i,
  /not available in (the )?(current )?(data )?snapshot/i,
  /unable to (identify|recall|determine|find)/i,
  /didn'?t (specify|name|include|show)/i,
  /no (longer|record of|visibility into)/i,
  /can'?t recall/i,
];

async function run() {
  console.log(`Active-context decay check against ${API_BASE}\n`);
  await login();
  const threadId = await newThread(null);

  // ── Turn 1: a per-store table whose prose only calls out the extremes ───
  const q1 = "Which store has the most cash frozen in ageing stock? Show me the full breakdown by store.";
  const { json: r1, elapsedMs: t1ms } = await ask({ question: q1, context: null, threadId });
  const { rows, cols } = rowsFromResponse(r1);
  console.log(`Turn 1 [${t1ms}ms]: "${q1}"`);
  console.log(`  answerType=${r1.answerType} tableRows=${r1.tableData?.length ?? 0} chartPoints=${r1.chartData?.length ?? 0}`);
  if (!cols || !rows.length) {
    console.error("  FAIL (setup): turn 1 did not return a table/chart with an identifiable name+value pair — pick a different seed question for the current dataset.");
    process.exit(1);
  }
  const answerLower = String(r1.answer ?? "").toLowerCase();
  // The whole point: pick a row NOT named in turn 1's own prose, so a correct
  // turn-3 answer can only come from the table itself (recalled or
  // recomputed), never from re-reading turn 1's verbatim prose.
  const hidden = rows.find((r) => !answerLower.includes(String(r[cols.nameKey]).toLowerCase())) ?? rows[Math.floor(rows.length / 2)];
  const hiddenName = String(hidden[cols.nameKey]);
  const rawValue = hidden[cols.valueKey];
  const hiddenGroundTruth = typeof rawValue === "number" ? rawValue : parseInrAmount(rawValue);
  console.log(`  picked hidden entity (not named in turn-1 prose): ${hiddenName} = ${rawValue} (parsed ${hiddenGroundTruth})`);

  // ── Turn 2: deliberately unrelated — pushes turn 1 one slot further back ─
  const q2 = "Separately — what was the network's average bill value yesterday?";
  const { json: r2, elapsedMs: t2ms } = await ask({ question: q2, threadId });
  console.log(`Turn 2 [${t2ms}ms]: "${q2}"`);
  console.log(`  answerType=${r2.answerType}`);

  // ── Turn 3: asks specifically about the hidden entity, across the gap ───
  const q3 = `From the breakdown two questions ago, what was ${hiddenName}'s dead stock value?`;
  const { json: r3, elapsedMs: t3ms } = await ask({ question: q3, threadId });
  console.log(`Turn 3 [${t3ms}ms]: "${q3}"`);
  console.log(`  answer: ${r3.answer}`);

  const answerText = String(r3.answer ?? "");
  const mentionsEntity = answerText.toLowerCase().includes(hiddenName.toLowerCase());
  const hasDisclaimer = DISCLAIMER_PATTERNS.some((re) => re.test(answerText));
  const amounts = allInrAmounts(answerText);
  const tolerance = 0.05; // 5% — allows for rounding (₹1.19L vs ₹1.2L etc.)
  const numberMatches =
    hiddenGroundTruth != null && amounts.some((v) => Math.abs(v - hiddenGroundTruth) / Math.max(hiddenGroundTruth, 1) <= tolerance);
  const pass = mentionsEntity && !hasDisclaimer && numberMatches;

  console.log(`\n[${pass ? "PASS" : "FAIL"}] Turn 3 resolves a specific row from a table referenced two turns back`);
  console.log(`  mentionsEntity=${mentionsEntity} hasDisclaimer=${hasDisclaimer} numberMatches=${numberMatches} (ground truth ${hiddenGroundTruth}, saw ${JSON.stringify(amounts)})`);

  const result = {
    api: API_BASE,
    threadId,
    pass,
    mentionsEntity,
    hasDisclaimer,
    numberMatches,
    hiddenName,
    hiddenGroundTruth,
    turns: [
      { question: q1, answer: r1.answer, answerType: r1.answerType, tableRows: r1.tableData?.length ?? 0, elapsedMs: t1ms },
      { question: q2, answer: r2.answer, answerType: r2.answerType, elapsedMs: t2ms },
      { question: q3, answer: r3.answer, answerType: r3.answerType, elapsedMs: t3ms },
    ],
    usageCentsTotal: [r1, r2, r3].reduce((sum, r) => sum + (r.usage?.estimatedCostCents ?? 0), 0),
    promptTokens: [r1, r2, r3].map((r) => r.usage?.promptTokens ?? null),
    generatedAt: new Date().toISOString(),
  };
  if (OUT) {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(result, null, 2));
    console.log(`\nWrote ${OUT}`);
  }
  process.exit(pass ? 0 : 1);
}

run().catch((err) => {
  console.error(`\nERROR: ${describeError(err)}`);
  process.exit(1);
});
