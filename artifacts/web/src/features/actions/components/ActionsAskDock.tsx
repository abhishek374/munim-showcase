/**
 * The Ask Munim dock on "Actions across boards" — the same posture as a
 * board's DockFrame (Board.tsx) and Pulse Studio's frame: a right rail the
 * page reflows beside, the shared launcher pill when closed
 * (HANDOFF-actions-across-boards.md §21.6, founder ask of 6-Sep-2026:
 * "open Ask Munim with actions across boards itself, like a board or a pulse").
 *
 * Context is the ledger, not a board: the server describes the ranked list
 * (actions/ask-context.ts) and, when the dock was opened from one row, names
 * that row as the subject. So the row's Ask icon no longer navigates away to
 * /ask — it opens this dock with the item in context and the question seeded.
 * There are no board proposals here (a reading surface, not a board), which is
 * why this is EditChatPanel directly and not BoardAskPanel.
 */
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react"
import { AskMunimPill } from "@/features/ask/components/AskMunimPill"
import { EditChatPanel, type EditChatPanelHandle } from "@/features/ask/components/EditChatPanel"
import type { BoardActionItem } from "../types"
import { tryHint, usePresetQuestions } from "@/features/ask/presets"

export const ACTIONS_CONTEXT_LABEL = "Actions across boards"
export const ACTIONS_REF = "actions"

/** Any Ask entry point inside the frame opens the dock with that item (null = the whole list). */
export const ActionsDockBus = createContext<((item: BoardActionItem | null) => void) | null>(null)

const HINTS = [
  "Which of these should I do first?",
  "Why is Yelahanka behind?",
  "What do the Inventory rows have in common?",
] as const

const CHIPS = ["What should I do first today?", "Which of these are one problem?"] as const

/** The question a row's Ask icon seeds — the finding, asked as a why. */
export function questionFor(item: BoardActionItem): string {
  return `Why: ${item.title}?`
}

/**
 * Shared state/wiring behind both hosts below: "Actions across boards" itself
 * (the reflowing dock, `ActionsDockFrame`) and every OTHER page, where an
 * item's Ask icon still needs somewhere to open into (`ActionsAskSheet`).
 * One provider value, one seeded-question convention, one thread — asking
 * about the same item from a board tile or from the ledger itself lands in
 * the same conversation (same `context.ref`, same `historyRef`).
 */
function useActionsDockController() {
  const [open, setOpen] = useState(false)
  const [item, setItem] = useState<BoardActionItem | null>(null)
  const handle = useRef<EditChatPanelHandle | null>(null)

  const openWith = useCallback((it: BoardActionItem | null) => {
    setItem(it)
    setOpen(true)
    if (it) {
      // The panel mounts open on the next tick; seed once its handle exists.
      window.setTimeout(() => handle.current?.seedComposer(questionFor(it)), 0)
    }
  }, [])

  // Refs are "actions" (the whole list) or "actions:<board>|<item id>" (one
  // row): the dock's history menu lists threads whose ref is historyRef or
  // starts with "historyRef:", the same shape a board ("slug", "slug:card")
  // and a pulse use — a ref outside that shape has no history (6-Sep).
  const context = item
    ? { kind: "actions", ref: `${ACTIONS_REF}:${item.boardSlug}|${item.id}`, label: `${item.boardTitle} · ${item.title}` }
    : { kind: "actions", ref: ACTIONS_REF, label: ACTIONS_CONTEXT_LABEL }

  return {
    open,
    item,
    context,
    handle,
    openWith,
    onOpenChange: (v: boolean) => {
      setOpen(v)
      if (!v) setItem(null)
    },
  }
}

const EMPTY_HINT = (
  <>
    Try: &ldquo;what should I do first today?&rdquo;, &ldquo;why is Yelahanka behind?&rdquo;, or
    &ldquo;which of these are one problem?&rdquo;.
  </>
)

/**
 * The dock's hints, chips and empty line. Legacy keeps the retail chain's
 * (store names included); a brand gets its preset `actions` list
 * (features/ask/presets.ts), which names nothing the brand does not have.
 */
export function useActionsDockCopy(): { hints: readonly string[]; chips: readonly string[]; emptyHint: ReactNode } {
  const presets = usePresetQuestions()
  const actions = presets?.actions
  if (!actions?.length) return { hints: HINTS, chips: CHIPS, emptyHint: EMPTY_HINT }
  return { hints: actions, chips: actions.slice(0, 2), emptyHint: <>{tryHint(actions)}</> }
}

export function ActionsDockFrame({ children }: { children: ReactNode }) {
  const { open, item, context, handle, openWith, onOpenChange } = useActionsDockController()
  const copy = useActionsDockCopy()

  return (
    <ActionsDockBus.Provider value={openWith}>
      <div className="flex items-start">
        <div className="flex-1 min-w-0" style={{ transition: "padding .28s ease" }}>
          {children}
        </div>
        <EditChatPanel
          variant="dock"
          context={context}
          contextLabel={item ? item.title : "Every board's actions"}
          hints={copy.hints}
          promptChips={copy.chips}
          historyRef={ACTIONS_REF}
          threadKey="actions-dock"
          title="Ask Munim"
          description="Ask about what needs you today — which to do first, why one moved, which rows are one problem. Nothing here edits a board."
          emptyHint={copy.emptyHint}
          open={open}
          onOpenChange={onOpenChange}
          onWidenContext={item ? () => openWith(null) : undefined}
          widenLabel="every action"
          handleRef={handle}
          // A reading surface: no board proposals to preview or approve here.
          proposalSlot={() => null}
        />
      </div>
      {!open && <AskMunimPill onClick={() => openWith(null)} ariaLabel="Ask Munim about these actions" />}
    </ActionsDockBus.Provider>
  )
}

/**
 * Everywhere that ISN'T "Actions across boards": a board page, the Sales
 * board, wherever a `needs-you-today` row's own Ask Munim icon can appear
 * (BOARD-TILE-TEMPLATE §needs-you-today). Same bus, same context/question
 * convention as the ledger's own dock — asking "why" from a board tile and
 * asking it from the ledger are the same conversation — but a slide-over
 * instead of a reflowing rail, since there is no "whole ledger" reading
 * surface to sit beside here, and no launcher pill: this only opens when an
 * item's Ask icon is actually tapped, never idly.
 *
 * Mounted once at the app shell (AppLayout.tsx), same posture as TourRoot —
 * "Actions across boards" still wraps itself in `ActionsDockFrame` above,
 * which shadows this provider for its own subtree, so that page's behavior
 * is unchanged.
 */
export function ActionsAskSheet({ children }: { children: ReactNode }) {
  const { open, item, context, handle, openWith, onOpenChange } = useActionsDockController()
  const copy = useActionsDockCopy()

  return (
    <ActionsDockBus.Provider value={openWith}>
      {children}
      <EditChatPanel
        variant="sheet"
        context={context}
        contextLabel={item ? item.title : "Every board's actions"}
        hints={copy.hints}
        promptChips={copy.chips}
        historyRef={ACTIONS_REF}
        threadKey="actions-dock"
        title="Ask Munim"
        description="Ask about what needs you today — which to do first, why one moved, which rows are one problem. Nothing here edits a board."
        emptyHint={copy.emptyHint}
        open={open}
        onOpenChange={onOpenChange}
        onWidenContext={item ? () => openWith(null) : undefined}
        widenLabel="every action"
        handleRef={handle}
        proposalSlot={() => null}
      />
    </ActionsDockBus.Provider>
  )
}
