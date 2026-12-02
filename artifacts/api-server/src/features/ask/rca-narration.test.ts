/**
 * RCA narration rule (agent-engine integration item 6, 15-Sep-2026): the
 * answer prompt says "narrate the investigation's verified hypotheses; never
 * state as the cause a driver the investigation left unverified or caveated"
 * — as a STATIC rule (inside the cached prefix) and, in code, as a
 * cause-eligibility tag on every hypothesis, driver and steered step of the
 * investigation block. Pure: no DB, no data service, no LLM.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));
vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("@workspace/db", () => ({ pool: {}, db: {} }));

import { buildSystemPrompt } from "./pipeline-steps.js";
import { investigationBlock, causeEligibility, driverStanding, hypothesisStanding, RCA_BUDGETS, type Investigation, type DriverCheck, type Hypothesis } from "./rca-engine.js";
import { gatheredDataBlock, UNVERIFIED_TAG, type MetricResult } from "./metric-tool.js";
import { markSupportingEvidence } from "./agent-engine.js";

const RULE = "17. RCA NARRATION";

function commonPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

describe("rule 17 lives in the static head of the answer prompt", () => {
  it("is present, and sits before the first per-question byte so the cache prefix is unchanged between questions", () => {
    const a = buildSystemPrompt("STORES-A", "SNAP", "CONTEXT-A", "PLANNER-A", undefined, undefined, ["v4_trading_day"], "GATHERED-A");
    const b = buildSystemPrompt("STORES-A", "SNAP", "CONTEXT-B", "PLANNER-B", "ACTIVE-B", "SUMMARY-B", ["order_lines"], "GATHERED-B");
    const at = a.indexOf(RULE);
    expect(at).toBeGreaterThan(0);
    const flat = a.replace(/\s+/g, " ").toLowerCase();
    expect(flat).toContain("narrate the investigation's verified hypotheses");
    expect(flat).toContain("never state as the cause a driver, hypothesis, segment or steered step the investigation left unverified");
    expect(at + 200).toBeLessThan(commonPrefixLength(a, b));
  });
});

const hyp = (rank: number, verdict?: "supported" | "refuted" | "inconclusive", pct = 50): Hypothesis => ({
  rank,
  statement: `store_id: "s${rank}" accounts for ~${pct}% of the drop`,
  dimension: "store_id",
  contributorKey: `s${rank}`,
  ...(verdict ? { verification: { verdict, contributionPct: pct, detail: "filtered re-measure" } } : {}),
});
const driver = (name: string, over: Partial<DriverCheck>): DriverCheck => ({
  metric: `v4_trading_day.${name}`,
  displayName: name,
  kind: "component",
  direction: "same",
  relationship: "r",
  current: 90,
  prior: 100,
  pctChange: -10,
  status: "ok",
  ...over,
});
const inv = (over: Partial<Investigation> = {}): Investigation => ({
  primaryMetric: "v4_trading_day.net_sales",
  window: "2026-08-03 vs 2026-08-02",
  totalDelta: { current: 80, prior: 100, delta: -20, pctChange: -20 },
  dimensionsScanned: [],
  dimensionsSkipped: [],
  hypotheses: [hyp(1, "supported", 60), hyp(2, "inconclusive", 15), hyp(3, "refuted", 3), hyp(4)],
  outcome: "explained",
  priorsUsed: 0,
  budgets: RCA_BUDGETS,
  driverChecks: [
    driver("bills", { anomalous: true, expected: 100, deviationPct: -10 }), // same-direction anomalous → eligible
    driver("avg_bill_value", { anomalous: false, pctChange: -1 }), // within range → ruled out
    driver("stockout_rate", { direction: "inverse", anomalous: true, pctChange: -30 }), // inverse driver FALLING cannot explain a fall → unverified
    driver("incremental_revenue", { anomalous: undefined }), // no baseline → unverified
    driver("footfall_proxy", { status: "unavailable", current: null, prior: null, pctChange: null }),
  ],
  ...over,
});

describe("cause-eligibility is decided in code and tagged on every line", () => {
  it("only a SUPPORTED hypothesis is cause-eligible; inconclusive and untested are unverified; refuted is ruled out", () => {
    const i = inv();
    expect(hypothesisStanding(i.hypotheses[0]!, i)).toBe("cause-eligible");
    expect(hypothesisStanding(i.hypotheses[1]!, i)).toBe("unverified");
    expect(hypothesisStanding(i.hypotheses[2]!, i)).toBe("ruled-out");
    expect(hypothesisStanding(i.hypotheses[3]!, i)).toBe("unverified");
    const block = investigationBlock(i);
    expect(block).toContain('1. [CAUSE-ELIGIBLE] store_id: "s1"');
    expect(block).toContain('2. [UNVERIFIED — not cause-eligible] store_id: "s2"');
    expect(block).toContain('3. [RULED OUT] store_id: "s3"');
    expect(block).toContain('4. [UNVERIFIED — not cause-eligible] store_id: "s4"');
  });

  it("a driver is cause-eligible only when anomalous vs its own baseline AND direction-consistent; within range is ruled out; no baseline or wrong-way is unverified", () => {
    const i = inv();
    const d = i.driverChecks!;
    expect(driverStanding(d[0]!, i)).toBe("cause-eligible");
    expect(driverStanding(d[1]!, i)).toBe("ruled-out");
    expect(driverStanding(d[2]!, i)).toBe("unverified");
    expect(driverStanding(d[3]!, i)).toBe("unverified");
    expect(driverStanding(d[4]!, i)).toBe("unverified");
    const block = investigationBlock(i);
    expect(block).toContain("[CAUSE-ELIGIBLE] bills");
    expect(block).toContain("[RULED OUT] avg_bill_value");
    expect(block).toContain("[UNVERIFIED — not cause-eligible] stockout_rate");
    expect(block).toContain("[UNVERIFIED — not cause-eligible] incremental_revenue");
    expect(block).toContain("ONLY to the driver(s) tagged CAUSE-ELIGIBLE");
  });

  it("the block ends with the engine's own list of what may and may not be named as the cause", () => {
    const ce = causeEligibility(inv());
    expect(ce.eligible).toEqual(['hypothesis 1: store_id="s1"', "driver bills"]);
    expect(ce.ruledOut).toEqual(['hypothesis 3: store_id="s3"', "driver avg_bill_value"]);
    expect(ce.unverified).toEqual(['hypothesis 2: store_id="s2"', 'hypothesis 4: store_id="s4"', "driver stockout_rate", "driver incremental_revenue", "driver footfall_proxy"]);
    const block = investigationBlock(inv());
    expect(block).toContain('CAUSE-ELIGIBLE EVIDENCE (decided by the engine, not by you): hypothesis 1: store_id="s1"; driver bills.');
    expect(block).toContain("UNVERIFIED (mention only as unverified, never as the cause):");
    expect(block).toContain("RULED OUT (state as ruled out):");
    expect(block).toContain("only CAUSE-ELIGIBLE items, never an UNVERIFIED one (rule 17)");
  });

  it("with nothing verified the block says the cause is not established", () => {
    const block = investigationBlock(inv({ hypotheses: [hyp(1, "inconclusive", 15)], driverChecks: [driver("bills", { anomalous: false })], outcome: "inconclusive" }));
    expect(block).toContain("CAUSE-ELIGIBLE EVIDENCE (decided by the engine, not by you): NONE — the cause is not established.");
  });

  it("under the deviation policy nothing is cause-eligible, even a supported hypothesis or an anomalous driver", () => {
    const i = inv({ rcaReason: "deviation", outcome: "partial" });
    expect(causeEligibility(i).eligible).toEqual([]);
    const block = investigationBlock(i);
    expect(block).not.toContain("[CAUSE-ELIGIBLE]");
    expect(block).toContain("NONE — the cause is not established");
  });

  it("a steered step is tagged like a hypothesis", () => {
    const i = inv({
      steps: [
        { index: 1, probe: { id: "drill|store_id=s1|category", kind: "drill", description: "d", target: "category" }, reason: "r", calls: 2, finding: { verdict: "supported", contributionPct: 40, detail: "x" } },
        { index: 2, probe: { id: "baseline|store_id=s1", kind: "baseline", description: "b" }, reason: "r", calls: 1, finding: { verdict: "inconclusive", contributionPct: 5, detail: "y" } },
      ],
      steering: { calls: 2, probes: 2, executorCalls: 3, stoppedBecause: "stop" },
    });
    const block = investigationBlock(i);
    expect(block).toContain("1. [CAUSE-ELIGIBLE] [drill]");
    expect(block).toContain("2. [UNVERIFIED — not cause-eligible] [baseline]");
    expect(causeEligibility(i).eligible).toContain("step 1: drill|store_id=s1|category");
  });
});

describe("guard 2 — agent-gathered evidence is supporting context, never a cause (lat-wf-rca)", () => {
  // lat-wf-rca, 15-Sep final: "Why did checkout conversion drop last week?"
  // The investigation verified two hypotheses (utm_source=google, browser=
  // Samsung Internet). Beside it the agent ran payment_failure_rate itself —
  // overall and by gateway — and the answer called CCAvenue's failures a
  // "compounding" cause. Those results must reach the answer tagged exactly
  // as an unverified investigation item is.
  const rcaInv = inv({
    primaryMetric: "fact_web_event.checkout_to_purchase_rate",
    window: "2026-07-26 → 2026-08-01 vs the 7 days before",
    totalDelta: { current: 76.02, prior: 77.21, delta: -1.19, pctChange: -1.5 },
    hypotheses: [
      { rank: 1, statement: 'utm_source: "google" accounts for most of the drop', dimension: "utm_source", contributorKey: "google", verification: { verdict: "supported", contributionPct: 58, detail: "filtered re-measure" } },
      { rank: 2, statement: 'browser: "Samsung Internet" accounts for part of the drop', dimension: "browser", contributorKey: "Samsung Internet", verification: { verdict: "supported", contributionPct: 31, detail: "filtered re-measure" } },
    ],
    driverChecks: [],
  });
  const agentLedger: MetricResult[] = [
    { call: { table: "fact_web_event", metric: "checkout_to_purchase_rate", dateRange: { lastNDays: 7 } }, status: "ok", value: 76.02, label: "Checkout → Purchase Rate (%) (last 7d)" },
    { call: { table: "fact_web_event", metric: "payment_failure_rate", dateRange: { lastNDays: 7 } }, status: "ok", value: 25.11, label: "Payment Failure Rate, Sessions (%) (last 7d)" },
    { call: { table: "fact_web_event", metric: "payment_failure_rate", dateRange: { lastNDays: 7, offsetDays: 7 } }, status: "ok", value: 22.44, label: "Payment Failure Rate, Sessions (%) (7 days earlier)" },
    { call: { table: "fact_web_event", metric: "payment_failure_rate", dimension: ["payment_gateway"], dateRange: { lastNDays: 7 } }, status: "ok", series: [{ payment_gateway: "CCAvenue", value: 39.59 }, { payment_gateway: "Razorpay", value: 18.2 }], label: "Payment Failure Rate, Sessions (%) by payment_gateway (last 7d)" },
    { call: { table: "fact_web_event", metric: "payment_failed_sessions", dimension: ["nope"] }, status: "error", errorKind: "plan", reason: "bad dimension", label: "x" },
  ];

  it("the hand-off stamps every successful agent result supporting — and nothing on a non-causal turn with no investigation", () => {
    const marked = markSupportingEvidence(agentLedger, { causal: true, investigation: rcaInv })!;
    expect(marked).toHaveLength(4);
    expect(marked.every((r) => r.evidenceRole === "supporting")).toBe(true);
    expect(markSupportingEvidence(agentLedger, { causal: false, investigation: null })).toBeUndefined();
    // An investigation on record is enough, even when the causal flag is off.
    expect(markSupportingEvidence(agentLedger, { causal: false, investigation: rcaInv })).toHaveLength(4);
    // Idempotent: a second hand-off (a revision pass) re-stamps nothing.
    expect(markSupportingEvidence(marked, { causal: true, investigation: rcaInv })).toBeUndefined();
  });

  it("the answer's evidence block tags each of them with rule 17's own UNVERIFIED wording, and only the investigation's verified items are CAUSE-ELIGIBLE", () => {
    const marked = markSupportingEvidence(agentLedger, { causal: true, investigation: rcaInv })!;
    const block = gatheredDataBlock([...marked, agentLedger[4]!])!;
    expect(UNVERIFIED_TAG).toBe("[UNVERIFIED — not cause-eligible]");
    expect(block).toContain(`[d1] ${UNVERIFIED_TAG} Payment Failure Rate, Sessions (%) (last 7d): 25.11`);
    expect(block).toContain(`[d3] ${UNVERIFIED_TAG} Payment Failure Rate, Sessions (%) by payment_gateway (last 7d):`);
    expect(block).toContain("[d4] x: FAILED"); // a failed call states no figure, so it carries no tag
    expect(block).toContain(`Results tagged ${UNVERIFIED_TAG} were gathered OUTSIDE the root-cause investigation: they are SUPPORTING CONTEXT, not verified causes (rule 17).`);
    expect(block).toContain('never as the cause, a contributing or "compounding" factor');
    // The investigation block and the evidence block use one tag, so rule 17 reads them alike.
    const invText = investigationBlock(rcaInv);
    expect(invText).toContain('CAUSE-ELIGIBLE EVIDENCE (decided by the engine, not by you): hypothesis 1: utm_source="google"; hypothesis 2: browser="Samsung Internet".');
    expect(causeEligibility(rcaInv).eligible.join(" ")).not.toContain("payment");
  });

  it("the workflow's own results are untouched: no stamp, no tag, no supporting footer", () => {
    const block = gatheredDataBlock(agentLedger)!;
    expect(block).not.toContain(UNVERIFIED_TAG);
    expect(block).not.toContain("gathered OUTSIDE the root-cause investigation");
  });
});
