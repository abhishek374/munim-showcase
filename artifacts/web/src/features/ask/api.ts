/**
 * Conversation API client.
 *
 * Ask is a collection of independent conversations. The server still calls
 * them threads of one conversation row, which is how they are stored; from the
 * user's side each one is its own conversation, opened from the history list
 * and continued in place.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export interface MsgContext {
  kind: string
  ref?: string | null
  label?: string | null
}

export interface AnswerStat {
  label: string
  value: string
}

/**
 * One row of the working drawer — the server's code-built account of a metric
 * that actually ran: its dictionary definition, real table, applied
 * conditions and resolved window. One entry per distinct metric.
 */
/** "How this was calculated" — built by the server in code from the metric's (or custom formula's) definition. */
export interface AskCalculation {
  measure: string
  window: string
  conventions: string[]
  conventionLabels: string[]
  filters: string
  base?: string
}

export interface AskWorkingEntry {
  metric: string
  definition: string
  table: string
  conditions: string
  window: string
  result: string
  calculation?: AskCalculation
}

export interface ReportStatItem {
  label: string
  value: string
  change?: string
  changeTone?: "pos" | "neg" | "warn" | "mut"
}

/**
 * One view of a server-built mini-report (report mode). Validated server-side
 * — structure checked and chart values grounded against executed numbers —
 * so the client renders them verbatim, in order.
 */
export interface WaterfallStep {
  label: string
  value: number
  kind: "start" | "delta" | "end"
}

/**
 * The five chart shapes Ask can draw (ask-chart-types spec, 15-Sep-2026):
 * line/bar carry 1-3 series (2+ = comparison lines/grouped bars), hbar is a
 * ranking (1-2 series), stacked_bar/stacked_area stack 2-6 parts of one
 * whole. Never pie, donut, 3D or dual axis.
 */
export type ChartKind = "line" | "bar" | "hbar" | "stacked_bar" | "stacked_area"

/**
 * One chart data point. `value` is the first series' value (the only series
 * when `values` is absent — exactly today's shape, so every stored card
 * still renders). `values` carries one entry per chartSeries name when the
 * chart has 2+ series; `values[0]` always equals `value`.
 */
export interface AskChartPoint {
  label: string
  value: number
  values?: number[] | null
}

export type AskReportBlock =
  | { kind: "stats"; stats: ReportStatItem[] }
  | { kind: "note"; text: string }
  | { kind: "chart"; title: string; chartType: ChartKind; data: AskChartPoint[] }
  | { kind: "table"; title: string; rows: Record<string, unknown>[] }
  /** Code-built contribution bridge (server RCA numbers) — prior → deltas → current. */
  | { kind: "waterfall"; title: string; steps: WaterfallStep[] }

/** One card of a user-enumerated card set — mirrors the server's
 *  AskAnswerCard (visual-answer.ts). */
export interface AskAnswerCardEntry {
  title: string
  answer: string
  stats?: { label: string; value: string }[] | null
  tableData?: Record<string, string | number>[] | null
  chartData?: AskChartPoint[] | null
  chartType?: ChartKind | null
  /** Series names when chartData carries 2+ series — see AskAnswer.chartSeries. */
  chartSeries?: string[] | null
}

/** Answer payload from /api/ask, stored verbatim so past cards re-render. */
/** The card contract the server builds for every answer (card-contract.ts). */
export interface AskCardContract {
  title: string
  headline?: string | null
  baseline?: string | null
  suggestions?: { kind: "metric" | "baseline" | "formatting" | "question"; text: string }[]
}

