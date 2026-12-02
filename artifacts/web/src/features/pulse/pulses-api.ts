/**
 * Pulses API client — the v2 entity (named report, multiple cards, recipients).
 *
 * Distinct from api.ts, which still serves the older R1–R7 tile surface.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { isDemoMode } from "@/lib/demo-mode"
import { clearPulseStorage, dropUndoForCard } from "./studio"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export interface PulseCardView {
  id: string
  kind: string
  title: string
  reportType: string | null
  cardSpec: unknown
  subscriptionId: string | null
  order: number
}

export interface PulseRecipientView {
  channelId: string
  displayName: string
  waJid: string
}

export interface PulseView {
  id: string
  name: string
  sourceKind: string
  sourceRef: string | null
  sourceLabel: string
  /** The Ask conversation this pulse was created from (ask-origin only) —
   *  follow-up and back links resume it via /ask?thread=<id>. */
  originThreadId: string | null
  /** 'draft' (composing — no digest yet; "Create pulse" publishes) | 'active'. */
  status: string
  cadence: string
  sendTime: string
  days: string
  /** Digest refresh cadence — 'daily' | 'live'. Independent of cadence/
   *  sendTime/days above, which govern the WhatsApp send schedule only. */
  refreshMode: string
  /** Which layout WhatsApp sends — 'digest' (as-built) or 'wa' (the
   *  phone-fit variant). Board-origin only (phase 4); ask-origin pulses
   *  never need this (rule 12). */
  waLayout: string
  timezone: string
  enabled: boolean
  lastSentAt: string | null
  /**
   * Who created this pulse — a user id for user-created pulses, or
   * "system"/"example"/"admin" for seeded ones. Shown so ownership of a
   * schedule is visible; the server records but does not yet enforce it.
   */
  createdBy: string
  cards: PulseCardView[]
  recipients: PulseRecipientView[]
  /**
   * Has at least one subscription-backed card, so the scheduler will actually
   * dispatch it. Composer-created pulses are false — fully editable, but they
   * never send, because the dispatch claim needs a subscription id to point at.
   * Such a pulse must never be presented as Active; see pulseStatus().
   */
  schedulable: boolean
  /**
   * What still has to happen before this pulse can send, in plain language.
   * Empty when ready. Computed server-side alongside `schedulable` so the
   * checklist and the status can never disagree.
   */
  blockers: string[]
  /**
   * Whether delivery config (schedule, cadence, recipients, pause) can be
   * edited right now. Tracks PULSE_KEYED_DISPATCH server-side; the composer
   * renders real controls or read-only status off this rather than
   * re-deriving the rule here.
   */
  deliveryEditable: boolean
  /** Whether every card in this pulse can be recomputed on demand — gates
   *  whether Live refresh can be picked. False for a pulse with no cards. */
  liveAvailable: boolean
  /** "pending" when someone has asked the workspace owner to flip this pulse
   *  to Live refresh and nobody has resolved it yet by setting refreshMode. */
  liveRequestStatus?: "pending"
}

/**
 * What a pulse actually does, as opposed to what its `enabled` flag says.
 *
 * `enabled` alone is not the truth: a composer-created pulse has no backing
 * subscription, so the scheduler skips it however enabled it claims to be.
 * Reporting that as "Active" would promise a WhatsApp message that never
 * arrives. Everything that renders a pulse's state goes through here so the
 * register and the composer can't drift apart.
 */
export type PulseStatus = "scheduled" | "paused" | "draft"

export function pulseStatus(p: PulseView): PulseStatus {
  if (!p.schedulable) return "draft"
  return p.enabled ? "scheduled" : "paused"
}

// Labels NAME the system (30-Aug): this status is WhatsApp delivery only.
// A bare "Paused" beside the digest's Daily/Live pills read as if the digest
// refresh were paused — it never is; only sending can pause.
export const STATUS_LABEL: Record<PulseStatus, string> = {
  scheduled: "WhatsApp on",
  paused: "WhatsApp paused",
  draft: "No WhatsApp",
}

