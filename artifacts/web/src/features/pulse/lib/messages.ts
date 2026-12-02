import { formatCurrency, formatNumber } from "@/lib/utils"
import { formatBriefingDate, trendText } from "./format"

// ---- Compose the store manager's message ----
export function buildManagerMessage(store: {
  storeName: string
  salesYesterday: number
  billsYesterday: number
  avgBill: number
  salesVs4wkAvgPct: number | null
  billsVs4wkAvgPct: number | null
  avgBillVs4wkAvgPct: number | null
  topAlert: string | null
  slippageHours: string | null
}, weekday: string): string {
  const date = formatBriefingDate()

  const lines: string[] = [
    `📊 *${store.storeName} — ${date}*`,
    ``,
    `💰 Sales: *${formatCurrency(store.salesYesterday)}*  ${trendText(store.salesVs4wkAvgPct, weekday)}`,
    `🧾 Bills: *${formatNumber(store.billsYesterday)}*  ${trendText(store.billsVs4wkAvgPct, weekday)}`,
    `💳 Avg Bill: *${formatCurrency(store.avgBill)}*  ${trendText(store.avgBillVs4wkAvgPct, weekday)}`,
    ``,
  ]

  if (store.topAlert) {
    lines.push(`⚠️ *Action needed:*`)
    lines.push(store.topAlert)
  } else {
    lines.push(`✅ All metrics on track — great work!`)
  }

  if (store.slippageHours) {
    lines.push(``)
    lines.push(`🕐 Slippage window: ${store.slippageHours}`)
  }

  lines.push(``)
  lines.push(`_Sent by Munim at 7:30 AM_`)

  return lines.join("\n")
}

// ---- Compose the founder's network message ----
export function buildFounderMessage(summary: {
  totalSalesYesterday: number
  totalBillsYesterday: number
  avgBillNetwork: number
  salesVs4wkAvgPct: number | null
  topStore: string
  bottomStore: string
  storesAboveAvg: number
  storesBelowAvg: number
  totalSkusAtRisk: number
  cashFrozenTotal: number
  baselineWeekday?: string
}): string {
  const date = formatBriefingDate()
  const weekday = summary.baselineWeekday ?? "weekday"

  const lines: string[] = [
    `🌐 *Network Morning Briefing — ${date}*`,
    ``,
    `💰 Network Sales: *${formatCurrency(summary.totalSalesYesterday)}*  ${trendText(summary.salesVs4wkAvgPct, weekday)}`,
    `🧾 Total Bills: *${formatNumber(summary.totalBillsYesterday)}*   Avg Bill: *${formatCurrency(summary.avgBillNetwork)}*`,
    ``,
    `📈 Above avg: ${summary.storesAboveAvg} stores   📉 Below avg: ${summary.storesBelowAvg} stores`,
    `🥇 Top: *${summary.topStore}*`,
    `🔴 Lagging: *${summary.bottomStore}*`,
    ``,
    `📦 SKUs at risk: *${summary.totalSkusAtRisk}*   Cash frozen: *${formatCurrency(summary.cashFrozenTotal)}*`,
    ``,
    `_Briefings sent to all ${summary.storesAboveAvg + summary.storesBelowAvg} store managers at 7:30 AM_`,
  ]

  return lines.join("\n")
}