export interface AskAnswer {
  answer?: string
  headline?: string
  card?: AskCardContract
  summary?: string
  /** One extra data point worth knowing — server-filled, rendered as a
   *  card's bottom note when no note block exists. */
  supportingData?: string | null
  answerType?: string
  chartType?: ChartKind | null
  chartData?: AskChartPoint[]
  /** Series names when chartData carries 2+ series (first = the primary
   *  measure — actual / current period / first part); absent for one series. */
  chartSeries?: string[] | null
  tableData?: Record<string, unknown>[]
  /** The table's column order (the stored rows lose theirs: jsonb sorts keys). Absent on older answers. */
  tableColumns?: string[] | null
  /** How the user chose to VIEW a chart answer (the chart↔table toggle) at
   *  the moment it was saved to a pulse/board — the card opens the same way.
   *  Absent on live chat answers; set on the stored copy only. */
  preferredViz?: "chart" | "table"
  /** Report mode: the multi-view mini-report, when the server's gate opened. */
  blocks?: AskReportBlock[]
  /**
   * A user-enumerated card SET ("two pulse cards: 1)… 2)…") — one entry per
   * requested card, each a self-contained mini-answer. Server-validated
   * structurally; present only when the user explicitly enumerated cards and
   * at least two survived. Drives the "N cards · as you specified" option
   * when adding to a pulse; the flat fields above still hold the combined view.
   */
  cards?: AskAnswerCardEntry[]
  /** The working drawer's rows — how each metric in this answer was computed. */
  workingDetail?: AskWorkingEntry[]
  stats?: AnswerStat[]
  grain?: string
  confidence?: string
  /** Questions this answer makes worth asking next, from the same model call. */
  followUps?: string[]
  /**
   * reportType code (e.g. "R6_DROP_PERFORMANCE") of the registered pulse
   * card this answer matches, or null when nothing registered fits. Backed by
   * the planner's validation against the real registry — never invented.
   */
  matchedReportType?: string | null
  /** Display name of the matched report, e.g. "Drop Performance". */
  matchedReportName?: string | null
  /**
   * True when this answer's data is a real per-entity breakdown (e.g. all 11
   * stores' values for one metric) — drives the "one combined card vs. N
   * separate cards" choice when adding this answer to a pulse. Computed
   * server-side from the executed metric calls, not inferred from tableData
   * shape client-side. entityDimension is the breakdown column (e.g.
   * "store"); entityCount is the row count.
   */
  multiEntity?: boolean
  entityDimension?: string | null
  entityCount?: number
  /**
   * Server-validated board tile spec (board-card-contract.ts) — carries the
   * original question and a display title, so tiles don't have to fall back
   * to truncated answer prose for their heading.
   */
  boardCard?: {
    spec?: {
      title?: string
      sourceQuestion?: string
      answerType?: string
       /** Optional registry renderer for a richer saved board tile. */
       component?: string
       slots?: unknown
       datasets?: { name: string; rows: Record<string, unknown>[] }[]
    } | null
    errors?: string[]
    attachable?: boolean
  } | null
  /**
   * Present when asked in a board-editing context and the answer is
   * attachable: the code-computed replace-first placement. Approval in the
   * UI applies it through the ordinary board endpoints; nothing mutates
   * server-side before that.
   */
  boardProposal?: {
    action: "replace" | "add" | "remove" | "move"
    /** null: a plain Ask turn with no board in context — the user picks the
     *  board (Decision 1: the picker's first option creates a new one). */
    boardSlug: string | null
    targetCardId: string | null
    targetTitle: string | null
    direction?: "up" | "down" | "top" | "bottom"
    similarity: number | null
    reason: string
    /** Plain-Ask "add" only: the boards this card likely belongs on, best
     *  first, each with the reason the strip prints (board picker). */
    candidates?: import("@workspace/api-client-react").BoardTargetSuggestion[] | null
  } | null
  /** Phase D twin: registry-card placement when editing a pulse from chat. */
  pulseProposal?: {
    action: "add_card" | "replace_card" | "already_present"
    pulseId: string
    reportType: string
    reportName: string
    targetCardId: string | null
    targetTitle: string | null
    reason: string
  } | null
  threadId?: string | null
  /** The ledger id of this answer attempt — sent back with the write that
   *  accepts its proposal (ask_llm_run.proposal_accepted). */
  askId?: string
  /** Ask's draft_pulse on a turn with no pulse in context (Decision 2):
   *  accepting it creates a DRAFT pulse — POST /pulses { status: "draft", cards: [card] }. */
  pulseDraft?: {
    spec: {
      name: string
      shortDescription: string
      cadence: string
      scheduleDescription: string
      /** HH:MM the ask named ("every morning at 9" → "09:00"); accepting creates the pulse with it. */
      sendTime?: string | null
      triggerRule: string
      fireCondition: string
      metrics: { table: string; metricName: string; displayLabel: string }[]
      vizType: "line" | "bar" | "stat_card" | "table"
      grain: string
      filters?: string[]
      previewData?: unknown
      agentReasoning?: string
      registryId?: string | null
    }
    registryId: string | null
    reportType: string | null
    card: { title: string; kind: "report" | "answer"; reportType?: string | null; cardSpec?: unknown }
  } | null
  /** What this answer proposed, as the ledger logs it. */
  proposalRecord?: { tool: "propose_card" | "draft_pulse" | "route"; action: string; attachable: boolean; errors: string[] } | null
  [k: string]: unknown
}

/** One uploaded file riding on a message. */
export interface AttachmentMeta {
  objectPath: string
  name: string
  mimeType: string
  size: number
}

export interface StoredMessage {
  id: string
  role: "user" | "munim" | string
  text: string
  context: MsgContext | null
  answer: AskAnswer | null
  attachments?: AttachmentMeta[]
  /** Set when this message was sent via the "Reply" affordance — the id of
   *  the earlier message in this thread it follows up on. */
  replyToMessageId?: string | null
  createdAt: string
}

export interface ThreadSummary {
  id: string
  title: string
  summary: string | null
  context: MsgContext | null
  isActive: boolean
  pinned: boolean
  startedAt: string
  lastMessageAt: string
  messageCount: number
  preview: string | null
}

export interface ConversationState {
  conversationId: string
  activeThreadId: string
  /** Present only after POST /conversation/threads; immutable across a stale active snapshot. */
  startedThreadId?: string
  activeContext: MsgContext | null
  messages: StoredMessage[]
  /**
   * The FIRST PAGE of history, or absent.
   *
   * Absent means "unchanged, keep what you have": opening a conversation does
   * not alter the history rows, so /resume no longer re-sends the whole list.
   * Callers must merge rather than replace — see commitConversation in Ask.tsx.
   */
  threads?: ThreadSummary[]
  /** True when more history exists past `threads`. */
  threadsHasMore?: boolean
  /** Cursor for the next page, or null at the end of the list. */
  threadsCursor?: string | null
}