/**
 * Why a pulse is in the state it is.
 *
 * The draft text is deliberately generic: the specific reasons come from the
 * server as `blockers`. The old copy asserted "add a built-in report card",
 * which was shown to people who had just added three of them.
 */
export const STATUS_HINT: Record<PulseStatus, string> = {
  scheduled: "Sending on the WhatsApp schedule. The digest refresh (daily/live) is separate and keeps running.",
  paused: 'WhatsApp sends are off — tick "Send on this schedule" in the pulse to resume. The digest still refreshes.',
  draft: "Not set up to send on WhatsApp yet. The digest still refreshes.",
}

export interface ChannelView {
  id: string
  displayName: string
  waJid: string
  functionTag: string
  memberCount: number | null
  active: boolean
}

export const CADENCES = [
  { key: "daily", label: "Daily" },
  { key: "weekly", label: "Weekly" },
  { key: "every-3-days", label: "Every 3 days" },
  { key: "on-change", label: "On change" },
] as const

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { credentials: "include", ...init })
  if (!r.ok) {
    let message = `${r.status} ${path}`
    try {
      const body = await r.json()
      if (typeof body?.error === "string") message = body.error
    } catch {
      // body is not JSON — keep the status/path fallback
    }
    throw new Error(message)
  }
  return r.json() as Promise<T>
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
}

export function usePulses() {
  return useQuery<PulseView[]>({
    queryKey: ["pulses"],
    queryFn: () => req<PulseView[]>("/api/pulses"),
    // The public demo has no session; its answer cards never offer a pulse.
    enabled: !isDemoMode(),
  })
}

/** One add-chip suggestion — a LIVE registry card (renderer + sources), the
 *  same machinery the catalogue pulses render and send with. reportType
 *  survives for older servers still serving the legacy R-type list. */
export interface CardTypeSuggestion {
  title: string
  kind?: string
  renderer?: string | null
  reportType?: string | null
  cardSpec?: unknown
}

export function useCardTypes() {
  return useQuery<CardTypeSuggestion[]>({
    queryKey: ["pulse-card-types"],
    queryFn: () => req("/api/pulses/meta/card-types"),
    staleTime: Infinity,
  })
}

export function useChannels() {
  return useQuery<ChannelView[]>({
    queryKey: ["channels"],
    queryFn: () => req<ChannelView[]>("/api/channels"),
  })
}

function usePulseMutation<TArgs>(fn: (a: TArgs) => Promise<unknown>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["pulses"] }),
  })
}

export function useCreatePulse() {
  return usePulseMutation((input: {
    name: string
    sourceKind?: string
    sourceRef?: string | null
    sourceLabel?: string
    cadence?: string
    sendTime?: string
    /**
     * Prefill from sourceRef: the server names the pulse after the tile and
     * attaches the report that renders it. Opt-in, so an explicit "New pulse"
     * still gets an empty one.
     */
    seed?: boolean
  }) => req<PulseView>("/api/pulses", json("POST", input)))
}

/**
 * Atomic create for the create-step draft flow: the pulse and every one of
 * its cards land in one request, or none do. Use this instead of
 * useCreatePulse + a loop of useAddPulseCard when the cards are already
 * known up front (see features/pulse/draft.ts).
 */
/** Publish a draft — flips it active, subscribes you, first digest refresh. */
export function usePublishPulse() {
  return usePulseMutation(({ id }: { id: string }) =>
    req<PulseView>(`/api/pulses/${id}/publish`, json("POST", {})),
  )
}

export function useCreatePulseWithCards() {
  return usePulseMutation((input: {
    name: string
    sourceKind?: string
    sourceRef?: string | null
    sourceLabel?: string
    /** The Ask thread the draft came from — stamped so follow-ups resume it. */
    originThreadId?: string | null
    refreshMode?: "daily" | "live"
    /** 'draft' composes in the config without joining the digest. */
    status?: "draft" | "active"
    /** How the reader was looking at the source tile — collapsed sections. */
    presentation?: Record<string, unknown> | null
    cards: { title: string; kind?: string; reportType?: string | null; cardSpec?: unknown }[]
    /** The Ask answer whose draft_pulse proposal this draft accepts (ask_llm_run.proposal_accepted). */
    askId?: string
    /** HH:MM — the send time the ask named ("every morning at 9"); absent = the default. */
    sendTime?: string
  }) => req<PulseView>("/api/pulses", json("POST", input)))
}

