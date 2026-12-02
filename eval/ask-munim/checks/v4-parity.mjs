/**
 * v4 parity check — Ask's metric layer vs the board, one universe.
 *
 * For every metric Ask can now compute from the v4 universe, assert that the
 * number the metric executor returns (POST /data/metric, the path Ask's planner
 * drives) EQUALS the number the board tile renders. Same computation, same
 * source — so the two can never disagree. This is the deterministic core of the
 * migration's acceptance test (no Gemini, no LLM judge): if a registry function
 * ever drifts from its board tile, this fails.
 *
 * Run against LOCAL servers only:
 *   node eval/ask-munim/checks/v4-parity.mjs
 * Optional DATA_SERVICE_BASE overrides http://localhost:8091.
 */
const DS = process.env.DATA_SERVICE_BASE ?? "http://localhost:8091";

async function metric(spec, dimension) {
  const r = await fetch(`${DS}/data/metric`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spec, ...(dimension ? { dimension } : {}) }),
  });
  if (!r.ok) throw new Error(`/data/metric ${r.status}: ${await r.text()}`);
  const b = await r.json();
  return b.series ?? b.value;
}

async function board(path) {
  const r = await fetch(`${DS}${path}`);
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

const reg = (fn) => ({ kind: "registry", fn });
const eq = (a, b) => Math.abs(Number(a) - Number(b)) < 0.5; // integer-rupee / count parity

async function main() {
  const sb = await board("/data/v3/inventory/stat-band");
  const dead = await board("/data/v3/inventory/dead-stock");
  const sc = (await board("/data/v3/inventory/scorecard")).weeks.at(-1);
  const idx = await board("/data/v3/inventory/index?salesWindow=7");

  const cases = [
    // stat-band tile
    ["capital_in_stock", await metric(reg("capital_in_stock")), sb.capitalInStock.value],
    ["frozen_capital", await metric(reg("frozen_capital")), sb.frozenCapital.value],
    ["transfer_freeable", await metric(reg("transfer_freeable")), sb.freeableByTransfer.value],
    ["stockouts_on_sellers", await metric(reg("stockouts_on_sellers")), sb.stockoutsOnSellers.count],
    ["stockout_risk_per_day", await metric(reg("stockout_risk_per_day")), sb.stockoutsOnSellers.riskPerDay],
    ["days_of_cover", await metric(reg("days_of_cover")), sb.capitalInStock.daysCover],
    // dead-stock tile
    ["dead_stock_value", await metric(reg("dead_stock_value")), dead.storeDead.value + dead.networkDead.value],
    // scorecard tile (latest week)
    ["gmroi", await metric(reg("gmroi")), sc.gmroi],
    ["turns", await metric(reg("turns")), sc.turns],
    ["aged_pct", await metric(reg("aged_pct")), sc.agedPct],
    ["stockout_rate", await metric(reg("stockout_rate")), sc.stockoutRatePct],
  ];

  // Grouped cases: frozen by perishability, dead by kind, index by a category.
  const byPer = await metric(reg("frozen_capital"), ["is_perishable"]);
  const per = (v) => Number(byPer.find((r) => r.is_perishable === v)?.value ?? 0);
  cases.push(["frozen_capital[perishable]", per(true), sb.frozenCapital.perishable]);
  cases.push(["frozen_capital[evergreen]", per(false), sb.frozenCapital.evergreen]);

  const byKind = await metric(reg("dead_stock_value"), ["dead_kind"]);
  const kind = (k) => Number(byKind.find((r) => r.dead_kind === k)?.value ?? 0);
  cases.push(["dead_stock_value[network]", kind("network"), dead.networkDead.value]);

  const idxMetric = await metric(reg("inventory_to_sales_index"), ["category"]);
  const firstCat = idx.rows[0];
  const idxOf = (c) => Number(idxMetric.find((r) => r.category === c)?.value ?? NaN);
  cases.push([`inventory_to_sales_index[${firstCat.category}]`, idxOf(firstCat.category), firstCat.index]);

  let failed = 0;
  console.log("metric".padEnd(30), "Ask (/data/metric)".padEnd(20), "board".padEnd(20), "match");
  for (const [name, ask, brd] of cases) {
    const ok = eq(ask, brd);
    if (!ok) failed++;
    console.log(name.padEnd(30), String(ask).padEnd(20), String(brd).padEnd(20), ok ? "✓" : "✗ MISMATCH");
  }
  console.log(`\n${cases.length - failed}/${cases.length} parity checks passed.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("v4-parity check errored:", e.message);
  process.exit(2);
});
