/**
 * Draft metrics on the user's yes (draft-metric-offer.ts): which answers
 * carry an offer, which replies count as a yes, and that saving files ONE
 * pending metric_request with the draft. The ledger is mocked — no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ledger = vi.hoisted(() => ({
  findOpenMetricRequestForKey: vi.fn(),
  createMetricRequest: vi.fn(),
}));
vi.mock("./rawspec-gap-ledger.js", () => ledger);

import type { MetricCall } from "./metric-tool.js";
import { shapeOf } from "./rawspec-gap.js";
import {
  plainFormula,
  draftOfferFor,
  draftOfferLine,
  isDraftSaveReply,
  offerFromStoredAnswer,
  saveDraftMetric,
  stripDraftClaims,
} from "./draft-metric-offer.js";

describe("stripDraftClaims — only code speaks about saving a draft (prod, 5-Oct)", () => {
  it("removes the model's own save sentences, keeps the answer", () => {
    const prod =
      "Over the last 7 days, web led with 2.81 units per bill. The app can save this proposed definition (`SUM(units) / COUNT(bills)`) as a draft metric upon your confirmation.\n\nWindow: 2 – 8 Aug 2026.";
    expect(stripDraftClaims(prod)).toBe("Over the last 7 days, web led with 2.81 units per bill.\n\nWindow: 2 – 8 Aug 2026.");
    const dup = "Koramangala was highest at ₹506.34. The app can save this definition to the dictionary as a draft metric upon your confirmation.";
    expect(stripDraftClaims(dup)).toBe("Koramangala was highest at ₹506.34.");
  });

  it("leaves answers that do not mention saving alone, and never empties one", () => {
    const plain = "Net sales were ₹91.1L, up 4% on last week.";
    expect(stripDraftClaims(plain)).toBe(plain);
    const only = "I can save this as a draft metric.";
    expect(stripDraftClaims(only)).toBe(only);
  });
});

const named = { table: "v4_trading_day", metric: "net_sales" } as unknown as MetricCall;
const raw = {
  table: "v4_trading_day",
  rawSpec: { table: "v4_trading_day", aggregation: "SUM", column: "discount_inr", divideBy: { aggregation: "SUM", column: "bills" } },
} as unknown as MetricCall;
const upload = { table: "upload_9e84aa0b1c2d", rawSpec: { table: "upload_9e84aa0b1c2d", aggregation: "SUM", column: "target" } } as unknown as MetricCall;
const Q = "Add a new metric to the dictionary: average discount per bill";

beforeEach(() => {
  vi.clearAllMocks();
  ledger.findOpenMetricRequestForKey.mockResolvedValue(null);
  ledger.createMetricRequest.mockImplementation(async (input: Record<string, unknown>) => ({ id: "req-1", ...input, status: "pending" }));
});

describe("draftOfferFor — which answers offer to save a formula", () => {
  it("offers the first formula no metric covers, as a draft", () => {
    const offer = draftOfferFor([named, raw], Q)!;
    expect(offer.key).toContain("SUM(discount_inr)");
    // The real table the formula reads (v4_trading_day lives in agg_trading_day).
    expect(offer.tableName).toBe(shapeOf(raw)!.table);
    expect(offer.draft.kind).toBe("ratio");
    expect(offer.question).toBe(Q);
  });

  it("offers nothing for registered metrics only, or for a file the user attached", () => {
    expect(draftOfferFor([named], Q)).toBeNull();
    expect(draftOfferFor([upload], Q)).toBeNull();
    expect(draftOfferFor(undefined, Q)).toBeNull();
  });

  it("the offer line asks for a yes; an already-saved formula says so instead", () => {
    const offer = draftOfferFor([raw], Q)!;
    expect(draftOfferLine(offer)).toContain('Reply "save it as a draft metric"');
    expect(draftOfferLine({ ...offer, alreadySaved: true })).toContain("already saved as a draft metric");
  });
});

describe("plainFormula — the owner reads the definition, not the reviewer's tail", () => {
  it("a custom formula shows its own definition", () => {
    const draft = {
      name: "avg_discount_per_bill",
      displayName: "Avg Discount Per Bill",
      formulaDescription:
        "Average discount per bill (₹), computed as total discount given divided by total bills. — custom formula composed in Ask over agg_trading_day (a derived query; its steps are in spec.derived.shape)",
      unit: "INR",
      kind: "registry" as const,
      spec: { table: "agg_trading_day", aggregation: "DERIVED", column: "avg_discount_per_bill", derived: { name: "Avg discount per bill", definition: "total discount given divided by total bills.", hash: "f41c33db36", shape: {} } },
    };
    expect(plainFormula(draft)).toBe("total discount given divided by total bills");
    const offer = { key: "k", tableName: "agg_trading_day", draft, question: "q" };
    expect(draftOfferLine(offer)).not.toContain("spec.derived");
    expect(draftOfferLine(offer)).toContain("(total discount given divided by total bills)");
  });

  it("without a definition, the description up to the reviewer-facing tail", () => {
    const offer = draftOfferFor([raw], Q)!;
    expect(plainFormula(offer.draft)).toBe(offer.draft.formulaDescription.split(" — ")[0]!.trim().replace(/[.\s]+$/, ""));
  });
});

describe("isDraftSaveReply — only a yes saves", () => {
  it.each([
    "yes",
    "Yes, save it as a draft metric",
    "save it as a draft metric",
    "keep it for future use",
    "ok please do",
    "reuse it",
    "save this formula",
  ])("yes: %s", (m) => expect(isDraftSaveReply(m)).toBe(true));

  it.each([
    "no",
    "don't save it",
    "save it to the board",
    "add this to the pulse",
    "save this as a skill",
    "what about last month?",
    "show it by store instead",
    "",
  ])("not a yes: %s", (m) => expect(isDraftSaveReply(m)).toBe(false));
});

describe("offerFromStoredAnswer — the previous answer's live offer", () => {
  it("reads a stored offer and ignores one already saved or malformed", () => {
    const offer = draftOfferFor([raw], Q)!;
    expect(offerFromStoredAnswer({ answer: "…", draftMetricOffer: offer })?.key).toBe(offer.key);
    expect(offerFromStoredAnswer({ draftMetricOffer: { ...offer, alreadySaved: true } })).toBeNull();
    expect(offerFromStoredAnswer({ draftMetricOffer: { key: 1 } })).toBeNull();
    expect(offerFromStoredAnswer({ answer: "no offer" })).toBeNull();
    expect(offerFromStoredAnswer(null)).toBeNull();
  });
});

describe("saveDraftMetric — files one pending request with the draft", () => {
  it("creates the request with the draft, the question and who said yes", async () => {
    const offer = draftOfferFor([raw], Q)!;
    const out = await saveDraftMetric(offer, "user-1");
    expect(out.status).toBe("saved");
    expect(out.reply).toContain(`Saved "${offer.draft.displayName}" as a draft metric`);
    expect(out.reply).toContain("Metric Dictionary → Drafts");
    expect(ledger.createMetricRequest).toHaveBeenCalledWith({
      metricName: offer.draft.displayName,
      tableName: shapeOf(raw)!.table,
      requestType: "add_metric",
      description: Q,
      sourceGapKey: offer.key,
      draft: offer.draft,
      submittedBy: "user-1",
    });
  });

  it("never files a second request for a formula already pending", async () => {
    ledger.findOpenMetricRequestForKey.mockResolvedValueOnce({ id: "req-0", metricName: "Avg discount", draft: null });
    const out = await saveDraftMetric(draftOfferFor([raw], Q)!, "user-1");
    expect(out.status).toBe("already-saved");
    expect(out.requestId).toBe("req-0");
    expect(ledger.createMetricRequest).not.toHaveBeenCalled();
  });
});