/** One page of history from GET /api/conversation/threads. */
export interface ThreadPage {
  threads: ThreadSummary[]
  hasMore: boolean
  nextCursor: string | null
}

/** Fetch one more page of history, or run a whole-history search. */
export function fetchThreadPage(opts: { cursor?: string | null; search?: string | null }): Promise<ThreadPage> {
  const params = new URLSearchParams()
  if (opts.cursor) params.set("cursor", opts.cursor)
  if (opts.search) params.set("search", opts.search)
  const qs = params.toString()
  return req<ThreadPage>(`/api/conversation/threads${qs ? `?${qs}` : ""}`)
}

/**
 * Whole-history search.
 *
 * Searching has to happen on the SERVER now that the rail is paginated: a
 * client-side filter would only ever see the pages that happened to be loaded,
 * which quietly turns "search my conversations" into "search the most recent
 * forty". Disabled while the box is empty so the rail costs nothing to show.
 */
export function useThreadSearch(search: string) {
  return useQuery<ThreadPage>({
    queryKey: ["conversation-search", search] as const,
    queryFn: () => fetchThreadPage({ search }),
    enabled: search.trim().length > 0,
    staleTime: 30_000,
    retry: shouldRetryAskRead,
    retryDelay: readRetryDelay,
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
  })
}

/** A failed ask, carrying whether retrying is worth offering. */
export class AskError extends Error {
  readonly retryable: boolean
  /**
   * The failed run's checkpoint id, when the server checkpointed it
   * (ASK_CHECKPOINTER=postgres): Retry resumes the run at the node that
   * failed (POST /api/ask/resume) instead of asking again from scratch.
   */
  readonly runId: string | null
  constructor(message: string, retryable: boolean, runId?: string | null) {
    super(message)
    this.name = "AskError"
    this.retryable = retryable
    this.runId = runId ?? null
  }
}

/** POST /api/ask/resume found nothing to resume (404 / 409) — the caller re-asks instead. */
export class AskResumeUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`nothing to resume (${reason})`)
    this.name = "AskResumeUnavailableError"
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let r: Response
  try {
    r = await fetch(`${BASE}${path}`, { credentials: "include", ...init })
  } catch (err) {
    // React Query cancels obsolete conversation reads with this signal. Keep
    // the abort intact so the cancelled query cannot report as a failed retry.
    if (err instanceof DOMException && err.name === "AbortError") throw err
    throw new AskError("Couldn't reach Munim. Check your connection and try again.", true)
  }
  if (!r.ok) {
    const body = (await r.json().catch(() => null)) as
      | { error?: string; retryable?: boolean }
      | null
    const retryable = r.status === 408 || r.status === 429 || r.status >= 500
    throw new AskError(
      body?.error ?? (r.status === 401 ? "Your session expired. Please sign in again." : "Couldn't complete that conversation action."),
      body?.retryable ?? retryable,
    )
  }
  return r.json() as Promise<T>
}

/**
 * A visitor-demo guest's question refused before it ran (API features/demo/guest-ask.ts):
 * today's demo questions are used, live questions are paused, or the ask was a write. Not
 * retryable; carries the saved sample questions and the check-up form for the Ask page.
 */
export class DemoAskRefusalError extends AskError {
  readonly code: string
  readonly sampleQuestions: { id: string; question: string }[]
  readonly contactUrl: string | null
  constructor(body: { error?: string; code?: string; sampleQuestions?: { id: string; question: string }[]; contactUrl?: string }) {
    super(body.error ?? "Today's demo questions are used up.", false)
    this.name = "DemoAskRefusalError"
    this.code = body.code ?? "demo_ask_limit"
    this.sampleQuestions = Array.isArray(body.sampleQuestions) ? body.sampleQuestions : []
    this.contactUrl = body.contactUrl ?? null
  }
}

/** Conversation reads get two short retries; permanent/auth failures fail fast. */
export function shouldRetryAskRead(failureCount: number, error: unknown): boolean {
  return error instanceof AskError && error.retryable && failureCount < 2
}
/**
 * Per-tab conversation: which thread THIS tab is holding. Kept in
 * sessionStorage (per tab, survives reload, not shared across tabs) so two
 * tabs of one login can carry two separate live conversations instead of
 * both following the account-wide active thread. `null` = not chosen yet
 * (first load adopts whatever the server considers active, then pins it).
 */
const TAB_THREAD_KEY = "munim.ask.tabThreadId"
export const tabThread = {
  get(): string | null {
    try { return window.sessionStorage.getItem(TAB_THREAD_KEY) } catch { return null }
  },
  set(id: string | null) {
    try {
      if (id) window.sessionStorage.setItem(TAB_THREAD_KEY, id)
      else window.sessionStorage.removeItem(TAB_THREAD_KEY)
    } catch { /* private mode etc. — per-tab pinning just degrades to the server pointer */ }
  },
}

/** Query key for this tab's conversation view. */
export const conversationKey = (threadId: string | null) => ["conversation", threadId ?? "active"] as const

