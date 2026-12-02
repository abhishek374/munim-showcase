/**
 * Web Flow board actions — the ONE translation of `web-flow/summary` items into
 * "What needs you today" rows, shared by the browser (the board tile, the
 * cross-board pane) and the api-server (the flagged-item scan that feeds the
 * insight ledger, the actions pulse card).
 *
 * Moved here from web/features/actions/providers/web-flow.ts on
 * 5-Sep-2026 so the server never carries a second copy of these sentences —
 * the drift HANDOFF-actions-across-boards.md §10.2 warns about, and the
 * reason Web Flow had no server-side scan until now. Each side passes its own
 * ₹ formatter (they are byte mirrors of each other; this keeps it that way
 * without a third copy here).
 *
 * Handoff §6 holds: every number below is one the summary endpoint already
 * returned. Nothing is derived here beyond formatting.
 */

export interface WebFlowPaymentItem {
  kind: "payment"
  totalExposureInr: number | null
  paymentExposureInr: number | null
  gateways: Record<string, number>
}
export interface WebFlowMobileItem {
  kind: "mobile"
  conversionLossPp: { yesterday: number | null; last7dAvg: number | null; last30dAvg: number | null }
  errorSessionRatePct: { yesterday: number | null; last30dAvg: number | null }
  pageLoadP75Ms7d: number | null
  interactionLatencyMedianMs7d: number | null
}
export interface WebFlowProductItem {
  kind: "product"
  sku: string
  views30d: number | null
  viewToCartPct: number | null
  categoryViewToCartPct: number | null
  cartToPurchasePct: number | null
  cartToPurchaseGapPp: number | null
  opportunityInr: number | null
  searchQuery: string
  searchRevenueExposureInr: number | null
  searchToCartPct: number | null
  searchSuggestionCtrPct: number | null
}
export type WebFlowSummaryItem = WebFlowPaymentItem | WebFlowMobileItem | WebFlowProductItem

export type ActionSeverity = "act_today" | "needs_look" | "worth_knowing"
export interface ActionDriver {
  label: string
  value: string
  unit?: string
}

/** Structurally the client's BoardActionItem minus its `insight` — the same row, either side. */
export interface WebFlowActionRow {
  id: string
  boardSlug: string
  boardTitle: string
  sourceTileKey: string
  severity: ActionSeverity
  impactRupees: number
  title: string
  body: string
  action: string
  contextLine?: string
  why?: string
  drivers?: ActionDriver[]
}

export const WEB_FLOW_BOARD = { slug: "web-flow", title: "Web Flow", tile: "web-flow:summary" } as const

