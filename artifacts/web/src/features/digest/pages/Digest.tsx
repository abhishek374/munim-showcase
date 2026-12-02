/**
 * Pulse Digest — every card each subscribed pulse produced, for one date.
 *
 * REPLACES the severity-bucketed digest. That surface sorted cards by a verdict
 * ("Act today" / "Needs a look"), folded read ones into tails, and expired
 * yesterday's at midnight. It had no readers, and the reason is structural: the
 * registry's cards are tables, tables make no verdict, and a surface that
 * insists on one has to invent it. Ranking by invented urgency is worse than
 * not ranking at all.
 *
 * So: grouped by pulse, in the order the pulse declares, addressed by date. A
 * card's own text can then say "see card 2" and mean the card sitting second.
 */
import { useEffect, useRef, useState } from "react"
import { useSearch } from "wouter"
import { ChevronDown, RefreshCw } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { DigestCard } from "../components/DigestCard"
import { PulseMenu } from "../components/PulseMenu"
import { AddMorePulses, PulsePicker } from "../components/PulsePicker"
import { useDigestBoard, useRefreshDigest } from "../api"

/** "Sun 24 Aug" — the header's date, and the picker's options. */
function dayLabel(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "2-digit",
    month: "short",
  })
}

function runHour(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  })
}

