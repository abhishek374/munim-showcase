/**
 * Config · Pulses — the register.
 *
 * Replaces the R1–R7 tile surface with the v2 entity: a named pulse carrying
 * cards, with its own source, schedule and recipients.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useSearch, useLocation } from "wouter"
import { Pencil, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { DataTable, Th, Td, Tr } from "@/features/boards/components/BoardChrome"
import { useAuth } from "@/context/AuthContext"
import { usePulseCatalogue, useSubscribePulse, useUnsubscribePulse } from "@/features/digest/api"
import {
  fetchCardForRef,
  pulseStatus,
  STATUS_HINT,
  STATUS_LABEL,
  useCreatePulseWithCards,
  useDeletePulse,
  usePulses,
  type PulseStatus,
  type PulseView,
} from "../pulses-api"

function scheduleText(p: PulseView): string {
  const cadence =
    p.cadence === "every-3-days"
      ? "Every 3 days"
      : p.cadence === "on-change"
        ? "On change"
        : p.cadence.charAt(0).toUpperCase() + p.cadence.slice(1)
  // An hourly pulse has no single send time — appending one reads as though it
  // fires once at 10:00. The digest's own label already derives from cadence
  // for exactly this reason (routes/digest-subscriptions.ts, cadenceLabel).
  if (p.cadence === "on-change" || p.cadence === "hourly") return cadence
  return `${cadence} · ${p.sendTime}`
}

function lastSent(p: PulseView): string {
  if (!p.lastSentAt) return "—"
  const d = new Date(p.lastSentAt)
  return `${d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" })} ${d.toLocaleTimeString(
    "en-IN",
    { hour: "2-digit", minute: "2-digit", hour12: false },
  )}`
}

export default function Pulse() {
  const search = useSearch()
  const [, navigate] = useLocation()
  const { data, isLoading, isError } = usePulses()
  const { data: catalogue } = usePulseCatalogue()
  const subscribe = useSubscribePulse()
  const unsubscribe = useUnsubscribePulse()
  const deletePulse = useDeletePulse()
  // Row 249 (2-Sep): every new pulse is a SERVER draft from the first click —
  // the same status:"draft" path Ask-origin pulses took since 30-Aug. The
  // create step then opens it as ?open=<id>, so the Studio dock mounts with
  // full context and nothing is lost on tab close. sessionStorage drafts
  // (?draft=<key>) are no longer produced; the route stays for old links.
  const createDraft = useCreatePulseWithCards()
  // Held rather than confirmed inline: deleting a pulse takes down a schedule,
  // so it gets an in-app dialog in the product's own language instead of the
  // browser's confirm().
  const [pendingDelete, setPendingDelete] = useState<PulseView | null>(null)
  // Arriving via ?from=tile|board&ref=... used to mint a pulse immediately on
  // navigation — so opening the tile's pulse icon twice created two pulses,
  // and just landing on the page (or refreshing) could create one nobody
  // asked for. Now arrival only ever proposes a pulse; nothing is created
  // until the user clicks "Create pulse" here.
  const [seedPrompt, setSeedPrompt] = useState<{
    sourceKind: string
    sourceRef: string | null
    presentation?: Record<string, unknown> | null
  } | null>(
    null,
  )
  // seedCreate is a plain fetch + navigate, not a mutation — tracked locally
  // so the confirm buttons below can't be misread as reflecting newPulse()'s
  // unrelated createPulse.isPending.
  const [seeding, setSeeding] = useState(false)
  // Someone else's pulse already tracks this source. Never their editor —
  // the choice is follow it (digest subscribe) or start your own.
  const [existingPrompt, setExistingPrompt] = useState<{
    sourceKind: string
    sourceRef: string | null
    existing: PulseView
  } | null>(null)
  const { user } = useAuth()

  const params = useMemo(() => new URLSearchParams(search), [search])

  // Deep links: ?open=<id> from a row's name/pencil click, and ?from=board|tile
  // when arriving from a board's Create-a-pulse action. An Ask answer takes a
  // different path entirely — AnswerCard creates the pulse itself (it already
  // knows which registered report type matched) and lands here via ?open=<id>.
  //
  // Guarded by a ref so a re-render or a refresh cannot re-process the same
  // arrival twice.
  const seededRef = useRef<string | null>(null)
  useEffect(() => {
    const open = params.get("open")
    if (open) {
      navigate(`/pulse/new?open=${open}`, { replace: true })
      return
    }

    const from = params.get("from")
    const ref = params.get("ref")
    // How the tile was being looked at when the button was pressed.
    let presentation: Record<string, unknown> | null = null
    const raw = params.get("presentation")
    if (raw) {
      try {
        presentation = JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>
      } catch {
        presentation = null // a malformed param is not worth failing creation over
      }
    }
    if (!from) return
    if (isLoading) return // ownership routing below needs the pulse list
    if (seededRef.current === search) return
    seededRef.current = search

    const sourceKind = from === "board" ? "board" : "tile"
    // Strip the params so a refresh can't re-trigger this.
    navigate("/pulse", { replace: true })

    // Ownership decides the arrival (Abhishek, 2026-08-25):
    //  - YOUR pulse already tracks this source → just open it, create nothing;
    //  - someone else's does → offer subscribe-or-create-your-own (you never
    //    land in another owner's editor from here — admins edit via the
    //    register, where the server is the authority);
    //  - nothing tracks it → the plain create confirm.
    const existing = (data ?? []).filter(
      (p) => p.sourceKind === sourceKind && p.sourceRef === ref,
    )
    const mine = existing.find((p) => p.createdBy === user?.email)
    if (mine) {
      openPulse(mine)
      toast(`Opening your pulse — “${mine.name}”.`)
    } else if (existing.length > 0) {
      setExistingPrompt({ sourceKind, sourceRef: ref, existing: existing[0]! })
    } else {
      setSeedPrompt({ sourceKind, sourceRef: ref, presentation })
    }
    // navigate is stable enough for this one-shot effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, search, isLoading, data])

  /** Every origin lands on the create-step screen's created state
   *  (PulseCreateStep.tsx) — the old composer modal is retired (phase 7). */
  function openPulse(p: PulseView) {
    navigate(`/pulse/new?open=${p.id}`)
  }

  const pulses = data ?? []

  /**
   * Board/tile origin: a server DRAFT prefilled from the source's known card
   * (same lookup the old seed:true path used), opened on the create step.
   * "Create pulse" there means publish-to-digest; until then the draft is
   * composable — and visible to the Studio dock — but joins nothing.
   */
  async function seedCreate(
    sourceKind: string,
    sourceRef: string | null,
    presentation?: Record<string, unknown> | null,
  ) {
    setSeeding(true)
    try {
      const seeded = await fetchCardForRef(sourceRef, sourceKind)
      const created = await createDraft.mutateAsync({
        name: seeded.pulseName,
        sourceKind,
        sourceRef,
        refreshMode: "daily",
        status: "draft",
        presentation: presentation ?? null,
        // A tile that renders itself has no reportType — its spec IS the card,
        // so keying only on reportType dropped it and produced an empty pulse.
        cards: seeded.reportType
          ? [{ title: seeded.cardTitle, kind: "report", reportType: seeded.reportType }]
          : seeded.cardSpec
            ? [{ title: seeded.cardTitle, kind: "tile", cardSpec: seeded.cardSpec }]
            : [],
      })
      setSeedPrompt(null)
      setExistingPrompt(null)
      navigate(`/pulse/new?open=${(created as { id: string }).id}`)
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't start that pulse")
    } finally {
      setSeeding(false)
    }
  }

  function confirmSeedPulse() {
    if (!seedPrompt) return
    seedCreate(seedPrompt.sourceKind, seedPrompt.sourceRef, seedPrompt.presentation)
  }

  /**
   * An explicit "New pulse" — deliberately empty and plainly named.
   *
   * It used to reuse the URL's ref, producing pulses called
   * "network-pulse:last-7-days digest". Arriving from a tile now seeds its own
   * pulse on arrival, so this button has one job: start a blank one.
   */
  function newPulse() {
    if (createDraft.isPending) return
    createDraft.mutate(
      {
        name: "New pulse",
        sourceKind: "question",
        sourceRef: null,
        sourceLabel: "Pulse Config",
        refreshMode: "daily",
        status: "draft",
        cards: [],
      },
      {
        onSuccess: (p) => navigate(`/pulse/new?open=${(p as { id: string }).id}`),
        onError: (err) => toast(err instanceof Error ? err.message : "Couldn't start a new pulse"),
      },
    )
  }

  return (
    <div className="px-6 md:px-8 py-7 pb-16 max-w-[1280px] mx-auto w-full animate-rise">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <span className="kicker">Config · delivery</span>
          {/* Matches BoardHeader — page titles are one size across the app. */}
          <h1
            className="mt-3 font-semibold"
            style={{ fontSize: "clamp(21px, 2vw, 27px)", lineHeight: 1.15, letterSpacing: "-0.02em" }}
          >
            Pulses
          </h1>
          <p className="mt-2 text-sm max-w-[620px]" style={{ color: "var(--mut)" }}>
            Scheduled WhatsApp reports. One pulse carries one or more cards, delivered together.
          </p>
        </div>
        <button
          onClick={newPulse}
          disabled={createDraft.isPending}
          className="flex items-center gap-2 rounded-[10px] px-4 py-2 text-[13px] font-medium"
          style={{ background: "var(--acc)", color: "#fff" }}
        >
          <Plus className="w-3.5 h-3.5" />
          {createDraft.isPending ? "Starting…" : "New pulse"}
        </button>
      </div>

      <section
        className="mt-6 rounded-[14px] border overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      >
        {isLoading ? (
          <div className="p-5 space-y-2.5">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            Couldn&rsquo;t load pulses.
          </p>
        ) : pulses.length === 0 ? (
          <p className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
            No pulses yet. Create one, or start from a board.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <DataTable>
              <thead className="[&_th]:pt-2">
                <tr>
                  <Th>Name</Th>
                  <Th>Status</Th>
                  <Th>From</Th>
                  <Th align="right">Cards</Th>
                  <Th>Schedule</Th>
                  <Th align="right">Recipients</Th>
                  <Th>My digest</Th>
                  <Th align="right">&nbsp;</Th>
                </tr>
              </thead>
              <tbody>
                {pulses.map((p) => (
                  <Tr key={p.id}>
                    <Td>
                      {/* The name is the affordance that opens the composer */}
                      <button
                        onClick={() => openPulse(p)}
                        className="text-left font-medium"
                        style={{ color: "var(--ink)" }}
                      >
                        {p.name}
                        {/* A DRAFT is composing — in the register, not in any
                            digest, nothing scheduled. Publish from its editor. */}
                        {p.status === "draft" && (
                          <span
                            className="ml-2 inline-flex items-center text-[10px] font-semibold rounded-full px-1.5 py-0.5 align-middle"
                            style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 10%, transparent)" }}
                          >
                            Draft
                          </span>
                        )}
                      </button>
                    </Td>
                    <Td>
                      <StatusPill status={pulseStatus(p)} />
                    </Td>
                    <Td>
                      <span style={{ color: "var(--mut)" }}>{p.sourceLabel}</span>
                    </Td>
                    <Td align="right" mono>
                      {p.cards.length}
                    </Td>
                    <Td>
                      <span style={{ color: "var(--mut)" }}>{scheduleText(p)}</span>
                    </Td>
                    <Td align="right" mono>
                      {p.recipients.length}
                    </Td>
                    <Td>
                      {(() => {
                        const entry = catalogue?.pulses.find((c) => c.id === p.id)
                        if (!entry) {
                          // Not digest-capable (no digest card) — the register's
                          // original signal stays visible rather than showing a
                          // control that would silently do nothing.
                          return <span className="num" style={{ color: "var(--mut2)" }}>{lastSent(p)}</span>
                        }
                        const pending = subscribe.isPending || unsubscribe.isPending
                        return (
                          <button
                            disabled={pending}
                            onClick={() =>
                              entry.subscribed ? unsubscribe.mutate(p.id) : subscribe.mutate(p.id)
                            }
                            className="text-[11.5px] font-medium rounded-full px-2.5 py-1 disabled:opacity-50"
                            style={
                              entry.subscribed
                                ? { background: "var(--acc-soft)", color: "var(--acc)" }
                                : { background: "var(--acc)", color: "#fff" }
                            }
                          >
                            {entry.subscribed ? "Subscribed" : "Subscribe"}
                          </button>
                        )
                      })()}
                    </Td>
                    <Td align="right">
                      {/* Icons only — text buttons overflowed this column in review */}
                      <span className="inline-flex items-center gap-1.5">
                        <IconBtn label="Edit pulse" onClick={() => openPulse(p)}>
                          <Pencil className="w-3 h-3" />
                        </IconBtn>
                        {/* "Ask Munim for a follow-up" (navigated to /ask?ctx=pulse&...)
                            removed from the row 8-Sep: editing the pulse already reaches
                            an Ask Munim entry point in context, and the digest's own
                            per-card menu covers the rest — this was a redundant second
                            path back to the same conversation. Kept as a stale, unwired
                            feature rather than deleted outright. */}
                        <IconBtn label="Delete pulse" onClick={() => setPendingDelete(p)}>
                          <Trash2 className="w-3 h-3" />
                        </IconBtn>
                      </span>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </DataTable>
          </div>
        )}
      </section>

      <AlertDialog open={Boolean(seedPrompt)} onOpenChange={(v) => !v && setSeedPrompt(null)}>
        <AlertDialogContent
          className="sm:max-w-[440px]"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">Create a pulse?</AlertDialogTitle>
            <AlertDialogDescription style={{ color: "var(--mut)" }}>
              This starts a new pulse sourced from this {seedPrompt?.sourceKind}. You'll review its
              cards and refresh setting next — closing this without confirming creates nothing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={seeding}
              style={{ background: "var(--acc)", color: "#fff" }}
              onClick={confirmSeedPulse}
            >
              {seeding ? "Starting…" : "Create pulse"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Someone else already tracks this source. Two honest choices — follow
          theirs or start your own. Their editor is never the answer here. */}
      <AlertDialog
        open={Boolean(existingPrompt)}
        onOpenChange={(v) => !v && setExistingPrompt(null)}
      >
        <AlertDialogContent
          className="sm:max-w-[460px]"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">
              This {existingPrompt?.sourceKind} already has a pulse
            </AlertDialogTitle>
            <AlertDialogDescription style={{ color: "var(--mut)" }}>
              <span style={{ color: "var(--ink)" }}>“{existingPrompt?.existing.name}”</span>
              {existingPrompt?.existing.createdBy ? ` by ${existingPrompt.existing.createdBy}` : ""} already
              tracks this. Subscribe to follow it in your digest, or create your own pulse with its own
              schedule. Only its owner can change that one.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
            >
              Cancel
            </AlertDialogCancel>
            {(() => {
              const alreadySubscribed = Boolean(
                catalogue?.pulses.find((c) => c.id === existingPrompt?.existing.id)?.subscribed,
              )
              return (
                <AlertDialogAction
                  disabled={alreadySubscribed || subscribe.isPending}
                  style={{
                    borderColor: "var(--rule2)",
                    background: "transparent",
                    color: alreadySubscribed ? "var(--mut2)" : "var(--ink)",
                    border: "1px solid var(--rule2)",
                  }}
                  onClick={() => {
                    if (!existingPrompt) return
                    subscribe.mutate(existingPrompt.existing.id, {
                      onSuccess: () =>
                        toast(`Subscribed — “${existingPrompt.existing.name}” will appear in your digest.`),
                    })
                    setExistingPrompt(null)
                  }}
                >
                  {alreadySubscribed ? "Already subscribed" : "Subscribe to it"}
                </AlertDialogAction>
              )
            })()}
            <AlertDialogAction
              disabled={seeding}
              style={{ background: "var(--acc)", color: "#fff" }}
              onClick={() => {
                if (!existingPrompt) return
                seedCreate(existingPrompt.sourceKind, existingPrompt.sourceRef)
              }}
            >
              {seeding ? "Starting…" : "Create my own"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(v) => !v && setPendingDelete(null)}
      >
        <AlertDialogContent
          className="sm:max-w-[440px]"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">Delete pulse?</AlertDialogTitle>
            <AlertDialogDescription style={{ color: "var(--mut)" }}>
              This will permanently remove{" "}
              <span style={{ color: "var(--ink)" }}>{pendingDelete?.name}</span> and its schedule.
              {(pendingDelete?.recipients.length ?? 0) > 0 && (
                <>
                  {" "}
                  {pendingDelete!.recipients.length} recipient
                  {pendingDelete!.recipients.length === 1 ? "" : "s"} will stop receiving it.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={deletePulse.isPending}
              style={{ background: "var(--neg)", color: "#fff" }}
              onClick={() => {
                const target = pendingDelete
                if (!target) return
                deletePulse.mutate({ id: target.id, confirmScheduleDelete: true }, {
                  onSuccess: () => {
                    toast(`Deleted ${target.name}`)
                  },
                  onError: (error) =>
                    toast(`Couldn't delete ${target.name}`, {
                      description: error instanceof Error ? error.message : undefined,
                    }),
                  onSettled: () => setPendingDelete(null),
                })
              }}
            >
              {deletePulse.isPending ? "Deleting…" : "Delete pulse"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/**
 * Status is derived, never read straight off `enabled` — a pulse with no
 * subscription-backed card never sends, however enabled it looks, so it reads
 * "Not scheduled" rather than claiming to be live.
 */
function StatusPill({ status }: { status: PulseStatus }) {
  const tone =
    status === "scheduled"
      ? { fg: "var(--pos)", bg: "color-mix(in srgb, var(--pos) 12%, transparent)" }
      : status === "paused"
        ? { fg: "var(--warn)", bg: "color-mix(in srgb, var(--warn) 14%, transparent)" }
        : { fg: "var(--mut2)", bg: "var(--hov)" }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap"
          style={{ background: tone.bg, color: tone.fg }}
        >
          <span
            className="w-[5px] h-[5px] rounded-full shrink-0"
            style={{ background: tone.fg }}
          />
          {STATUS_LABEL[status]}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-[260px]">{STATUS_HINT[status]}</TooltipContent>
    </Tooltip>
  )
}

function IconBtn({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          onClick={onClick}
          aria-label={label}
          className="flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border"
          style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