/** Bind the translation to a ₹ formatter — BoardChrome's `inr` in the browser, actions/format.ts's on the server. */
export function webFlowActions(inr: (n: number | null | undefined) => string) {
  const SLUG = "web-flow"
  const TITLE = "Web Flow"

  /**
   * Click-through target per item kind — the tile that holds the detail behind
   * the item, not the summary that merely lists it. Kinds the summary endpoint
   * does not emit today (search, site health) have no row here; an unknown kind
   * falls back to the summary tile itself so the chip still lands on the board.
   */
  const KIND_TILE: Record<WebFlowSummaryItem["kind"], string> = {
    payment: `${SLUG}:payment-funnel`,
    mobile: `${SLUG}:mobile-experience`,
    product: `${SLUG}:product-opportunities`,
  }
  const FALLBACK_TILE = `${SLUG}:summary`

  /**
   * Same floor the board tile uses (WebFlowTiles.tsx PAYMENT_MATERIALITY_FLOOR_INR):
   * below ₹500 the ₹ formatter prints "₹0", so "leaking ₹0 a week" next to a red
   * bar reads as broken math rather than as "healthy this week".
   */
  const PAYMENT_MATERIALITY_FLOOR_INR = 500

  /**
   * Severity mirrors the tile's own bar colours (WebFlowTiles.tsx KIND_BAR plus
   * its payment override), read back through SEVERITY_BAR:
   *
   *   payment, exposure ≥ floor  → --neg   → act_today
   *   payment, exposure < floor  → worth_knowing — the copy says "nothing on fire";
   *                                 a row that says so cannot sit in "needs a look"
   *                                 (5-Sep: it did, and read as a contradiction)
   *   mobile                     → --warn  → needs_look
   *   product                    → --warn  → needs_look
   *
   * So the pane and the tile always show the same colour for the same item.
   */
  function kindSeverity(it: WebFlowSummaryItem): ActionSeverity {
    if (it.kind === "payment") return paymentHasExposure(it) ? "act_today" : "worth_knowing"
    return "needs_look"
  }

  function paymentHasExposure(it: Extract<WebFlowSummaryItem, { kind: "payment" }>): boolean {
    return (it.totalExposureInr ?? 0) >= PAYMENT_MATERIALITY_FLOOR_INR
  }

  function pctPlain(n: number | null | undefined, digits = 2): string {
    if (n == null || !Number.isFinite(n)) return "—"
    return `${n.toFixed(digits)}%`
  }

  function ppDelta(n: number | null | undefined, digits = 1): string {
    if (n == null || !Number.isFinite(n)) return "—"
    return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}pp`
  }

  /** A points gap without its sign — the sentence carries the direction. */
  function ppAbs(n: number | null | undefined, digits = 1): string {
    if (n == null || !Number.isFinite(n)) return "—"
    return Math.abs(n).toFixed(digits)
  }

  function ms(n: number | null | undefined): string {
    if (n == null || !Number.isFinite(n)) return "—"
    return `${Math.round(n).toLocaleString("en-IN")} ms`
  }

  function count(n: number | null | undefined): string {
    if (n == null || !Number.isFinite(n)) return "—"
    return Math.round(n).toLocaleString("en-IN")
  }

  function paymentItem(it: Extract<WebFlowSummaryItem, { kind: "payment" }>): WebFlowActionRow {
    const entries = Object.entries(it.gateways).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    const worst = entries[0]
    const hasExposure = paymentHasExposure(it)
    // Plain voice: docs/ACTIONS-RENDERING-GUIDELINES.md §0.
    const title =
      hasExposure && worst
        ? `Checkout is losing about ${inr(it.totalExposureInr)} a week, and ${worst[0]} fails ${pctPlain(worst[1])} of payments`
        : worst
          ? `${worst[0]} fails ${pctPlain(worst[1])} of payments, but checkout sales are normal this week`
          : "Checkout sales are normal this week"
    const body = hasExposure
      ? `Fewer checkouts turned into orders this week than in a normal week: about ${inr(it.totalExposureInr)} of orders lost over 7 days, ${inr(it.paymentExposureInr)} of it at the payment step.${worst ? ` ${worst[0]} fails ${pctPlain(worst[1])} of payment attempts, the worst of your payment gateways.` : ""}`
      : `Checkouts turned into orders at their normal rate this week, so nothing was lost.${worst ? ` ${worst[0]} still fails ${pctPlain(worst[1])} of payment attempts, the worst of your payment gateways.` : ""}`
    const action = hasExposure
      ? `Raise the failures with ${worst ? worst[0] : "the worst payment gateway"} and send retries to a healthier gateway this week. Check the failure rates again tomorrow.`
      : worst
        ? `Ask ${worst[0]} to bring its failure rate down. It is not costing sales this week, so this is not urgent.`
        : "Nothing to do this week. Check again next week."
    const drivers: ActionDriver[] = [
      { label: "Orders lost at checkout", value: inr(it.totalExposureInr), unit: "last 7 days, against a normal week" },
      { label: "Of that, at payment", value: inr(it.paymentExposureInr), unit: "last 7 days" },
      ...entries.map(([name, rate], i): ActionDriver => ({
        label: name,
        value: pctPlain(rate),
        unit: i === 0 ? "of payments fail, 7-day average · worst" : "of payments fail, 7-day average",
      })),
    ]
    return {
      id: "payment",
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: KIND_TILE.payment,
      severity: kindSeverity(it),
      impactRupees: it.totalExposureInr ?? 0,
      title,
      body,
      action,
      contextLine: hasExposure
        ? `How we measured: the last 7 days of checkouts against their rate over the 28 days before · ${inr(it.totalExposureInr)} at stake`
        : "How we measured: the last 7 days of checkouts against their rate over the 28 days before · nothing at stake this week",
      why: hasExposure
        ? "The lost orders are the checkouts that would have become orders at the normal rate of the last 28 days, minus the ones that did. Most of the fall is at the payment step, so the payment gateways may be the reason. This is not proven."
        : "Checkouts are turning into orders at their normal rate, so nothing is lost this week. The worst gateway still fails often, which is worth fixing but not urgent.",
      drivers,
    }
  }

  function mobileItem(it: Extract<WebFlowSummaryItem, { kind: "mobile" }>): WebFlowActionRow {
    return {
      id: "mobile",
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: KIND_TILE.mobile,
      severity: kindSeverity(it),
      // No single ₹ figure this item ranks by (same reasoning the board tile
      // itself states) — 0 sorts it last within its band, per WebFlowActionRow's
      // own convention, rather than inventing a number this metric doesn't have.
      impactRupees: 0,
      title: "Phone visitors who hit an error buy less often",
      body: `Visits with an error turned into orders ${ppAbs(it.conversionLossPp.last7dAvg)} points less often than visits without one over the last 7 days (${ppAbs(it.conversionLossPp.last30dAvg)} over 30 days). ${pctPlain(it.errorSessionRatePct.yesterday)} of phone visits hit an error yesterday, against ${pctPlain(it.errorSessionRatePct.last30dAvg)} on a normal day. The errors may be the reason; this is not proven.`,
      action: "Ask Munim on the mobile tile which phone browser has the most errors, and give that one to your developer first",
      contextLine: "How we measured: visits with an error against visits without one, over the same days · no ₹ figure to rank by",
      why:
        "We compare phone visits that hit an error with visits that did not, over the same days. The difference shows up on every browser and phone type, so it looks like a site problem, not one device. It may not be the cause of lost sales; this is not proven.",
      drivers: [
        { label: "Buy less often, yesterday", value: ppDelta(it.conversionLossPp.yesterday), unit: "points, error visits vs clean" },
        { label: "Buy less often, last 7 days", value: ppDelta(it.conversionLossPp.last7dAvg), unit: "points, error visits vs clean" },
        { label: "Buy less often, last 30 days", value: ppDelta(it.conversionLossPp.last30dAvg), unit: "points, error visits vs clean" },
        {
          label: "Visits with an error, yesterday",
          value: pctPlain(it.errorSessionRatePct.yesterday),
          unit: `vs ${pctPlain(it.errorSessionRatePct.last30dAvg)} on a normal day (30-day average)`,
        },
        { label: "Page load time (slowest quarter)", value: ms(it.pageLoadP75Ms7d), unit: "7-day average" },
        { label: "Time to respond to a tap", value: ms(it.interactionLatencyMedianMs7d), unit: "7-day average" },
      ],
    }
  }

  function productItem(it: Extract<WebFlowSummaryItem, { kind: "product" }>): WebFlowActionRow {
    return {
      id: `product:${it.sku}`,
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: KIND_TILE.product,
      severity: kindSeverity(it),
      impactRupees: it.opportunityInr ?? 0,
      title: `${it.sku} gets many visitors but few add it to cart`,
      body: `${count(it.views30d)} views in the last 30 days, but only ${pctPlain(it.viewToCartPct)} added it to cart, against ${pctPlain(it.categoryViewToCartPct)} for similar products. If it matched them, it could add about ${inr(it.opportunityInr)} in sales. People who add it to cart buy at a normal rate (${pctPlain(it.cartToPurchasePct)}), so the product page, price or offer is the likely problem, not checkout. Searches for "${it.searchQuery}" also turn into few carts (${pctPlain(it.searchToCartPct)}).`,
      action: `Improve ${it.sku}'s product page, price or offer, and check what shoppers find when they search "${it.searchQuery}"`,
      contextLine: `How we measured: 30 days of product views and searches, against products in the same category · about ${inr(it.opportunityInr)} at stake`,
      why:
        `The ${inr(it.opportunityInr)} is the extra sales if this product turned views into carts as often as similar products, and those carts then became orders at its own rate. Checkout works as well as for similar products, so the loss is on the product page.`,
      drivers: [
        { label: "Views", value: count(it.views30d), unit: "30 days" },
        { label: "Views that add to cart", value: pctPlain(it.viewToCartPct), unit: `vs ${pctPlain(it.categoryViewToCartPct)} for similar products` },
        { label: "Carts that become orders", value: pctPlain(it.cartToPurchasePct), unit: `${ppDelta(it.cartToPurchaseGapPp)} vs similar products` },
        { label: "Possible extra sales", value: inr(it.opportunityInr), unit: "30 days, an estimate" },
        {
          label: `Search "${it.searchQuery}"`,
          value: inr(it.searchRevenueExposureInr),
          unit: `${pctPlain(it.searchToCartPct)} of searches add to cart · ${pctPlain(it.searchSuggestionCtrPct)} click a suggestion`,
        },
      ],
    }
  }

  /**
   * Pure: one summary item in, one WebFlowActionRow out. `id` comes from the
   * item's own identity (the kind, plus the SKU for product items) — never the
   * array position — so a flag survives the list reordering overnight.
   */
  function translateWebFlowItem(it: WebFlowSummaryItem): WebFlowActionRow {
    switch (it.kind) {
      case "payment":
        return paymentItem(it)
      case "mobile":
        return mobileItem(it)
      case "product":
        return productItem(it)
      default: {
        // A kind this client doesn't know yet (the endpoint grew before the
        // frontend did). Land it on the summary tile rather than dropping it.
        const unknown = it as { kind: string }
        return {
          id: unknown.kind,
          boardSlug: SLUG,
          boardTitle: TITLE,
          sourceTileKey: FALLBACK_TILE,
          severity: "needs_look",
          impactRupees: 0,
          title: `Web Flow flagged "${unknown.kind}"`,
          body: "This item type is newer than the app build — open the board to read it.",
          action: "Open the Web Flow board",
        }
      }
    }
  }

  function translateWebFlowSummary(items: readonly WebFlowSummaryItem[] | undefined): WebFlowActionRow[] {
    return (items ?? []).map(translateWebFlowItem)
  }

  return { translateWebFlowItem, translateWebFlowSummary }
}
