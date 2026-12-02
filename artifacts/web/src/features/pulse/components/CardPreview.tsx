/**
 * Card preview primitives shared between PulseComposer (legacy, retired in
 * phase 7) and the create-step/created-state screens (PulseCreateStep.tsx).
 * Extracted rather than duplicated so the pulse and WhatsApp panels can never
 * silently drift into rendering a card two different ways.
 */
import * as React from "react"

// WhatsApp preview palette, from the handoff.
export const WA = {
  panel: "#0b141a",
  bubble: "#005c4b",
  text: "#e9edef",
  meta: "#8696a0",
}

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/**
 * Fetches a server-rendered PNG with the session cookie (a plain <img src>
 * wouldn't carry credentials across the dev-time Vite/api-server origin
 * split) and shows it once ready. Shared by every "renders the exact PNG
 * WhatsApp will send" preview so there's exactly one fetch-and-blob
 * implementation, not one per call site.
 */
function RemotePreviewImage({
  src,
  title,
  unavailableReason,
}: {
  src: string | null
  title: string
  /** Skip the fetch and show this as the error state — e.g. "not linked to
   *  a report type yet" before a URL can even be built. */
  unavailableReason?: string
}) {
  type State =
    | { status: "loading" }
    | { status: "ready"; url: string }
    | { status: "error"; message: string }
  const [state, setState] = React.useState<State>(
    unavailableReason ? { status: "error", message: unavailableReason } : { status: "loading" },
  )

  React.useEffect(() => {
    if (unavailableReason || !src) return
    let cancelled = false
    let objectUrl: string | null = null
    setState({ status: "loading" })
    fetch(src, { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) {
          const data = await r.json().catch(() => ({}))
          throw new Error(data.error ?? "failed to render")
        }
        const blob = await r.blob()
        objectUrl = URL.createObjectURL(blob)
        if (!cancelled) setState({ status: "ready", url: objectUrl })
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "failed to render",
          })
        }
      })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [src, unavailableReason])

  if (state.status === "loading") {
    return (
      <div
        className="rounded-[10px] px-3 py-6 max-w-[92%] flex items-center justify-center"
        style={{ background: WA.bubble }}
      >
        <span className="text-[11px]" style={{ color: WA.text, opacity: 0.7 }}>
          Rendering {title}…
        </span>
      </div>
    )
  }

  if (state.status === "error") {
    return (
      <div className="rounded-[10px] px-3 py-2.5 max-w-[92%]" style={{ background: WA.bubble }}>
        <div className="text-[12.5px] font-semibold" style={{ color: WA.text }}>
          {title}
        </div>
        <div className="text-[10.5px] mt-1" style={{ color: WA.text, opacity: 0.75 }}>
          Can't preview yet — {state.message}
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-[10px] overflow-hidden max-w-[92%]" style={{ background: WA.bubble }}>
      <img src={state.url} alt={`${title} card preview`} className="w-full block" />
    </div>
  )
}

/**
 * Renders the SAME PNG that WhatsApp actually receives (GET
 * /api/whatsapp/render-report → renderReportCard, the server-side canvas
 * renderer) instead of a hand-typed sample string. This is what keeps the
 * tile list, this preview, and the real send in sync — there is exactly one
 * place the numbers and layout come from.
 */
/**
 * The exact PNG WhatsApp will send for one SAVED card — same endpoint the
 * dispatch renders from (/wa-preview), so this preview and the delivery can
 * never drift (the hand-rolled AnswerCardPreview did exactly that, 30-Aug:
 * wrong colors, different summary). Drafts fall back to the mock — no saved
 * card, no endpoint to ask.
 */
export function WaCardImage({
  pulseId,
  cardId,
  title,
  version,
}: {
  pulseId: string
  cardId: string
  title: string
  /** Cache-buster: bump when the card's spec changes (e.g. a section toggle)
   *  so the preview refetches instead of showing the browser-cached PNG. */
  version?: string | number
}) {
  return (
    <RemotePreviewImage
      src={`${BASE}/api/pulses/${pulseId}/wa-preview?card=${encodeURIComponent(cardId)}${version !== undefined ? `&v=${encodeURIComponent(String(version))}` : ""}`}
      title={title}
    />
  )
}

