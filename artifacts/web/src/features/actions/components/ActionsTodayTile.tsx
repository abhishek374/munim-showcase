/**
 * ActionsTodayTile — "What needs you today" as ONE standard tile.
 *
 * Until 6-Sep every board that carried this tile had its own wrapper
 * (InvSummaryTile, ProdExceptionsTile, WebFlowSummaryTile, an inline block on
 * the Sales page) — four copies of the same five lines, each pairing one
 * provider hook with <BoardActionsTile>. That is how Web Flow's copy drifted
 * into plain divs in the first place. Now there is one component, and what
 * varies is a SCOPE:
 *
 *   scope = ["inventory-aging"]      one board's own feed (the built-in boards)
 *   scope = "all"                    every board with a feed, honouring the
 *                                    "muted out of Actions across boards"
 *                                    flag — the card-library tile a person
 *                                    adds to their own board
 *   scope = ["web-flow", "network-pulse"]   any subset
 *
 * The rows, their order and the row component are BoardActionsTile's; the
 * cross-board pane draws the same rows the same way. A board chip appears on
 * each row only when the scope spans more than one board.
 *
 * Cost: a single-board scope calls only that board's provider hook, so a
 * built-in board does not fetch three other boards' summaries. A multi-board
 * scope reads every provider — the same cached queries the pane runs.
 */
import { BoardActionsTile } from "./BoardActionsTile"
import { ActionsSummary } from "./ActionsSummary"
import { useActionsSummary } from "../ledger-api"
import { TileLoading } from "@/features/boards/components/BoardChrome"
import {
  ACTION_PROVIDER_SLUGS,
  PROVIDER_HOOKS,
  hasActionProvider,
  useAllBoardActions,
  type ActionProviderSlug,
} from "../providers"
import { useBoards } from "@/features/boards/api"
import { useCapabilities } from "@/features/boards/capabilities"

/** "all" or an explicit list of board slugs. */
export type ActionsScope = "all" | readonly string[]

/**
 * A spec tile's `params.boards` ("inventory-aging", "web-flow,network-pulse",
 * "all") or a card's stored list → a scope. Anything unreadable means "all".
 */
export function parseActionsScope(v: unknown): ActionsScope {
  if (Array.isArray(v)) return v.map(String).filter(Boolean)
  if (typeof v !== "string") return "all"
  const s = v.trim()
  if (!s || s === "all") return "all"
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
}

export interface ActionsTodayTileProps {
  scope?: ActionsScope
  /** Rows shown before "Show more". Pass `undefined` explicitly to never collapse. */
  collapseAt?: number
  skeletonRows?: number
  /** Sales-only: the onboarding tour spotlights the first row. */
  tourFirstItem?: boolean
}

export function ActionsTodayTile({ scope = "all", ...rest }: ActionsTodayTileProps) {
  const single = scope !== "all" && scope.length === 1 && hasActionProvider(scope[0]!) ? scope[0]! : null
  // Keyed by slug so a scope change remounts rather than swapping hooks
  // inside one component instance.
  if (single) return <SingleBoard key={single} slug={single as ActionProviderSlug} {...rest} />
  // A board with no rule items of its own (Sales live tracking): its summary.
  if (scope !== "all" && scope.length === 1) return <SummaryOnly key={scope[0]} slug={scope[0]!} skeletonRows={rest.skeletonRows} />
  return <ManyBoards scope={scope} {...rest} />
}

function SummaryOnly({ slug, skeletonRows }: { slug: string; skeletonRows?: number }) {
  const q = useActionsSummary()
  if (q.isLoading) return <TileLoading rows={skeletonRows ?? 3} />
  const summary = q.data?.boards.find((b) => b.slug === slug && b.status === "ok")
  if (summary) return <ActionsSummary summary={summary} items={[]} keyOf={(it) => it.id} showBoardChip={false} />
  return (
    <p className="px-4 md:px-5 pb-4 pt-1 text-[12.5px]" style={{ color: "var(--mut)" }} data-testid="actions-summary-pending">
      Munim writes its read of this board after the next sync.
    </p>
  )
}

