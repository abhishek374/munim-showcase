/**
 * The actions card is the pane, as a message: the adapter runs the boards'
 * own translate functions and joins the ledger; the daily copy prints only
 * what is new, changed or recovered since the last send; the weekly copy
 * prints everything open; a scoped copy lists one board's rows only.
 */
import { describe, expect, it } from "vitest";
import type { ResolvedSource } from "../card-models.js";
import type { InsightRow } from "../../actions/types.js";
import { adaptActionsAcrossBoards, deliveryOf } from "../adapters/actions.js";
import { actionsAcrossBoardsRead, actionsAcrossBoardsText, mergeByEntity, rankRows, rowsToSend, scopedRows, type ActionsRow } from "./actions-across-boards.js";
import { sendGateFor } from "../send-gates.js";

const src = (endpoint: string, params: Record<string, string | number>, data: unknown): ResolvedSource => ({ endpoint, params, canonicalKey: `v3:${endpoint}`, data });

const LATEST = "2026-08-08";
const day = (d: string, storeId: string, netSales: number, forecastNetSales: number) => ({ date: d, storeId, netSales, grossSales: 0, discount: 0, cogs: 0, units: 0, bills: 0, forecastNetSales, baseline: null });

const BOARD_SOURCES: ResolvedSource[] = [
  src("meta", {}, { latest: LATEST, stores: [{ storeId: "s10", storeName: "Yelahanka" }] }),
  // Yelahanka sold 10.6% less than forecast yesterday.
  src("trading/day", { grain: "store" }, { latest: LATEST, rows: [day(LATEST, "s10", 415_039, 464_224), day("2026-08-07", "s10", 500_000, 480_000)] }),
  src("trading/day", { grain: "network" }, { latest: LATEST, rows: [day(LATEST, "network", 11_700_000, 11_000_000)] }),
  src("forecast/network", { horizon: "forward" }, { rows: [] }),
  src("forecast/stores", { horizon: "all" }, { rows: [] }),
  src("targets", {}, { rows: [] }),
  src("product/exceptions", {}, { items: [{ tone: "neg", type: "decliningSku", name: "Soft Toy - Mini Coconut", skuId: "sku-plush-15", outside: false, s30: 2_283_676, contrib: 1.06, vel: -11.2, velKey: "d30" }] }),
  src("inventory/summary", { limit: 20 }, {
    date: LATEST,
    empty: false,
    items: [
      { kind: "stockout", headline: "Bottle Graphic is out at Malleshwaram", line: "₹20.7k/day unserved at its own trailing rate.", action: "Transfer from a store holding idle cover, or raise a PO.", impactInr: 20_695, skuId: "sku-bottles-tumblers-15", skuName: "Bottle Graphic", storeId: "s6", storeName: "Malleshwaram" },
      { kind: "transfer", headline: "Candle - There for you: move 250 units, Jayanagar → Malleshwaram", line: "Frees ₹1.5L in gross profit, no new spend.", action: "Raise the transfer.", impactInr: 151_863, skuId: "sku-candles-09", skuName: "Candle - There for you", fromStoreId: "s1", fromStoreName: "Jayanagar", toStoreId: "s6", toStoreName: "Malleshwaram" },
    ],
  }),
  src("web-flow/summary", {}, { items: [{ kind: "product", sku: "sku-cards-08", views30d: 3641, viewToCartPct: 1.95, categoryViewToCartPct: 14.14, cartToPurchasePct: 32.39, cartToPurchaseGapPp: -4.96, opportunityInr: 346_841, searchQuery: "bin", searchRevenueExposureInr: 31_516, searchToCartPct: 9.88, searchSuggestionCtrPct: 43.5 }] }),
];