export function CardPreviewImage({ reportType, title }: { reportType: string | null; title: string }) {
  return (
    <RemotePreviewImage
      title={title}
      src={reportType ? `${BASE}/api/whatsapp/render-report?type=${encodeURIComponent(reportType)}` : null}
      unavailableReason={reportType ? undefined : "not linked to a report type yet"}
    />
  )
}

/**
 * Renders what WhatsApp will actually send for one pulse card, respecting
 * the pulse's current wa_layout — the exact same endpoint dispatch renders
 * from (routes/pulses.ts's GET /:id/wa-preview), so this can never drift
 * from the real send (§4D, phase 4).
 */
export function WaPulsePreviewImage({
  pulseId,
  cardId,
  title,
}: {
  pulseId: string
  cardId: string
  title: string
}) {
  return (
    <RemotePreviewImage
      title={title}
      src={`${BASE}/api/pulses/${encodeURIComponent(pulseId)}/wa-preview?card=${encodeURIComponent(cardId)}`}
    />
  )
}

/** What an Ask-generated "answer" card actually holds, for the bare kind-badge spots. */
export function answerCardSummary(spec: unknown): string {
  const s = spec as
    | {
        answer?: { multiEntity?: boolean; entityCount?: number; entityDimension?: string | null }
        entityRow?: Record<string, unknown> | null
      }
    | null
    | undefined
  if (!s) return "chat answer"
  if (s.entityRow) return "chat answer · 1 entity"
  if (s.answer?.multiEntity) return `chat answer · ${s.answer.entityCount ?? "?"} ${s.answer.entityDimension ?? "entities"}`
  return "chat answer"
}

/**
 * Chat-parity preview for an "answer" kind card — renders the SAME thing the
 * Ask pane showed (narrative + the real table), per the product rule: what
 * you saw in chat is what the pulse holds. WhatsApp-specific formatting is a
 * later, deliberate step — the send path renders its own table image from
 * the same saved data.
 */
