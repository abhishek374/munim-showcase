import { describe, expect, it } from "vitest"
import type { InsightRowDto } from "../ledger-api"
import type { BoardActionItem } from "../types"
import { applyInsights, collapseSharedRows } from "./with-insights"

const BOARD = { slug: "inventory-aging", title: "Inventory & Cash" }

const item = (id: string, title: string): BoardActionItem => ({
  id,
  boardSlug: BOARD.slug,
  boardTitle: BOARD.title,
  sourceTileKey: "inventory-aging:summary",
  severity: "act_today",
  impactRupees: 20_000,
  title,
  body: "body",
  action: "act",
  contextLine: "ctx · basis",
  why: "declarative why",
})

const row = (over: Partial<InsightRowDto>): InsightRowDto => ({
  ledgerKey: "k",
  source: "declarative-scan",
  status: "new",
  target: { table: "v4_trading_day" },
  itemRefs: [],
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
  investigatedAt: null,
  reviewVerdict: null,
  reviewedAt: null,
  ...over,
})

describe("applyInsights", () => {
  it("keeps the declarative text when there is no ledger row", () => {
    const items = [item("a", "A")]
    expect(applyInsights(items, [], BOARD)).toBe(items)
    expect(applyInsights(items, undefined, BOARD)).toBe(items)
  })

  it("marks an uninvestigated row explainable without touching the copy", () => {
    const out = applyInsights([item("a", "A")], [row({ itemRefs: [{ boardSlug: BOARD.slug, itemId: "a", title: "A", sourceTileKey: "t", severity: "act_today", impactRupees: 1 }] })], BOARD)
    expect(out[0]!.why).toBe("declarative why")
    expect(out[0]!.insight).toMatchObject({ investigated: false, explainable: true, sharedWith: [] })
  })

  it("fills why/drivers from an investigated row and names the items that share it", () => {
    const shared = row({
      why: "ledger why",
      drivers: [{ label: "Observed", value: "₹4.2L", unit: "last 7 days" }],
      verdict: "partial",
      investigatedAt: "2026-09-04T00:00:00Z",
      itemRefs: [
        { boardSlug: BOARD.slug, itemId: "a", title: "A", sourceTileKey: "t", severity: "act_today", impactRupees: 1 },
        { boardSlug: BOARD.slug, itemId: "b", title: "B", sourceTileKey: "t", severity: "needs_look", impactRupees: 1 },
      ],
    })
    const out = applyInsights([item("a", "A"), item("b", "B")], [shared], BOARD)
    expect(out[0]!.why).toBe("ledger why")
    expect(out[0]!.drivers).toEqual(shared.drivers)
    expect(out[0]!.contextLine).toBe("ctx · basis")
    // A row without a driver-derived action leaves the item's own line alone (§19.4).
    expect(out[0]!.action).toBe("act")
    expect(out[0]!.insight).toMatchObject({ investigated: true, explainable: false, verdict: "partial", sharedWith: ["B"] })
    expect(out[1]!.insight?.sharedWith).toEqual(["A"])
  })

  it("names an item on ANOTHER board that maps onto the same entity, investigated or not (§18.3)", () => {
    const merged = row({
      ledgerKey: "entity|sku|sku-plush-09",
      itemRefs: [
        { boardSlug: BOARD.slug, itemId: "a", title: "Soft Plush Panda at Koramangala is dead network-wide", sourceTileKey: "t", severity: "needs_look", impactRupees: 1 },
        { boardSlug: "product-catalogue", itemId: "declining:Soft Plush Panda", title: "Soft Plush Panda is the biggest sales-at-risk mover today", sourceTileKey: "p", severity: "needs_look", impactRupees: 1 },
      ],
    })
    const out = applyInsights([item("a", "Soft Plush Panda at Koramangala is dead network-wide")], [merged], BOARD)
    expect(out[0]!.insight).toMatchObject({
      ledgerKey: "entity|sku|sku-plush-09",
      investigated: false,
      sharedWith: ["Soft Plush Panda is the biggest sales-at-risk mover today"],
    })
  })

  it("applies a driver-derived action from an investigated row over the item's own", () => {
    const investigated = row({
      why: "ledger why",
      drivers: [{ label: "Observed", value: "₹4.2L", unit: "last 7 days" }],
      action: "Transfer Bottle Graphic from a store holding idle cover, or raise a PO — Bottle Graphic sat at zero 7 of 7 days.",
      verdict: "partial",
      investigatedAt: "2026-09-04T00:00:00Z",
      itemRefs: [{ boardSlug: BOARD.slug, itemId: "a", title: "A", sourceTileKey: "t", severity: "act_today", impactRupees: 1 }],
    })
    const out = applyInsights([item("a", "A")], [investigated], BOARD)
    expect(out[0]!.action).toBe(investigated.action)
  })

  it("carries the review verdict through, and says which rows can be investigated again (§20)", () => {
    const ref = { boardSlug: BOARD.slug, itemId: "a", title: "A", sourceTileKey: "t", severity: "act_today" as const, impactRupees: 1 }
    const reviewed = row({ why: "ledger why", investigatedAt: "2026-09-05T00:00:00Z", reviewVerdict: "correct", reviewedAt: "2026-09-05T01:00:00Z", itemRefs: [ref] })
    expect(applyInsights([item("a", "A")], [reviewed], BOARD)[0]!.insight).toMatchObject({ investigated: true, reinvestigable: true, reviewVerdict: "correct" })
    // A resolved row is not explainable on first open, but a person can still force a fresh read.
    const resolved = row({ status: "resolved", why: "ledger why", itemRefs: [ref] })
    expect(applyInsights([item("a", "A")], [resolved], BOARD)[0]!.insight).toMatchObject({ explainable: false, reinvestigable: true, reviewVerdict: null })
    // Nothing investigable behind it → nothing to re-run.
    const lifecycleOnly = row({ target: null, itemRefs: [ref] })
    expect(applyInsights([item("a", "A")], [lifecycleOnly], BOARD)[0]!.insight).toMatchObject({ explainable: false, reinvestigable: false })
  })

  it("appends a Product Catalogue holistic row as a full item — reviewable, never re-investigable (§20)", () => {
    const PRODUCT = { slug: "product-catalogue", title: "Product Catalogue" }
    const h = row({
      ledgerKey: "holistic|product-catalogue|candles_share_rising_decliners",
      source: "holistic-scan",
      target: null,
      severity: "needs_look",
      impactInr: 800_000,
      title: "Candles & Fragrance is gaining share while its band-breaker is its largest decliner",
      body: "₹3.66Cr in 30 days against a 17.0% share, with Winter Candle 220g at -40.0% against its prior 30.",
      action: "Check ranging for Winter Candle 220g against the category's top two",
      contextLine: "17.0% share · read against the 30-day index of 121",
      why: "Category share and the winners-losers quadrant are read together on the same 30-day window.",
      drivers: [{ label: "Share, 30 days", value: "17.0%" }, { label: "Winter Candle 220g", value: "-40.0%", unit: "vs prior 30" }],
      verdict: "holistic",
      investigatedAt: "2026-09-05T00:00:00Z",
      itemRefs: [{ boardSlug: PRODUCT.slug, itemId: "holistic:candles_share_rising_decliners", title: "…", sourceTileKey: "product-catalogue:exceptions", severity: "needs_look", impactRupees: 800_000 }],
    })
    const declining = { ...item("declining:Soft Toy - Mini Coconut", "Soft Toy - Mini Coconut is the biggest sales-at-risk mover today"), boardSlug: PRODUCT.slug, boardTitle: PRODUCT.title, sourceTileKey: "product-catalogue:exceptions" }
    const out = applyInsights([declining], [h], PRODUCT)
    expect(out).toHaveLength(2)
    expect(out[1]).toMatchObject({
      id: "holistic:candles_share_rising_decliners",
      boardSlug: "product-catalogue",
      boardTitle: "Product Catalogue",
      sourceTileKey: "product-catalogue:exceptions",
      severity: "needs_look",
      impactRupees: 800_000,
      title: h.title,
      body: h.body,
      action: h.action,
      contextLine: h.contextLine,
      why: h.why,
      drivers: h.drivers,
      insight: { source: "holistic-scan", investigated: true, explainable: false, reinvestigable: false, reviewVerdict: null },
    })
    // The board's own item is untouched by a holistic row on the same board.
    expect(out[0]!.insight).toBeUndefined()
  })

  it("appends a holistic-scan row as a full item tagged with its source", () => {
    const h = row({
      ledgerKey: "holistic|inventory-aging|x",
      source: "holistic-scan",
      target: null,
      severity: "needs_look",
      impactInr: 3_00_000,
      title: "Soft Toys carry the dead stock and the surplus cover",
      body: "body",
      action: "act",
      contextLine: "a · b",
      why: "basis",
      drivers: [{ label: "x", value: "y" }],
      itemRefs: [{ boardSlug: BOARD.slug, itemId: "holistic:x", title: "…", sourceTileKey: "inventory-aging:summary", severity: "needs_look", impactRupees: 3_00_000 }],
    })
    const out = applyInsights([item("a", "A")], [h], BOARD)
    expect(out).toHaveLength(2)
    expect(out[1]).toMatchObject({ id: "holistic:x", severity: "needs_look", impactRupees: 3_00_000, boardTitle: BOARD.title })
    expect(out[1]!.insight).toMatchObject({ source: "holistic-scan", investigated: true, explainable: false })
  })
})