export interface CardForRef {
  pulseName: string
  reportType: string | null
  cardTitle: string
  /** Set when the tile renders ITSELF — the spec is the card, and there is no
   *  reportType to key on. Null for report-backed and unmapped tiles. */
  cardSpec?: Record<string, unknown> | null
}

/** Prefill for a board/tile-origin draft. Plain fetch, not a query hook —
 *  called imperatively from inside a click handler (Pulse.tsx's seedCreate),
 *  where a draft key only needs to exist once, at the moment of navigation. */
export function fetchCardForRef(ref: string | null, kind: string): Promise<CardForRef> {
  return req<CardForRef>(
    `/api/pulses/meta/card-for-ref?ref=${encodeURIComponent(ref ?? "")}&kind=${encodeURIComponent(kind)}`,
  )
}

/** Whether a draft's current cards would qualify for Live refresh — the
 *  create-step's Daily/Live chips need this before a pulse id exists. */
export function useLiveAvailable(cards: { kind?: string; reportType?: string | null; cardSpec?: unknown }[]) {
  return useQuery<{ liveAvailable: boolean }>({
    queryKey: ["pulse-live-available", JSON.stringify(cards)],
    queryFn: () => req<{ liveAvailable: boolean }>("/api/pulses/meta/live-available", json("POST", { cards })),
  })
}

/**
 * Rename and — where the server allows it (PulseView.deliveryEditable) —
 * schedule, cadence, days and pause. Delivery fields still 409 while dispatch
 * is per-subscription, so callers should gate the controls on deliveryEditable
 * rather than discovering the refusal from a failed request.
 */
export function useUpdatePulse() {
  return usePulseMutation(
    ({
      id,
      ...patch
    }: {
      id: string
      name?: string
      cadence?: string
      sendTime?: string
      days?: string
      enabled?: boolean
      refreshMode?: "daily" | "live" | "off"
    }) => req<PulseView>(`/api/pulses/${id}`, json("PATCH", patch)),
  )
}

/** Ask the workspace owner to flip this pulse to Live refresh. Idempotent —
 *  a second call while one request is pending is a no-op server-side. */
export function useRequestLive() {
  return usePulseMutation((id: string) =>
    req<{ status: "pending" }>(`/api/pulses/${id}/request-live`, { method: "POST" }),
  )
}

/**
 * Replace the recipient set. Under the pulse-keyed path this write IS the
 * delivered audience — the scheduler reads pulse_recipient directly — so an
 * unknown channel is a 400 from the server rather than a silent drop.
 */
/**
 * Send this pulse once, right now, to its real recipients.
 *
 * Not a preview — this puts a real message in a real WhatsApp group, so the
 * caller confirms first. Works on a paused pulse and does not consume the
 * scheduled slot.
 */
export function useTestSendPulse() {
  return usePulseMutation((id: string) =>
    req<{ ok: true; recipients: string[] }>(`/api/pulses/${id}/test-send`, { method: "POST" }),
  )
}

/** POST /api/pulses/:id/refresh — see the route's doc. `pending` is the
 *  202 case: the rebuild outran the server's wait ceiling and continues. */
export interface RefreshPulseResult {
  ok: true
  pending: boolean
  refreshed: boolean
  /** Newest digest_card.run_at for the pulse, ISO; null until one exists. */
  refreshedAt: string | null
}

/**
 * Re-run one pulse's digest refresh now, then refetch what the two surfaces
 * draw from: the card-model queries the Pulse Config preview reads, and the
 * digest board. Invalidation covers queries in an error state too, so a card
 * showing "Couldn't load this card's numbers" retries without a reload.
 */
