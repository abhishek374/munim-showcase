/**
 * Anomaly-gate backtest — replays the gate over real data-service calls for
 * a sweep of anchor days. Zero LLM cost.
 *
 *   v1  computeAnomalyCheck's math (weekday-matched median, trimmed spread,
 *       the 4 % floor) under the threshold variants that were compared on
 *       29-Aug (E_trim15f4 is what ships).
 *   v2  POST /data/anomaly-gate (.agents/specs/anomaly-gate-v2.md): the
 *       backtest-chosen baseline, the metric-typed test, and the store
 *       slices — so a "masked" day (scope normal, a store flagged) is
 *       counted, which v1 structurally cannot see.
 *
 * Run (data service on DATA_SERVICE_URL, default http://127.0.0.1:8091; tsx
 * because schema.ts imports its generated siblings with .js extensions):
 *   artifacts/api-server/node_modules/.bin/tsx eval/ask-munim/checks/anomaly-gate-backtest.mjs \
 *     [--mode v1|v2|both] [--anchors 21] [--n 1] [--dimension store_id] [--json out.json]
 *
 * Known events on the demo data (edge 2026-08-08): Friendship Day peak on
 * Sat 1 / Sun 2 Aug (up), the post-event drop on Mon 3 Aug (down). The
 * report says whether each gate flagged them, and how many other days each
 * gate flagged (the false-alarm side, given no other ground truth).
 */
import { writeFileSync } from "node:fs";
import { SEMANTIC_LAYER } from "../../../artifacts/api-server/src/features/ask/semantic-layer/schema.ts";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"] : [])).filter(Boolean));
const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://127.0.0.1:8091";
const MODE = args.mode ?? "both";
const N = Number(args.n ?? 1); // window length (days) — the day-over-day case from rca-01
const ANCHORS = Number(args.anchors ?? 21); // sweep this many anchor days back from latest
const HISTORY = 4; // trailing windows feeding v1's typical deviation
const DIMENSION = args.dimension ?? "store_id";
const METRICS = (args.metrics ? args.metrics.split(",") : ["v4_trading_day.net_sales", "v4_trading_day.bills", "v4_trading_day.avg_bill_value", "v4_trading_day.units_sold"]).map((m) => m.split("."));
const KNOWN = { "2026-08-01": "up", "2026-08-02": "up", "2026-08-03": "down" };

function withBaselineWindow(spec, days) {
  if (spec.kind === "simple") return { ...spec, baselineWindow: days };
  if (spec.kind === "ratio") return { ...spec, numerator: withBaselineWindow(spec.numerator, days), denominator: withBaselineWindow(spec.denominator, days) };
  return spec;
}