export function useConversation({ enabled = true, threadId = null }: { enabled?: boolean; threadId?: string | null } = {}) {
  return useQuery<ConversationState>({
    queryKey: conversationKey(threadId),
    // Pass React Query's signal through so an intent change can cancel a
    // stale read before it overwrites a newer resume/new-thread cache commit.
    queryFn: ({ signal }) =>
      req<ConversationState>(`/api/conversation${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`, { signal }),
    enabled,
    retry: shouldRetryAskRead,
    retryDelay: readRetryDelay,
    // Ask can stay mounted while a tab sleeps. Revalidate on focus/reconnect,
    // and always on a route remount; React Query retains last-good data while
    // the bounded background recovery runs.
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
  })
}

/** One live pipeline stage from the streaming ask endpoint. */
export interface AskStageEvent {
  stage: string
  detail?: string
  at?: number
  /** ASK_REQUEST_DEADLINE_MS, echoed on every stage event (routes/ask.ts
   *  stagePayload) — the waiting nudge reads it off the stream itself rather
   *  than a second, hand-set config surface. */
  deadlineMs?: number
}

/**
 * Thrown when the user explicitly cancels an in-flight ask.
 * Treated as a silent reset — no error banner, no retry prompt.
 */
export class AskCancelledError extends Error {
  constructor() {
    super("cancelled")
    this.name = "AskCancelledError"
  }
}

/**
 * Streaming ask: POST /api/ask?stream=1 emits SSE `stage` events (real
 * pipeline steps + the planner's Gemini thought summary) while the answer is
 * produced, then a final `result` event with the exact same payload the
 * plain endpoint returns. If the server responds with plain JSON (older
 * deploy, proxy stripping streams), that body IS the answer — parsed
 * directly, never re-sent.
 */
async function askStream(
  body: {
    question: string
    context?: MsgContext | null
    threadId?: string | null
    attachments?: AttachmentMeta[]
    /** "Reply to this message" — the earlier message this question follows up on. */
    replyToMessageId?: string | null
  },
  onStage?: (e: AskStageEvent) => void,
  signal?: AbortSignal,
  onThread?: (threadId: string) => void,
): Promise<AskAnswer> {
  // Surface cancellation before even hitting the network.
  if (signal?.aborted) throw new AskCancelledError()

  return readAnswer(await postStream(`${BASE}/api/ask?stream=1`, body, signal), onStage, signal, onThread)
}

/**
 * Retry on a failed answer that carried a runId: POST /api/ask/resume
 * continues the run from its checkpoint (the planner and executor do not run
 * again) and streams exactly as /api/ask does. Nothing to resume (404 / 409,
 * answered before any stream opens) throws AskResumeUnavailableError.
 */
async function resumeStream(
  body: { runId: string; threadId?: string | null },
  onStage?: (e: AskStageEvent) => void,
  signal?: AbortSignal,
  onThread?: (threadId: string) => void,
): Promise<AskAnswer> {
  if (signal?.aborted) throw new AskCancelledError()
  const r = await postStream(`${BASE}/api/ask/resume?stream=1`, body, signal)
  if (!(r.headers.get("content-type") ?? "").includes("text/event-stream") && [400, 404, 409].includes(r.status)) {
    const b = (await r.json().catch(() => null)) as { reason?: string } | null
    throw new AskResumeUnavailableError(b?.reason ?? String(r.status))
  }
  return readAnswer(r, onStage, signal, onThread)
}

async function postStream(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw new AskCancelledError()
    throw err
  }
}

/** The answer from an /api/ask or /api/ask/resume response: SSE stages then `result`, or a plain JSON body. */
async function readAnswer(
  r: Response,
  onStage?: (e: AskStageEvent) => void,
  signal?: AbortSignal,
  /** The server's `thread` event: which conversation this ask was saved in (a dropped stream is picked up from it). */
  onThread?: (threadId: string) => void,
): Promise<AskAnswer> {
  const ct = r.headers.get("content-type") ?? ""
  if (!ct.includes("text/event-stream")) {
    if (r.status === 503) {
      const b = (await r.json().catch(() => null)) as { error?: string; retryable?: boolean; runId?: string } | null
      throw new AskError(b?.error ?? "Munim couldn't answer that right now.", b?.retryable !== false, b?.runId)
    }
    // Attachment rejections (bad type, oversize, missing upload) come back as
    // 400/413 with a specific message worth showing verbatim — not retryable,
    // the same file would be rejected again.
    if (r.status === 400 || r.status === 413) {
      const b = (await r.json().catch(() => null)) as { error?: string } | null
      if (b?.error) throw new AskError(b.error, false)
    }
    if (r.status === 403 || r.status === 429) {
      const b = (await r.json().catch(() => null)) as ConstructorParameters<typeof DemoAskRefusalError>[0] & { demo?: boolean } | null
      if (b?.demo) throw new DemoAskRefusalError(b)
    }
    if (!r.ok) throw new Error(`${r.status} /api/ask`)
    return r.json() as Promise<AskAnswer>
  }
  if (!r.body) throw new AskError("The answer stream couldn't start.", true)

  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let result: AskAnswer | null = null
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw new AskCancelledError()
      throw err
    }
    const { done, value } = chunk
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      let ev = "message"
      let dataStr = ""
      for (const line of frame.split("\n")) {
        if (line.startsWith("event: ")) ev = line.slice(7).trim()
        else if (line.startsWith("data: ")) dataStr += line.slice(6)
      }
      if (!dataStr) continue
      let data: unknown
      try {
        data = JSON.parse(dataStr)
      } catch {
        continue // partial/garbled frame — never fatal
      }
      if (ev === "stage") onStage?.(data as AskStageEvent)
      else if (ev === "thread") {
        const t = (data as { threadId?: unknown }).threadId
        if (typeof t === "string" && t) onThread?.(t)
      } else if (ev === "result") result = data as AskAnswer
      else if (ev === "error") {
        const e = data as { error?: string; retryable?: boolean; runId?: string }
        throw new AskError(e.error ?? "Munim couldn't answer that right now.", e.retryable !== false, e.runId)
      }
    }
  }
  if (!result) {
    // If the signal was aborted while we were reading, surface that cleanly.
    if (signal?.aborted) throw new AskCancelledError()
    throw new AskError(STREAM_ENDED_EARLY, true)
  }
  return result
}

