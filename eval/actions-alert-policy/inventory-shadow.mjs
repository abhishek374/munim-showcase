/**
 * Inventory alert-policy shadow diff — HANDOFF-actions-across-boards.md §12
 * Step 1: "Add verdict to the inventory provider's items using method: 'none'
 * tiers, log both bands, and produce a diff table over the last N snapshot
 * days: kind -> old band -> new band, Rs. Expected outcome: small stock-outs
 * drop to needs_look or vanish; large dead-stock lines rise."
 *
 * DEVIATION FROM THE PLAN'S LITERAL WORDING, noted for the record: inventory
 * has no per-day history to sweep — `_inventory_base()` (data-service v3.py)
 * builds ONE latest-snapshot frame, not a dated series the way trading_day is
 * (the anomaly-gate-backtest.mjs pattern this script otherwise follows sweeps
 * 21 ANCHOR days because trading_day has that history; inventory_snapshot
 * does not). So this is a single-snapshot shadow diff, not a multi-day sweep.
 * It still fulfils the intent: real data service, zero LLM, zero DB, safe to
 * run from a worktree with the data service on 8091.
 *
 * Broader than a literal replay of /inventory/summary: that endpoint already
 * caps candidates per kind (stockout top 3, transfer top 2, dead-stock top 2,
 * return-exposure top 2) before ranking, which hides exactly the cases the
 * plan calls out ("large dead-stock lines rise" implies lines currently
 * outside the summary's own top-2). This script instead pulls the FULL
 * candidate pool from each detail endpoint (/stockouts, /transfers,
 * /dead-stock, /return-exposure) and scores every row, so the diff shows the
 * whole population the new policies would rank, not just what the old
 * per-kind head(N) truncation already let through.
 *
 * Run:
 *   node --experimental-strip-types eval/actions-alert-policy/inventory-shadow.mjs
 * Needs the data service on DATA_SERVICE_URL (default http://127.0.0.1:8091).
 */
import { severityFor } from "../../artifacts/api-server/src/features/actions/severity.ts";

const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://127.0.0.1:8091";
const BASE = `${DATA_SVC}/data/v3/inventory`;

