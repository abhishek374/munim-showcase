/**
 * GET /api/actions/insights with the ledger mocked — the T4 contract:
 * path and shape unchanged, `cluster` stamped only with ACTIONS_CLUSTER=on,
 * `?collapse=1` drops children (default returns every row, field included).
 * The store is mocked because a worktree has no database; the DB-backed
 * behaviour of the ledger itself is not under test here.
 */
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Investigation } from "../ask/rca-engine.js";
import type { InsightRow } from "./types.js";
import { ledgerKeyForTarget, storeTarget } from "./investigation-target.js";

const ledger = vi.hoisted(() => ({
  listBoardInsights: vi.fn<(board: string) => Promise<InsightRow[]>>(),
  listInsightsForBoards: vi.fn<(slugs: string[]) => Promise<InsightRow[]>>(),
  listInvestigations: vi.fn<(keys: string[]) => Promise<Map<string, Investigation>>>(),
  findByItemRef: vi.fn<(board: string, itemId: string) => Promise<InsightRow | null>>(),
  setDone: vi.fn<(key: string, done: boolean) => Promise<InsightRow | null>>(),
  listRecentlyDone: vi.fn<(slugs: string[]) => Promise<InsightRow[]>>(),
}));

vi.mock("./insight-ledger.js", () => ({
  ...ledger,
  findByKey: vi.fn(),
  needsInvestigation: vi.fn(),
  saveInvestigation: vi.fn(),
  setReviewVerdict: vi.fn(),
}));
vi.mock("./background-pass.js", () => ({
  runActionsInvestigationPass: vi.fn(),
  SCANNABLE_BOARDS: [
    { slug: "inventory-aging", title: "Inventory & Cash", tile: "inventory-aging:needs-you" },
    { slug: "network-pulse", title: "Sales Deep Dive", tile: "network-pulse:needs-you" },
  ],
}));
vi.mock("./investigate.js", () => ({ investigateTarget: vi.fn() }));
vi.mock("../materializations/data-version.js", () => ({ fetchDataVersion: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

import router from "./routes.js";

const HSR = storeTarget("HSR Layout");
const HSR_KEY = ledgerKeyForTarget(HSR);
const RCA_BUDGETS = { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 } as Investigation["budgets"];

const verified: Investigation = {
  primaryMetric: "v4_trading_day.net_sales",
  window: "2026-08-02 → 2026-08-08 vs 2026-07-26 → 2026-08-01",
  totalDelta: { current: 9, prior: 10, delta: -1, pctChange: -10 },
  dimensionsScanned: [],
  dimensionsSkipped: [],
  hypotheses: [
    { rank: 1, statement: "…", dimension: "sku_id", contributorKey: "sku-01", verification: { verdict: "supported", contributionPct: 40, detail: "…" } },
    { rank: 2, statement: "…", dimension: "sku_id", contributorKey: "sku-02", verification: { verdict: "supported", contributionPct: 30, detail: "…" } },
  ],
  outcome: "explained",
  priorsUsed: 0,
  budgets: RCA_BUDGETS,
};

function ledgerRow(over: Partial<InsightRow> & { ledgerKey: string }): InsightRow {
  return {
    id: over.ledgerKey,
    source: "declarative-scan",
    status: "new",
    metric: "v4_trading_day.net_sales",
    entity: null,
    windowDays: 7,
    target: HSR,
    signature: "needs_look|4.0",
    itemRefs: [{ boardSlug: "inventory-aging", itemId: over.ledgerKey, title: over.ledgerKey, sourceTileKey: "inventory-aging:needs-you", severity: "needs_look", impactRupees: 10_000 }],
    severity: null,
    impactInr: null,
    title: null,
    body: null,
    action: null,
    contextLine: null,
    verdict: "explained",
    why: "…",
    drivers: [],
    relatedKeys: [],
    dataVersion: null,
    investigationMs: null,
    firstSeenAt: "2026-08-08T00:00:00.000Z",
    lastSeenAt: "2026-08-08T00:00:00.000Z",
    investigatedAt: "2026-08-08T00:00:00.000Z",
    recoveredAt: null,
    resolvedAt: null,
    reviewVerdict: null,
    reviewedAt: null,
    reviewedBy: null,
    lastSentSignature: null,
    lastSentAt: null,
    ...over,
  };
}

const rows = [
  ledgerRow({ ledgerKey: "entity|sku|sku-01", entity: "sku|sku-01" }),
  ledgerRow({ ledgerKey: "entity|sku|sku-02", entity: "sku|sku-02", itemRefs: [{ boardSlug: "inventory-aging", itemId: "sku-02", title: "sku-02", sourceTileKey: "t", severity: "needs_look", impactRupees: 50_000 }] }),
  // A lookback row with a body — served untouched.
  ledgerRow({
    ledgerKey: "lookback|inventory-aging|x",
    source: "lookback-scan",
    title: "Bags & Totes is short",
    body: "Cover: 37.7 against 55 target band over 28 days.",
    action: "Expedite",
    contextLine: "…",
    severity: "act_today",
    impactInr: 900_000,
    target: null,
    metric: null,
    windowDays: 28,
    verdict: null,
    why: null,
    itemRefs: [{ boardSlug: "inventory-aging", itemId: "lookback:x", title: "Bags & Totes is short", sourceTileKey: "t", severity: "act_today", impactRupees: 900_000 }],
  }),
  // Another board's row on the same shared target — in the cluster, but not served for inventory-aging.
  ledgerRow({ ledgerKey: "entity|store|s3", entity: "store|s3", itemRefs: [{ boardSlug: "network-pulse", itemId: "store-vs-expected:s3", title: "HSR", sourceTileKey: "t", severity: "act_today", impactRupees: 90_000 }] }),
];

function app() {
  const a = express();
  a.use(express.json());
  a.use("/actions", router);
  return a;
}

beforeEach(() => {
  ledger.listBoardInsights.mockReset().mockResolvedValue(rows.filter((r) => r.itemRefs.some((x) => x.boardSlug === "inventory-aging")));
  ledger.listInsightsForBoards.mockReset().mockResolvedValue(rows);
  ledger.listInvestigations.mockReset().mockResolvedValue(new Map(rows.filter((r) => r.why).map((r) => [r.ledgerKey, verified])));
});
afterEach(() => {
  delete process.env.ACTIONS_CLUSTER;
});

describe("GET /actions/insights — clustering", () => {
  it("flag off (default): today's read, one SELECT, no cluster field, collapse ignored", async () => {
    const res = await request(app()).get("/actions/insights?board=inventory-aging&collapse=1");
    expect(res.status).toBe(200);
    expect(res.body.board).toBe("inventory-aging");
    expect(res.body.scannable).toBe(true);
    expect(res.body.rows).toHaveLength(3);
    expect(res.body.rows.every((r: InsightRow) => !("cluster" in r))).toBe(true);
    expect(ledger.listBoardInsights).toHaveBeenCalledWith("inventory-aging");
    expect(ledger.listInsightsForBoards).not.toHaveBeenCalled();
    expect(ledger.listInvestigations).not.toHaveBeenCalled();
  });

  it("flag on: every row served as before, the shared-target rows carry `cluster`, the other board's root is the root", async () => {
    process.env.ACTIONS_CLUSTER = "on";
    const res = await request(app()).get("/actions/insights?board=inventory-aging");
    expect(res.status).toBe(200);
    const served = res.body.rows as InsightRow[];
    expect(served.map((r) => r.ledgerKey).sort()).toEqual(["entity|sku|sku-01", "entity|sku|sku-02", "lookback|inventory-aging|x"]);
    // Clusters are computed over every scannable board's rows, so the
    // act_today HSR store row on Sales Deep Dive is the root the SKUs point at.
    const sku1 = served.find((r) => r.ledgerKey === "entity|sku|sku-01")!;
    expect(sku1.cluster).toEqual({ rootKey: "entity|store|s3", role: "child", size: 3, label: "HSR Layout · 7 days to 8 Aug — 3 items share this cause" });
    expect(served.find((r) => r.ledgerKey === "entity|sku|sku-02")!.cluster?.role).toBe("child");
    // The lookback row (no target, no investigation) is untouched.
    const lb = served.find((r) => r.ledgerKey === "lookback|inventory-aging|x")!;
    expect(lb.cluster).toBeUndefined();
    expect(lb.body).toBe("Cover: 37.7 against 55 target band over 28 days.");
    expect(ledger.listInvestigations).toHaveBeenCalledWith(expect.arrayContaining(["entity|sku|sku-01", "entity|sku|sku-02", "entity|store|s3"]));
    expect(ledger.listInvestigations.mock.calls[0]![0]).not.toContain("lookback|inventory-aging|x");
  });

  it("flag on, collapse=1: children are omitted, roots and singles stay", async () => {
    process.env.ACTIONS_CLUSTER = "on";
    const res = await request(app()).get("/actions/insights?board=inventory-aging&collapse=1");
    expect(res.status).toBe(200);
    expect((res.body.rows as InsightRow[]).map((r) => r.ledgerKey)).toEqual(["lookback|inventory-aging|x"]);
    // And the root, when it is on the requested board, is served with its line on the body it authored.
    const net = await request(app()).get("/actions/insights?board=network-pulse&collapse=1");
    const root = (net.body.rows as InsightRow[]).find((r) => r.ledgerKey === "entity|store|s3")!;
    expect(root.cluster?.role).toBe("root");
    expect(root.body).toBeNull(); // no server-authored body on a flagged row
  });

  it("flag on: a server-authored body is served as written — the list that folds adds the line, not the server", async () => {
    process.env.ACTIONS_CLUSTER = "on";
    const authored = ledgerRow({
      ledgerKey: "lookback|network-pulse|s3",
      source: "lookback-scan",
      body: "Net Sales: ₹4.2L against ₹4.6L expected over 7 days.",
      title: "HSR Layout is -10% over 7 days",
      action: "Ask",
      severity: "act_today",
      impactInr: 40_000,
      entity: "store|s3",
      itemRefs: [{ boardSlug: "network-pulse", itemId: "lookback:s3", title: "HSR", sourceTileKey: "t", severity: "act_today", impactRupees: 40_000 }],
    });
    ledger.listInsightsForBoards.mockResolvedValue([rows[0]!, authored]);
    ledger.listInvestigations.mockResolvedValue(new Map([[rows[0]!.ledgerKey, verified], [authored.ledgerKey, verified]]));
    const res = await request(app()).get("/actions/insights?board=network-pulse");
    const root = (res.body.rows as InsightRow[]).find((r) => r.ledgerKey === authored.ledgerKey)!;
    expect(root.cluster).toEqual({ rootKey: authored.ledgerKey, role: "root", size: 2, label: "HSR Layout · 7 days to 8 Aug — 2 items share this cause" });
    expect(root.body).toBe("Net Sales: ₹4.2L against ₹4.6L expected over 7 days.");
  });

  it("flag on: a ledger read failure is still the same 500", async () => {
    process.env.ACTIONS_CLUSTER = "on";
    ledger.listInsightsForBoards.mockRejectedValue(new Error("pool down"));
    const res = await request(app()).get("/actions/insights?board=inventory-aging");
    expect(res.status).toBe(500);
  });
});

describe("marking an item done", () => {
  beforeEach(() => {
    ledger.findByItemRef.mockReset();
    ledger.setDone.mockReset();
    ledger.listRecentlyDone.mockReset();
  });

  it("POST /insights/done marks the item's row done and returns it", async () => {
    const row = rows[0]!;
    ledger.findByItemRef.mockResolvedValue(row);
    ledger.setDone.mockResolvedValue({ ...row, status: "resolved", resolvedAt: "2026-11-20T10:00:00.000Z" });
    const res = await request(app()).post("/actions/insights/done").send({ boardSlug: "inventory-aging", itemId: "sku-01", done: true });
    expect(res.status).toBe(200);
    expect(ledger.setDone).toHaveBeenCalledWith(row.ledgerKey, true);
    expect(res.body.row.status).toBe("resolved");
  });

  it("POST /insights/done takes the tick back with done: false", async () => {
    ledger.findByItemRef.mockResolvedValue(rows[0]!);
    ledger.setDone.mockResolvedValue({ ...rows[0]!, status: "ongoing" });
    await request(app()).post("/actions/insights/done").send({ boardSlug: "inventory-aging", itemId: "sku-01", done: false });
    expect(ledger.setDone).toHaveBeenCalledWith(rows[0]!.ledgerKey, false);
  });

  it("POST /insights/done refuses a missing done flag and a row the ledger does not hold", async () => {
    expect((await request(app()).post("/actions/insights/done").send({ boardSlug: "inventory-aging", itemId: "x" })).status).toBe(400);
    ledger.findByItemRef.mockResolvedValue(null);
    expect((await request(app()).post("/actions/insights/done").send({ boardSlug: "inventory-aging", itemId: "x", done: true })).status).toBe(404);
    expect(ledger.setDone).not.toHaveBeenCalled();
  });

  it("GET /done reads the done list for the boards asked for", async () => {
    ledger.listRecentlyDone.mockResolvedValue([{ ...rows[0]!, status: "recovered", resolvedAt: "2026-11-18T10:00:00.000Z" }]);
    const res = await request(app()).get("/actions/done?boards=inventory-aging,network-pulse");
    expect(res.status).toBe(200);
    expect(ledger.listRecentlyDone).toHaveBeenCalledWith(["inventory-aging", "network-pulse"]);
    expect(res.body.rows).toHaveLength(1);
  });
});