const STREAM_ENDED_EARLY = "The answer stream ended early."

/**
 * The answer stream broke before its result: a network error mid-read (a
 * phone backgrounding the tab, a network switch) or a stream that closed with
 * no result. Not a cancel, not a server-reported failure.
 */
export function isStreamDrop(err: unknown): boolean {
  if (err instanceof AskCancelledError) return false
  if (err instanceof AskError) return err.message === STREAM_ENDED_EARLY
  return err instanceof Error
}

async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  })
  if (!r.ok) throw new Error(`${r.status} ${path}`)
  return r.json() as Promise<T>
}

/** The user pressed Cancel: stop the server's run so it neither spends nor saves (POST /api/ask/cancel). */
export function cancelAskOnServer(threadId: string): void {
  void fetch(`${BASE}/api/ask/cancel`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId }),
    keepalive: true,
  }).catch(() => {
    /* best effort: the reply may still be saved, as a dropped stream's would be */
  })
}

/** The saved reply to `question` in the thread, or null when it is not there (yet). */
export function replyIn(messages: StoredMessage[], question: string): AskAnswer | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role !== "user" || m.text !== question) continue
    const reply = messages.slice(i + 1).find((n) => n.role === "munim")
    return reply?.answer ?? null
  }
  return null
}

async function savedReply(threadId: string, question: string, signal?: AbortSignal): Promise<AskAnswer | null> {
  const state = await req<ConversationState>(`/api/conversation?threadId=${encodeURIComponent(threadId)}`, { signal })
  const a = replyIn(state.messages ?? [], question)
  return a ? { ...a, threadId } : null
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AskCancelledError())
    const onAbort = () => {
      clearTimeout(t)
      reject(new AskCancelledError())
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** How long a dropped ask is waited on: the longest run prod has seen was about 6 minutes. */
export const DROP_RECOVERY_MS = 10 * 60_000
const DROP_POLL_MS = 4_000

/**
 * The stream dropped but the server keeps working and saves its reply
 * (routes/ask.ts deliverAnswer, ask-inflight.ts; prod 18-Nov-2026: a phone's
 * stream closed at 46 s and the answer was thrown away). Wait on
 * POST /api/ask/inflight and return the saved reply, or the run's own failure
 * (with its runId, so Retry resumes it). Keeps polling through a network that
 * is still down. `none` three times running (no record on this server) ends
 * the wait, each time after a look at the conversation.
 */
export async function recoverDroppedAsk(
  threadId: string,
  question: string,
  onStage?: (e: AskStageEvent) => void,
  signal?: AbortSignal,
  opts: { budgetMs?: number; pollMs?: number } = {},
): Promise<AskAnswer> {
  onStage?.({ stage: "reconnecting", detail: "The connection dropped. Munim is still working on it…", at: Date.now() })
  const giveUpAt = Date.now() + (opts.budgetMs ?? DROP_RECOVERY_MS)
  let none = 0
  while (Date.now() < giveUpAt) {
    await wait(opts.pollMs ?? DROP_POLL_MS, signal)
    let st: { state: string; runId?: string; error?: string }
    try {
      st = await postJson("/api/ask/inflight", { threadId, question }, signal)
    } catch {
      if (signal?.aborted) throw new AskCancelledError()
      continue // still offline: keep waiting
    }
    if (st.state === "failed") throw new AskError(st.error ?? "Munim couldn't answer that right now.", true, st.runId)
    if (st.state === "cancelled") throw new AskCancelledError()
    if (st.state === "running") {
      none = 0
      continue
    }
    // answered, or no record here: the conversation has the last word.
    const a = await savedReply(threadId, question, signal).catch(() => null)
    if (a) return a
    if (st.state === "none" && ++none >= 3) break
  }
  throw new AskError("The connection dropped before the answer arrived. Try again.", true)
}

export function useAsk() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({
      onStage,
      signal,
      resumeRunId,
      ...input
    }: {
      question: string
      context?: MsgContext | null
      threadId?: string | null
      attachments?: AttachmentMeta[]
      replyToMessageId?: string | null
      onStage?: (e: AskStageEvent) => void
      signal?: AbortSignal
      /**
       * Retry on a failed answer that carried a runId: resume that run from
       * its checkpoint first. Nothing to resume, or a resume that fails, falls
       * back to asking the question again — the Retry that existed before.
       */
      resumeRunId?: string | null
    }) => {
      // The server names the conversation once the question is saved (the
      // `thread` event). From then on, Cancel stops the server's run, and a
      // dropped stream is waited on instead of shown as a failure.
      let savedIn: string | null = null
      const onThread = (t: string) => {
        savedIn = t
      }
      const onAbort = () => {
        if (savedIn) cancelAskOnServer(savedIn)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      const recovering = async (run: () => Promise<AskAnswer>): Promise<AskAnswer> => {
        try {
          return await run()
        } catch (err) {
          if (!savedIn || !isStreamDrop(err) || signal?.aborted) throw err
          return recoverDroppedAsk(savedIn, input.question, onStage, signal)
        }
      }
      try {
        if (resumeRunId) {
          try {
            return await recovering(() => resumeStream({ runId: resumeRunId, threadId: input.threadId ?? null }, onStage, signal, onThread))
          } catch (err) {
            if (err instanceof AskCancelledError) throw err
            // nothing resumed: fall through and re-ask the question
          }
        }
        return await recovering(() => askStream(input, onStage, signal, onThread))
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    },
    // A failed ask must reject so Ask.tsx can show its explicit response
    // retry action; truthy mutation retry can leave mutateAsync pending on the
    // installed React Query version.
    retry: false,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["conversation"] })
      // A visitor-demo guest's "questions left today" (features/demo GuestChrome).
      void qc.invalidateQueries({ queryKey: ["demo-guest"] })
    },
  })
}

