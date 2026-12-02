/**
 * Digest card renderers — the React half of "two renditions, one model".
 *
 * WhatsApp sends a PNG drawn by the server's renderPulseCard. The digest draws
 * the SAME card here, in React, with the room a 600px canvas does not have.
 * The one rule that keeps them honest: both render the model returned by
 * GET /api/pulses/:id/cards/:cardId/model, and NEITHER derives numbers of its
 * own. A digest that disagrees with the image it accompanies is worse than
 * either being wrong alone, because a reader cannot tell which to believe.
 *
 * Keyed by the same card_spec.renderer string the server uses, so a card is a
 * pointer into two registries rather than two definitions of one card.
 *
 * A renderer with no React entry here returns null and the caller falls back
 * to the PNG — never to a different card.
 */
import { shapeForPulseCard } from "../lib/card-shape"
import { useQuery } from "@tanstack/react-query"
import { createContext, useContext } from "react"
import type { ReactElement } from "react"

/** Same derivation CardPreview uses — Vite's base path, no trailing slash. */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
import { DataTable, Th, Td, Tr, MetricCell, inr, pct } from "@/features/boards/components/BoardChrome"
import { SalesSnapshotTile } from "@/features/analytics/components/SalesSnapshotTile"
import { AnswerVisual } from "@/features/ask/components/AnswerVisual"

/** An answer card's table shows its top 15 rows, the rest behind "Show all"
 *  (founder, 24-Nov-2026: shorter cards, with an option to expand). */
const CARD_TABLE_ROWS = 15

/** "2026-11-23" → "23 Nov 2026" — the one date a refreshed answer card shows,
 *  since its columns read "Yesterday" / "Last 7 days" (founder, 24-Nov-2026). */
