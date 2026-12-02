/**
 * What Munim is told on the Actions page: the ranked list in words, the one
 * row the user asked from named first, and the reading-surface rule.
 */
import { describe, expect, it } from "vitest";
import type { InsightRow } from "./types.js";
import { actionsCardNumbers, describeActionsRows, parseItemRef, summaryVerdict, wantsFreshInvestigation } from "./ask-context.js";

const row = (over: Partial<InsightRow> & Pick<InsightRow, "ledgerKey" | "itemRefs">): InsightRow => ({
  id: over.ledgerKey,
  source: "declarative-scan",
  status: "ongoing",
  metric: null,
  entity: null,
  windowDays: null,
  target: null,
  signature: null,
  severity: null,
  impactInr: null,
  title: null,
  body: null,
  action: null,
  contextLine: null,
  verdict: null,
  why: null,
  drivers: null,
  relatedKeys: [],
  dataVersion: null,
  investigationMs: null,
  firstSeenAt: "2026-09-05T00:00:00.000Z",
  lastSeenAt: "2026-09-06T00:00:00.000Z",
  investigatedAt: null,
  recoveredAt: null,
  resolvedAt: null,
  reviewVerdict: null,
  reviewedAt: null,
  reviewedBy: null,
  lastSentSignature: null,
  lastSentAt: null,
  ...over,
});
const ref = (boardSlug: string, itemId: string, title: string, severity: InsightRow["itemRefs"][number]["severity"], impactRupees: number) => ({ boardSlug, itemId, title, sourceTileKey: `${boardSlug}:x`, severity, impactRupees });

const ROWS: InsightRow[] = [
  row({ ledgerKey: "entity|store|s10", why: "Bills accounts for the whole move.", verdict: "explained", investigatedAt: "2026-09-05T07:50:18.161Z", target: { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "Yelahanka" }], windowDays: 7, entityLabel: "Yelahanka" }, action: "Ask the store lead what changed on the floor at Yelahanka.", itemRefs: [ref("network-pulse", "store-vs-expected:s10", "Yelahanka took -10.6% against expectation", "act_today", 49_185)] }),
  row({ ledgerKey: "entity|sku|sku-bottles-tumblers-15", itemRefs: [ref("inventory-aging", "stockout:Bottle Graphic is out at Malleshwaram", "Bottle Graphic is out at Malleshwaram", "act_today", 20_695)] }),
  row({ ledgerKey: "lookback|inventory-aging|cover:Bags & Totes:28d", source: "lookback-scan", severity: "act_today", impactInr: 14_825_026, title: "Bags & Totes is -35.1% against its target band over the last 28 days", body: "…", action: "Bring Bags & Totes back inside the cover band.", itemRefs: [ref("inventory-aging", "lookback:cover:Bags & Totes:28d", "Bags & Totes is -35.1% against its target band over the last 28 days", "act_today", 14_825_026)] }),
  row({ ledgerKey: "entity|sku|sku-plush-09", status: "recovered", itemRefs: [ref("inventory-aging", "dead-stock:x", "Soft Plush Panda at Koramangala is dead network-wide", "needs_look", 110_187)] }),
];

describe("describeActionsRows", () => {
  it("lists every open row by band and rupees, names the ledger's next step and whether it was investigated, and skips recovered rows", () => {
    const text = describeActionsRows(ROWS, "all", "Actions across boards");
    expect(text).toContain('The user has "Actions across boards" open');
    expect(text).toContain("EVERY OPEN ITEM (3):");
    const act = text.slice(text.indexOf("ACT TODAY · 3"));
    expect(act.indexOf("Bags & Totes")).toBeLessThan(act.indexOf("Yelahanka"));
    expect(text).toContain("- [network-pulse] Yelahanka took -10.6% against expectation (money involved: ₹49.2k) → Ask the store lead what changed on the floor at Yelahanka. (investigated: explained)");
    expect(text).toContain("- [inventory-aging] Bottle Graphic is out at Malleshwaram (money involved: ₹20.7k)");
    expect(text).not.toContain("Soft Plush Panda");
    expect(text).toContain("Do not propose board edits here");
  });

  it("names the row the user asked from as the subject, with its investigation or the instruction to run one", () => {
    const asked = describeActionsRows(ROWS, "network-pulse|store-vs-expected:s10", "Sales Deep Dive · Yelahanka took -10.6% against expectation");
    expect(asked).toContain('THE ITEM THE USER IS ASKING ABOUT: "Yelahanka took -10.6% against expectation" (act today, board network-pulse, ₹49.2k). Next step on record: Ask the store lead what changed on the floor at Yelahanka. Munim\'s investigation so far: Bills accounts for the whole move.');
    expect(asked).toContain("INVESTIGATION ON RECORD (run 2026-09-05, verdict explained): measured v4_trading_day.net_sales where store_id = Yelahanka over 7 days. Finding: Bills accounts for the whole move. Build on this");
    const fresh = describeActionsRows(ROWS, "actions:inventory-aging|stockout:Bottle Graphic is out at Malleshwaram", "x");
    expect(fresh).toContain("No investigation has run on it yet — if asked why, investigate rather than guess.");
  });

  it("says so when the list is empty", () => {
    expect(describeActionsRows([], "all", "Actions across boards")).toContain("Nothing is outside its normal range today — the list is empty.");
  });
});