// ── Attachments ───────────────────────────────────────────────────────────────

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_FILE_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENTS = 5

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"]
const SHEET_EXT = /\.(csv|xlsx|xls)$/i

export function isImageFile(f: File): boolean {
  return IMAGE_TYPES.includes(f.type)
}

/** Client-side gate — mirrors the server's rules so bad picks fail instantly. */
export function attachmentRejection(f: File): string | null {
  if (isImageFile(f)) {
    if (f.size > MAX_IMAGE_BYTES) return `"${f.name}" is over 10 MB (image limit)`
    return null
  }
  if (SHEET_EXT.test(f.name)) {
    if (f.size > MAX_FILE_BYTES) return `"${f.name}" is over 20 MB (file limit)`
    return null
  }
  return `"${f.name}" isn't supported — images and CSV/XLSX files only`
}

/**
 * Upload files for one message: presigned URLs from the API, then the bytes
 * go straight to object storage (never through the JSON body — a 20 MB
 * base64 payload would be rejected and would double the transfer).
 */
export async function uploadAttachments(files: File[]): Promise<AttachmentMeta[]> {
  const r = await fetch(`${BASE}/api/ask/attachments`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      files: files.map((f) => ({ name: f.name, mimeType: f.type || "text/csv", size: f.size })),
    }),
  })
  if (!r.ok) {
    const b = (await r.json().catch(() => null)) as { error?: string } | null
    throw new Error(b?.error ?? "Couldn't prepare the upload")
  }
  const { uploads } = (await r.json()) as {
    uploads: { name: string; objectPath: string; uploadURL: string }[]
  }
  return Promise.all(
    files.map(async (f, i) => {
      const u = uploads[i]
      if (!u) throw new Error("Upload URL missing")
      const put = await fetch(u.uploadURL, {
        method: "PUT",
        body: f,
        headers: { "Content-Type": f.type || "application/octet-stream" },
      })
      if (!put.ok) throw new Error(`Couldn't upload "${f.name}"`)
      return {
        objectPath: u.objectPath,
        name: f.name,
        mimeType: f.type || "text/csv",
        size: f.size,
      }
    }),
  )
}

/** Authenticated preview/download URL for a stored attachment. */
export function attachmentUrl(objectPath: string): string {
  return `${BASE}/api/ask/attachments/download?path=${encodeURIComponent(objectPath)}`
}

/**
 * MUTATION_RETRY_IS_BROKEN — why every conversation mutation sets `retry: false`.
 *
 * On @tanstack/react-query 5.101.4 a mutation configured with ANY truthy retry
 * makes exactly one attempt and then never settles: the promise stays pending
 * forever instead of retrying or rejecting. Measured directly in the browser
 * against a bare MutationObserver, so it is not specific to this feature:
 *
 *   retry: false          -> 1 attempt, rejects        (correct)
 *   retry: 2              -> 1 attempt, never settles
 *   retry: true           -> 1 attempt, never settles
 *   retry: (a) => a < 2   -> 1 attempt, never settles
 *
 * That is the SECOND cause of the stuck "Opening conversation…" report, and it
 * is independent of the per-tab thread bug fixed in Ask.tsx: a transient 503
 * from the conversation API left `mutateAsync` pending, so neither `.then` nor
 * `.catch` nor `.finally` ever ran and no amount of client-side settlement
 * logic could release the transition.
 *
 * Failing fast is strictly better than hanging: the caller surfaces a visible,
 * user-driven Retry instead of an invisible auto-retry that never happens.
 * Revisit if the library bug is fixed on a later version — an automatic retry
 * for a transient outage is still the nicer behaviour when it actually works.
 */
