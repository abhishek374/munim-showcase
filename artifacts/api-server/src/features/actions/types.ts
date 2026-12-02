/**
 * Actions across boards — server-side contracts for Phase 2/3
 * (HANDOFF-actions-across-boards.md §16–§17).
 *
 * The client's `BoardActionItem` (web features/actions/types.ts) stays
 * the ONE rendering contract. What lives here is the server's view of the
 * same items: enough to (a) key an item into the insight ledger, (b) rank it
 * for the budget-capped background investigation, and (c) build the
 * `MetricCall` the RCA engine needs without a planner (§13 item 1).
 */

export type ActionSeverity = "act_today" | "needs_look" | "worth_knowing";

export const SEVERITY_ORDER: Record<ActionSeverity, number> = {
  act_today: 0,
  needs_look: 1,
  worth_knowing: 2,
};

/** One row of the WHAT MOVED IT panel — identical shape to the client's ActionDriver. */
export interface ActionDriver {
  label: string;
  value: string;
  unit?: string;
}

/**
 * The metric × entity × window an item can be investigated on. Built from
 * what the flagging scan already knows about the item (the store it names,
 * the SKU it names) — never from an LLM. `filters` go straight onto the
 * MetricCall; the executor's dimension resolver maps a store NAME on
 * `store_id` to the real id, so scans can pass the name the board shows.
 */
export interface InvestigationTarget {
  table: string;
  metric: string;
  /** `eq` names one entity; `in` a set of them (a launch cohort's SKUs). */
  filters: { column: string; op: "eq" | "in"; value: string | string[] }[];
  windowDays: number;
  /** How the narration names the entity: "Malleshwaram", "Soft Toy - Mini Coconut". */
  entityLabel: string;
}

/**
 * The real-world thing a flagged item is about — §18.3. Items from ANY
 * provider that resolve to the same entity in one pass share one ledger row:
 * one candidate, one investigation, every provider's item in `item_refs`.
 * `id` is the stable identifier the data service emits (dim_sku.sku_id,
 * dim_store.store_id) — never the display name, which is not unique
 * (three current SKUs are called "Belly Pot Candle - Pink"). A snapshot
 * materialized before those keys existed falls back to `name:<label>`.
 */
export interface FlaggedEntity {
  /** "category" joined 6-Sep: the look-back's cover rows and the holistic scan's category patterns are about the same thing. */
  kind: "sku" | "store" | "category";
  id: string;
  label: string;
}

/**
 * A flagged item as the server-side scan sees it. `itemId` is derived the
 * SAME way the client provider derives `BoardActionItem.id` — that equality
 * is the join between a ledger row and the item the board renders.
 */
export interface ScannedActionItem {
  boardSlug: string;
  boardTitle: string;
  sourceTileKey: string;
  itemId: string;
  severity: ActionSeverity;
  impactRupees: number;
  title: string;
  /** What the item is about, for the cross-provider merge. null = no entity (a cohort curve, an occasion note). */
  entity: FlaggedEntity | null;
  /** null = a real item with nothing investigable behind it. */
  target: InvestigationTarget | null;
  /**
   * The card's own figures, as the card shows them (24-Nov-2026): a board read
   * prints them for the "What needs you today" tile, so Ask and the summaries
   * quote the card's numbers instead of re-deriving them over another window.
   */
  figures?: CardFigure[];
}

/** One figure on a card: "Sales, the 30 days before" · "₹68.4k". */
export interface CardFigure {
  label: string;
  value: string;
}

export type InsightSource = "declarative-scan" | "holistic-scan" | "lookback-scan" | "on-demand";
export type InsightStatus = "new" | "ongoing" | "recovered" | "resolved";

/**
 * A human's judgment on the DIAGNOSIS a row holds (§16 item 5) — distinct
 * from flagging an item for follow-up (the client's flag-store) and from the
 * row's lifecycle. Set only on an investigated row (declarative, on-demand or
 * holistic), cleared whenever the diagnosis it judged is replaced: a fresh
 * investigation, a signature change, a holistic pattern whose `why` moved.
 * §16 item 6 (feeding verdicts back as priors) reads this column later; it
 * is recorded first so there is something to feed.
 */
export type ReviewVerdict = "correct" | "incorrect";

export interface InsightItemRef {
  boardSlug: string;
  itemId: string;
  title: string;
  sourceTileKey: string;
  severity: ActionSeverity;
  impactRupees: number;
}

/**
 * T4 (tds-reading-2026-09-27-plan) — one root, symptoms beneath it. Stamped
 * on a served row only with ACTIONS_CLUSTER=on, by `cluster.ts` over facts
 * the ledger already holds: the same verified investigation target, or a
 * declared DriverEdge whose driver row is itself flagged in the same window.
 * Never by wording. Additive: a client that ignores it sees today's list.
 */
export interface ActionCluster {
  /** The root row's ledgerKey — the same value on the root and on every child. */
  rootKey: string;
  role: "root" | "child";
  /** Rows in the cluster, root included. */
  size: number;
  /** "HSR Layout · 7 days to 8 Aug — 8 items share this cause", from ledger facts only. */
  label: string;
}