export function AnswerCardPreview({ title, cardSpec }: { title: string; cardSpec: unknown }) {
  const s = cardSpec as
    | {
        answer?: { answer?: string; tableData?: Record<string, unknown>[] }
        entityRow?: Record<string, unknown> | null
      }
    | null
    | undefined
  const narrative = s?.answer?.answer
  const rows = s?.entityRow ? [s.entityRow] : (s?.answer?.tableData ?? [])
  const columns = rows.length && rows[0] ? Object.keys(rows[0]) : []
  return (
    <div
      className="rounded-[10px] px-3.5 py-3 max-w-[92%]"
      style={{ background: "var(--surface)", border: "1px solid var(--rule)" }}
    >
      {narrative ? (
        <p className="text-[12px] leading-relaxed" style={{ color: "var(--ink)" }}>
          {narrative}
        </p>
      ) : (
        <div className="text-[12.5px] font-semibold" style={{ color: "var(--ink)" }}>
          {title}
        </div>
      )}
      {rows.length > 0 && columns.length > 0 ? (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                {columns.map((k) => (
                  <th
                    key={k}
                    className="text-left text-[10.5px] font-medium px-2 py-1 border-b whitespace-nowrap"
                    style={{ color: "var(--mut2)", borderColor: "var(--rule)" }}
                  >
                    {k}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 12).map((r, i) => (
                <tr key={i}>
                  {columns.map((k) => (
                    <td
                      key={k}
                      className="text-[11.5px] px-2 py-1 border-b whitespace-nowrap"
                      style={{ color: "var(--ink)", borderColor: "var(--rule)" }}
                    >
                      {String(r[k] ?? "—")}
                    </td>
                  ))}
                </tr>
              ))}
              {rows.length > 12 && (
                <tr>
                  <td
                    colSpan={columns.length}
                    className="text-[10.5px] px-2 py-1"
                    style={{ color: "var(--mut2)" }}
                  >
                    +{rows.length - 12} more rows
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-[10.5px] mt-1" style={{ color: "var(--mut2)" }}>
          No data captured for this card.
        </div>
      )}
    </div>
  )
}

export interface WaVariantSpecLike {
  title: string
  hero: { label: string; value: string; deltaText?: string; deltaUp?: boolean }
  secondary: { label: string; value: string }[]
  /** The COMPLETE row list (30-Aug: a phone fit reformats, never drops data
   *  points) — appended server-side from the computed draft. */
  rows?: { label: string; value: string; delta?: string }[]
}

/**
 * A lightweight WA-styled mock of a WaVariantSpec — hero figure + up to 3
 * secondary tiles — for the compare pane (§4D). Deliberately NOT the server
 * PNG: the compare pane needs digest and WA side by side simultaneously, and
 * the real /wa-preview endpoint only ever renders whichever layout is
 * currently selected. The real PNG (WaPulsePreviewImage) is what actually
 * ships; this is just close enough to compare against the digest view.
 */
export function WaVariantMock({ spec }: { spec: WaVariantSpecLike }) {
  return (
    <div className="rounded-[10px] overflow-hidden max-w-[92%]" style={{ background: WA.bubble }}>
      <div className="px-3 py-2" style={{ background: "#0f8a6d" }}>
        <span className="text-[11px] font-semibold" style={{ color: "#fff" }}>{spec.title}</span>
      </div>
      <div className="p-2.5">
        <div className="rounded-[8px] p-2.5" style={{ background: "#fffdf9" }}>
          <div className="text-[8px] tracking-wide" style={{ color: "#6d6862" }}>{spec.hero.label.toUpperCase()}</div>
          <div className="flex items-baseline gap-1.5 mt-0.5">
            <span className="text-[18px] font-semibold" style={{ color: "#22201d" }}>{spec.hero.value}</span>
            {spec.hero.deltaText && (
              <span
                className="text-[9px] rounded-full px-1.5 py-0.5"
                style={{
                  color: spec.hero.deltaUp === false ? "#b3271b" : "#1f6b4f",
                  background: spec.hero.deltaUp === false ? "rgba(179,39,27,.09)" : "rgba(31,107,79,.09)",
                }}
              >
                {spec.hero.deltaText}
              </span>
            )}
          </div>
          {spec.secondary.length > 0 && (
            <div
              className="grid gap-1.5 mt-2 pt-2"
              style={{ gridTemplateColumns: `repeat(${spec.secondary.length}, 1fr)`, borderTop: "1px solid #e7e1d6" }}
            >
              {spec.secondary.map((s, i) => (
                <div key={i}>
                  <div className="text-[7px]" style={{ color: "#a29c93" }}>{s.label}</div>
                  <div className="text-[10.5px] font-mono">{s.value}</div>
                </div>
              ))}
            </div>
          )}
          {/* The complete list — the callouts above summarize it, they never
              replace it. Matches the server PNG's ALL-n-ROWS block. */}
          {(spec.rows?.length ?? 0) > 0 && (
            <div className="mt-2 pt-1.5" style={{ borderTop: "1px solid #e7e1d6" }}>
              <div className="text-[7px] tracking-wide" style={{ color: "#a29c93" }}>
                ALL {spec.rows!.length} ROWS
              </div>
              {spec.rows!.map((r, i) => (
                <div key={i} className="flex items-baseline justify-between gap-2 py-[2px]">
                  <span className="text-[9px] truncate" style={{ color: "#22201d" }}>{r.label}</span>
                  <span className="shrink-0 text-[9.5px] font-mono" style={{ color: "#22201d" }}>
                    {r.value}
                    {r.delta && <span className="ml-1 text-[8px]" style={{ color: "#a29c93" }}>{r.delta}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
