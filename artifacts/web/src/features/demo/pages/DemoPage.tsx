import { AlertCircle, ArrowRight, MessageCircle } from "lucide-react"
import * as React from "react"
import { useParams } from "wouter"
import { MunimGlyph } from "@/components/MunimGlyph"
import { DemoAgent } from "../components/DemoAgent"
import { DemoBoards, PulseCards, Section } from "../components/DemoSections"
import { DEMO_BRAND, DEMO_DATA_TO, DEMO_SECTIONS, DOOR_URL, SECTION_ALIAS } from "../config"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/**
 * /demo — the public sample workspace (d2c handoff §14), one long page: Pulse, Agent, Boards.
 * No sign-in, read-only, frozen fixtures from /api/demo. Every primary action is the check-up form (same tab).
 * /demo/<section> scrolls to that section.
 */
export default function DemoPage() {
  const params = useParams<{ tab?: string }>()
  const target = params.tab ? (SECTION_ALIAS[params.tab] ?? params.tab) : null

  React.useEffect(() => {
    if (!target || target === "pulse") return
    const t = window.setTimeout(() => document.getElementById(target)?.scrollIntoView({ block: "start" }), 250)
    return () => window.clearTimeout(t)
  }, [target])

  return (
    <div className="min-h-screen flex flex-col" style={{ background: "var(--bg)", color: "var(--ink)" }}>
      <header className="sticky top-0 z-10 border-b backdrop-blur" style={{ borderColor: "var(--rule)", background: "var(--topbar, var(--bg))" }}>
        <div className="max-w-[1280px] mx-auto px-4 md:px-8 h-[60px] flex items-center gap-3">
          <span className="flex items-center gap-2 font-semibold" style={{ color: "var(--ink)" }}>
            <span style={{ color: "var(--acc)" }}><MunimGlyph size={20} /></span>
            <span className="hidden sm:inline">Munim Intelligence</span>
          </span>
          <span className="rounded-[8px] border px-2.5 h-9 inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap" style={{ borderColor: "var(--rule)" }}>
            <span className="font-semibold">{DEMO_BRAND}</span>
            <span className="hidden min-[400px]:inline" style={{ color: "var(--mut)" }}>· sample</span>
          </span>
          <nav className="hidden md:flex items-center gap-1 ml-2" aria-label="Demo sections">
            {DEMO_SECTIONS.map((s) => (
              <a key={s.id} href={`#${s.id}`} className="h-9 px-3 inline-flex items-center rounded-[8px] text-[13px] hover:bg-[var(--hov)]" style={{ color: "var(--mut)" }}>
                {s.label}
              </a>
            ))}
          </nav>
          <div className="flex-1" />
          <span className="hidden lg:inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold" style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 12%, transparent)" }}>
            <AlertCircle className="w-3.5 h-3.5" />
            Sample data
          </span>
          {/* The full app as a read-only guest (API features/demo/guest.ts); a plain link, so the
              server's /demo/enter redirect runs. */}
          <a
            href={`${BASE}/demo/enter`}
            className="inline-flex items-center gap-1.5 rounded-[8px] border px-3 min-h-[40px] text-[13.5px] font-medium whitespace-nowrap"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            <span className="hidden sm:inline">Explore the full demo app</span>
            <span className="sm:hidden">Full app</span>
            <ArrowRight className="w-4 h-4" />
          </a>
          <a
            href={DOOR_URL}
            className="inline-flex items-center gap-2 rounded-[8px] px-3 md:px-4 min-h-[40px] text-[13.5px] font-medium"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            <MessageCircle className="w-4 h-4" />
            <span className="hidden sm:inline">Get your free store check-up</span>
            <span className="sm:hidden whitespace-nowrap">Free check-up</span>
          </a>
        </div>
      </header>

      <main className="flex-1 max-w-[1280px] w-full mx-auto px-4 md:px-8 pt-6 pb-12">
        <div className="pb-2">
          <h1 className="font-semibold" style={{ fontSize: "clamp(22px, 2.2vw, 30px)", letterSpacing: "-0.02em" }}>{DEMO_BRAND}</h1>
          <p className="mt-1 text-[13px]" style={{ color: "var(--mut)" }}>
            A sample store, not a customer. Data up to {DEMO_DATA_TO}. Everything here is what a customer gets on their own data.
          </p>
          {/* Founder, 28-Sep: the sample shows three sources; a brand needs only its storefront to start. */}
          <p className="text-[13px]" style={{ color: "var(--mut)" }}>
            This sample has Shopify, Meta Ads and its store tills connected. To start, you only need your Shopify store.
          </p>
          <a href={`${BASE}/demo/enter`} className="mt-2 inline-flex items-center gap-1.5 text-[13.5px] font-medium" style={{ color: "var(--acc)" }}>
            Explore the full demo app — boards, actions, pulses and live Ask, read-only <ArrowRight className="w-4 h-4" />
          </a>
        </div>

        <Section
          id="pulse"
          kicker="Pulse"
          title="Every morning at 09:00, on WhatsApp"
          lede="Munim’s WhatsApp number sends each verified person the day before: sales against a usual weekday, the forecast, and the store that slipped. On your own data this arrives every morning; the demo sends nothing."
        >
          <PulseCards />
        </Section>

        <Section
          id="agent"
          kicker="Agent"
          title="Ask Munim"
          lede="Ask in plain words and get the figures, a table or chart, and what to look at next. Each figure names the rows it came from. Here the answers were saved from the sample store and are replayed, thinking included."
        >
          <DemoAgent />
        </Section>

        <Section
          id="boards"
          kicker="Boards"
          title="The boards your team opens every day"
          lede="Munim’s built-in boards on the sample store. Switch between sales and products; everything is read-only here."
        >
          <DemoBoards />
        </Section>

        <p className="text-[12.5px] flex items-center gap-2 mt-10" style={{ color: "var(--mut)" }}>
          <AlertCircle className="w-4 h-4" style={{ color: "var(--warn)" }} />
          {DEMO_BRAND} is a sample store. No figure here comes from a real customer.
        </p>
      </main>
    </div>
  )
}