describe("applyInsights — look-back rows (HANDOFF §21.1 b) are appended like holistic rows, but stay investigable", () => {
  const lookbackRow = (why: string | null): InsightRowDto => ({
    ledgerKey: "lookback|network-pulse|store:s10:7d",
    source: "lookback-scan",
    status: "new",
    target: { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s10" }], windowDays: 7, entityLabel: "Yelahanka" },
    itemRefs: [{ boardSlug: "network-pulse", itemId: "lookback:store:s10:7d", title: "Yelahanka is -20.0% against its forecast over the last 7 days", sourceTileKey: "network-pulse:needs-you", severity: "needs_look", impactRupees: 140_000 }],
    severity: "needs_look",
    impactInr: 140_000,
    title: "Yelahanka is -20.0% against its forecast over the last 7 days",
    body: "₹5.6L against ₹7.0L forecast over the last 7 days — the usual swing for a 7-day window is ±1.3%.",
    action: "Ask the Yelahanka store lead what changed this week — stock, staffing or footfall — before the weekly review.",
    contextLine: "₹1.4L short over 7 days · expectation is the demand forecast, not last year",
    verdict: null,
    why,
    drivers: [{ label: "Observed", value: "₹5.6L", unit: "the last 7 days" }],
    relatedKeys: [],
    investigatedAt: null,
    reviewVerdict: null,
    reviewedAt: null,
  })
  const NET = { slug: "network-pulse", title: "Sales Deep Dive" }

  it("appends the row as an item the client never computed, explainable and re-investigable until the pass writes its why", () => {
    const out = applyInsights([], [lookbackRow(null)], NET)
    expect(out).toHaveLength(1)
    const it = out[0]!
    expect(it.id).toBe("lookback:store:s10:7d")
    expect(it.title).toMatch(/over the last 7 days$/)
    expect(it.why).toBeUndefined()
    expect(it.insight).toMatchObject({ source: "lookback-scan", investigated: false, explainable: true, reinvestigable: true })
  })

  it("carries the investigation once the pass has written one", () => {
    const [it] = applyInsights([], [lookbackRow("Bills accounts for the whole move; Average Bill Value (₹) moved the other way (+0.3%).")], NET)
    expect(it!.insight).toMatchObject({ source: "lookback-scan", investigated: true, explainable: false })
    expect(it!.why).toMatch(/^Bills accounts/)
  })
})

describe("collapseSharedRows — one action per real-world thing (§18.3)", () => {
  const withKey = (it: BoardActionItem, ledgerKey: string, source: "declarative-scan" | "holistic-scan" = "declarative-scan"): BoardActionItem => ({
    ...it,
    insight: { source, status: "new", verdict: null, investigated: false, explainable: false, investigatedAt: null, ledgerKey, sharedWith: [], relatedTo: [] },
  })

  it("keeps the first (highest-ranked) of the items that share a ledger row and drops the rest", () => {
    const lead = withKey({ ...item("dead", "Soft Plush Panda at Koramangala is dead network-wide"), severity: "needs_look" }, "entity|sku|sku-plush-09")
    const twin = withKey({ ...item("declining", "Soft Plush Panda is the biggest sales-at-risk mover today"), boardSlug: "product-catalogue" }, "entity|sku|sku-plush-09")
    const other = withKey(item("out", "Bottle Graphic is out at Malleshwaram"), "entity|sku|sku-bottles-tumblers-15")
    const bare = item("cohort", "Monsoon '26 is behind the catalogue's D15 curve")
    expect(collapseSharedRows([lead, other, twin, bare]).map((i) => i.id)).toEqual(["dead", "out", "cohort"])
  })

  it("keeps the transfer's instruction when a stock-out of the same SKU wins the row (5-Sep)", () => {
    const out = withKey(
      { ...item("stockout:Belly Pot Candle - Pink is out at Indiranagar", "Belly Pot Candle - Pink is out at Indiranagar"), action: "Transfer from a store holding idle cover, or raise a PO." },
      "entity|sku|sku-candles-01",
    )
    const move = withKey(
      {
        ...item("transfer:Belly Pot Candle - Pink: move 398 units, Malleshwaram → Indiranagar", "Belly Pot Candle - Pink: move 398 units, Malleshwaram → Indiranagar"),
        severity: "worth_knowing",
        body: "Frees ₹1.8L in gross profit, no new spend.",
      },
      "entity|sku|sku-candles-01",
    )
    const rows = collapseSharedRows([out, move])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(out.id)
    expect(rows[0]!.action).toBe("Move 398 units, Malleshwaram → Indiranagar — frees ₹1.8L in gross profit, no new spend")
  })

  it("sums two dead-stock rows of one SKU and names the second store", () => {
    const a = withKey({ ...item("dead-stock:A", "Soft Plush Panda at Koramangala is dead network-wide"), severity: "needs_look", impactRupees: 110_187, body: "₹1.1L frozen, 32 days since last sale, no demand anywhere." }, "entity|sku|sku-plush-09")
    const b = withKey({ ...item("dead-stock:B", "Soft Plush Panda at Indiranagar is dead network-wide"), severity: "needs_look", impactRupees: 99_603 }, "entity|sku|sku-plush-09")
    const rows = collapseSharedRows([a, b])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.impactRupees).toBe(209_790)
    expect(rows[0]!.body).toContain("Also dead at Indiranagar (₹99.6k)")
    expect(rows[0]!.body).toContain("₹2.1L across both")
  })

  it("one entity, one action across sources: the holistic read of a category joins the look-back's measured row (6-Sep)", () => {
    const measured: BoardActionItem = {
      ...item("lookback:v4_inventory_snapshot.days_of_cover:Bags & Totes:28d", "Bags & Totes is -35.1% against its target band over the last 28 days"),
      impactRupees: 14_825_026,
      body: "Days of Cover (network): 35.7 against 55 target band over the last 28 days.",
      action: "Bring Bags & Totes back inside the cover band — expedite the inbound orders already raised for its short lines before raising new ones.",
      insight: { source: "lookback-scan", status: "new", verdict: null, investigated: false, explainable: false, investigatedAt: null, ledgerKey: "lookback|inventory-aging|v4_inventory_snapshot.days_of_cover:Bags & Totes:28d", sharedWith: [], relatedTo: [], reinvestigable: false, reviewVerdict: null, entity: "category|Bags & Totes" },
    }
    const read: BoardActionItem = {
      ...item("holistic:category|Bags & Totes", "Bags & Totes exhibits severe stock bifurcation with simultaneous deficit and surplus"),
      impactRupees: 1_650_000,
      body: "Bags & Totes carries ₹16.5L in short cover while simultaneously holding ₹1.78Cr in surplus cover and 37.7 days of cover against the 55–65 days target band.",
      action: "Rebalance Bags & Totes inventory across locations using intra-store stock transfers before initiating new purchase orders.",
      insight: { source: "holistic-scan", status: "new", verdict: "holistic", investigated: true, explainable: false, investigatedAt: null, ledgerKey: "holistic|inventory-aging|category|Bags & Totes", sharedWith: [], relatedTo: [], reinvestigable: false, reviewVerdict: null, entity: "category|Bags & Totes" },
    }
    const other = withKey(item("out", "Bottle Graphic is out at Malleshwaram"), "entity|sku|sku-bottles-tumblers-15")
    const rows = collapseSharedRows([measured, read, other])
    expect(rows.map((r) => r.id)).toEqual([measured.id, other.id])
    const kept = rows[0]!
    expect(kept.title).toBe(measured.title) // the measured numbers lead
    expect(kept.body).toBe(`${measured.body} Read across the whole board: ${read.body}`)
    expect(kept.action).toBe(read.action) // the cross-number read is the richer next step
    expect(kept.insight?.sharedWith).toEqual([read.title])
  })

  it("a store's one-day miss and its 7-day look-back are one row, the second finding stated on the first", () => {
    const miss = withKey({ ...item("store-vs-expected:s10", "Yelahanka took -10.6% against expectation"), body: "₹4.2L against ₹4.6L expected." }, "entity|store|s10")
    miss.insight!.entity = "store|s10"
    const week = withKey({ ...item("lookback:v4_trading_day.net_sales:s10:7d", "Yelahanka is -8.0% against its forecast over the last 7 days"), severity: "needs_look" }, "lookback|network-pulse|v4_trading_day.net_sales:s10:7d")
    week.insight!.source = "lookback-scan"
    week.insight!.entity = "store|s10"
    const rows = collapseSharedRows([miss, week])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.body).toBe("₹4.2L against ₹4.6L expected. Also: Yelahanka is -8.0% against its forecast over the last 7 days.")
    expect(rows[0]!.insight?.sharedWith).toEqual([week.title])
  })

  it("never collapses holistic rows or items with no ledger row", () => {
    const h1 = withKey(item("h1", "A"), "holistic|inventory-aging|x", "holistic-scan")
    const h2 = withKey(item("h2", "B"), "holistic|inventory-aging|x", "holistic-scan")
    expect(collapseSharedRows([h1, h2, item("p", "P"), item("q", "Q")])).toHaveLength(4)
  })
})