export function dayMonthYear(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) return iso
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`
}
import type { AskAnswer } from "@/features/ask/api"
import type { SnapshotModel } from "@/features/boards/lib/windows"
import { REGISTRY_CARDS } from "./RegistryCards"
import { WA } from "../components/CardPreview"
import {
  actionsAcrossBoardsText,
  webLiveWatchText,
  websiteCloseText,
  type ActionsAcrossBoardsModel,
  type WebLiveWatchModel,
  type WebsiteCloseModel,
} from "@workspace/pulse-web-flow-text"

/**
 * A failed model fetch, carrying what the server said. `status` is null when
 * the request never reached the server (network error, aborted).
 */
export class CardModelFetchError extends Error {
  readonly status: number | null
  constructor(message: string, status: number | null) {
    super(message)
    this.name = "CardModelFetchError"
    this.status = status
  }
}

async function fetchModel<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { credentials: "include", ...init })
  } catch (err) {
    throw new CardModelFetchError(err instanceof Error ? err.message : "network error", null)
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new CardModelFetchError(body?.error ?? `HTTP ${res.status}`, res.status)
  }
  return res.json() as Promise<T>
}

/**
 * The one line under "Couldn't load this card's numbers": the server's own
 * reason when it gave one. The raw materialization messages are translated —
 * "Object not found: /test/materializations/<hex>/…" tells a reader nothing
 * about what happened or what to do next.
 */
export function describeCardModelFailure(err: unknown): string {
  if (!(err instanceof CardModelFetchError)) {
    return err instanceof Error && err.message ? err.message : "the server couldn't be reached"
  }
  if (err.status === null) return "the server couldn't be reached"
  const m = err.message
  if (/Object not found/i.test(m) || /payload hash mismatch/i.test(m)) {
    return "snapshot not published for the current data version"
  }
  if (/Timed out waiting/i.test(m)) return "the data snapshot is still being computed"
  if (/cooling down/i.test(m)) return "the snapshot build is paused after repeated failures"
  if (/Materialization failed before publishing/i.test(m)) return "the snapshot build failed"
  if (err.status === 401 || err.status === 403) return "you're signed out — sign in again"
  return m || `the server answered ${err.status}`
}

/**
 * Did a 2xx model bring any rows? "No data captured" is reserved for THIS
 * case — a model whose every list is empty, or no model at all. A model with
 * no lists is scalar and always renders. A non-2xx never reaches here.
 */
export function modelHasRows(model: unknown): boolean {
  if (model == null) return false
  if (Array.isArray(model)) return model.length > 0
  if (typeof model !== "object") return true
  const lists = Object.values(model as Record<string, unknown>).filter(Array.isArray)
  if (lists.length === 0) return true
  return lists.some((l) => l.length > 0)
}

/**
 * Non-2xx or network failure on the model endpoint. Kept distinct from an
 * empty dataset on purpose: the 3-Sep screenshot showed three cards reading
 * "No data captured" when the server had actually answered 502 (snapshot
 * missing for the current data version) — a reader concluded the data was
 * empty when the build was broken.
 */
export function CardModelErrorState({
  reason,
  onRetry,
  retrying = false,
}: {
  reason: string
  onRetry: () => void
  retrying?: boolean
}): ReactElement {
  return (
    <div
      role="alert"
      className="rounded-[10px] px-3.5 py-3"
      style={{ background: "var(--surface)", border: "1px solid var(--rule)" }}
    >
      <div className="text-[12.5px] font-semibold" style={{ color: "var(--ink)" }}>
        Couldn't load this card's numbers
      </div>
      <div className="text-[11.5px] mt-1 leading-relaxed" style={{ color: "var(--mut)" }}>
        {reason}
      </div>
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="mt-2 inline-flex items-center gap-1 text-[11.5px] font-medium rounded-md px-2.5 py-1 border cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
        style={{ borderColor: "var(--rule2)", color: "var(--ink)", background: "var(--bg)" }}
      >
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  )
}

/** A genuine empty dataset — the server answered 2xx and there were no rows. */
export function CardEmptyState(): ReactElement {
  return (
    <div className="text-[12px] py-4 text-center" style={{ color: "var(--mut2)" }}>
      No data captured for this card.
    </div>
  )
}

/** The endpoint's envelope. `model` is renderer-specific. */
export interface CardModelResponse {
  pulse: string
  cardId: string
  title: string
  renderer: string
  sourceTileKey: string | null
  sources: { endpoint: string; canonicalKey: string }[]
  model: unknown
}

export function useCardModel(pulseId: string, cardId: string, enabled = true) {
  return useQuery<CardModelResponse, CardModelFetchError>({
    enabled,
    // No silent retry: the card shows the failure with its own Retry button,
    // so a 502 is visible after one round trip rather than three backoffs.
    retry: false,
    queryKey: ["pulse-card-model", pulseId, cardId],
    queryFn: () =>
      fetchModel<CardModelResponse>(
        `${BASE}/api/pulses/${encodeURIComponent(pulseId)}/cards/${encodeURIComponent(cardId)}/model`,
      ),
  })
}

/** Model for a card that isn't SAVED yet — the draft composer's registry
 *  chips, before Create pulse exists. Same builder server-side; read-only. */
export function useDraftTileModel(renderer: string | null, source: unknown, enabled = true) {
  return useQuery<{ renderer: string; model: unknown }, CardModelFetchError>({
    enabled: enabled && Boolean(renderer && Array.isArray(source) && source.length),
    retry: false,
    queryKey: ["pulse-preview-model", renderer, JSON.stringify(source ?? null)],
    queryFn: () =>
      fetchModel<{ renderer: string; model: unknown }>(`${BASE}/api/pulses/meta/preview-model`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ renderer, source }),
      }),
  })
}

/**
 * Preview of a DRAFT registry card — renderer + sources, no saved row.
 * Renders the same React rendition a saved card gets. A failed build shows
 * the same honest error + Retry a saved card shows; an empty 2xx shows "No
 * data captured"; the fallback is only for a renderer this build can't draw.
 */
export function DraftTilePreview({ cardSpec, fallback }: { cardSpec: unknown; fallback: ReactElement }): ReactElement {
  const spec = cardSpec as { renderer?: string; source?: unknown; presentation?: CardProps["presentation"] } | null
  const renderer = typeof spec?.renderer === "string" ? spec.renderer : null
  const q = useDraftTileModel(renderer, spec?.source, Boolean(renderer && hasReactRendition(renderer)))
  if (!renderer || !hasReactRendition(renderer)) return fallback
  if (q.isLoading) {
    return <div className="rounded-[10px] animate-pulse" style={{ height: 180, background: "var(--hov)" }} aria-label="Loading card" />
  }
  if (q.isError) {
    return (
      <CardModelErrorState
        reason={describeCardModelFailure(q.error)}
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
      />
    )
  }
  if (!q.data) return fallback
  if (!modelHasRows(q.data.model)) return <CardEmptyState />
  return <CardRender renderer={q.data.renderer} model={q.data.model} presentation={spec?.presentation ?? null} />
}

// ── brief:overall ────────────────────────────────────────────────────────────

interface BriefChannel {
  label: string
  sales: number
  vsForecast: number | null
  last7Avg: number | null
  vsSameWeekdays: number | null
  mtd: number
  target: number
  targetAchievedPct: number | null
}

interface MorningBriefOverallModel {
  latest: string
  prevDay: string
  monthElapsedPct: number
  channels: BriefChannel[]
  rows: { name: string; vsTargetPct: number | null }[]
}

/**
 * Morning Brief · Overall.
 *
 * The PNG shows the same channels against forecast and target; this draws them
 * as a table because the digest can afford columns the canvas cannot. Same
 * model, so the numbers cannot differ — only the room they are given.
 */
function BriefOverallCard({ model }: { model: MorningBriefOverallModel }) {
  // Defensive: these types mirror the server's and can fall out of step.
  const rows = model?.rows ?? []
  const channels = model?.channels ?? []
  const behind = rows.filter((r) => (r.vsTargetPct ?? 0) < 0)

  return (
    <div>
      <DataTable>
        <thead>
          <tr>
            <Th align="left" size="lg">Channel</Th>
            <Th align="right" size="lg">Sales</Th>
            <Th align="right" size="lg">7-day avg</Th>
            <Th align="right" size="lg">Month to date</Th>
            <Th align="right" size="lg">Target</Th>
          </tr>
        </thead>
        <tbody>
          {channels.map((c) => (
            <Tr key={c.label}>
              <Td size="lg" emphasis>{c.label}</Td>
              <Td align="right" size="lg">
                <MetricCell
                  size="lg"
                  main={inr(c.sales)}
                  sub={c.vsForecast == null ? null : `${pct(c.vsForecast)} vs forecast`}
                />
              </Td>
              <Td align="right" size="lg">
                <MetricCell
                  size="lg"
                  main={c.last7Avg == null ? "—" : inr(c.last7Avg)}
                  sub={c.vsSameWeekdays == null ? null : `${pct(c.vsSameWeekdays)} vs same weekdays`}
                />
              </Td>
              <Td align="right" mono size="lg">{inr(c.mtd)}</Td>
              <Td align="right" size="lg">
                <MetricCell
                  size="lg"
                  main={inr(c.target)}
                  sub={
                    c.targetAchievedPct == null
                      ? null
                      : `${c.targetAchievedPct.toFixed(0)}% achieved · ${(model?.monthElapsedPct ?? 0).toFixed(0)}% of month gone`
                  }
                />
              </Td>
            </Tr>
          ))}
        </tbody>
      </DataTable>

      {rows.length > 0 && (
        <div className="text-[11.5px] mt-2 leading-relaxed" style={{ color: "var(--mut)" }}>
          {behind.length === 0
            ? `All ${rows.length} stores are ahead of target pace.`
            : `${behind.length} of ${rows.length} stores are behind target pace` +
              (behind[0] ? `, worst ${behind[0].name}.` : ".")}
        </div>
      )}
    </div>
  )
}

// ── web-flow:live-watch / web-flow:close ────────────────────────────────────

/**
 * Web Live Watch and Website Performance Close are WhatsApp-TEXT-first (see
 * each card's own module doc in api-server's cards/web-flow-*.ts) — the
 * message string IS the deliverable, not a data table. The digest still owes
 * the "digest = chat rendition" rule (29-Aug): show what the send actually
 * contains, verbatim, not force it into a shape it was never designed for
 * (that forcing — through AnswerCardPreview, built for ask-origin cards — is
 * what produced the "No data captured" bug this component fixes).
 *
 * `text` is built by `webLiveWatchText`/`websiteCloseText` from
 * @workspace/pulse-web-flow-text — the SAME function api-server calls to
 * build the actual WhatsApp send, so this can never quietly drift from what
 * ships. The bubble styling mirrors CardPreview.tsx's `WA` palette, the
 * established "this is WhatsApp message text" treatment already used for
 * the render-report preview's loading/error bubbles.
 *
 * `webLiveWatchText`/`websiteCloseText` assume a well-formed model — same as
 * every server-side caller — so the REGISTRY entries below check the shape
 * first and degrade to CardEmptyState rather than call through and throw. A
 * server-side field rename must degrade the card, never crash the digest
 * (RegistryCards.tsx's own "survives a model with nothing in it" rule).
 */
function WaTextCard({ text }: { text: string }) {
  return (
    <div className="rounded-[10px] px-3.5 py-3 max-w-[92%]" style={{ background: WA.bubble }}>
      <p className="whitespace-pre-line text-[12.5px] leading-relaxed" style={{ color: WA.text }}>
        {text}
      </p>
    </div>
  )
}

function isWebLiveWatchModel(m: unknown): m is WebLiveWatchModel {
  const v = m as Partial<WebLiveWatchModel> | null | undefined
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.hour === "number" &&
    v.sessions != null &&
    v.netSales != null &&
    v.orders != null &&
    v.conversion != null &&
    Array.isArray(v.funnelStages)
  )
}

function isWebsiteCloseModel(m: unknown): m is WebsiteCloseModel {
  const v = m as Partial<WebsiteCloseModel> | null | undefined
  return !!v && typeof v === "object" && v.yesterday != null && v.last7 != null && Array.isArray(v.actions)
}

/** Every row is read by the text builder, so every row is checked: one without
 *  a band or a board would print "undefined" into the message. */
function isActionsAcrossBoardsModel(m: unknown): m is ActionsAcrossBoardsModel {
  const v = m as Partial<ActionsAcrossBoardsModel> | null | undefined
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.latest === "string" &&
    Array.isArray(v.boards) &&
    v.boards.every((b) => !!b && typeof b.slug === "string" && typeof b.title === "string") &&
    Array.isArray(v.rows) &&
    v.rows.every(
      (r) =>
        !!r &&
        typeof r.title === "string" &&
        typeof r.boardTitle === "string" &&
        typeof r.severity === "string" &&
        typeof r.delivery === "string" &&
        typeof r.impactInr === "number",
    )
  )
}

// ── answer:chat ──────────────────────────────────────────────────────────────

/** The digest scheduler's model for an answer card — mirrors the server's
 *  AnswerChatModel (answer-card-meta.ts). */
export interface AnswerChatModel {
  question?: string | null
  answer?: unknown
  asOf?: string | null
  /** Fresh renders: the regenerated 1–2 line note that sits UNDER the table.
   *  When set, the answer's own top prose is suppressed — it described
   *  creation-day numbers and must not caption a refreshed table. */
  note?: string | null
}

/** The same model built client-side from a card's spec — the create-step
 *  preview panes render drafts and just-saved cards from the spec they
 *  already hold, without waiting for a digest row to exist. */
export function answerChatModelOf(cardSpec: unknown): AnswerChatModel | null {
  const s = cardSpec as { question?: unknown; answer?: unknown } | null | undefined
  if (!s || typeof s !== "object" || !s.answer || typeof s.answer !== "object") return null
  return { question: typeof s.question === "string" ? s.question : null, answer: s.answer, asOf: null }
}

/**
 * An answer card in the digest IS the chat rendition (standing rule, 29-Aug):
 * the same AnswerVisual the Ask conversation mounts, fed the saved answer.
 * The only addition is the honest bottom line — the model is a snapshot, and
 * a reader must never mistake creation-day numbers for today's.
 */
/**
 * Which pulse card a rendition is drawing, for renderers that write a
 * preference back (the chart↔table toggle). Provided by the digest board;
 * absent in the chat and previews, where the toggle stays view-only.
 */
export const CardIdentityContext = createContext<{ pulseId: string; cardId: string | null } | null>(null)

export function AnswerChatCard({ model }: { model: AnswerChatModel }) {
  const identity = useContext(CardIdentityContext)
  // Persist the toggle: the last selected view IS the card's saved form —
  // the next refresh opens it that way and WhatsApp sends that rendering.
  // Fire-and-forget: a non-owner's 403 just leaves it a local preference.
  const persistViz = (viz: "chart" | "table") => {
    if (!identity?.cardId) return
    void fetch(`${BASE}/api/pulses/${identity.pulseId}/cards/${identity.cardId}/viz`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viz }),
    }).catch(() => {})
  }
  if (!model?.answer || typeof model.answer !== "object") {
    return (
      <div className="text-[12.5px] py-4 text-center" style={{ color: "var(--mut2)" }}>
        This card's answer is missing.
      </div>
    )
  }
  // Fresh render (note present): the table leads and the regenerated 1–2 line
  // note sits UNDER it (Abhishek, 30-Aug) — the saved top prose is suppressed
  // because it described creation-day numbers. Frozen snapshot (no note):
  // chat rendition verbatim, honest as-of line.
  // The pulse card shape standard (features/pulse/lib/card-shape.ts): one
  // visual, exactly what was asked — applied here, at the card boundary.
  const shaped = shapeForPulseCard(model.answer as AskAnswer, model.question)
  if (model.note) {
    const fresh = { ...shaped, answer: undefined, headline: undefined, summary: undefined }
    return (
      <div>
        <AnswerVisual answer={fresh} fallbackTitle="" onVizChange={persistViz} collapseAt={CARD_TABLE_ROWS} />
        <p className="mt-3 text-[12px] leading-relaxed" style={{ color: "var(--mut)" }}>
          {model.note}
        </p>
        {model.asOf && (
          <p className="mt-1.5 num text-[10.5px]" style={{ color: "var(--mut2)" }} data-testid="answer-card-as-of">
            Data up to {dayMonthYear(model.asOf)}
          </p>
        )}
      </div>
    )
  }
  // Frozen snapshot: a PULSE CARD shows its prose at the BOTTOM, once
  // (Abhishek, 30-Aug — the top paragraph and the bottom note said the same
  // thing twice). Visuals lead; then one note: the answer's own trailing
  // note block if it has one, otherwise the prose moved below the table.
  const raw = shaped
  // Text budget on the CARD (docs/BOARD-DESIGN-GUIDELINES.md, "Max 2 lines
  // under any stat number / title"; Abhishek, 3-Sep: the budget governs the
  // rendered card, not the conversation). Note blocks the model placed
  // between the visuals come out of the card; ONE note stays at the bottom —
  // the headline when there is one, else the first note, else the prose —
  // clamped to two lines. Chat still shows every word.
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : []
  const noteBlocks = blocks.filter(
    (b): b is { kind: "note"; text: string } =>
      b !== null && typeof b === "object" && (b as { kind?: string }).kind === "note" && typeof (b as { text?: unknown }).text === "string",
  )
  const bottomNote =
    (typeof raw.card?.headline === "string" && raw.card.headline.trim()) ||
    (typeof raw.headline === "string" && raw.headline.trim()) ||
    noteBlocks[0]?.text ||
    raw.supportingData ||
    raw.answer ||
    null
  const visual: AskAnswer = {
    ...raw,
    headline: undefined,
    answer: undefined,
    summary: undefined,
    blocks: blocks.length ? blocks.filter((b) => !noteBlocks.includes(b as { kind: "note"; text: string })) : raw.blocks,
  }
  return (
    <div>
      <AnswerVisual answer={visual} fallbackTitle="" onVizChange={persistViz} collapseAt={CARD_TABLE_ROWS} />
      {bottomNote && (
        <p
          className="mt-3 text-[12px] leading-relaxed"
          title={bottomNote}
          style={{
            color: "var(--mut)",
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {bottomNote}
        </p>
      )}
      {model.asOf && (
        <p className="mt-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>
          Numbers as of {model.asOf}, from the Ask Munim answer this card was made from.
        </p>
      )}
    </div>
  )
}

// ── registry ─────────────────────────────────────────────────────────────────

/** Each entry narrows `unknown` to its own model at the one boundary where the
 *  renderer key and the model shape are known to agree. */
type CardProps = {
  model: unknown
  /** How the reader was looking at the tile when they made the pulse; for the
   *  actions card, which boards this copy covers and whether it carries what
   *  moved or everything open (the server's ActionsPresentation). */
  presentation?: { collapsed?: string[]; boards?: string[]; mode?: "delta" | "all" } | null
  sourceTileKey?: string | null
}
type CardComponent = (props: CardProps) => ReactElement

const REGISTRY: Record<string, CardComponent> = {
  // The other eleven registry cards. Kept in their own module so this one stays
  // about the seam — the model hook, the fallback rule — rather than growing a
  // table renderer per card.
  ...REGISTRY_CARDS,
  "brief:overall": ({ model }) => <BriefOverallCard model={model as MorningBriefOverallModel} />,
  "web-flow:live-watch": ({ model }) =>
    isWebLiveWatchModel(model) ? <WaTextCard text={webLiveWatchText(model)} /> : <CardEmptyState />,
  "web-flow:close": ({ model }) =>
    isWebsiteCloseModel(model) ? <WaTextCard text={websiteCloseText(model)} /> : <CardEmptyState />,
  // The cross-board actions list: text-first like the two above, and scoped by
  // the card's own presentation, so the daily copy and Monday's roll-up each
  // read as the message they send.
  "actions:across-boards": ({ model, presentation }) =>
    isActionsAcrossBoardsModel(model) ? (
      <WaTextCard text={actionsAcrossBoardsText(model, presentation ?? undefined)} />
    ) : (
      <CardEmptyState />
    ),
  // Answer cards — the chat rendition, verbatim. Written by the digest
  // scheduler (never the card-model endpoint), so the model is the frozen,
  // meta-stripped AskAnswer.
  "answer:chat": ({ model }) => <AnswerChatCard model={model as AnswerChatModel} />,
  // The board tile itself. Mounts the SAME component SalesBoard mounts, from
  // the model the server adapter built — so the digest, the board and the
  // WhatsApp PNG are three views of one set of numbers, not three answers.
  "tile:sales-snapshot": ({ model, presentation, sourceTileKey }) => (
    <SalesSnapshotTile
      model={model as SnapshotModel}
      presentation={presentation}
      tileRef={sourceTileKey ?? "network-pulse:snapshot"}
    />
  ),
}

/** The renderer id on a card's stored spec, or null when it has none. */
export function rendererOf(cardSpec: unknown): string | null {
  const s = cardSpec as { renderer?: string } | null | undefined
  return typeof s?.renderer === "string" ? s.renderer : null
}

/** True when the digest can draw this card in React rather than as a PNG. */
export function hasReactRendition(renderer: string | null | undefined): boolean {
  return typeof renderer === "string" && renderer in REGISTRY
}

/**
 * Draw a card from its model. Null when this build has no React rendition for
 * the renderer — the caller then shows the server PNG, never another card.
 */
export function CardRender({
  renderer,
  model,
  presentation,
  sourceTileKey,
}: {
  renderer: string
  model: unknown
} & Omit<CardProps, "model">): ReactElement | null {
  const Renderer = REGISTRY[renderer]
  if (!Renderer) return null
  // DataTable declares minWidth 520 with nowrap cells and owns its own
  // sideways scroll (20-Nov-2026). This seam only clips, so a card's
  // charts, notes and alert lines stay put while its table scrolls — the
  // whole card used to scroll as one, a second sideways scroll on top of
  // the page's. gg-table's sticky first column keeps row labels readable.
  return (
    <div className="min-w-0 max-w-full overflow-x-clip">
      <Renderer model={model} presentation={presentation} sourceTileKey={sourceTileKey} />
    </div>
  )
}

/**
 * One card in the Pulse Digest.
 *
 * Renders React when this build has a rendition for the card's renderer and the
 * pulse is saved (the model endpoint needs both ids). A card this build can't
 * draw falls back to whatever the caller already drew — today, the PNG.
 *
 * Three honest states once the endpoint is asked (3-Sep):
 *   non-2xx / network  → "Couldn't load this card's numbers" + reason + Retry
 *   2xx, no rows       → "No data captured for this card."
 *   2xx with rows      → the rendition
 * A failure must never be dressed as an empty dataset — they call for
 * different actions (fix the build vs. accept there was nothing to show).
 */
export function DigestCardPreview({
  pulseId,
  cardId,
  cardSpec,
  fallback,
}: {
  pulseId?: string | null
  cardId?: string | null
  cardSpec: unknown
  fallback: ReactElement
}): ReactElement {
  const renderer = rendererOf(cardSpec)
  // An answer card (made through Munim) shows its latest REFRESHED copy from
  // the digest log; until one exists, its saved snapshot (24-Nov-2026: the
  // pulse page only ever showed the creation-day snapshot).
  const isAnswer = (cardSpec as { kind?: unknown } | null)?.kind === "answer"
  const enabled = Boolean(pulseId && cardId && (isAnswer || (renderer && hasReactRendition(renderer))))
  const q = useCardModel(pulseId ?? "", cardId ?? "", enabled)

  if (!enabled) return fallback
  if (isAnswer) {
    if (!q.data || !hasReactRendition(q.data.renderer)) return fallback
    return <CardRender renderer={q.data.renderer} model={q.data.model} presentation={null} sourceTileKey={null} />
  }
  if (q.isLoading) {
    return (
      <div
        className="rounded-[10px] animate-pulse"
        style={{ height: 180, background: "var(--hov)" }}
        aria-label="Loading card"
      />
    )
  }
  if (q.isError) {
    return (
      <CardModelErrorState
        reason={describeCardModelFailure(q.error)}
        // Refetches THIS card only — the query is keyed on (pulse, card).
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
      />
    )
  }
  if (!q.data) return fallback
  if (!modelHasRows(q.data.model)) return <CardEmptyState />

  const spec = cardSpec as { presentation?: CardProps["presentation"] } | null
  return (
    <CardRender
      renderer={q.data.renderer}
      model={q.data.model}
      presentation={spec?.presentation ?? null}
      sourceTileKey={q.data.sourceTileKey}
    />
  )
}
