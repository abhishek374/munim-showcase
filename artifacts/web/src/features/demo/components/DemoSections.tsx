import { useQuery } from "@tanstack/react-query"
import * as React from "react"
import { SpecBoard, type BoardSpecView } from "@/features/boards"
import { DEMO_BOARD_TABS, DEMO_BRAND, DEMO_PULSE_CARDS } from "../config"
import { demoUrl, getJson } from "./demo-fetch"

/** A section of the long demo page: heading, one line of what it is, then the real thing. */
export function Section({
  id,
  kicker,
  title,
  lede,
  children,
}: {
  id: string
  kicker: string
  title: string
  lede: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section id={id} className="scroll-mt-[76px] pt-8 md:pt-10 border-t first:border-t-0" style={{ borderColor: "var(--rule)" }}>
      <div className="mb-5 max-w-[720px]">
        <div className="text-[11px] font-semibold tracking-[0.06em] uppercase" style={{ color: "var(--acc)" }}>
          {kicker}
        </div>
        <h2 className="mt-1 font-semibold" style={{ fontSize: "clamp(19px, 1.9vw, 23px)", letterSpacing: "-0.01em" }}>
          {title}
        </h2>
        <p className="mt-1.5 text-[13.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
          {lede}
        </p>
      </div>
      {children}
    </section>
  )
}

/** Pulse: the two cards of the 09:00 Morning Brief, exactly as Munim renders them for WhatsApp. */
export function PulseCards() {
  return (
    <div className="grid gap-5 sm:grid-cols-2 max-w-[800px]">
      {DEMO_PULSE_CARDS.map((c) => (
        <PulseCard key={c.file} file={c.file} caption={c.caption} />
      ))}
    </div>
  )
}

function PulseCard({ file, caption }: { file: string; caption: string }) {
  const [missing, setMissing] = React.useState(false)
  return (
    <figure className="flex flex-col gap-2">
      <div className="rounded-[18px] border p-2" style={{ borderColor: "var(--rule2)", background: "var(--panel)" }}>
        {missing ? (
          <div className="p-6 text-sm" style={{ color: "var(--mut)" }}>The sample card is being prepared.</div>
        ) : (
          <img
            src={demoUrl(`/api/demo/pulse/${file}.png`)}
            alt={`${caption}, ${DEMO_BRAND} sample data`}
            className="w-full rounded-[12px]"
            loading="lazy"
            onError={() => setMissing(true)}
          />
        )}
      </div>
      <figcaption className="text-[12px] px-1" style={{ color: "var(--mut)" }}>
        {caption}
      </figcaption>
    </figure>
  )
}

/** Boards: Munim's built-in boards, read-only, one at a time behind a toggle. */
export function DemoBoards() {
  const [slug, setSlug] = React.useState<string>(DEMO_BOARD_TABS[0].slug)
  return (
    <div className="flex flex-col gap-4">
      <div className="inline-flex self-start rounded-[10px] border p-0.5" style={{ borderColor: "var(--rule2)" }} role="tablist" aria-label="Boards">
        {DEMO_BOARD_TABS.map((b) => (
          <button
            key={b.slug}
            type="button"
            role="tab"
            aria-selected={b.slug === slug}
            onClick={() => setSlug(b.slug)}
            className="h-8 px-3.5 rounded-[8px] text-[13px]"
            style={b.slug === slug ? { background: "var(--ink)", color: "var(--bg)", fontWeight: 600 } : { color: "var(--mut)" }}
          >
            {b.label}
          </button>
        ))}
      </div>
      <BoardView slug={slug} />
    </div>
  )
}

function BoardView({ slug }: { slug: string }) {
  const spec = useQuery({
    queryKey: ["demo", "board", slug],
    queryFn: () => getJson<{ spec: BoardSpecView }>(`/api/demo/boards/${slug}`),
  })
  if (spec.isError) return <p className="text-[13px]" style={{ color: "var(--mut)" }}>This board is not part of the demo.</p>
  if (!spec.data) return <div className="h-40" />
  return <SpecBoard spec={spec.data.spec} boardTitle={spec.data.spec.title} section="Sample" />
}
