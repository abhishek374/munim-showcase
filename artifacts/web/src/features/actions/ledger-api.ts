/**
 * The insight ledger, from the client — HANDOFF-actions-across-boards.md §17.
 *
 * `useActionInsights(board)` is one SELECT on the server (§17 item 3); it
 * never triggers an investigation. `useExplainAction()` is the one-row
 * on-demand fallback (§17 item 4), called from an expanded item's own panel;
 * with `force` it is the human's "Investigate again" (§20). `useReviewAction()`
 * records a person's verdict on a row's diagnosis (§16 item 5).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { ActionCluster, ActionDriver, ActionInsightSource, ActionSeverity, ReviewVerdict } from "./types"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export interface InsightItemRefDto {
  boardSlug: string
  itemId: string
  title: string
  sourceTileKey: string
  severity: ActionSeverity
  impactRupees: number
}

/** Mirrors api-server features/actions/types.ts InsightRow — the fields the client reads. */
export interface InsightRowDto {
  ledgerKey: string
  source: ActionInsightSource
  status: "new" | "ongoing" | "recovered" | "resolved"
  target: unknown | null
  /** "kind|id" of the real-world thing the row is about, when it has one — the cross-source merge key (§18.3). */
  entity?: string | null
  itemRefs: InsightItemRefDto[]
  severity: ActionSeverity | null
  impactInr: number | null
  title: string | null
  body: string | null
  action: string | null
  contextLine: string | null
  verdict: string | null
  why: string | null
  drivers: ActionDriver[] | null
  relatedKeys: string[]
  investigatedAt: string | null
  reviewVerdict: ReviewVerdict | null
  reviewedAt: string | null
  /** When the ledger first and last saw the row flagged (ISO). */
  firstSeenAt?: string
  lastSeenAt?: string
  /** When a person marked it done; kept after it comes back or recovers. */
  resolvedAt?: string | null
  recoveredAt?: string | null
  /** T4 — present only with ACTIONS_CLUSTER=on, on a row that sits in a cluster. */
  cluster?: ActionCluster
}

export interface InsightsResponse {
  board: string
  rows: InsightRowDto[]
  scannable: boolean
}

export const insightsQueryKey = (boardSlug: string) => ["actions", "insights", boardSlug] as const

export function useActionInsights(boardSlug: string) {
  return useQuery<InsightsResponse>({
    queryKey: insightsQueryKey(boardSlug),
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/actions/insights?board=${encodeURIComponent(boardSlug)}`, { credentials: "include" })
      if (!r.ok) throw new Error(`Failed to load insights for ${boardSlug}`)
      return r.json() as Promise<InsightsResponse>
    },
    staleTime: 60_000,
  })
}

/** `force` = re-run even though the row already holds a result or is resolved (HANDOFF §20). */
export async function explainAction(boardSlug: string, itemId: string, force = false): Promise<InsightRowDto> {
  const r = await fetch(`${BASE}/api/actions/insights/explain`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(force ? { boardSlug, itemId, force: true } : { boardSlug, itemId }),
  })
  const body = (await r.json().catch(() => ({}))) as { row?: InsightRowDto; error?: string }
  if (!r.ok || !body.row) throw new Error(body.error ?? "The investigation could not run right now")
  return body.row
}

export interface ExplainVars {
  boardSlug: string
  itemId: string
  force?: boolean
}

export function useExplainAction() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ boardSlug, itemId, force }: ExplainVars) => explainAction(boardSlug, itemId, force ?? false),
    // retry:false on purpose — a truthy mutation retry hangs the promise
    // forever in this TanStack version; the panel offers a visible Retry.
    retry: false,
    onSuccess: (_row, vars) => {
      void qc.invalidateQueries({ queryKey: insightsQueryKey(vars.boardSlug) })
    },
  })
}

/** Record (or clear, with `null`) a person's verdict on the row's diagnosis — §16 item 5. */
export async function reviewAction(boardSlug: string, itemId: string, verdict: ReviewVerdict | null): Promise<InsightRowDto> {
  const r = await fetch(`${BASE}/api/actions/insights/review`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardSlug, itemId, verdict }),
  })
  const body = (await r.json().catch(() => ({}))) as { row?: InsightRowDto; error?: string }
  if (!r.ok || !body.row) throw new Error(body.error ?? "Could not save the review")
  return body.row
}

export interface ReviewVars {
  boardSlug: string
  itemId: string
  verdict: ReviewVerdict | null
}

export function useReviewAction() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ boardSlug, itemId, verdict }: ReviewVars) => reviewAction(boardSlug, itemId, verdict),
    // retry:false — same reason as useExplainAction; the panel offers Retry.
    retry: false,
    onSuccess: (_row, vars) => {
      void qc.invalidateQueries({ queryKey: insightsQueryKey(vars.boardSlug) })
    },
  })
}

// ── Marking an item done (api-server actions/routes.ts POST /insights/done) ──

export async function markDone(boardSlug: string, itemId: string, done: boolean): Promise<InsightRowDto> {
  const r = await fetch(`${BASE}/api/actions/insights/done`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardSlug, itemId, done }),
  })
  const body = (await r.json().catch(() => ({}))) as { row?: InsightRowDto; error?: string }
  if (!r.ok || !body.row) throw new Error(body.error ?? "Could not save that")
  return body.row
}

export interface DoneVars {
  boardSlug: string
  itemId: string
  done: boolean
}

export const doneQueryKey = ["actions", "done"] as const

export function useMarkDone() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ boardSlug, itemId, done }: DoneVars) => markDone(boardSlug, itemId, done),
    retry: false,
    onSuccess: (_row, vars) => {
      void qc.invalidateQueries({ queryKey: insightsQueryKey(vars.boardSlug) })
      void qc.invalidateQueries({ queryKey: doneQueryKey })
    },
  })
}

/** Rows marked done in the last week on these boards — the Done list. */
export function useRecentlyDone(boardSlugs: string[]) {
  const boards = [...boardSlugs].sort().join(",")
  return useQuery<{ rows: InsightRowDto[] }>({
    queryKey: [...doneQueryKey, boards],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/actions/done?boards=${encodeURIComponent(boards)}`, { credentials: "include" })
      if (!r.ok) throw new Error("Failed to load the done list")
      return r.json() as Promise<{ rows: InsightRowDto[] }>
    },
    enabled: boards.length > 0,
    staleTime: 60_000,
  })
}

// ── Board summaries and the summary across boards (api-server actions/board-summary.ts) ──

export type SummarySeverity = ActionSeverity | "fine"

export interface SummaryPointDto {
  /** Board summary: the tile title. Overall: the board title. */
  about: string
  severity: SummarySeverity
  text: string
  /** The flagged items this point covers. Board summary: item ids; overall: "boardSlug|itemId". */
  items: string[]
}

export interface SummaryDto {
  status: "ok" | "no_figures" | "failed"
  headline: string
  points: SummaryPointDto[]
  action: string | null
  dataVersion: string | null
  at: string
}

export interface BoardSummaryDto extends SummaryDto {
  slug: string
  title: string
}

export interface ActionsSummaryResponse {
  overall: SummaryDto | null
  boards: BoardSummaryDto[]
}

/** Empty (overall null, no boards) until the actions pass has written summaries once. */
export function useActionsSummary() {
  return useQuery<ActionsSummaryResponse>({
    queryKey: ["actions", "summary"] as const,
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/actions/summary`, { credentials: "include" })
      if (!r.ok) throw new Error("Failed to load the actions summary")
      return r.json() as Promise<ActionsSummaryResponse>
    },
    staleTime: 60_000,
  })
}
