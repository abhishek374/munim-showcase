import { controlPlaneLink, useControlPlaneUrl } from "@/lib/brand"
import { Link } from "wouter"
import { useQuery } from "@tanstack/react-query"
import { useCapabilities, visibleConfigItems } from "@/features/boards/capabilities"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

async function count(path: string, pick: (j: unknown) => number): Promise<number | null> {
  try {
    const r = await fetch(`${BASE}${path}`, { credentials: "include" })
    if (!r.ok) return null
    return pick(await r.json())
  } catch {
    return null
  }
}

const asArrayLength = (j: unknown) => (Array.isArray(j) ? j.length : 0)

/**
 * Config landing — the workspace layer boards read from.
 *
 * Five cards, not four: Delivery Log became its own screen in v2, and
 * Subscriptions was removed (pulses own "who receives what"). Counts come from
 * the real endpoints rather than being hardcoded, so a card reading "0" is a
 * true statement about the workspace.
 */
export default function Config() {
  // A brand with no targets data does not see the Targets card (capability gating).
  const capabilities = useCapabilities()
  const pulses = useQuery({
    queryKey: ["config-count", "pulses"],
    queryFn: () => count("/api/pulse-config", asArrayLength),
  })
  const log = useQuery({
    queryKey: ["config-count", "delivery-log"],
    queryFn: () => count("/api/whatsapp/subscriptions/delivery-log", asArrayLength),
  })
  const metrics = useQuery({
    queryKey: ["config-count", "metrics"],
    // The curated dictionary, not every metric in the semantic layer — the
    // screen lists nine, so the card must say nine.
    queryFn: () =>
      count("/api/semantic-layer/dictionary", (j) =>
        Array.isArray((j as { metrics?: unknown[] })?.metrics)
          ? (j as { metrics: unknown[] }).metrics.length
          : 0,
      ),
  })
  const targets = useQuery({
    queryKey: ["config-count", "targets"],
    // /api/targets returns one row per store × period, so a raw length counts
    // periods too. The card is about stores.
    queryFn: () =>
      count("/api/targets", (j) => {
        if (!Array.isArray(j)) return 0
        const ids = new Set(
          j.map((t) => (t as { storeId?: string; store_id?: string }).storeId ?? (t as { store_id?: string }).store_id),
        )
        ids.delete(undefined)
        return ids.size || j.length
      }),
  })
  const channels = useQuery({
    queryKey: ["config-count", "channels"],
    queryFn: () => count("/api/channels", asArrayLength),
  })

  const CARDS = visibleConfigItems([
    {
      href: "/pulse",
      title: "Pulses",
      count: pulses.data,
      unit: "active",
      description: "Scheduled WhatsApp reports. One pulse carries one or more cards, delivered together.",
    },
    {
      href: "/config/delivery-log",
      title: "Delivery Log",
      count: log.data,
      unit: "dispatches",
      description: "Every dispatch across every pulse, with delivery status and failures.",
    },
    {
      href: "/metrics",
      title: "Metric Dictionary",
      count: metrics.data,
      unit: "metrics",
      description: "The semantic layer boards read from. Changing a formula updates all boards.",
    },
    {
      href: "/targets",
      title: "Targets",
      count: targets.data,
      unit: "stores",
      description: "Plan numbers by metric and grain. Drives MTD pace everywhere it appears.",
    },
    {
      href: "/channels",
      title: "Channels",
      count: channels.data,
      unit: "senders",
      description: "WhatsApp senders, promoted groups, and delivery settings.",
    },
  ], capabilities)

  return (
    <div className="px-6 md:px-8 py-7 pb-16 max-w-[1280px] mx-auto w-full animate-rise">
      <span className="kicker">Config</span>
      <h1
        className="mt-4 font-semibold"
        style={{ fontSize: "clamp(26px, 3vw, 38px)", lineHeight: 1.1, letterSpacing: "-0.02em" }}
      >
        Workspace
      </h1>
      <p className="mt-2.5 text-sm max-w-[560px]" style={{ color: "var(--mut)" }}>
        The layer your boards and pulses read from — definitions, plan numbers and delivery.
      </p>

      <div
        className="mt-7 grid gap-3.5"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(280px, 100%), 1fr))" }}
      >
        {CARDS.map((c) => (
          <Link key={c.href} href={c.href}>
            <div
              className="h-full rounded-[14px] border p-5 cursor-pointer transition-all"
              style={{
                background: "var(--surface)",
                borderColor: "var(--rule)",
                boxShadow: "var(--shadow-sm)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "var(--acc)"
                e.currentTarget.style.boxShadow = "var(--shadow)"
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "var(--rule)"
                e.currentTarget.style.boxShadow = "var(--shadow-sm)"
              }}
            >
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-semibold">{c.title}</span>
                <span className="num text-[12px]" style={{ color: "var(--acc)" }}>
                  {c.count == null ? "—" : `${c.count} ${c.unit}`}
                </span>
              </div>
              <p className="mt-2 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
                {c.description}
              </p>
            </div>
          </Link>
        ))}
        <StoreSettingsCards />
      </div>
    </div>
  )
}

/**
 * Business profile and Sources live in the store settings app (the d2c control
 * plane), so these cards open it in a new tab rather than a Munim screen. Same
 * links as the sidebar's Config items; a brand user only — legacy and the
 * demo get no control plane URL, so the cards are not shown.
 */
const STORE_SETTINGS_CARDS = [
  {
    page: "profile" as const,
    title: "Business profile",
    description: "Your brand name, logo and business details.",
  },
  {
    page: "sources" as const,
    title: "Sources",
    description: "The accounts your store data comes from, and their sync status.",
  },
]

function StoreSettingsCards() {
  const origin = useControlPlaneUrl()
  if (!origin) return null
  return (
    <>
      {STORE_SETTINGS_CARDS.map((c) => (
        <a
          key={c.page}
          href={controlPlaneLink(origin, c.page)}
          target="_blank"
          rel="noopener noreferrer"
          data-testid={`store-settings-card-${c.page}`}
          className="h-full rounded-[14px] border p-5 cursor-pointer transition-all block"
          style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
          onMouseEnter={(e) => {
            e.currentTarget.style.borderColor = "var(--acc)"
            e.currentTarget.style.boxShadow = "var(--shadow)"
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.borderColor = "var(--rule)"
            e.currentTarget.style.boxShadow = "var(--shadow-sm)"
          }}
        >
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-semibold">{c.title} ↗</span>
            <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
              opens store settings
            </span>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
            {c.description}
          </p>
        </a>
      ))}
    </>
  )
}
