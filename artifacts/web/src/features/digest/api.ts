/**
 * Pulse Digest API client. Mirrors artifacts/api-server/src/features/digest/
 * digest-store.ts's DigestView/CardWithState shapes exactly — see that file
 * for the counting rules (handled + left === total, always).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export type Severity = "act_today" | "needs_look" | "worth_knowing" | "on_track"
export type DispositionState = "unread" | "read" | "flagged" | "snoozed"

export interface DriverRow {
  label: string
  value: string
  delta: string
}

export interface DigestCardData {
  id: string
  pulseId: string
  runAt: string
  businessDate: string
  /** The card this row is an instance of. */
  cardId: string | null
  // ── Headline shape (the D_* catalogue). Null on renderer-backed cards. ──
  severity: Severity | null
  title: string
  value: string | null
  // ── Card shape: a registry renderer plus the model it draws. ──────────
  // Present together or not at all; `renderer` is the discriminator.
  renderer: string | null
  model: unknown
  deltaPrior: string | null
  deltaTarget: string | null
  deltaPriorDirection: -1 | 0 | 1
  deltaTargetDirection: -1 | 0 | 1
  comparisonNote: string | null
  driverSummary: string | null
  why: string | null
  drivers: DriverRow[] | null
  sparkSeries: number[] | null
}

export interface CardWithState {
  card: DigestCardData
  pulseName: string
  functionLabel: string
  sourceBoardSlug: string | null
  state: DispositionState
  effectiveState: DispositionState
  note: string | null
  snoozeUntil: string | null
  resolvedAt: string | null
}

export interface DigestBoardCard {
  /** digest_card id — what a disposition is keyed by. */
  id: string
  cardId: string | null
  title: string
  /** "worst-first" and friends. Null for cards that declare none. */
  subtitle: string | null
  accent: "primary" | "ink"
  /** 1-based position within its pulse, and the pulse's card count. */
  index: number
  total: number
  runAt: string
  renderer: string | null
  model: unknown
}

export interface DigestBoardGroup {
  pulseId: string
  pulseName: string
  cadence: string
  boardSlug: string | null
  /** The Ask conversation this pulse came from — the menu's follow-up
   *  resumes it (null: opens a fresh chat carrying the pulse context). */
  originThreadId: string | null
  /** Declared position on the digest; ties break on name. */
  order: number
  cards: DigestBoardCard[]
  /** True while a subscribed pulse has no card for today yet — the first
   *  refresh is still running (or failed). Cards is [] in that case. */
  awaitingFirstRefresh?: boolean
}

export interface DigestBoard {
  businessDate: string
  /** Dates that actually have cards, newest first. */
  dates: string[]
  /** The most recent run on this date — the "latest · 16:00" label. */
  latestRunAt: string | null
  subscriptions: number
  groups: DigestBoardGroup[]
}

/** `date` null means "whatever the server calls today", so the first load does
 *  not depend on the browser's clock agreeing with Asia/Kolkata. */
export function useDigestBoard(date: string | null) {
  return useQuery<DigestBoard>({
    queryKey: ["digest-board", date ?? "today"],
    queryFn: () => getJson(`/api/digest${date ? `?date=${encodeURIComponent(date)}` : ""}`),
    // While any group is still waiting on its first refresh of the day (a
    // pulse created seconds ago, typically), poll so the card appears the
    // moment it lands — the refresh is asynchronous and nothing else
    // invalidates this query when it finishes. Stops itself once none wait.
    refetchInterval: (query) =>
      query.state.data?.groups.some((g) => g.awaitingFirstRefresh) ? 4000 : false,
  })
}

export function useRefreshDigest() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () =>
      postJson<{ ok: true; total: number; refreshed: number }>("/api/digest/refresh"),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["digest-board"] })
      toast.success(
        result.refreshed > 0
          ? `Refreshed ${result.refreshed} pulse${result.refreshed === 1 ? "" : "s"}`
          : "No cards were refreshed",
      )
    },
    onError: () => toast.error("Couldn't refresh the digest — try again"),
  })
}

export interface DigestCounts {
  needsYou: number
  followUps: number
  snoozed: number
  read: number
  total: number
  handled: number
  left: number
}

