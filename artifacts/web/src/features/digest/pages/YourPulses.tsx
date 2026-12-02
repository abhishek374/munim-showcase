import { useLocation } from "wouter"
import { ArrowLeft } from "lucide-react"
import { toast } from "sonner"
import {
  usePulseCatalogue,
  useSubscribePulse,
  useUnsubscribePulse,
  type PulseCatalogueEntry,
} from "../api"

// pulse.description isn't a DB column — the register only stores name/cadence/
// schedule. These mirror the seed catalogue in seed-digest-pulses.ts.
const DESCRIPTIONS: Record<string, string> = {
  "Daily Close · Network": "Yesterday's revenue, bills, and target gap for the network.",
  "Hourly Store Sales": "Running network sales against the 7-day hourly pace curve. One card, rewritten every run.",
  Targets: "Month pace against the pro-rated target, store by store.",
  "Store vs Store": "Rank movement, spread, and outliers across the network.",
  Campaigns: "Spend, attributed revenue, and holdout-based return for live campaigns.",
  "Customer Cohorts": "Repeat rate, new customer mix, and lapsed cohorts.",
  "Inventory Watch": "Aged stock, frozen value, and imminent stock-outs by store.",
  "SKU Movers": "Lines that jumped or collapsed against their own trailing trend.",
  "Warehouse & Transfers": "Fill rate, pending transfers, and ageing at the central warehouse.",
  "Brand & Reach": "Organic reach, follower movement, and review sentiment.",
}

function PulseCard({ pulse }: { pulse: PulseCatalogueEntry }) {
  const subscribe = useSubscribePulse()
  const unsubscribe = useUnsubscribePulse()
  const pending = subscribe.isPending || unsubscribe.isPending

  return (
    <div
      className="rounded-xl border p-4 flex items-start gap-3"
      style={{ borderColor: "var(--rule)", background: "var(--surface)" }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[13.5px] font-semibold" style={{ color: "var(--ink)" }}>
            {pulse.name}
          </span>
          <span
            className="num rounded-full px-2 py-[2px]"
            style={{ fontSize: 10.5, background: "var(--hov)", color: "var(--mut2)" }}
          >
            {pulse.cadenceLabel}
          </span>
        </div>
        <p className="mt-1 text-[12.5px]" style={{ color: "var(--mut)" }}>
          {DESCRIPTIONS[pulse.name] ?? `Created from ${pulse.sourceLabel}.`}
        </p>
        <p className="mt-1.5 text-[11.5px]" style={{ color: "var(--mut2)" }}>
          {pulse.sendsTo.length > 0
            ? `Sends to ${pulse.sendsTo.join(", ")}`
            : "No WhatsApp channel · scheduled and kept warm for the digest"}
        </p>
      </div>
      <button
        disabled={pending}
        onClick={() =>
          pulse.subscribed ? unsubscribe.mutate(pulse.id) : subscribe.mutate(pulse.id)
        }
        className="shrink-0 text-[12px] font-medium rounded-lg px-3 py-1.5 disabled:opacity-50"
        style={
          pulse.subscribed
            ? { background: "var(--acc-soft)", color: "var(--acc)" }
            : { background: "var(--acc)", color: "#fff" }
        }
      >
        {pulse.subscribed ? "Subscribed" : "Subscribe"}
      </button>
    </div>
  )
}

export default function YourPulses() {
  const [, navigate] = useLocation()
  const { data, isLoading } = usePulseCatalogue()
  const unsubscribe = useUnsubscribePulse()

  const pulses = data?.pulses ?? []
  const subscribedCount = pulses.filter((p) => p.subscribed).length

  async function unsubscribeFromAll() {
    for (const p of pulses.filter((x) => x.subscribed)) {
      await unsubscribe.mutateAsync(p.id)
    }
    toast("Unsubscribed from all pulses")
  }

  return (
    <div className="flex-1 min-w-0 p-6 max-w-[820px]">
      <div className="flex items-center gap-2 flex-wrap mb-1">
        <button
          onClick={() => navigate("/digest")}
          className="text-[12.5px] font-medium rounded-lg px-2.5 py-1.5 border inline-flex items-center gap-1.5"
          style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
        >
          <ArrowLeft className="w-3.5 h-3.5" /> Back to digest
        </button>
        <span className="num text-[11px] ml-1" style={{ color: "var(--mut2)" }}>
          {subscribedCount} of {pulses.length} pulses
        </span>
        <button
          onClick={unsubscribeFromAll}
          disabled={subscribedCount === 0 || unsubscribe.isPending}
          className="text-[12px] rounded-lg px-2.5 py-1.5 ml-auto disabled:opacity-40"
          style={{ color: "var(--mut)" }}
        >
          Unsubscribe from all
        </button>
      </div>

      <h1 className="mt-4 font-semibold text-[20px]" style={{ color: "var(--ink)" }}>
        Your pulses
      </h1>
      <p className="mt-2 text-[13px] max-w-[560px]" style={{ color: "var(--mut)" }}>
        Subscribe and the pulse starts feeding your digest on its next run. Every pulse holds one
        card, always rebuilt from its most recent run — hourly or daily, you see the latest, never
        a queue of old ones.
      </p>

      <div className="mt-5 space-y-2.5">
        {isLoading ? (
          <p className="text-[13px]" style={{ color: "var(--mut)" }}>
            Loading…
          </p>
        ) : (
          pulses.map((p) => <PulseCard key={p.id} pulse={p} />)
        )}
      </div>
    </div>
  )
}