describe("actionsCardNumbers — the list as a CARD NUMBERS block the review gate accepts", () => {
  it("one table per band, ranked, with the rupee the pane ranks by and the next step on record", () => {
    const n = actionsCardNumbers(ROWS);
    expect(n.title).toBe("Actions across boards");
    expect(n.asOf).toBe("2026-09-06");
    expect(n.headline).toBe("3 open items across 2 boards, 3 to act on today");
    expect(n.tables).toHaveLength(1);
    expect(n.tables[0]!.label).toBe("ACT TODAY");
    expect(n.tables[0]!.rows[0]).toEqual(["Bags & Totes is -35.1% against its target band over the last 28 days", "inventory-aging", "₹1.48Cr", "Bring Bags & Totes back inside the cover band."]);
    expect(n.tables[0]!.rows[1]).toEqual(["Yelahanka took -10.6% against expectation", "network-pulse", "₹49.2k", "Ask the store lead what changed on the floor at Yelahanka."]);
    expect(n.facts).toEqual(["1 investigated"]);
  });
});

describe("the row's source board and its own detail (6-Sep: richer than a title)", () => {
  it("names the source board with its framing, and states the row's body, basis, drivers and age", () => {
    const rows = [
      ...ROWS,
      row({
        ledgerKey: "lookback|network-pulse|net_sales:s10:7d",
        source: "lookback-scan",
        severity: "needs_look",
        impactInr: 150_000,
        title: "Yelahanka is -8.0% against its forecast over the last 7 days",
        body: "Net Sales (₹): ₹24.6L against ₹26.7L forecast over the last 7 days — the usual swing for a 7-day window is ±1.7%.",
        contextLine: "₹1.5L short over the last 7 days · expectation is the forecast, not last year",
        drivers: [{ label: "Observed", value: "₹24.6L", unit: "the last 7 days" }, { label: "Forecast", value: "₹26.7L", unit: "same days" }],
        firstSeenAt: "2026-09-02T00:00:00.000Z",
        itemRefs: [ref("network-pulse", "lookback:net_sales:s10:7d", "Yelahanka is -8.0% against its forecast over the last 7 days", "needs_look", 150_000)],
      }),
    ];
    const text = describeActionsRows(rows, "network-pulse|lookback:net_sales:s10:7d", "Sales Deep Dive · Yelahanka is -8.0%…", {
      title: "Sales Deep Dive",
      description: "What we sold, where it came from, and how that compares with what we expected.",
    });
    expect(text).toContain("SOURCE BOARD: \"Sales Deep Dive\" — What we sold, where it came from, and how that compares with what we expected. Its tiles' figures follow under CARD NUMBERS");
    expect(text).toContain("What the row states: Net Sales (₹): ₹24.6L against ₹26.7L forecast over the last 7 days");
    expect(text).toContain("Basis: ₹1.5L short over the last 7 days · expectation is the forecast, not last year");
    expect(text).toContain("What moved it: Observed ₹24.6L (the last 7 days); Forecast ₹26.7L (same days)");
    expect(text).toContain("Open since 2026-09-02 — not a new problem today.");
  });

  it("parses an item ref and refuses 'all' and malformed refs", () => {
    expect(parseItemRef("actions:network-pulse|store-vs-expected:s10")).toEqual({ boardSlug: "network-pulse", itemId: "store-vs-expected:s10" });
    expect(parseItemRef("network-pulse|store-vs-expected:s10")).toEqual({ boardSlug: "network-pulse", itemId: "store-vs-expected:s10" });
    expect(parseItemRef("actions")).toBeNull();
    expect(parseItemRef("all")).toBeNull();
    expect(parseItemRef("network-pulse|")).toBeNull();
    expect(parseItemRef(null)).toBeNull();
  });
});

describe("wantsFreshInvestigation — when the record is not enough", () => {
  it("only an explicit ask for a new run bypasses the investigation on record", () => {
    expect(wantsFreshInvestigation("Why: Yelahanka took -10.6% against expectation?")).toBe(false);
    expect(wantsFreshInvestigation("What did the investigation find?")).toBe(false);
    expect(wantsFreshInvestigation("Investigate this again")).toBe(true);
    expect(wantsFreshInvestigation("re-run the RCA with today's data")).toBe(true);
    expect(wantsFreshInvestigation("check it from scratch")).toBe(true);
  });
});

describe("summaryVerdict — an untested check is never passed to a summary as normal (24-Nov-2026)", () => {
  it("marks a not-an-anomaly row untested when its why says Munim could not tell, or printed the old ±0.0% swing", () => {
    expect(summaryVerdict("not-an-anomaly", "Munim could not tell whether this is unusual: Batman #4380 has too little history.")).toBe("untested");
    expect(
      summaryVerdict("not-an-anomaly", "This is within DIY Block Set Super Hero - Batman · SKU …4380's normal range … (−74.4%; its usual swing is ±0.0%)."),
    ).toBe("untested");
    expect(summaryVerdict("not-an-anomaly", "This is normal for Malleshwaram: ₹4.2L against about ₹4.3L in a normal period (−2.3%).")).toBe("not-an-anomaly");
    expect(summaryVerdict("explained", "Munim could not tell")).toBe("explained");
    expect(summaryVerdict(null, null)).toBeNull();
  });
});
