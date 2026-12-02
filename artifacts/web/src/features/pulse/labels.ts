/**
 * Human labels for the R1–R7 report types.
 *
 * The DB stores report_type as R1_MORNING / R4_WEEKLY etc. Several screens
 * (Delivery Log, Pulses) need the readable name, so it lives in one place
 * rather than being re-derived per screen.
 *
 * Mirrors METRICS_REGISTRY on the server — keep the two in step.
 */
export const REPORT_LABELS: Record<string, string> = {
  R1_MORNING: "Morning Brief",
  R2_TRADING_ALERT: "Trading Alert",
  R3_CLOSE_OF_DAY: "Close of Day",
  R4_WEEKLY: "Weekly Review",
  R5_STOCK_CASH: "Stock & Cash",
  R6_DROP_PERFORMANCE: "Drop Performance",
  R7_CAMPAIGN_RESULT: "Campaign Result",
  R8_STORE_SCORECARD: "Store Scorecard",
  R9_PROFIT_PER_STORE: "Profit per store",
  // Registry ids, as used by the pulse-config surface
  R1: "Morning Brief",
  R2: "Trading Alert",
  R3: "Close of Day",
  R4: "Weekly Review",
  R5: "Stock & Cash",
  R6: "Drop Performance",
  R7: "Campaign Result",
  R8: "Store Scorecard",
  R9: "Profit per store",
}

export function reportLabel(id: string | null | undefined): string {
  if (!id) return "—"
  return REPORT_LABELS[id] ?? id
}