export function useStartThread() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (context: MsgContext | null) => {
      const start = () => req<ConversationState>("/api/conversation/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context }),
      })

      try {
        return await start()
      } catch (error) {
        // A start is replay-safe: if the first request committed just before a
        // database connection reset or lost response, the server reuses its
        // active empty thread. Keep this retry here rather than relying on
        // TanStack Query's mutation retry, which has dropped retry callbacks
        // in the deployed version and left the pane stuck.
        if (!(error instanceof AskError) || !error.retryable) throw error
        await new Promise((resolve) => window.setTimeout(resolve, 250))
        return start()
      }
    },
    // The one controlled replay above is all this mutation gets. More retries
    // would make a real service outage feel like an indefinitely stuck action.
    retry: false,
    // Successful cache commits are generation-gated in Ask.tsx; an error
    // should still recover from the confirmed server state.
    onError: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

export function useResumeThread() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (threadId: string) =>
      req<ConversationState>(`/api/conversation/${threadId}/resume`, { method: "POST" }),
    // See MUTATION_RETRY_IS_BROKEN below. Resume updates the account-wide active
    // pointer, so an ambiguous response is not replayed automatically: a retry
    // could overwrite a newer selection from another tab. Ask.tsx settles
    // immediately and shows its durable, user-driven Retry action.
    retry: false,
    // Do not cache successful responses here: Ask.tsx commits only the latest
    // intent epoch so delayed resumes cannot overwrite a newer New action.
    onError: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

/**
 * Detach the open thread's context chip — the conversation CONTINUES; only
 * future turns stop carrying the context (30-Aug: the ✕ used to abandon the
 * whole thread and start a new one, which read as losing the conversation).
 */
export function useDetachContext() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (threadId: string) =>
      req<ConversationState>(`/api/conversation/${threadId}/context`, { method: "DELETE" }),
    retry: false,
    onSettled: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

export function useClearHistory() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => req<ConversationState>("/api/conversation/history", { method: "DELETE" }),
    retry: false,
    // Per-tab conversations: the cache is keyed by the tab's thread, so refetch
    // every tab view instead of writing the account-wide state to an unkeyed entry.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

export function usePinConversation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      req<ConversationState>(`/api/conversation/${id}/pin`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned }),
      }),
    retry: false,
    // Per-tab conversations: the cache is keyed by the tab's thread, so refetch
    // every tab view instead of writing the account-wide state to an unkeyed entry.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

export function useRenameConversation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      req<ConversationState>(`/api/conversation/${id}/title`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      }),
    retry: false,
    // Per-tab conversations: the cache is keyed by the tab's thread, so refetch
    // every tab view instead of writing the account-wide state to an unkeyed entry.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

export function useDeleteConversation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      req<ConversationState>(`/api/conversation/${id}`, { method: "DELETE" }),
    retry: false,
    // Per-tab conversations: the cache is keyed by the tab's thread, so refetch
    // every tab view instead of writing the account-wide state to an unkeyed entry.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversation"] }),
  })
}

/**
 * Download URL for ONE conversation.
 *
 * Deliberately not exportUrl(): the action sits in a conversation's own menu,
 * so it must hand back that conversation rather than the whole history.
 */
export function conversationExportUrl(id: string): string {
  return `${BASE}/api/conversation/${id}/export`
}

// ── History grouping ──────────────────────────────────────────────────────────

export type HistoryGroup = "Pinned" | "Last 7 days" | "Last 30 days" | "Older"

const GROUP_ORDER: HistoryGroup[] = ["Pinned", "Last 7 days", "Last 30 days", "Older"]

/**
 * Group the conversation list for scanning: pinned first, then by recency.
 *
 * Pinned wins over age — a pinned conversation from March should stay at the
 * top rather than sinking into "Older". Within every group the order is most
 * recent first.
 */
