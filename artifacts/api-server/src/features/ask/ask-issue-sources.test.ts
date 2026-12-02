/**
 * The code-made texts the issue check flagged, fixed at their source
 * (5-Oct-2026): the anomaly gate's verdict in owner words, brand vocabulary
 * in follow-ups, and the settling line with the brand's own refund-lag share
 * (the data service is mocked — no network). The "Next, compare these
 * figures…" close and the custom-formula note are pinned in ask-batch1/2 and
 * capability-honesty.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseCapabilities } from "../../lib/capabilities.js";
import { applyCapabilityHonesty, salesWording } from "./capability-honesty.js";
import { plainGateVerdict } from "./owner-text.js";
import { checkLocalizedAnswer, TOTAL_NORMAL_RE } from "./anomaly-gate.js";
import { asksAboutNormality, gateLeadRepair } from "./answer-conventions.js";
import {
  claimsSettling,
  clearSettlingCache,
  parseRefundLag,
  refundLagQuery,
  settlingFromDay,
  settlingLine,
} from "./settling-line.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";

const CAPS = parseCapabilities(
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);
const STORES = parseCapabilities({ ...JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")), flags: { has_physical_stores: true } });

describe("the anomaly gate's verdict in owner words (fix3 / fix5 J17)", () => {
  const FIX5 =
    "Net Sales from bill lines (₹) overall over 2026-09-01 → 2026-09-30 was WITHIN its normal range: ₹14.6L vs expected ₹12.0L (+21.6%; noise band ±49.7%). September net sales reached ₹14.60L, down 1.7% (-₹25.0K) from August's ₹14.85L.\n\nConvention: discounts and sales are ex-GST.";

  it("rewrites the engine's wording, keeps every figure and the verdict phrase", () => {
    const out = plainGateVerdict(FIX5);
    expect(out.split(". ")[0]).toBe("Net Sales for 1 Sep – 30 Sep 2026 was within its normal range: ₹14.6L against an expected ₹12.0L (+21.6%; normal range ±49.7%)");
    expect(out).not.toMatch(/WITHIN|bill lines|\(₹\)|→|noise band/);
    for (const f of ["₹14.6L", "₹12.0L", "+21.6%", "±49.7%", "₹14.60L", "-₹25.0K", "₹14.85L"]) expect(out).toContain(f);
    expect(out).toMatch(/\n\nConvention: discounts and sales are ex-GST\.$/);
    expect(TOTAL_NORMAL_RE.test(out)).toBe(true);
  });

  it("fix3's 'observed at' form and a single day", () => {
    expect(plainGateVerdict("Net Sales from bill lines (₹) overall over 2026-09-01 → 2026-09-30 was WITHIN its normal range, observed at ₹14.6L vs expected ₹12.0L (+21.6%).")).toBe(
      "Net Sales for 1 Sep – 30 Sep 2026 was within its normal range, at ₹14.6L against an expected ₹12.0L (+21.6%).",
    );
    expect(plainGateVerdict("Orders on 2026-10-01 was OUTSIDE its normal range: 177 vs expected 120 (+47.5%).")).toBe(
      "Orders on 1 Oct 2026 was outside its normal range: 177 against an expected 120 (+47.5%).",
    );
  });

  it("leaves text with no verdict, and code-built lines, untouched", () => {
    const plain = "Net sales were ₹4.15L over 2026-09-25 → 2026-10-01.\n\nWindow: 25 Sep – 1 Oct 2026.";
    expect(plainGateVerdict(plain)).toBe(plain);
  });

  it("still moves a verdict that leads a comparison answer (gateLeadRepair reads the same phrase)", () => {
    const q = "How did September sales compare with August?";
    expect(asksAboutNormality(q)).toBe(false);
    const moved = gateLeadRepair(plainGateVerdict(FIX5), q);
    expect(moved.startsWith("September net sales reached ₹14.60L")).toBe(true);
    expect(checkLocalizedAnswer).toBeTypeOf("function");
  });
});

describe("follow-ups in the brand's vocabulary (salesVocabulary, no-stores brand)", () => {
  it("'average bill value' reads AOV and bills read orders for a no-stores brand", () => {
    expect(salesWording("What is the average bill value by hour of the day?", CAPS)).toBe("What is the AOV by hour of the day?");
    expect(salesWording("How many bills did we get on Sunday?", CAPS)).toBe("How many orders did we get on Sunday?");
    expect(salesWording("Avg bill by category last week?", CAPS)).toBe("AOV by category last week?");
    expect(salesWording("Which day had the highest bill count?", CAPS)).toBe("Which day had the highest order count?");
  });

  it("a store brand and legacy mode keep the chain's words", () => {
    expect(salesWording("What is the average bill value by hour of the day?", STORES)).toBe("What is the average bill value by hour of the day?");
    expect(salesWording("What is the average bill value by hour of the day?", null)).toBe("What is the average bill value by hour of the day?");
  });

  it("applyCapabilityHonesty rewrites the follow-ups and notes it", () => {
    const r = { answer: "Orders peak at 12 PM (223 orders).", followUps: ["What is the average bill value by hour of the day?"], tableData: null, chartData: null } as unknown as AskResult;
    const notes = applyCapabilityHonesty(r, CAPS);
    expect(r.followUps).toEqual(["What is the AOV by hour of the day?"]);
    expect(notes.some((n) => /brand's vocabulary/.test(n))).toBe(true);
  });
});

describe("the settling line (a number from the brand's data, computed in the data service)", () => {
  beforeEach(() => clearSettlingCache());
  const reaching = [{ status: "ok", window: { start: "2026-09-01", end: "2026-10-01" } }] as unknown as MetricResult[];
  const ANSWER = "Returns were ₹42.1K in September; days from 17 Sep are still settling.\n\nWindow: 1 – 30 Sep 2026.";
  const reply = (refunds: number, within: number) => vi.fn(async () => new Response(JSON.stringify({ series: [{ refunds, within }] }), { status: 200 }));

  it("adds one line with the share, when the answer says days are still settling", async () => {
    const fetcher = reply(200, 156);
    const line = await settlingLine(ANSWER, reaching, "2026-10-01", CAPS, fetcher as unknown as typeof fetch);
    expect(line).toBe("Settling: orders from 17 Sep can still change — over the last 90 days, 78% of refunds arrived within 15 days of the order.");
    const body = JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, { body: string }])[1].body));
    expect(body.spec.kind).toBe("derived");
    expect(body.spec.query).toEqual(refundLagQuery());
  });

  it("no claim, legacy mode, a claim no window supports, or no refunds: no line", async () => {
    const fetcher = reply(200, 156);
    expect(await settlingLine("Returns were ₹42.1K in September.", reaching, "2026-10-01", CAPS, fetcher as unknown as typeof fetch)).toBeNull();
    expect(await settlingLine(ANSWER, reaching, "2026-10-01", null, fetcher as unknown as typeof fetch)).toBeNull();
    const oldWindow = [{ status: "ok", window: { start: "2026-08-01", end: "2026-08-31" } }] as unknown as MetricResult[];
    expect(await settlingLine(ANSWER, oldWindow, "2026-10-01", CAPS, fetcher as unknown as typeof fetch)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await settlingLine(ANSWER, reaching, "2026-10-01", CAPS, reply(0, 0) as unknown as typeof fetch)).toBeNull();
  });

  it("a failed query adds nothing and never throws", async () => {
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await settlingLine(ANSWER, reaching, "2026-10-01", CAPS, down as unknown as typeof fetch)).toBeNull();
  });

  it("the pieces: the claim is read from prose only; the first settling day; the reply", () => {
    expect(claimsSettling("Window: these figures may still change.")).toBe(false);
    expect(claimsSettling("Figures from 17 Sep may still change.")).toBe(true);
    expect(settlingFromDay("2026-10-01")).toBe("2026-09-17");
    expect(parseRefundLag({ series: [{ refunds: 3, within: 2 }] })).toEqual({ refunds: 3, within: 2, pct: 67 });
    expect(parseRefundLag({ series: [{ refunds: 3, within: 5 }] })).toBeNull();
    expect(parseRefundLag({})).toBeNull();
  });
});