async function post(path, body) {
  const r = await fetch(`${DATA_SVC}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await r.json();
  if (!r.ok) throw new Error(`${r.status}: ${JSON.stringify(json).slice(0, 160)}`);
  return json;
}
async function metric(spec, dateRange) {
  const body = await post("/data/metric", { spec, dimension: [], filters: [], dateRange, join: null });
  return { value: typeof body.value === "number" ? body.value : null, window: body.meta?.window ?? null };
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const trimmed = (a) => (a.length > 2 ? mean([...a].sort((x, y) => x - y).slice(0, -1)) : mean(a));
const VARIANTS = {
  A_current: (devs) => Math.max(3, 1.5 * mean(devs)),
  B_median: (devs) => Math.max(3, 1.5 * median(devs)),
  D_trim: (devs) => Math.max(4, 1.75 * trimmed(devs)),
  E_trim15f4: (devs) => Math.max(4, 1.5 * trimmed(devs)), // ships
};

// ── v2 profile: the same derivation anomaly-gate.ts makes (spec + unit + declarations) ──
const COUNT_UNITS = new Set(["count", "bills", "units", "orders", "sessions", "visits", "customers", "items", "events", "lines", "skus", "sku", "stores", "transactions", "footfall", "people", "n"]);
function profileFor(table, def) {
  const declared = def.anomalyProfile ?? {};
  let kind = declared.kind;
  if (!kind) {
    const s = def.spec;
    const u = def.unit.toLowerCase();
    if (!table.dateColumn || s.kind === "registry" || s.kind === "store_attr" || s.kind === "not_computable" || s.latestOnly) kind = "level";
    else if (s.kind === "simple") kind = s.aggregation === "COUNT" || s.aggregation === "COUNT_DISTINCT" ? "count" : s.aggregation === "SUM" ? (COUNT_UNITS.has(u) ? "count" : "amount") : "average";
    else {
      const n = s.numerator, d = s.denominator;
      const rate = n.kind === "simple" && d.kind === "simple" && n.table === d.table && n.column === d.column && n.aggregation === d.aggregation && (n.filters ?? []).length > (d.filters ?? []).length;
      kind = rate ? "rate" : "ratio";
    }
  }
  const tp = table.anomalyProfile ?? {};
  // Same rule as profileMetric (anomaly-gate.ts): a dated table without a
  // calendar of its own inherits the first declared one — the business
  // calendar is shared, so festival windows leave every baseline's backtest.
  const calendar = tp.calendarExclusions ?? (table.dateColumn ? Object.values(SEMANTIC_LAYER.tables).find((t) => t.anomalyProfile?.calendarExclusions)?.anomalyProfile.calendarExclusions : undefined);
  return {
    kind,
    seasonality: tp.seasonality ?? "weekly",
    floorPct: declared.floorPct ?? 4,
    minDenominator: declared.minDenominator ?? 30,
    ...(calendar ? { exclusions: calendar } : {}),
    shareFloor: 0.05,
    backtestWindows: 8,
  };
}

const fmt = (v) => (v === null || v === undefined ? "—" : Math.abs(v) >= 1e5 ? `${(v / 1e5).toFixed(2)}L` : Math.abs(v) >= 1000 ? Math.round(v).toString() : Number(v).toFixed(2));
const pct = (v) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);

const report = { generatedAt: new Date().toISOString(), mode: MODE, n: N, anchors: ANCHORS, dimension: DIMENSION, metrics: {} };

for (const [tableKey, metricName] of METRICS) {
  const table = SEMANTIC_LAYER.tables[tableKey];
  const def = table.metrics.find((m) => m.name === metricName);
  const spec = def.spec;
  if (spec.kind === "registry" || spec.kind === "not_computable") continue;
  const out = { rows: [], v1: { flags: 0, known: {} }, v2: { flags: 0, masked: 0, known: {}, baselines: {}, disagree: 0 } };
  report.metrics[`${tableKey}.${metricName}`] = out;

  // Anchor dates: the latest N-day windows, newest first.
  const latest = (await metric(spec, { lastNDays: N })).window;
  const dates = [];
  for (let k = 0; k < ANCHORS; k++) {
    const end = new Date(`${latest.end}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() - k * N);
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - (N - 1));
    dates.push({ start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) });
  }

  // ── v1: observed + expected per anchor offset, one pass ──
  let v1 = null;
  if (MODE !== "v2") {
    const obs = [], exp = [];
    for (let k = 0; k < ANCHORS + HISTORY; k++) {
      obs.push((await metric(spec, { lastNDays: N, offsetPeriods: k })).value);
      exp.push((await metric(withBaselineWindow(spec, N), { lastNDays: N, offsetPeriods: k })).value);
    }
    const dev = obs.map((o, k) => (o !== null && exp[k] ? ((o - exp[k]) / exp[k]) * 100 : null));
    v1 = { obs, exp, dev };
  }

  // ── v2: one scope call + one grouped call per anchor ──
  const profile = profileFor(table, def);
  const v2 = [];
  if (MODE !== "v1" && profile.kind !== "level") {
    for (const w of dates) {
      const dateRange = { start: w.start, end: w.end };
      let scope = null, rows = [];
      try {
        const s = await post("/data/anomaly-gate", { spec, filters: [], dimension: [], dateRange, profile });
        scope = s.status === "ok" ? s.scope : null;
        if (DIMENSION && profile.kind !== "average") {
          const g = await post("/data/anomaly-gate", { spec, filters: [], dimension: [DIMENSION], dateRange, profile });
          rows = g.status === "ok" ? g.rows ?? [] : [];
        }
      } catch (err) {
        scope = { error: String(err.message ?? err) };
      }
      v2.push({ scope, rows });
    }
  }

  console.log(`\n=== ${tableKey}.${metricName} (n=${N}, ${ANCHORS} anchors, kind ${profile.kind}, ${profile.seasonality}) ===`);
  const head = ["date", "observed", "v1 exp", "v1 dev", ...(v1 ? Object.keys(VARIANTS).map((v) => (v === "E_trim15f4" ? "v1 SHIP" : v)) : []), "v2 exp", "v2 dev", "v2 baseline", "runner-up", "v2 test", "v2 FLAG", "slices FLAG", "masked"];
  console.log(head.join(" | "));
  const flags1 = Object.fromEntries(Object.keys(VARIANTS).map((v) => [v, 0]));
  for (let k = 0; k < ANCHORS; k++) {
    const d = dates[k].end;
    const rowOut = { date: d };
    let cells = [d];
    if (v1) {
      const hist = v1.dev.slice(k + 1, k + 1 + HISTORY).filter((x) => x !== null).map(Math.abs);
      const ok = v1.dev[k] !== null && hist.length >= 2;
      cells.push(fmt(v1.obs[k]), fmt(v1.exp[k]), pct(v1.dev[k]));
      rowOut.observed = v1.obs[k];
      rowOut.v1 = { expected: v1.exp[k], deviationPct: v1.dev[k], flagged: null };
      for (const [v, fn] of Object.entries(VARIANTS)) {
        if (!ok) { cells.push("n/a"); continue; }
        const th = fn(hist);
        const hit = Math.abs(v1.dev[k]) > th;
        if (hit) flags1[v]++;
        if (v === "E_trim15f4") {
          rowOut.v1.flagged = hit;
          rowOut.v1.threshold = th;
          if (hit) out.v1.flags++;
          if (KNOWN[d]) out.v1.known[d] = { flagged: hit, direction: v1.dev[k] > 0 ? "up" : "down", expectedDirection: KNOWN[d] };
        }
        cells.push(`${hit ? "FLAG" : "ok"} ${th.toFixed(1)}`);
      }
    } else {
      cells.push("", "", "");
    }
    const g = v2[k];
    if (g && g.scope && !g.scope.error) {
      const s = g.scope;
      const flaggedSlices = g.rows.filter((r) => r.flagged);
      const material = flaggedSlices.filter((r) => s.expected ? Math.abs(r.impact ?? 0) >= 0.1 * Math.abs(s.expected) : true);
      const masked = !s.flagged && material.length > 0;
      if (s.flagged) out.v2.flags++;
      if (masked) out.v2.masked++;
      if (s.baseline?.disagree) out.v2.disagree++;
      out.v2.baselines[s.baseline?.chosen ?? "none"] = (out.v2.baselines[s.baseline?.chosen ?? "none"] ?? 0) + 1;
      if (KNOWN[d]) out.v2.known[d] = { flagged: s.flagged, direction: s.direction, expectedDirection: KNOWN[d], deviationPct: s.deviationPct, baseline: s.baseline?.chosen };
      rowOut.v2 = {
        expected: s.expected, deviationPct: s.deviationPct, baseline: s.baseline?.chosen, runnerUp: s.baseline?.runnerUp, disagree: s.baseline?.disagree,
        noiseBandPct: s.baseline?.noiseBandPct, test: s.test, statistic: s.statistic, pValue: s.pValue, flagged: s.flagged, volume: s.volume,
        slicesFlagged: flaggedSlices.map((r) => ({ key: r.key, deviationPct: r.deviationPct, impact: r.impact, pAdj: r.pAdj })), masked,
      };
      if (!v1) { cells.push(fmt(s.observed)); rowOut.observed = s.observed; }
      cells.push(fmt(s.expected), pct(s.deviationPct), `${s.baseline?.chosen ?? "—"} ±${(s.baseline?.noiseBandPct ?? 0).toFixed(0)}%`, `${s.baseline?.runnerUp ?? "—"}${s.baseline?.disagree ? " (disagrees)" : ""}`, `${s.test}${s.statistic !== null && s.statistic !== undefined ? ` ${s.statistic}` : ""}`, s.volume !== "ok" ? s.volume : s.flagged ? `FLAG ${s.direction}` : "ok", flaggedSlices.length ? flaggedSlices.map((r) => `${r.key} ${pct(r.deviationPct)}`).join(",") : "—", masked ? "MASKED" : "");
    } else if (g) {
      cells.push(`error: ${g.scope?.error ?? "no scope"}`);
    }
    out.rows.push(rowOut);
    console.log(cells.join(" | "));
  }
  if (v1) console.log("v1 flag counts by variant:", JSON.stringify(flags1));
  if (v2.length) console.log(`v2: ${out.v2.flags} scope flags, ${out.v2.masked} masked days (scope normal, a ${DIMENSION} flagged with ≥10% impact), baselines chosen ${JSON.stringify(out.v2.baselines)}, runner-up disagreed on ${out.v2.disagree} days`);
  const known = Object.keys(KNOWN).filter((d) => dates.some((w) => w.end === d));
  if (known.length) {
    console.log("known events:");
    for (const d of known) {
      const a = out.v1.known[d], b = out.v2.known[d];
      console.log(`  ${d} (${KNOWN[d]}): v1 ${a ? (a.flagged ? `FLAG ${a.direction}` : "missed") : "n/a"} · v2 ${b ? (b.flagged ? `FLAG ${b.direction} (${pct(b.deviationPct)}, ${b.baseline})` : `missed (${pct(b.deviationPct)}, ${b.baseline})`) : "n/a"}`);
    }
  }
}

if (args.json) {
  writeFileSync(args.json, JSON.stringify(report, null, 2));
  console.log(`\nwrote ${args.json}`);
}