const ledgerRow = (over: Partial<InsightRow> & Pick<InsightRow, "ledgerKey" | "itemRefs">): InsightRow => ({
  id: over.ledgerKey,
  source: "declarative-scan",
  status: "ongoing",
  metric: null,
  entity: null,
  windowDays: null,
  target: null,
  signature: "act_today|4",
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
  firstSeenAt: "2026-09-04T00:00:00.000Z",
  lastSeenAt: "2026-09-05T00:00:00.000Z",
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

const LEDGER: InsightRow[] = [
  // Bottle Graphic: sent yesterday at this signature → unchanged.
  ledgerRow({ ledgerKey: "entity|sku|sku-bottles-tumblers-15", signature: "act_today|4", lastSentSignature: "act_today|4", lastSentAt: "2026-09-05T03:00:00.000Z", itemRefs: [ref("inventory-aging", "stockout:Bottle Graphic is out at Malleshwaram", "Bottle Graphic is out at Malleshwaram", "act_today", 20_695)] }),
  // Yelahanka: sent before as needs_look, now act_today → changed; and investigated, with a driver-derived action.
  ledgerRow({ ledgerKey: "entity|store|s10", signature: "act_today|4", lastSentSignature: "needs_look|4", lastSentAt: "2026-09-04T03:00:00.000Z", why: "Bills accounts for the whole move.", action: "Ask the store lead what changed on the floor at Yelahanka — bills fell -12.0% against its own baseline; check staffing, hours and shelf stock.", itemRefs: [ref("network-pulse", "store-vs-expected:s10", "Yelahanka took -10.6% against expectation", "act_today", 49_185)] }),
  // A look-back row the ledger authored, never sent → new.
  ledgerRow({ ledgerKey: "lookback|inventory-aging|v4_inventory_snapshot.days_of_cover:Bags & Totes:28d", source: "lookback-scan", status: "new", severity: "act_today", impactInr: 14_825_026, signature: "act_today|7", title: "Bags & Totes is -35.1% against its target band over the last 28 days", body: "…", action: "Bring Bags & Totes back inside the cover band.", itemRefs: [ref("inventory-aging", "lookback:v4_inventory_snapshot.days_of_cover:Bags & Totes:28d", "Bags & Totes is -35.1% against its target band over the last 28 days", "act_today", 14_825_026)] }),
  // A row that was sent and has since recovered (the board no longer states it).
  ledgerRow({ ledgerKey: "entity|sku|sku-plush-09", status: "recovered", signature: "needs_look|5", lastSentSignature: "needs_look|5", lastSentAt: "2026-09-03T03:00:00.000Z", itemRefs: [ref("inventory-aging", "dead-stock:Soft Plush Panda at Koramangala is dead network-wide", "Soft Plush Panda at Koramangala is dead network-wide", "needs_look", 110_187)] }),
];
const SOURCES = [...BOARD_SOURCES, src("ledger:actions", { boards: "network-pulse,product-catalogue,inventory-aging,web-flow" }, { rows: LEDGER })];

describe("deliveryOf — where a row stands against what was last sent", () => {
  it("never sent = new; same signature = unchanged; moved = changed; gone = recovered; not in the ledger = new", () => {
    expect(deliveryOf(null)).toBe("new");
    expect(deliveryOf({ status: "new", signature: "a", lastSentSignature: null })).toBe("new");
    expect(deliveryOf({ status: "ongoing", signature: "a", lastSentSignature: "a" })).toBe("unchanged");
    expect(deliveryOf({ status: "ongoing", signature: "b", lastSentSignature: "a" })).toBe("changed");
    expect(deliveryOf({ status: "recovered", signature: "a", lastSentSignature: "a" })).toBe("recovered");
  });
});

describe("adaptActionsAcrossBoards — the boards' own rows, joined to the ledger", () => {
  const m = adaptActionsAcrossBoards(SOURCES);
  const by = (t: string) => m.rows.find((r) => r.title.startsWith(t))!;

  it("reads one row per flagged item plus the ledger's own rows, each with its delivery state", () => {
    expect(m.latest).toBe(LATEST);
    expect(by("Bottle Graphic").delivery).toBe("unchanged");
    expect(by("Yelahanka").delivery).toBe("changed");
    expect(by("Bags & Totes").delivery).toBe("new");
    expect(by("Soft Plush Panda").delivery).toBe("recovered");
    // never in the ledger yet — the pass has not run since the board flagged it
    expect(by("Candle - There for you").delivery).toBe("new");
    expect(by("sku-cards-08").delivery).toBe("new");
    expect(m.boards.map((b) => `${b.slug}:${b.items}`)).toEqual(["network-pulse:1", "product-catalogue:1", "inventory-aging:3", "web-flow:1"]);
  });

  it("an investigated row's driver-derived action replaces the generic line; the endpoint's own step stands otherwise", () => {
    expect(by("Yelahanka").action).toMatch(/^Ask the store lead what changed on the floor at Yelahanka/);
    expect(by("Bottle Graphic").action).toBe("Transfer from a store holding idle cover, or raise a PO.");
    expect(by("Soft Toy - Mini Coconut").action).toBeNull();
  });

  it("the daily copy sends new, changed and recovered rows only; the weekly copy everything open", () => {
    const daily = rowsToSend(m, { mode: "delta" }).map((r) => `${r.delivery}:${r.title.slice(0, 12)}`);
    expect(daily).toEqual(expect.arrayContaining(["new:Bags & Totes", "changed:Yelahanka to", "recovered:Soft Plush P", "new:Candle - The", "new:sku-cards-08", "new:Soft Toy - M"]));
    expect(daily).not.toContainEqual(expect.stringMatching(/^unchanged/));
    const weekly = rowsToSend(m, { mode: "all" });
    expect(weekly.map((r) => r.delivery)).not.toContain("recovered");
    expect(weekly.some((r) => r.delivery === "unchanged")).toBe(true);
    expect(rankRows(weekly)[0]!.title).toMatch(/^Bags & Totes/); // act_today, ₹1.48Cr
  });

  it("the daily text says what moved and counts the rest; the weekly text is the whole list with new rows marked", () => {
    const daily = actionsAcrossBoardsText(m, { mode: "delta" });
    expect(daily).toMatch(/^\*Actions across boards · what moved\* · 8 Aug\n/);
    expect(daily).toContain("*NEW · 4*");
    expect(daily).toContain("*CHANGED · 1* — moved band or size since last sent");
    // The scan title is the plain voice (ACTIONS-RENDERING-GUIDELINES §0); the ledger's stored titles below are older fixtures.
    expect(daily).toContain("• [Sales Deep Dive] Yelahanka sold 11% less than forecast yesterday — ₹49.2k\n  → Ask the store lead what changed on the floor at Yelahanka");
    expect(daily).toContain("*RECOVERED · 1* — no longer flagged\n• [Inventory & Cash] Soft Plush Panda at Koramangala is dead network-wide");
    expect(daily).toContain("1 still open, unchanged since last sent — Monday's roll-up carries the whole list.");
    expect(daily).not.toContain("Bottle Graphic is out");
    const weekly = actionsAcrossBoardsText(m, { mode: "all" });
    expect(weekly).toMatch(/^\*Actions across boards · everything open\*/);
    expect(weekly).toContain("• (new) [Inventory & Cash] Bags & Totes is -35.1% against its target band over the last 28 days — ₹1.48Cr");
    expect(weekly).toContain("• [Inventory & Cash] Bottle Graphic is out at Malleshwaram — ₹20.7k");
    expect(weekly).not.toContain("Soft Plush Panda");
  });

  it("a copy scoped to one board lists that board only", () => {
    const p = { boards: ["inventory-aging"], mode: "all" as const };
    expect(new Set(scopedRows(m, p).map((r) => r.boardSlug))).toEqual(new Set(["inventory-aging"]));
    expect(actionsAcrossBoardsText(m, p)).not.toContain("Yelahanka");
    expect(actionsAcrossBoardsRead(m, { mode: "delta" })).toBe("6 items across 4 boards, 3 to act on today. 5 new or changed since the last send, 1 recovered.");
  });

  it("without the ledger source every row is new and the card still renders", () => {
    const bare = adaptActionsAcrossBoards(BOARD_SOURCES);
    expect(bare.rows.every((r) => r.delivery === "new" && r.ledgerKey === null)).toBe(true);
    expect(actionsAcrossBoardsText({ latest: LATEST, boards: bare.boards, rows: [] }, { mode: "delta" })).toContain("Nothing new since the last send.");
  });
});

describe("mergeByEntity — one entity, one row on the card (6-Sep)", () => {
  const row = (over: Partial<ActionsRow> & Pick<ActionsRow, "title" | "severity" | "impactInr" | "delivery">): ActionsRow => ({
    boardSlug: "inventory-aging",
    boardTitle: "Inventory & Cash",
    action: null,
    ledgerKey: null,
    signature: null,
    ...over,
  });

  it("the look-back's measured row leads; the holistic read of the same category folds into it and lends its next step", () => {
    const measured = row({ title: "Bags & Totes is -35.1% against its target band over the last 28 days", severity: "act_today", impactInr: 14_825_026, delivery: "unchanged", entity: "category|Bags & Totes", source: "lookback-scan", action: "Bring Bags & Totes back inside the cover band." });
    const read = row({ title: "Bags & Totes exhibits severe stock bifurcation with simultaneous deficit and surplus", severity: "act_today", impactInr: 1_650_000, delivery: "new", entity: "category|Bags & Totes", source: "holistic-scan", action: "Rebalance Bags & Totes inventory across locations using intra-store stock transfers before initiating new purchase orders." });
    const other = row({ title: "Bottle Graphic is out at Malleshwaram", severity: "act_today", impactInr: 20_695, delivery: "new", entity: "sku|sku-bottles-tumblers-15", source: "board" });
    const out = mergeByEntity([read, other, measured]);
    expect(out.map((r) => r.title)).toEqual([measured.title, other.title]);
    expect(out[0]!.action).toBe(read.action);
    // a new read hiding under an already-sent row still goes out today
    expect(out[0]!.delivery).toBe("new");
  });

  it("rows with no entity, and recovered rows, are never merged", () => {
    const a = row({ title: "A", severity: "needs_look", impactInr: 1, delivery: "new" });
    const b = row({ title: "B", severity: "needs_look", impactInr: 1, delivery: "new" });
    const gone = row({ title: "Gone", severity: "needs_look", impactInr: 1, delivery: "recovered", entity: "sku|x" });
    const open = row({ title: "Open", severity: "needs_look", impactInr: 1, delivery: "new", entity: "sku|x" });
    expect(mergeByEntity([a, b, gone, open])).toHaveLength(4);
  });
});

describe("the send gate — a daily copy with nothing to say is skipped; a weekly copy always sends", () => {
  const gate = sendGateFor("actions:across-boards")!;
  const m = adaptActionsAcrossBoards(SOURCES);

  it("sends when something is new, changed or recovered, and not when everything is unchanged", async () => {
    expect(await gate.shouldSend({ pulseId: "p", model: m, presentation: { mode: "delta" } })).toBe(true);
    const quiet = { ...m, rows: m.rows.map((r) => ({ ...r, delivery: "unchanged" as const })) };
    expect(await gate.shouldSend({ pulseId: "p", model: quiet, presentation: { mode: "delta" } })).toBe(false);
    expect(await gate.shouldSend({ pulseId: "p", model: quiet, presentation: { mode: "all" } })).toBe(true);
  });
});