export function useRefreshPulse() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => req<RefreshPulseResult>(`/api/pulses/${id}/refresh`, { method: "POST" }),
    onSuccess: (_result, id) => {
      qc.invalidateQueries({ queryKey: ["pulse-card-model", id] })
      qc.invalidateQueries({ queryKey: ["digest-board"] })
    },
  })
}

export function useSetRecipients() {
  return usePulseMutation(({ id, channelIds }: { id: string; channelIds: string[] }) =>
    req<PulseView>(`/api/pulses/${id}/recipients`, json("PUT", { channelIds })),
  )
}

// ── Board-origin WA adaptation (phase 4, §4D) ────────────────────────────────

export interface WaVariantSpec {
  title: string
  hero: { label: string; value: string; deltaText?: string; deltaUp?: boolean }
  secondary: { label: string; value: string }[]
}

export interface WaAdaptResponse {
  pulse: PulseView
  results: { cardId: string; ok: boolean; error?: string }[]
}

/** First pass: generate the phone-fit variant for every card. */
export function useWaAdapt() {
  return usePulseMutation((id: string) => req<WaAdaptResponse>(`/api/pulses/${id}/wa-adapt`, { method: "POST" }))
}

/** One instruction, honouring every prior accepted edit. Omit cardId to
 *  redraw every card (the compare pane's shared edit history). */
export function useWaRedraw() {
  return usePulseMutation(
    ({
      id,
      instruction,
      cardId,
      referenceImage,
    }: {
      id: string
      instruction: string
      cardId?: string
      /** Optional screenshot of the DESIRED look — grouping guidance only;
       *  the server forbids copying numbers from it. */
      referenceImage?: { mimeType: string; data: string }
    }) => req<PulseView>(`/api/pulses/${id}/wa-redraw`, json("POST", { instruction, cardId, referenceImage })),
  )
}

/** Flip which layout WhatsApp sends, and/or restore per-card variants
 *  verbatim. NOT a usePulseMutation: the PUT returns the updated pulse, so
 *  the cache is patched from the response instead of invalidating ["pulses"]
 *  (Abhishek, 3-Sep: the Layout radio waited on the PUT AND a full list
 *  refetch — 10–20s with a busy server). In-flight list refetches are
 *  cancelled first so an older response cannot land over the new layout. */
export function useSetWaState() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      waLayout,
      cardVariants,
    }: {
      id: string
      waLayout?: "digest" | "wa"
      cardVariants?: Record<string, WaCardVariant | null>
    }) => req<PulseView>(`/api/pulses/${id}/wa-state`, json("PUT", { waLayout, cardVariants })),
    onMutate: () => qc.cancelQueries({ queryKey: ["pulses"] }),
    onSuccess: (updated) => {
      qc.setQueryData<PulseView[]>(["pulses"], (list) =>
        list ? list.map((p) => (p.id === updated.id ? updated : p)) : list,
      )
    },
  })
}

export interface WaCardVariant {
  spec: WaVariantSpec
  changes: string[]
  edits: string[]
}

/** PNG URL for what WhatsApp will actually send for one card — points at
 *  the same endpoint the real dispatch renders from, so preview == delivery. */
export function waPreviewUrl(pulseId: string, cardId: string): string {
  return `${BASE}/api/pulses/${pulseId}/wa-preview?card=${encodeURIComponent(cardId)}`
}

export function useDeletePulse() {
  return usePulseMutation(
    ({ id, confirmScheduleDelete = false }: { id: string; confirmScheduleDelete?: boolean }) =>
      req(`/api/pulses/${id}`, json("DELETE", { confirmScheduleDelete })).then((r) => {
        // The dock's undo snapshots and pending preview belong to this pulse
        // (features/pulse/studio.ts) — nothing left to restore into.
        clearPulseStorage(id)
        return r
      }),
  )
}

// ── Ownership transfer (phase 5, §4C) ────────────────────────────────────────

