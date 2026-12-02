/**
 * The board-action item contract — HANDOFF-actions-across-boards.md §2.1, §7.1.
 *
 * One shape for every "what needs you today" item, whichever board produced it.
 * Boards used to state an exception in three different shapes (SalesBoard's
 * `{color,title,detail,action}`, the product board's `V3ExcItem` + `excText()`,
 * the inventory board's `{kind,headline,line,action}`) and only the board itself
 * knew how to draw one. Items get scanned individually now — in the board tile,
 * in "Actions across boards", and (later) in the digest — so the item has to
 * carry its own provenance and its own severity rather than inherit them from
 * the heading it happens to sit under.
 *
 * This is deliberately NOT a new metric surface (§6): every field here is
 * something the originating board already computes. Providers translate; they
 * never derive anything new.
 */

/**
 * Severity band. Primary sort key — rupee impact only ranks *within* a band
 * (§5), so a ₹38k stock-out outranks a ₹9L forecast note.
 */
export type ActionSeverity = "act_today" | "needs_look" | "worth_knowing"

export const SEVERITY_ORDER: Record<ActionSeverity, number> = {
  act_today: 0,
  needs_look: 1,
  worth_knowing: 2,
}

export const SEVERITY_LABEL: Record<ActionSeverity, string> = {
  act_today: "Act today",
  needs_look: "Needs a look",
  worth_knowing: "Worth knowing",
}

/**
 * The coloured left bar. Mirrors the boards' own exception bars verbatim —
 * this surface inherits the boards' visual language, it does not invent one.
 */
export const SEVERITY_BAR: Record<ActionSeverity, string> = {
  act_today: "var(--neg)",
  needs_look: "var(--warn)",
  worth_knowing: "var(--pos)",
}

/** One row of the WHAT MOVED IT panel (§4). */
export interface ActionDriver {
  label: string
  value: string
  /** Rendered in --mut2 beside the value: "sell-through", "vs forecast". */
  unit?: string
}

export type ActionInsightSource = "declarative-scan" | "holistic-scan" | "lookback-scan" | "on-demand"

/**
 * A person's judgment on the DIAGNOSIS a ledger row holds (HANDOFF §16 item
 * 5) — distinct from the follow-up flag (flag-store.ts), which marks the
 * item, not the reasoning. Recorded on the server; cleared there whenever
 * the diagnosis it judged is replaced.
 */
export type ReviewVerdict = "correct" | "incorrect"

/**
 * Where an item's expanded `why` / `drivers` came from, when they came from
 * the server's insight ledger (HANDOFF §17) rather than from the provider's
 * declarative text. Provenance only — the panel draws both the same way.
 */
export interface ActionInsight {
  source: ActionInsightSource
  status: "new" | "ongoing" | "recovered" | "resolved"
  verdict: string | null
  /** The ledger holds a rendered investigation for this item. */
  investigated: boolean
  /** The server can run one for this item on demand (§17 item 4). */
  explainable: boolean
  investigatedAt: string | null
  /** The ledger row this item maps onto — items on any board sharing it are one real-world thing (HANDOFF §18.3). */
  ledgerKey: string
  /** Other flagged items — on this board or another — that map onto the same real-world entity and so share this row. */
  sharedWith: string[]
  /** Items on OTHER entities whose investigation verified the same slice (a shared measured fact, not a shared cause). */
  relatedTo: string[]
  /**
   * The server can run the investigation AGAIN on request (HANDOFF §20, the
   * force of §17 item 4) — a row with something investigable behind it, even
   * one already investigated or resolved. False for a holistic pattern, which
   * is an observation over the whole board, not an investigation of one row.
   */
  reinvestigable: boolean
  /** The human review of this row's diagnosis (§16 item 5); null = not reviewed. */
  reviewVerdict: ReviewVerdict | null
  /** "kind|id" of the thing the row is about — rows from different sources about one entity are one action. */
  entity?: string | null
  /** When the ledger first saw it flagged (ISO) — the "Open 8 days" tag. */
  firstSeenAt?: string
  /** When a person marked it done; set on a row that came back after the tick. */
  resolvedAt?: string | null
}

export interface BoardActionItem {
  /**
   * Stable within (boardSlug, sourceTileKey). Providers must derive it from the
   * thing the item is about — a SKU id, a store id, an exception type — never
   * from array position, or a flag moves to a different item the moment the
   * underlying list reorders.
   */
  id: string
  boardSlug: string
  boardTitle: string
  /** `<board-slug>:<tile-key>` — the tile to scroll to on click-through. */
  sourceTileKey: string
  severity: ActionSeverity
  /**
   * Rupee impact, for ranking within a severity band. 0 when the item has no
   * meaningful dimension in rupees (a cohort curve, a forecast note) — such
   * items simply sort last in their band.
   */
  impactRupees: number

  /** Bold one-liner. */
  title: string
  /** The body paragraph naming the numbers. */
  body: string
  /** The red `→ …` line. Stated without the arrow; the component draws it. */
  action: string

  /** Expanded §4.1 — "9 days live · 70% sell-through is the reorder trigger". */
  contextLine?: string
  /** Expanded §4.2 — the short "why" paragraph naming the drivers. */
  why?: string
  /** Expanded §4.3 — the WHAT MOVED IT panel. */
  drivers?: ActionDriver[]
  /**
   * Set when `why` / `drivers` were filled from the insight ledger (§17), or
   * when the ledger knows the item and could fill them on demand. Absent for
   * a purely declarative item — §5.1's text, the correct common case.
   */
  insight?: ActionInsight
  /**
   * T4 — root and symptoms (ACTIONS-RENDERING-GUIDELINES §13). Stamped by the
   * server only with ACTIONS_CLUSTER=on, on a verified shared fact — never by
   * wording. A root folds its children under "+N more, same cause"; a child
   * whose root is in view is hidden until that fold opens. Absent = today's list.
   */
  cluster?: ActionCluster
}

/** Mirrors api-server features/actions/types.ts ActionCluster. */
export interface ActionCluster {
  /** The root row's ledger key — equal on the root and on each of its children. */
  rootKey: string
  role: "root" | "child"
  /** Rows in the cluster, root included. */
  size: number
  /** "HSR Layout · 7 days to 8 Aug — 8 items share this cause" — the server built it from ledger facts. */
  label: string
}

/** Sort key: severity band first, then rupee impact within the band (§5). */
export function compareActions(a: BoardActionItem, b: BoardActionItem): number {
  const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
  if (bySeverity !== 0) return bySeverity
  return b.impactRupees - a.impactRupees
}

/**
 * The shared flag key (§3). Keyed by board + tile + item so that flagging in
 * the board tile, in Actions across boards, and in the digest is one record.
 */
export function flagKey(item: Pick<BoardActionItem, "boardSlug" | "sourceTileKey" | "id">): string {
  return `${item.boardSlug}|${item.sourceTileKey}|${item.id}`
}