async function getJson(path) {
  const r = await fetch(`${BASE}${path}`);
  const body = await r.json();
  if (!r.ok) throw new Error(`${path} -> ${r.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

// ── Today's live logic, copied verbatim from
// artifacts/web/src/features/actions/providers/inventory-aging.ts, so
// the "old" column in the diff is exactly what a user sees today, not a
// paraphrase of it. ────────────────────────────────────────────────────────
const KIND_SEVERITY = { stockout: "act_today", "dead-stock": "needs_look", transfer: "worth_knowing" };
const RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR = 25_000;
function oldSeverity(kind, impactInr) {
  if (kind === "return-exposure") return impactInr >= RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR ? "act_today" : "needs_look";
  return KIND_SEVERITY[kind];
}

// ── New declarative policies, copied verbatim from the alertPolicies added
// to schema.ts's stockout_risk_per_day / dead_stock_value / transfer_freeable
// / return_exposure_value MetricDefs (v4_inventory_snapshot, fact_returns).
// Not imported directly to keep this script independent of the semantic
// layer's runtime module graph (business-targets.generated.js etc.) — the
// values are kept in exact sync with schema.ts by inspection; a future
// server-side scanner (Phase 1b) would read these live off the registry. ──
const POLICIES = {
  stockout: { windowDays: 7, direction: "up", baseline: { method: "none" }, impact: { kind: "value" }, materiality: { minImpactInr: 7_000 } },
  "dead-stock": { windowDays: 1, direction: "up", baseline: { method: "none" }, impact: { kind: "value" }, materiality: { minImpactInr: 20_000 } },
  transfer: { windowDays: 1, direction: "up", informational: true, baseline: { method: "none" }, impact: { kind: "value" }, materiality: { minImpactInr: 10_000 } },
  "return-exposure": { windowDays: 1, direction: "up", baseline: { method: "none" }, impact: { kind: "value" }, materiality: { minImpactInr: 8_500 } },
};

function newSeverity(kind, rawImpactInr) {
  const policy = POLICIES[kind];
  // §9.3 rule 2: normalise a per-day value to "at stake over the policy's
  // window" before gating on materiality — only stockout's riskPerDayInr is
  // a per-day rate; the others are already point-in-time totals.
  const normalizedImpactInr = kind === "stockout" ? rawImpactInr * policy.windowDays : rawImpactInr;
  const result = severityFor(policy, {
    table: "v4_inventory_snapshot", metric: kind, dimension: null, key: null,
    windowDays: policy.windowDays, observed: rawImpactInr, expected: null,
    deviationPct: null, spreadPct: null, sev: null,
    impactInr: normalizedImpactInr, method: "none",
  });
  return { severity: result?.severity ?? "(not emitted)", normalizedImpactInr };
}

function row(kind, name, rawImpactInr) {
  const old = oldSeverity(kind, rawImpactInr);
  const { severity: neu, normalizedImpactInr } = newSeverity(kind, rawImpactInr);
  return { kind, name, rawImpactInr, normalizedImpactInr, old, new: neu, agree: old === neu };
}

async function main() {
  const rows = [];

  const stockouts = await getJson("/stockouts?section=out");
  for (const r of stockouts.out) {
    rows.push(row("stockout", `${r.name} @ ${r.storeId}`, r.riskPerDayInr));
  }

  const transfers = await getJson("/transfers?page_size=200");
  for (const r of transfers.rows) {
    rows.push(row("transfer", `${r.name}: ${r.fromStoreId} -> ${r.toStoreId}`, r.valueReleasedInr));
  }

  const dead = await getJson("/dead-stock");
  for (const r of [...dead.storeDead.rows, ...dead.networkDead.rows]) {
    rows.push(row("dead-stock", `${r.name} @ ${r.storeId}`, r.invValue));
  }

  // The /return-exposure detail endpoint (and the return-exposure block
  // inside /summary) is new on the just-merged feat/return-exposure-tile
  // branch. A data service process started before that merge 404s here —
  // degrade to a clear warning rather than crashing the whole diff, since
  // stockout/dead-stock/transfer are still fully checkable against it.
  try {
    const exposure = await getJson("/return-exposure");
    for (const r of exposure.rows) {
      rows.push(row("return-exposure", r.name, r.exposureInr));
    }
  } catch (e) {
    console.warn(`\n[skipping return-exposure] ${e.message}`);
    console.warn("Restart the data service to pick up feat/return-exposure-tile and re-run for full coverage.\n");
  }

  rows.sort((a, b) => b.rawImpactInr - a.rawImpactInr);

  console.log(`Inventory alert-policy shadow diff — ${rows.length} candidate rows, snapshot date ${stockouts.date ?? dead.date}\n`);
  console.log("kind             | old band     | new band       | agree | Rs raw       | name");
  console.log("-".repeat(110));
  for (const r of rows) {
    console.log(
      `${r.kind.padEnd(16)} | ${r.old.padEnd(12)} | ${r.new.padEnd(14)} | ${r.agree ? "  y  " : "  n  "} | ${r.rawImpactInr.toFixed(0).padStart(11)} | ${r.name.slice(0, 50)}`,
    );
  }

  console.log("\n=== Summary by kind ===");
  for (const kind of ["stockout", "dead-stock", "transfer", "return-exposure"]) {
    const kindRows = rows.filter((r) => r.kind === kind);
    if (kindRows.length === 0) continue;
    const agree = kindRows.filter((r) => r.agree).length;
    const disagree = kindRows.length - agree;
    const bandCounts = (band) => kindRows.filter((r) => r.new === band).length;
    console.log(
      `${kind.padEnd(16)} n=${kindRows.length}, agree=${agree}, disagree=${disagree} ` +
        `| new bands: act_today=${bandCounts("act_today")} needs_look=${bandCounts("needs_look")} ` +
        `worth_knowing=${bandCounts("worth_knowing")} not_emitted=${bandCounts("(not emitted)")}`,
    );
  }

  console.log("\n=== Disagreements (old != new), for review ===");
  for (const r of rows.filter((r) => !r.agree)) {
    console.log(`  ${r.kind.padEnd(16)} ${r.name.slice(0, 50).padEnd(52)} Rs ${r.rawImpactInr.toFixed(0).padStart(9)}  ${r.old} -> ${r.new}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