function SingleBoard({ slug, ...rest }: { slug: ActionProviderSlug } & Omit<ActionsTodayTileProps, "scope">) {
  const r = PROVIDER_HOOKS[slug]()
  // This board's summary replaces its list once the pass has written one.
  const summary = useActionsSummary().data?.boards.find((b) => b.slug === slug && b.status === "ok")
  if (summary) {
    if (r.isLoading) return <TileLoading rows={rest.skeletonRows ?? 3} />
    return <ActionsSummary summary={summary} items={r.isError ? [] : r.items} keyOf={(it) => it.id} showBoardChip={false} />
  }
  return (
    <BoardActionsTile
      items={r.items}
      isLoading={r.isLoading}
      isError={r.isError}
      error={r.error}
      showBoardChip={false}
      {...rest}
    />
  )
}

function ManyBoards({ scope, ...rest }: { scope: ActionsScope } & Omit<ActionsTodayTileProps, "scope">) {
  const byBoard = useAllBoardActions()
  const { data: boardsData } = useBoards()
  const boards = boardsData?.boards ?? []

  // A board this brand's data cannot feed is not part of any scope — not
  // "muted", not "unread": it does not exist for the brand (legacy: none).
  const hiddenBoards = new Set(useCapabilities()?.hiddenBoards ?? [])
  const requested = (scope === "all" ? [...ACTION_PROVIDER_SLUGS] : [...new Set(scope)]).filter((s) => !hiddenBoards.has(s))
  const withFeed = requested.filter(hasActionProvider)
  // A board someone picked that has no exception feed yet — say so rather
  // than silently showing nothing for it ("nothing from Customers" must not
  // look like "Customers is fine").
  const noFeed = requested.filter((s) => !hasActionProvider(s))
  // "all" is the pane's scope, so it honours the pane's mute; an explicit
  // list is the person's own choice and is never filtered.
  const muted = scope === "all" ? withFeed.filter((s) => boards.find((b) => b.slug === s)?.isActionsMuted) : []
  const slugs = withFeed.filter((s) => !muted.includes(s))

  const failed = slugs.filter((s) => byBoard[s].isError)
  const pending = slugs.filter((s) => byBoard[s].isLoading && !byBoard[s].isError)
  const answered = slugs.length - failed.length - pending.length
  const items = slugs.filter((s) => !byBoard[s].isError).flatMap((s) => byBoard[s].items)

  const titleOf = (s: string) => boards.find((b) => b.slug === s)?.title ?? byBoard[s as ActionProviderSlug]?.items[0]?.boardTitle ?? s
  const names = (list: string[]) => list.map(titleOf).join(", ")

  const notes: string[] = []
  if (failed.length && failed.length < slugs.length) notes.push(`Couldn't read ${names(failed)} — its items are missing.`)
  if (pending.length && answered > 0) notes.push(`Still reading ${names(pending)}…`)
  if (noFeed.length) notes.push(`${names(noFeed)} has no "what needs you today" feed yet.`)
  if (slugs.length === 0 && withFeed.length > 0) notes.push("Every board is muted out of Actions across boards.")

  const firstFailed = failed[0]
  // "all": the summary across boards replaces the list, as on the pane.
  const overall = useActionsSummary().data?.overall
  if (scope === "all" && overall?.status === "ok" && !(pending.length > 0 && answered === 0)) {
    return <ActionsSummary summary={overall} items={items} keyOf={(it) => `${it.boardSlug}|${it.id}`} showBoardChip />
  }
  return (
    <BoardActionsTile
      items={items}
      // Nothing has answered yet — a partial answer is shown with a note.
      isLoading={pending.length > 0 && answered === 0}
      isError={slugs.length > 0 && failed.length === slugs.length}
      error={firstFailed ? byBoard[firstFailed].error : undefined}
      showBoardChip={slugs.length > 1}
      footnote={notes.length ? notes.join(" ") : undefined}
      {...rest}
    />
  )
}