/** A ledger row as stored (insight-ledger.ts) and as served to the client. */
export interface InsightRow {
  id: string;
  ledgerKey: string;
  source: InsightSource;
  status: InsightStatus;
  metric: string | null;
  entity: string | null;
  windowDays: number | null;
  target: InvestigationTarget | null;
  signature: string | null;
  itemRefs: InsightItemRef[];
  /** Holistic-scan rows carry their own copy — they are items the client never computed. */
  severity: ActionSeverity | null;
  impactInr: number | null;
  title: string | null;
  body: string | null;
  action: string | null;
  contextLine: string | null;
  verdict: string | null;
  why: string | null;
  drivers: ActionDriver[] | null;
  relatedKeys: string[];
  dataVersion: string | null;
  investigationMs: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  investigatedAt: string | null;
  recoveredAt: string | null;
  resolvedAt: string | null;
  /** §16 item 5 — the human review of this row's diagnosis; null = not reviewed. */
  reviewVerdict: ReviewVerdict | null;
  reviewedAt: string | null;
  /** The session user id that reviewed it — attribution, never rendered by name. */
  reviewedBy: string | null;
  /** The signature the actions pulse last sent for this row, and when — null = never sent (HANDOFF §21.4). */
  lastSentSignature: string | null;
  lastSentAt: string | null;
  /** T4 — present only with ACTIONS_CLUSTER=on and only on a row that sits in a cluster (cluster.ts). */
  cluster?: ActionCluster;
}

/**
 * §19.2 — the three-way breakdown of one investigation. Every factor the
 * investigation touched, or knows it cannot touch, lands in exactly one
 * bucket, so a fully-checked-and-unexplained case renders as a closed
 * investigation ("checked N things, none explains it, M couldn't be
 * checked"), never as a blank panel or a failure.
 *
 *   ruled-out       checked, inside its own normal range — or anomalous but
 *                   moved the OTHER way (it offset the move, did not add to
 *                   it). A positive finding, not silence.
 *   contributes     checked, anomalous, in the driver's declared direction.
 *                   For an influence driver this is still correlation — the
 *                   bucket says which way it pointed; the renderer hedges
 *                   it and never says "caused".
 *   not-measurable  a named factor with no data behind it: a declared
 *                   driver the executor could not measure this window, or a
 *                   factor the semantic layer declares as absent altogether
 *                   (footfall, weather — schema.ts UnmeasuredFactor).
 *   inconclusive    checked, but the check could not decide: a driver with
 *                   no baseline of its own, or a segment share between the
 *                   engine's refute (<10%) and support (≥25%) thresholds.
 *                   Named so it is never mistaken for ruled out.
 */
export type CheckOutcome = "ruled-out" | "contributes" | "not-measurable" | "inconclusive";

/** Where the check came from — decides the register the renderer uses for it. */
export type CheckKind =
  | "component" // arithmetic identity leg (bills, ABV) — direct attribution allowed
  | "influence" // correlated driver — hedged, never "caused by"
  | "segment" // a verified dimension slice (contributionPct)
  | "estimate" // the stock-out lost-sales estimate (§19.3) — its own, more hedged register
  | "absent"; // a declared UnmeasuredFactor — no data at all

export interface InvestigationCheck {
  /** How the panel names it: "Bills", 'occasion code "friendship_day"', "Footfall". */
  factor: string;
  outcome: CheckOutcome;
  kind: CheckKind;
  /** The measured clause behind the verdict — §6 register (a tag, not a sentence). */
  detail: string;
}

/** One SKU that sat at zero on hand at the investigated store this window (§19.3). */
export interface StockoutLostSalesItem {
  skuName: string;
  zeroDays: number;
  instockDays: number;
  /** Units/day on in-stock days — null when there were too few in-stock days to say. */
  velocityPerDay: number | null;
  priceInr: number | null;
  /** velocity × zeroDays × price — null when not estimable (listed, not counted). */
  estInr: number | null;
}

/**
 * §19.3 — the physically-grounded stock-out estimate. A SEPARATE category
 * from a hypothesis's `contributionPct`: that is a filtered re-measure of an
 * additive slice; this is own-velocity × days-out × price, an estimate that
 * assumes displaced (not substituted) demand and normal sell-through. It is
 * never rendered with a verified hypothesis's confidence language.
 */
export interface StockoutLostSales {
  windowDays: number;
  items: StockoutLostSalesItem[];
  /** Sum of the estimable items' estInr. 0 with no items = no seller sat at zero — a real ruled-out. */
  totalInr: number;
  /** The gap the estimate is set against: observed − expected when the premise check ran, else the window-over-window delta. Negative = a shortfall. */
  gapInr: number | null;
  /** totalInr ÷ |gapInr| × 100, one decimal — only when the gap IS a shortfall; null otherwise (nothing to explain). */
  pctOfGap: number | null;
}

/** What one investigation renders to — the fields the ledger persists and the panel shows. */
export interface RenderedInsight {
  verdict: "explained" | "partial" | "inconclusive" | "not-an-anomaly";
  why: string;
  drivers: ActionDriver[];
  /**
   * §19.4 — the recommendation pulled from whichever driver actually moved:
   * a stock-out-shaped shortfall recommends the transfer/PO, a basket-shaped
   * one pricing/assortment, a traffic-shaped one the floor. Null when no
   * lever explains the move — the item then keeps its own action line, which
   * for a store-miss item is already the honest generic "ask the store lead
   * what changed" (§19.4: that IS the right recommendation when everything
   * measurable is ruled out) and for a stock-out item is its own transfer/PO
   * line. The client applies a non-null action over the item's; a null never
   * overwrites a specific one with a generic one.
   */
  action: string | null;
  /** The three-way breakdown the `why` paragraph and the driver rows are rendered from. */
  checks: InvestigationCheck[];
  lostSales: StockoutLostSales | null;
}
