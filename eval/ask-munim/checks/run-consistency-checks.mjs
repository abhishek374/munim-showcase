#!/usr/bin/env node
/**
 * Phase 8c — three code-verified consistency checks (no LLM judge). Run
 * manually against LOCAL servers only (api 8080, data service 8091) — never
 * the live deployed app, per the repo's standing rule.
 *
 * Env: MUNIM_EVAL_EMAIL / MUNIM_EVAL_PASSWORD (same account the eval
 * workflow uses), optionally API_BASE / DATA_SERVICE_BASE to override the
 * default local ports.
 *
 * Usage: node eval/ask-munim/checks/run-consistency-checks.mjs
 * Exit code: 0 if all three PASS, 1 if any FAIL.
 */
import { longFetch as fetch, describeError } from "../long-fetch.mjs"; // built-in fetch gives up at 300 s, and these asks have no timeout of their own

const API_BASE = process.env.API_BASE ?? "http://localhost:8080";
const DATA_SERVICE_BASE = process.env.DATA_SERVICE_BASE ?? "http://localhost:8091";
const EMAIL = process.env.MUNIM_EVAL_EMAIL;
const PASSWORD = process.env.MUNIM_EVAL_PASSWORD;

for (const [name, base] of [["API_BASE", API_BASE], ["DATA_SERVICE_BASE", DATA_SERVICE_BASE]]) {
  if (!base.includes("localhost") && !base.includes("127.0.0.1")) {
    console.error(`Refusing to run: ${name} must be a localhost URL, got "${base}". Never point this at the live deployed app.`);
    process.exit(1);
  }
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

async function ask(body) {
  const res = await fetch(`${API_BASE}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`/api/ask ${res.status}: ${await res.text()}`);
  return res.json();
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const results = [];

function report(name, pass, evidence) {
  results.push({ name, pass, evidence });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}`);
  console.log(`  ${evidence}`);
}

async function checkDeterminism() {
  const question = "Which store earns the most per square foot?";
  const [a, b] = await Promise.all([
    ask({ question, context: null }),
    ask({ question, context: null }),
  ]);
  const tablesEqual = deepEqual(a.tableData, b.tableData);
  const chartsEqual = deepEqual(a.chartData, b.chartData);
  const pass = tablesEqual && chartsEqual;
  report(
    "1. Determinism (same question twice → identical tables/charts)",
    pass,
    pass
      ? `tableData and chartData were deep-equal across two independent calls`
      : `MISMATCH — a.tableData=${JSON.stringify(a.tableData)} b.tableData=${JSON.stringify(b.tableData)} a.chartData=${JSON.stringify(a.chartData)} b.chartData=${JSON.stringify(b.chartData)}`,
  );
}

async function checkCrossSurface() {
  const [metricRes, summaryRes] = await Promise.all([
    fetch(`${DATA_SERVICE_BASE}/data/metric`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        // v4_trading_day.net_sales — the same spec the pulse summary runs.
        spec: {
          kind: "simple",
          table: "agg_trading_day",
          aggregation: "SUM",
          column: "net_sales_inr",
          filters: [{ column: "grain_level", op: "eq", value: "store" }],
        },
        dateRange: { lastNDays: 1 },
      }),
    }),
    fetch(`${DATA_SERVICE_BASE}/data/v3/pulse/network-summary`),
  ]);
  if (!metricRes.ok) throw new Error(`/data/metric ${metricRes.status}: ${await metricRes.text()}`);
  if (!summaryRes.ok) throw new Error(`/data/v3/pulse/network-summary ${summaryRes.status}: ${await summaryRes.text()}`);
  const metric = await metricRes.json();
  const summary = await summaryRes.json();
  const pass = metric.value === summary.totalSalesYesterday;
  report(
    "2. Cross-surface consistency (/data/metric total === /data/v3/pulse/network-summary)",
    pass,
    `metric.value=${metric.value} summary.totalSalesYesterday=${summary.totalSalesYesterday}`,
  );
}

async function checkTypedBoardIntent() {
  const res = await ask({ question: "Make me a board of dead stock by store", context: null });
  const noInvestigation = res.investigation === undefined || res.investigation === null;
  const attachableOrErrored =
    res.boardCard?.attachable === true ||
    (Array.isArray(res.boardCard?.errors) && res.boardCard.errors.length > 0);
  const intentIsBoard = res.intent === "board";
  const pass = noInvestigation && attachableOrErrored && intentIsBoard;
  report(
    "3. Typed board intent (\"make me a board…\" resolves board intent)",
    pass,
    `investigation=${JSON.stringify(res.investigation)} boardCard=${JSON.stringify(res.boardCard)} intent=${res.intent}`,
  );
}

try {
  console.log(`Consistency checks against api=${API_BASE} data-service=${DATA_SERVICE_BASE}\n`);
  await login();
  await checkDeterminism();
  await checkCrossSurface();
  await checkTypedBoardIntent();
} catch (err) {
  console.error(`\nERROR running checks: ${describeError(err)}`);
  process.exit(1);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
process.exit(failed.length > 0 ? 1 : 0);