describe("applyInsights — root and symptoms (T4)", () => {
  const label = "HSR Layout · 7 days to 8 Aug — 2 items share this cause"
  const ref = (itemId: string) => ({ boardSlug: BOARD.slug, itemId, title: itemId, sourceTileKey: "t", severity: "act_today" as const, impactRupees: 1 })

  it("carries the server's cluster onto a provider item and leaves its body alone — only the list that folds adds the line", () => {
    const rows = [
      row({ ledgerKey: "root", why: "ledger why", itemRefs: [ref("a")], cluster: { rootKey: "root", role: "root", size: 2, label } }),
      row({ ledgerKey: "child", why: "ledger why", itemRefs: [ref("b")], cluster: { rootKey: "root", role: "child", size: 2, label } }),
    ]
    const out = applyInsights([item("a", "A"), item("b", "B")], rows, BOARD)
    expect(out[0]!.cluster).toEqual({ rootKey: "root", role: "root", size: 2, label })
    expect(out[0]!.body).toBe("body")
    expect(out[1]!.cluster?.role).toBe("child")
    expect(out[1]!.body).toBe("body")
  })

  it("leaves an item alone when its row carries no cluster (flag off, or a single)", () => {
    const out = applyInsights([item("a", "A")], [row({ why: "ledger why", itemRefs: [ref("a")] })], BOARD)
    expect(out[0]!.cluster).toBeUndefined()
    expect(out[0]!.body).toBe("body")
  })

  it("an authored row keeps the body the server wrote, and its cluster", () => {
    const authored = row({
      ledgerKey: "lookback|inventory-aging|x",
      source: "lookback-scan",
      severity: "act_today",
      impactInr: 9,
      title: "T",
      body: "Cover short.",
      action: "Do",
      contextLine: "c",
      itemRefs: [ref("lookback:x")],
      cluster: { rootKey: "root", role: "child", size: 2, label },
    })
    const out = applyInsights([], [authored], BOARD)
    expect(out[0]!.body).toBe("Cover short.")
    expect(out[0]!.cluster?.rootKey).toBe("root")
  })
})
