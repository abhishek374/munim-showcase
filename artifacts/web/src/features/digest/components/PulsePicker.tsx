/**
 * PulsePicker — subscribe to pulses without the page moving under you
 * (founder phone review, 20-Nov-2026).
 *
 * Before: the empty digest listed pulses with Subscribe buttons, and the first
 * subscribe flipped the page to the cards view on its own — no way to pick a
 * second pulse, no Done, no way back. Now:
 *   - a row's button turns into "✓ Subscribed" IN PLACE (tap again to undo);
 *     rows never disappear while you are picking;
 *   - a pinned bar says how many you follow and has Done;
 *   - after Done, the digest ends with "Add more pulses" (folded), the same
 *     rows, so there is always a way back.
 */
import { useState } from "react"
import { Check, ChevronDown, Plus } from "lucide-react"
import {
  usePulseCatalogue,
  useSubscribePulse,
  useSubscribeSuggested,
  useUnsubscribePulse,
  type PulseCatalogueEntry,
} from "../api"

function sortPulses(list: PulseCatalogueEntry[]): PulseCatalogueEntry[] {
  return [...list].sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.name.localeCompare(b.name))
}

function PulseRow({ p }: { p: PulseCatalogueEntry }) {
  const subscribe = useSubscribePulse()
  const unsubscribe = useUnsubscribePulse()
  const pending = subscribe.isPending || unsubscribe.isPending
  return (
    <div
      className="flex items-center gap-3 rounded-[10px] border px-3.5 py-2.5"
      style={{ borderColor: "var(--rule)", background: "var(--surface)" }}
      data-testid="pulse-picker-row"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium truncate" style={{ color: "var(--ink)" }}>
          {p.name}
        </span>
        <span className="num block text-[11.5px]" style={{ color: "var(--mut2)" }}>
          {p.cadenceLabel}
          {p.suggested ? " · suggested" : ""}
        </span>
      </span>
      <button
        type="button"
        onClick={() => (p.subscribed ? unsubscribe.mutate(p.id) : subscribe.mutate(p.id))}
        disabled={pending}
        aria-pressed={p.subscribed}
        title={p.subscribed ? "Tap to unsubscribe" : undefined}
        className="shrink-0 inline-flex items-center gap-1 rounded-full border px-3.5 min-h-9 text-[12.5px] font-medium cursor-pointer disabled:opacity-60"
        style={
          p.subscribed
            ? { borderColor: "var(--pos)", color: "var(--pos)", background: "transparent" }
            : { borderColor: "var(--acc)", color: "var(--acc)", background: "transparent" }
        }
      >
        {p.subscribed && <Check size={14} strokeWidth={2.5} />}
        {pending ? "…" : p.subscribed ? "Subscribed" : "Subscribe"}
      </button>
    </div>
  )
}

/** First-time picking: every pulse, "Follow the suggested set", and a pinned Done bar. */
export function PulsePicker({ onDone }: { onDone: () => void }) {
  const { data: catalogue, isLoading } = usePulseCatalogue(true)
  const subscribeSuggested = useSubscribeSuggested()
  const pulses = sortPulses(catalogue?.pulses ?? [])
  const following = pulses.filter((p) => p.subscribed).length
  const anyUnsubscribedSuggested = pulses.some((p) => p.suggested && !p.subscribed)

  return (
    <div className="mt-6 rounded-xl px-4 md:px-5 py-5 md:py-6" style={{ background: "var(--panel)" }} data-testid="pulse-picker">
      <div className="text-[14px] font-semibold" style={{ color: "var(--ink)" }}>
        Pick your pulses
      </div>
      <p className="mt-1 text-[13px]" style={{ color: "var(--mut)" }}>
        Every card a pulse produces lands here, dated, every run. Pick as many as you like, then Done.
      </p>

      {isLoading ? (
        <p className="mt-3 text-[13px]" style={{ color: "var(--mut2)" }}>Loading pulses…</p>
      ) : pulses.length === 0 ? (
        <p className="mt-3 text-[13px]" style={{ color: "var(--mut2)" }}>
          No pulses exist yet — create one from a board or through Ask Munim.
        </p>
      ) : (
        <>
          {anyUnsubscribedSuggested && (
            <button
              type="button"
              onClick={() => subscribeSuggested.mutate()}
              disabled={subscribeSuggested.isPending}
              className="mt-4 rounded-full px-4 min-h-9 text-[12.5px] font-medium cursor-pointer disabled:opacity-60"
              style={{ background: "var(--acc)", color: "#fff" }}
            >
              {subscribeSuggested.isPending ? "Subscribing…" : "Follow the suggested set"}
            </button>
          )}
          <div className="mt-4 flex flex-col gap-2">
            {pulses.map((p) => (
              <PulseRow key={p.id} p={p} />
            ))}
          </div>
        </>
      )}

      {/* Pinned to the bottom of the screen while picking: the count and the
          one way out. Right padding clears the round Ask button on a phone. */}
      <div
        className="sticky bottom-3 mt-5 flex items-center gap-3 rounded-full border pl-4 pr-1.5 py-1.5 mr-14 md:mr-0 shadow-sm"
        style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
        data-testid="pulse-picker-bar"
      >
        <span className="flex-1 text-[13px]" style={{ color: "var(--ink)" }}>
          {following === 0 ? "Nothing picked yet" : `${following} subscribed`}
        </span>
        <button
          type="button"
          onClick={onDone}
          disabled={following === 0}
          className="rounded-full px-5 min-h-9 text-[13px] font-semibold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ background: "var(--ink)", color: "var(--bg)" }}
        >
          Done
        </button>
      </div>
    </div>
  )
}

/**
 * The way back, at the end of a digest that has subscriptions: folded by
 * default. Rows a reader subscribes to here stay listed (with ✓) until they
 * leave the page, so the list does not shrink under their thumb.
 */
export function AddMorePulses() {
  const [open, setOpen] = useState(false)
  const [seen, setSeen] = useState<Set<string> | null>(null)
  const { data: catalogue } = usePulseCatalogue(open)
  const pulses = sortPulses(catalogue?.pulses ?? [])
  // Freeze the list the first time it loads: the not-yet-subscribed ones.
  if (open && catalogue && seen === null) {
    setSeen(new Set(pulses.filter((p) => !p.subscribed).map((p) => p.id)))
  }
  const rows = seen ? pulses.filter((p) => seen.has(p.id)) : []

  return (
    <section className="mt-8" data-testid="add-more-pulses">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-full border px-4 min-h-9 text-[13px] font-medium cursor-pointer"
        style={{ borderColor: "var(--rule2)", color: "var(--ink)", background: "var(--surface)" }}
      >
        {open ? <ChevronDown size={15} /> : <Plus size={15} />}
        Add more pulses
      </button>
      {open && (
        <div className="mt-3 flex flex-col gap-2">
          {!catalogue ? (
            <p className="text-[13px]" style={{ color: "var(--mut2)" }}>Loading pulses…</p>
          ) : rows.length === 0 ? (
            <p className="text-[13px]" style={{ color: "var(--mut2)" }}>You follow every pulse there is.</p>
          ) : (
            rows.map((p) => <PulseRow key={p.id} p={p} />)
          )}
        </div>
      )}
    </section>
  )
}
