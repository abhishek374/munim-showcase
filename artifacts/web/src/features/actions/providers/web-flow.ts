/**
 * Board-action provider — Web Flow (`web-flow:summary`).
 *
 * Missed when the Web Flow board first shipped (3-Sep) — every OTHER board
 * gets a provider here the moment it has a "what needs you today" tile, and
 * Web Flow's has had one since day one; it just never got wired into this
 * registry. Caught when Abhishek noticed Web Flow's items don't show up in
 * "Actions across boards" the way Inventory/Product/Sales's do.
 *
 * Reuses the SAME useV3WebFlowSummary() the board tile itself reads — one
 * fetch, TanStack's cache serves both surfaces — but writes its own PLAIN
 * TEXT bodies rather than importing the tile's copy functions, which return
 * JSX (bold spans) for inline rendering. Same facts, same numbers, text
 * shape suited to this surface instead of the tile's.
 *
 * The translation is a pure function (`translateWebFlowSummary`) so it can be
 * tested against a real payload without a query client; the hook is a thin
 * wrapper. Handoff §6 holds: every number below is one the summary endpoint
 * already returned. Nothing is derived here beyond formatting.
 */
import { inr } from "@/features/boards/components/BoardChrome"
import { webFlowActions, type WebFlowSummaryItem } from "@workspace/board-grammar"
import { useV3WebFlowSummary, type V3WebFlowSummaryItem } from "@/features/analytics/api-v3"
import type { BoardActionItem } from "../types"
import { useActionInsights } from "../ledger-api"
import { applyInsights } from "./with-insights"

const SLUG = "web-flow"
const TITLE = "Web Flow"

/**
 * The translation itself lives in @workspace/board-grammar (web-flow-actions.ts)
 * so the api-server's scan (features/actions/scan/web-flow.ts) writes the SAME
 * rows to the insight ledger that this provider shows. Bound here to the
 * browser's ₹ formatter.
 */
const shared = webFlowActions(inr)

export function translateWebFlowItem(it: V3WebFlowSummaryItem): BoardActionItem {
  return shared.translateWebFlowItem(it as WebFlowSummaryItem)
}

export function translateWebFlowSummary(items: readonly V3WebFlowSummaryItem[] | undefined): BoardActionItem[] {
  return shared.translateWebFlowSummary(items as readonly WebFlowSummaryItem[] | undefined)
}

export function useWebFlowActions(enabled = true): { items: BoardActionItem[]; isLoading: boolean; isError: boolean; error?: unknown } {
  const q = useV3WebFlowSummary(enabled)
  // The insight ledger, same as every other provider: a ledger-fed why/drivers
  // where a pass has one, the declarative text above where it hasn't. Web Flow
  // was the one provider that never looked (5-Sep).
  const insights = useActionInsights(SLUG)
  return {
    items: applyInsights(translateWebFlowSummary(q.data?.items), insights.data?.rows, { slug: SLUG, title: TITLE }),
    // A disabled query (a brand with no web data) is pending forever — not loading.
    isLoading: enabled && q.isPending,
    isError: q.isError,
    error: q.error,
  }
}