export interface PulseCatalogueEntry {
  id: string
  name: string
  functionLabel: string
  cadenceLabel: string
  sourceBoardSlug: string | null
  /** "Ask Munim" / "Board · Network Pulse" — where a user-created pulse came from. */
  sourceLabel: string
  sendsTo: string[]
  subscribed: boolean
  suggested: boolean
}

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { credentials: "include" })
  if (!r.ok) throw new Error(`${r.status} ${path}`)
  return r.json() as Promise<T>
}

async function postJson<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) throw new Error(`${r.status} ${path}`)
  return r.json() as Promise<T>
}

// ── Digest ─────────────────────────────────────────────────────────────────

export function useSetDisposition() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({
      cardId,
      state,
      note,
      snoozeUntil,
    }: {
      cardId: string
      state: DispositionState
      note?: string
      snoozeUntil?: string
    }) => postJson(`/api/digest/cards/${cardId}/disposition`, { state, note, snoozeUntil }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["digest"] }),
    onError: () => toast.error("Couldn't update that card — try again"),
  })
}

export function useResolveCard() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (cardId: string) => postJson(`/api/digest/cards/${cardId}/resolve`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["digest"] }),
    onError: () => toast.error("Couldn't mark that resolved — try again"),
  })
}

export function useDigestArchive(days: number) {
  return useQuery<{ cards: CardWithState[] }>({
    queryKey: ["digest-archive", days],
    queryFn: () => getJson(`/api/digest/archive?days=${days}`),
  })
}

// ── Pulse subscriptions ────────────────────────────────────────────────────

export function usePulseCatalogue(enabled = true) {
  return useQuery<{ pulses: PulseCatalogueEntry[] }>({
    queryKey: ["pulse-catalogue"],
    queryFn: () => getJson("/api/pulses/subscriptions"),
    staleTime: 15_000,
    enabled,
  })
}

export function useSubscribePulse() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (pulseId: string) => postJson(`/api/pulses/${pulseId}/subscribe`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pulse-catalogue"] })
      // "digest-board" since the rebuild — the old "digest" key matches no
      // query, so subscribing looked like it did nothing until a manual reload.
      qc.invalidateQueries({ queryKey: ["digest-board"] })
    },
    onError: () => toast.error("Couldn't subscribe — try again"),
  })
}

export function useUnsubscribePulse() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (pulseId: string) => {
      const r = await fetch(`${BASE}/api/pulses/${pulseId}/subscribe`, {
        method: "DELETE",
        credentials: "include",
      })
      if (!r.ok) {
        // Surface the server's own reason — the generic retry line hid a
        // deliberate 409 behind "try again", which could never work (30-Aug).
        const detail = (await r.json().catch(() => null)) as { error?: string } | null
        throw new Error(detail?.error || "Couldn't unsubscribe — try again")
      }
      return r.json()
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pulse-catalogue"] })
      // "digest-board" since the rebuild — the old "digest" key matches no
      // query, so subscribing looked like it did nothing until a manual reload.
      qc.invalidateQueries({ queryKey: ["digest-board"] })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Couldn't unsubscribe — try again"),
  })
}

export function useSubscribeSuggested() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () =>
      postJson<{ ok: true; subscribed?: number; alreadySubscribed?: boolean }>(
        "/api/pulses/subscriptions/suggested",
      ),
    onSuccess: (result) => {
      if (result.alreadySubscribed) {
        toast.info("You already have pulse subscriptions")
      } else {
        toast.success(`Subscribed to ${result.subscribed ?? 0} pulses`)
      }
      qc.invalidateQueries({ queryKey: ["pulse-catalogue"] })
      // "digest-board" since the rebuild — the old "digest" key matches no
      // query, so subscribing looked like it did nothing until a manual reload.
      qc.invalidateQueries({ queryKey: ["digest-board"] })
    },
    onError: () => toast.error("Couldn't subscribe you to the suggested set — try again"),
  })
}

// ── Display helpers ────────────────────────────────────────────────────────

export const SEVERITY_LABEL: Record<Severity, string> = {
  act_today: "Act today",
  needs_look: "Needs a look",
  worth_knowing: "Worth knowing",
  on_track: "On track",
}

export function severityDotColor(sev: Severity): string {
  if (sev === "act_today") return "var(--neg)"
  if (sev === "needs_look") return "var(--warn)"
  return "var(--pos)"
}