export function groupThreads(threads: ThreadSummary[]): { group: HistoryGroup; items: ThreadSummary[] }[] {
  const now = Date.now()
  const DAY = 86_400_000
  const buckets = new Map<HistoryGroup, ThreadSummary[]>()

  for (const t of [...threads].sort(
    (a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime(),
  )) {
    const age = now - new Date(t.lastMessageAt).getTime()
    const group: HistoryGroup = t.pinned
      ? "Pinned"
      : age <= 7 * DAY
        ? "Last 7 days"
        : age <= 30 * DAY
          ? "Last 30 days"
          : "Older"
    const list = buckets.get(group) ?? []
    list.push(t)
    buckets.set(group, list)
  }

  return GROUP_ORDER.filter((g) => (buckets.get(g)?.length ?? 0) > 0).map((group) => ({
    group,
    items: buckets.get(group)!,
  }))
}

// ── Suggestions ───────────────────────────────────────────────────────────────

/**
 * Context-aware suggestion sets.
 *
 * Six to seven per set, not four — the handoff raised the count and asked for
 * follow-ups that chain, so `nextSuggestions` rotates the set forward after
 * each answered question rather than showing the same chips forever.
 */
/**
 * Starter questions — every one answerable from the live snapshot.
 *
 * These are the FIRST thing a new user clicks, so a starter that the data
 * cannot answer teaches them the product is broken. The old set asked "Which
 * store had the worst Tuesday?", "What drove last week's Koramangala spike?"
 * and "Which SKUs are dying in Malleshwaram?" — none answerable: the snapshot
 * carries no weekday history, no per-store time series and no SKU-level sales
 * data, so Munim correctly replied that it couldn't, which reads as a failure.
 *
 * Every question below maps to a section of buildDataSnapshot():
 *   network summary — sales, bills, avg bill, vs baseline, top/bottom store
 *   daily series    — last 14 days of network sales
 *   store compare   — sales/sqft, sell-through, avg bill, attach rate
 *   inventory aging — 30/60/90-day SKUs, frozen value, cover days, by store
 *   drops           — name, status, days live, SKU count
 *
 * Adding a starter means checking that section exists first.
 */
export const SUGGESTIONS: Record<string, string[]> = {
  // Demo-safe: every starter below maps to a COMPUTABLE dictionary metric
  // (schema.ts MetricSpec) so the number is executed, not narrated from
  // memory. The old "highest attach rate" starter was dropped — attach_rate
  // is honestly not computable from current data (no order-grain lines) and
  // a starter that opens with "we can't measure that" demos badly.
  none: [
    "How did the network trade on the latest day?",
    "Which stores have the most cash frozen in ageing stock, and where should I rebalance first?",
    "Which stores turn floor space into sales most efficiently — and where is the biggest gap?",
    "Which categories led sales in the last two weeks, and where should I double down?",
    "How much stock hasn't sold in 90 days or more?",
    "Which drops are still running, and how far into their cycle?",
    "What did our campaigns actually earn — incremental revenue and ROI?",
  ],
  board: [
    "Which stores have the most cash frozen in ageing stock, and where should I rebalance first?",
    "Which categories led sales in the last two weeks, and where should I double down?",
    "Which stores turn floor space into sales most efficiently — and where is the biggest gap?",
    "How did the network trade on the latest day?",
    "Where is the most cash trapped in ageing stock?",
    "How has network sales trended over the last two weeks?",
  ],
  tile: [
    "What does this number mean for the network?",
    "Which store looks worst on this measure?",
    "How has this trended over the last two weeks?",
    "What should I do about it?",
    "Turn this into a pulse",
  ],
  pulse: [
    "Add a store league table to this pulse",
    "What else should this report include?",
    "Change this to weekly",
    "Who should be receiving this?",
    "Summarise what this pulse currently sends",
    "Add frozen cash to this pulse",
    "Should this fire on exception instead?",
  ],
  // Board starters name only real, computable concepts — the old lead
  // ("gift-hamper sell-through") asked about a category that doesn't exist
  // in the catalog and reliably produced a prose non-board (eval board-01).
  "new-board": [
    "Build me a board comparing sales per square foot across all stores",
    "Make a board tracking frozen cash by store",
    "Create a board of category sales for the last two weeks",
    "Show me a board of stores vs their daily baseline",
    "Create a drop performance board",
    "Build a board of campaign ROI and incremental revenue",
  ],
}

/**
 * `brandSet`: the brand's preset list for this kind (presets.ts
 * `presetSetFor`), which replaces the built-in set when given — the built-in
 * sets above are the legacy retail chain's and stay for legacy and the demo.
 */
export function suggestionsFor(kind: string | undefined, turn = 0, brandSet?: string[] | null): string[] {
  const set = brandSet ?? SUGGESTIONS[kind ?? "none"] ?? SUGGESTIONS.none!
  if (!set.length) return []
  // Chain: rotate so each answered question surfaces a different set.
  const start = (turn * 3) % set.length
  return [...set.slice(start), ...set.slice(0, start)].slice(0, 4)
}

/**
 * What to offer next, given the conversation so far.
 *
 * Prefers the follow-ups the model returned with the most recent answer — those
 * name the store or category that actually stood out, where the static sets ask
 * the same seven questions forever regardless of what was just said. Falls back
 * to the context starters when there is no answer yet, or when the model
 * omitted them (older stored answers have none, and a failed call has none).
 */
export function nextSuggestions(
  messages: StoredMessage[],
  contextKind: string | undefined,
  turn = 0,
  brandSet?: string[] | null,
): { questions: string[]; generated: boolean } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const f = messages[i]?.answer?.followUps
    if (Array.isArray(f) && f.length > 0) {
      return { questions: f.slice(0, 2), generated: true }
    }
    // Only the most recent answer is consulted; an older one's follow-ups are
    // about a question two turns ago and read as non-sequiturs.
    if (messages[i]?.answer) break
  }
  return { questions: suggestionsFor(contextKind, turn, brandSet), generated: false }
}

/** Direct history paging does not use React Query, so it owns the same bound. */
export function fetchThreadPageWithRetry(opts: {
  cursor?: string | null
  search?: string | null
}): Promise<ThreadPage> {
  return retryConversationRead(() => fetchThreadPage(opts))
}

async function retryConversationRead<T>(operation: () => Promise<T>): Promise<T> {
  const delays = [250, 500]
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const delay = delays[attempt]
      if (!(error instanceof AskError) || !error.retryable || delay === undefined) throw error
      await new Promise((resolve) => window.setTimeout(resolve, delay))
    }
  }
}

function readRetryDelay(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 1_000)
}