export default function Digest() {
  const [date, setDate] = useState<string | null>(null)
  const { data, isLoading, isError } = useDigestBoard(date)

  // ?pulse=<id> — arrive AT that pulse's group, not at the top of the page.
  // The create-toast's "See it in the digest" passes it: a new pulse sits at
  // the page's end, and landing at the top read as "it wasn't added"
  // (Abhishek, 30-Aug). Scrolls once per arrival, after the groups render;
  // if the group is still the awaiting-first-refresh placeholder, that's
  // still the right place to land.
  const search = useSearch()
  const focusPulseId = new URLSearchParams(search).get("pulse")
  const scrolledTo = useRef<string | null>(null)
  useEffect(() => {
    if (!focusPulseId || scrolledTo.current === focusPulseId) return
    if (!data?.groups.some((g) => g.pulseId === focusPulseId)) return
    const el = document.getElementById(`digest-pulse-${focusPulseId}`)
    if (!el) return
    scrolledTo.current = focusPulseId
    el.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [focusPulseId, data])
  const noSubs = data?.subscriptions === 0
  // Picking mode (20-Nov-2026): a reader with no subscriptions picks pulses in
  // place and leaves with Done. The first subscribe used to flip the page to
  // the cards on its own — no second pick, no Done, no way back.
  const [picking, setPicking] = useState(false)
  useEffect(() => {
    if (noSubs) setPicking(true)
  }, [noSubs])
  const refreshDigest = useRefreshDigest()

  const dates = data?.dates ?? []
  const isLatest = dates.length > 0 && data?.businessDate === dates[0]
  // The tour's "one glance" step targets the first real card on the page —
  // NOT literally group 0's card 0. A pulse group renders zero cards while
  // awaiting its first refresh of the day (common for an hourly pulse first
  // thing in the morning), and if that empty group happens to be first in
  // declaration order, group-0-card-0 never mounts and the tour hangs on
  // "Loading this part of the board…" forever (Abhishek, 8-Sep). Point at
  // whichever card actually renders first instead.
  const firstCardId = data?.groups.find((g) => g.cards.length > 0)?.cards[0]?.id

  return (
    <div className="mx-auto w-full max-w-[1240px] px-4 md:px-6 py-5 md:py-6">
      {/* ── Page header ─────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-baseline gap-3 flex-wrap">
          <h1 className="text-[21px] font-semibold" style={{ color: "var(--ink)" }}>
            Pulse Digest
          </h1>
          {data && (
            <span className="num text-[13px]" style={{ color: "var(--mut2)" }}>
              {dayLabel(data.businessDate)} · your {data.subscriptions}{" "}
              {data.subscriptions === 1 ? "subscription" : "subscriptions"}
            </span>
          )}
        </div>
        {data && !noSubs && (
          <button
            type="button"
            onClick={() => refreshDigest.mutate()}
            disabled={refreshDigest.isPending}
            className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)", background: "var(--surface)" }}
          >
            <RefreshCw size={13} className={refreshDigest.isPending ? "animate-spin" : undefined} />
            {refreshDigest.isPending ? "Refreshing…" : "Refresh now"}
          </button>
        )}
      </div>

      {/* ── Date control ────────────────────────────────────────────────── */}
      {/* Only dates that HAVE cards. A free date input would happily land on a
          day nothing ran, and an empty page is indistinguishable from a
          failure. */}
      <div className="mt-4 flex justify-end">
        <label
          className="relative inline-flex items-center gap-2 rounded-full pl-4 pr-3 py-[7px] cursor-pointer"
          style={{ background: "var(--ink)", color: "#fff" }}
        >
          <span className="num text-[12.5px]">
            {isLatest ? "latest" : data ? dayLabel(data.businessDate) : "—"}
            {data?.latestRunAt ? ` · ${runHour(data.latestRunAt)}` : ""}
          </span>
          <ChevronDown size={14} />
          <select
            aria-label="Pick a date"
            className="absolute inset-0 opacity-0 cursor-pointer"
            value={data?.businessDate ?? ""}
            onChange={(e) => setDate(e.target.value)}
            disabled={dates.length === 0}
          >
            {dates.length === 0 && <option value="">No cards yet</option>}
            {dates.map((d, i) => (
              <option key={d} value={d}>
                {i === 0 ? `latest · ${dayLabel(d)}` : dayLabel(d)}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* ── Body ────────────────────────────────────────────────────────── */}
      {isLoading && (
        <div
          className="mt-4 grid gap-5"
          style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(460px, 100%), 1fr))" }}
        >
          <Skeleton className="h-[420px] w-full rounded-xl" />
          <Skeleton className="h-[420px] w-full rounded-xl" />
        </div>
      )}

      {isError && (
        <div className="mt-6 text-[13px]" style={{ color: "var(--neg)" }}>
          The digest could not be loaded. Refresh to try again.
        </div>
      )}

      {/* Not subscribed to anything: the fix belongs in this window, not on
          another page — the catalogue with subscribe right here, until Done. */}
      {!isLoading && !isError && picking && (
        <PulsePicker
          onDone={() => {
            setPicking(false)
            document.querySelector("[data-print-scroll-pane]")?.scrollTo({ top: 0 })
          }}
        />
      )}

      {!isLoading && !isError && !picking && !noSubs && (data?.groups.length ?? 0) === 0 && (
        <div
          className="mt-6 rounded-xl px-5 py-8 text-[13.5px]"
          style={{ background: "var(--panel)", color: "var(--mut)" }}
        >
          {dates.length === 0
            ? "No cards have run yet. They appear here once a pulse next refreshes."
            : "Nothing ran on this date."}
        </div>
      )}

      {!picking && data?.groups.map((group) => (
        <section
          key={group.pulseId}
          id={`digest-pulse-${group.pulseId}`}
          className="mt-6"
          style={{ scrollMarginTop: "16px" }}
        >
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-[15.5px] font-semibold" style={{ color: "var(--ink)" }}>
              {group.pulseName}
            </h2>
            <span className="num text-[12.5px]" style={{ color: "var(--mut2)" }}>
              {group.cadence}
            </span>
            <PulseMenu
              pulseId={group.pulseId}
              pulseName={group.pulseName}
              boardSlug={group.boardSlug}
              originThreadId={group.originThreadId}
            />
          </div>

          {/* Two up on a wide screen, one on a narrow one. The cards carry
              tables, and a table squeezed into half a phone is unreadable. */}
          <div
            className="mt-3 grid gap-5"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(460px, 100%), 1fr))" }}
          >
            {group.cards.map((card) => (
              <div
                key={card.id}
                data-tour={card.id === firstCardId ? "digest-first-card" : undefined}
              >
                <DigestCard
                  card={card}
                  pulseId={group.pulseId}
                  pulseName={group.pulseName}
                  boardSlug={group.boardSlug}
                  originThreadId={group.originThreadId}
                />
              </div>
            ))}
            {group.awaitingFirstRefresh && group.cards.length === 0 && (
              <div
                className="flex items-center gap-2.5 rounded-xl border border-dashed px-5 py-6 text-[13px]"
                style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--panel)" }}
              >
                <RefreshCw size={14} className="animate-spin" style={{ color: "var(--mut2)" }} />
                Waiting for this pulse&apos;s first refresh of the day — its card appears here
                the moment the numbers land.
              </div>
            )}
          </div>
        </section>
      ))}

      {/* The way back to subscribing, once there is a digest to read. */}
      {!isLoading && !isError && !picking && !noSubs && <AddMorePulses />}
    </div>
  )
}
