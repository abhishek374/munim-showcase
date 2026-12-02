/**
 * The words the sales tiles use for an order, its average and the whole
 * business — one place, so the board (browser), the pulse card (server PNG)
 * and the digest cannot name the same column two ways.
 *
 * Legacy (the demo retail chain, any deployment without capabilities): the
 * chain's words — Bills, Avg bill, Network, the "Trading" section. A brand
 * with no physical stores (`has_physical_stores` false — an online D2C brand):
 * Orders, AOV, All channels, and a "Sales" section. The condition is the same
 * `noStores` the rest of brand copy reads (`useBrandCopyConditions` in the
 * web app, `brandCopyConditions` in the API); this module only names words.
 */
export interface SalesVocabulary {
  /** Column / stat label for the count of transactions: "Bills" | "Orders". */
  orders: string
  /** The same, mid-sentence: "bills" | "orders". */
  ordersLower: string
  /** Column label for net sales ÷ that count: "Avg bill" | "AOV". */
  avgOrder: string
  /** The same, mid-sentence: "avg bill" | "AOV". */
  avgOrderLower: string
  /** How a legend names it the first time: "Avg bill" | "AOV (average order value)". */
  avgOrderTerm: string
  /** The whole-business column / row: "Network" | "All channels". */
  total: string
  /** Board section label for the `trading` section: "Trading" | "Sales". */
  tradingSection: string
}

const LEGACY: SalesVocabulary = {
  orders: "Bills",
  ordersLower: "bills",
  avgOrder: "Avg bill",
  avgOrderLower: "avg bill",
  avgOrderTerm: "Avg bill",
  total: "Network",
  tradingSection: "Trading",
}

const ONLINE: SalesVocabulary = {
  orders: "Orders",
  ordersLower: "orders",
  avgOrder: "AOV",
  avgOrderLower: "AOV",
  avgOrderTerm: "AOV (average order value)",
  total: "All channels",
  tradingSection: "Sales",
}

/** The sales words for this brand: `noStores` true → D2C words, else the chain's (legacy). */
export function salesVocabulary(noStores: boolean): SalesVocabulary {
  return noStores ? ONLINE : LEGACY
}