export interface WorkspaceUser {
  id: string
  email: string
}

export function useWorkspaceUsers(opts: { enabled?: boolean } = {}) {
  return useQuery<WorkspaceUser[]>({
    queryKey: ["workspace-users"],
    queryFn: () => req<WorkspaceUser[]>("/api/auth/users"),
    staleTime: 60_000,
    enabled: opts.enabled ?? true,
  })
}

export function useTransferPulse() {
  return usePulseMutation(({ id, toUserId }: { id: string; toUserId: string }) =>
    req<PulseView>(`/api/pulses/${id}/transfer`, json("POST", { toUserId })),
  )
}

/** Hide/show sections of a TEMPLATE card copy — only renderers that honor
 *  presentation.hideSections change; the server 409s built-in seeded cards. */
export function useSetCardSections() {
  return usePulseMutation(
    ({ id, cardId, hideSections }: { id: string; cardId: string; hideSections: string[] }) =>
      req<{ ok: true }>(`/api/pulses/${id}/cards/${cardId}/sections`, json("PUT", { hideSections })),
  )
}

/** Persist a drag-reorder of the pulse's cards — the array must name every
 *  card once; digest, WhatsApp send and composer all follow this order. */
export function useReorderCards() {
  return usePulseMutation(({ id, cardIds }: { id: string; cardIds: string[] }) =>
    req<PulseView>(`/api/pulses/${id}/cards/order`, json("PUT", { cardIds })),
  )
}

/** Rename one card copy. Seeded built-ins 409 with the reason. */
export function useRenameCard() {
  return usePulseMutation(({ id, cardId, title }: { id: string; cardId: string; title: string }) =>
    req<PulseView>(`/api/pulses/${id}/cards/${cardId}/title`, json("PUT", { title })),
  )
}

export function useAddPulseCard() {
  return usePulseMutation(
    ({
      id,
      ...card
    }: {
      id: string
      title: string
      reportType?: string | null
      kind?: string
      cardSpec?: unknown
      /** The Ask answer whose proposal this add accepts (ask_llm_run.proposal_accepted). */
      askId?: string
    }) => req<PulseView>(`/api/pulses/${id}/cards`, json("POST", card)),
  )
}

/** Replace a card's content in place — same row, same id, so the digest's
 *  per-card history stays continuous. 409s (registry / delivery-wired cards)
 *  surface as ordinary errors with the server's reason. */
export function useReplacePulseCard() {
  return usePulseMutation(
    ({
      id,
      cardId,
      ...card
    }: {
      id: string
      cardId: string
      title: string
      kind?: string
      reportType?: string | null
      cardSpec?: unknown
      /** The Ask answer whose proposal this edit accepts (ask_llm_run.proposal_accepted). */
      askId?: string
    }) => req<PulseView>(`/api/pulses/${id}/cards/${cardId}`, json("PATCH", card)),
  )
}

export function useRemovePulseCard() {
  return usePulseMutation(({ id, cardId }: { id: string; cardId: string }) =>
    req<PulseView>(`/api/pulses/${id}/cards/${cardId}`, { method: "DELETE" }).then((r) => {
      // Its undo snapshots have nothing to restore into any more.
      dropUndoForCard(id, cardId)
      return r
    }),
  )
}

export const DAYS = [
  { key: "1", label: "M" },
  { key: "2", label: "T" },
  { key: "3", label: "W" },
  { key: "4", label: "T" },
  { key: "5", label: "F" },
  { key: "6", label: "S" },
  { key: "0", label: "S" },
] as const

/** "*" means every day; otherwise a comma-separated cron day list. */
export function parseDays(days: string): Set<string> {
  if (!days || days === "*") return new Set(DAYS.map((d) => d.key))
  return new Set(days.split(",").map((s) => s.trim()).filter(Boolean))
}

export function formatDays(selected: Set<string>): string {
  if (selected.size === 0 || selected.size === DAYS.length) return "*"
  return DAYS.filter((d) => selected.has(d.key))
    .map((d) => d.key)
    .join(",")
}
