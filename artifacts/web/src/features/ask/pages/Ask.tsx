/**
 * Ask Munim — a collection of independent conversations.
 *
 * The mental model, and what each part of this file is for:
 *
 *  - The left rail is NAVIGATION. It lists conversations, newest first, grouped
 *    Pinned / Last 7 days / Last 30 days / Older. Clicking one OPENS it in the
 *    main area. It deliberately does not render the selected conversation
 *    inline — showing a thread in a 252px rail and then asking for a second
 *    click to "continue" it made the rail a second, worse reading surface.
 *
 *  - Export / pin / delete belong to a CONVERSATION, not to the history. They
 *    live in the open conversation's header and in each row's ⋯ menu, and they
 *    act on that one conversation. Export downloads that conversation only.
 *
 *  - Arriving with a context (?ctx=board|tile|pulse|new-board) starts a NEW
 *    conversation carrying that context; the previous one stays in the list.
 *    Plain Ask navigation resumes the server's active thread.
 */
import * as React from "react"
import { useSearch, useLocation } from "wouter"
import { useQueryClient } from "@tanstack/react-query"
import {
  AlertCircle,
  CornerUpLeft,
  Download,
  FileSpreadsheet,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Square,
  SquarePen,
  Trash2,
  X,
  PanelLeftClose,
  PanelLeftOpen,
  Copy,
  LoaderCircle,
} from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { MunimGlyph } from "@/components/MunimGlyph"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { SuggestableTextarea } from "@/components/ui/suggestable-textarea"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { DemoAskLimit } from "@/features/demo/components/GuestChrome"
import {
  AskCancelledError,
  AskError,
  DemoAskRefusalError,
  attachmentRejection,
  conversationExportUrl,
  fetchThreadPageWithRetry,
  groupThreads,
  isImageFile,
  uploadAttachments,
  useAsk,
  useConversation,
  useThreadSearch,
  conversationKey,
  tabThread,
  type ConversationState,
  useDeleteConversation,
  usePinConversation,
  useRenameConversation,
  useResumeThread,
  useStartThread,
  useDetachContext,
  nextSuggestions,
  suggestionsFor,
  MAX_ATTACHMENTS,
  type AskStageEvent,
  type AttachmentMeta,
  type MsgContext,
  type StoredMessage,
  type ThreadSummary,
} from "../api"
import { MessageRow, answerSnippet } from "../components/MessageRow"
import { ThinkingSteps } from "../components/ThinkingSteps"
import { WaitingNudge, deadlineFromSteps, lastStageAtOf } from "../components/WaitingNudge"
import { COMPOSER_HINTS, HINT_ROTATE_MS, composerHintFor } from "../composer-hints"
import { presetSetFor, usePresetQuestions, type AskPresets } from "../presets"
import { defaultHistoryOpen, readAskStorageFlag } from "../history-rail"
import { useDeleteSkill, useSkillify, useSkills } from "../skills-api"
import { ComposerPlusMenu } from "../components/ComposerPlusMenu"
import { applyMention, atTokenOf, matchSkills } from "../skill-mentions"
import {
  attachmentsForFailedRequestRetry,
  canRetryResponse,
  latestResponseRetryTarget,
  shouldBypassComposerForResponseRetry,
} from "../retry-attachments"
import { useAddPulseCard, useReplacePulseCard } from "@/features/pulse/pulses-api"
import { updateDraft } from "@/features/pulse/draft"

/** Impossible thread id used while a new-thread response is still in flight. */
const PENDING_NEW_THREAD = "__pending-new-thread__"
const ASK_HISTORY_OPEN_KEY = "munim.ask.historyOpen"
const ASK_VISITED_KEY = "munim.ask.visited"

function readAskSessionFlag(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) === "true"
  } catch {
    return false
  }
}

function writeAskSessionFlag(key: string, value: boolean) {
  try {
    window.sessionStorage.setItem(key, String(value))
  } catch {
    /* private mode: every visit lands fresh, which is the safe default */
  }
}

function writeAskStorageFlag(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, String(value))
  } catch {
    try {
      window.sessionStorage.setItem(key, String(value))
    } catch {
      // Private browsing or restricted storage should not block Ask.
    }
  }
}

// ThinkingSteps moved to components/ThinkingSteps.tsx — the board dock
// renders the same stage feed now, so the display is shared.

function relative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.round(diff / 60000)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

export default function Ask() {
  const search = useSearch()
  const [, navigate] = useLocation()
  const params = React.useMemo(() => new URLSearchParams(search), [search])

  const [conversationQueriesEnabled, setConversationQueriesEnabled] = React.useState(true)
  /**
   * Per-tab conversation (see tabThread in api.ts): this tab asks the server
   * for ITS thread, so another tab starting/resuming a conversation never
   * silently becomes this tab's conversation. First load pins whatever the
   * server returns; New/Resume commits move the pin.
   */
  const [tabThreadId, setTabThreadIdState] = React.useState<string | null>(() => tabThread.get())
  const setTabThreadId = React.useCallback((id: string | null) => {
    tabThread.set(id)
    setTabThreadIdState(id)
  }, [])
  const {
    data,
    isLoading,
    isFetching: conversationFetching,
    error: conversationError,
    refetch: refetchConversation,
  } = useConversation({ enabled: conversationQueriesEnabled, threadId: tabThreadId })
  const qc = useQueryClient()
  /**
   * The conversation this tab is actually displaying, as a ref.
   * Settlement runs inside promise callbacks that closed over an older render,
   * so `data?.activeThreadId` is not readable there. Corrective resumes and the
   * transition finalizer both need a LIVE answer to "what are we showing?".
   */
  const committedThreadIdRef = React.useRef<string | null>(tabThread.get())
  /**
   * The last history page the server sent, kept so a response that OMITS the
   * list can be merged rather than blanking the rail. /resume no longer
   * re-sends 293 rows on every click, so "absent" means "unchanged".
   */
  const historyRef = React.useRef<{
    threads: ThreadSummary[]
    hasMore: boolean
    cursor: string | null
  }>({ threads: [], hasMore: false, cursor: null })
  /** Commit a server conversation state to the cache AND move this tab's pin to it. */
  const commitConversation = React.useCallback(
    (state: ConversationState) => {
      if (state.threads) {
        historyRef.current = {
          threads: state.threads,
          hasMore: state.threadsHasMore ?? false,
          cursor: state.threadsCursor ?? null,
        }
      }
      const merged: ConversationState = state.threads
        ? state
        : {
            ...state,
            threads: historyRef.current.threads,
            threadsHasMore: historyRef.current.hasMore,
            threadsCursor: historyRef.current.cursor,
          }
      qc.setQueryData(conversationKey(state.activeThreadId), merged)
      committedThreadIdRef.current = state.activeThreadId
      setTabThreadId(state.activeThreadId)
    },
    [qc, setTabThreadId],
  )
  // Pin the tab to the thread the server actually served (first load, or a
  // pinned thread that no longer exists and fell back to the active one).
  // Keep the retained history in step with whatever the QUERY last served.
  // Seeding it only from commitConversation was not enough: the first page
  // arrives through useConversation, so the retained copy stayed empty and the
  // first resume — which sends no list — merged against nothing and blanked
  // the rail. The unit test missed this because a key change refetched the
  // list; in the app a seeded cache inside staleTime never refetches.
  React.useEffect(() => {
    if (!data?.threads) return
    historyRef.current = {
      threads: data.threads,
      hasMore: data.threadsHasMore ?? false,
      cursor: data.threadsCursor ?? null,
    }
  }, [data?.threads, data?.threadsHasMore, data?.threadsCursor])

  React.useEffect(() => {
    if (!data?.activeThreadId) return
    committedThreadIdRef.current = data.activeThreadId
    if (data.activeThreadId !== tabThreadId) setTabThreadId(data.activeThreadId)
  }, [data?.activeThreadId, tabThreadId, setTabThreadId])
  const ask = useAsk()
  const startThread = useStartThread()
  const resumeThread = useResumeThread()
  const detachContext = useDetachContext()
  const pinConversation = usePinConversation()
  const renameConversation = useRenameConversation()
  const deleteConversation = useDeleteConversation()
  // Inline rename of the open conversation, in the chat header. null = not
  // renaming; a string = the draft being typed. Mirrors BoardChrome's pattern.
  const [headerRenameDraft, setHeaderRenameDraft] = React.useState<string | null>(null)

  const [input, setInput] = React.useState("")

  /**
   * "Reply to this message" (whatsapp-ask-munim-plan §3.4, direction item 8):
   * the older message the NEXT question follows up on. Set from an
   * AnswerCard's Reply action, shown as a dismissible quote chip above the
   * composer, cleared once the question carrying it is sent (or dismissed).
   * Linear thread + reply metadata — this never forks the conversation, it
   * just rides along on `replyToMessageId` so the server puts that older
   * message's full content ahead of the usual active context.
   */
  const [replyTarget, setReplyTarget] = React.useState<{ id: string; snippet: string } | null>(null)

  // Placeholder teaching loop: cycles the magic words while the box is empty.

  const [hintIndex, setHintIndex] = React.useState(0)
  const skillsQuery = useSkills()
  const skillify = useSkillify()
  const deleteSkill = useDeleteSkill()
  // @-mentions: the trailing @token being typed, and the skills it matches.
  const atToken = atTokenOf(input)
  const mentionMatches =
    atToken !== null ? matchSkills(skillsQuery.data?.skills ?? [], atToken) : []

  /**
   * /skillify — also reachable by typing the command. Saves THIS thread's
   * asks as a named skill; the toast names it, the + menu lists it.
   */
  function runSkillify(name?: string) {
    const threadId = data?.activeThreadId
    if (!threadId) {
      toast("Nothing to save yet — ask something first.")
      return
    }
    skillify.mutate(
      { threadId, name },
      {
        onSuccess: (skill) => toast(`Saved as a skill: “${skill.name}” — find it under + → Skills`),
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't save the skill"),
      },
    )
  }

  React.useEffect(() => {

    if (input) return

    const t = window.setInterval(

      () => setHintIndex((i) => (i + 1) % COMPOSER_HINTS.length),

      HINT_ROTATE_MS,

    )

    return () => window.clearInterval(t)

  }, [input])
  // Open by default on desktop (defaultHistoryOpen), collapsed on phones;
  // remember the user's choice so navigating away and back does not reset it.
  const [histOpen, setHistOpen] = React.useState(() =>
    readAskStorageFlag(ASK_HISTORY_OPEN_KEY, defaultHistoryOpen()),
  )
  React.useEffect(() => {
    writeAskStorageFlag(ASK_HISTORY_OPEN_KEY, histOpen)
  }, [histOpen])
  React.useEffect(() => {
    // A plain Ask visit is only "fresh" once for this browser. Context arrivals
    // still create their own conversation through the existing URL flow.
    writeAskSessionFlag(ASK_VISITED_KEY, true)
  }, [])
  const [histQuery, setHistQuery] = React.useState("")
  /**
   * Pages loaded beyond the first via "Load more". Kept separately from the
   * query cache so a background conversation refetch — which returns page one —
   * cannot silently discard what the user has already scrolled past.
   */
  const [extraPages, setExtraPages] = React.useState<{ items: ThreadSummary[]; cursor: string | null } | null>(null)
  const [loadingMore, setLoadingMore] = React.useState(false)
  /**
   * Search runs on the server (the rail is paginated), so the box is debounced
   * rather than firing a request per keystroke.
   */
  const [searchTerm, setSearchTerm] = React.useState("")
  React.useEffect(() => {
    const id = window.setTimeout(() => setSearchTerm(histQuery.trim()), 250)
    return () => window.clearTimeout(id)
  }, [histQuery])
  const threadSearch = useThreadSearch(searchTerm)
  // Rail width is a personal working preference, so it persists locally.
  const [railWidth, setRailWidth] = React.useState(() => {
    const saved = Number(localStorage.getItem("ask-rail-width"))
    return saved >= 200 && saved <= 480 ? saved : 262
  })
  React.useEffect(() => {
    localStorage.setItem("ask-rail-width", String(railWidth))
  }, [railWidth])
  const [turn, setTurn] = React.useState(0)
  const [pendingDelete, setPendingDelete] = React.useState<ThreadSummary | null>(null)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const addPulseCard = useAddPulseCard()
  const replacePulseCard = useReplacePulseCard()

  /**
   * Carried from "Ask Munim to create a card" (PulseComposer.tsx) — the pulse
   * to return to once an answer here resolves to an actual card. Read once on
   * arrival because context-arrival strips the URL immediately after; without
   * capturing it here the round trip had nowhere to land, which is why it was
   * dead code before this pass.
   */
  const [returnTo, setReturnTo] = React.useState<string | null>(null)
  const [replaceTarget, setReplaceTarget] = React.useState<{ cardId: string; title: string; kind?: string } | null>(null)

  /**
   * A new conversation is represented by the active empty thread returned by
   * the server. It must not be an overlay on an older active thread: that made
   * the rail highlight yesterday's conversation while the main pane showed a
   * fresh screen. Every plain Ask visit gets that landing treatment; the rail
   * still lists earlier conversations for an explicit resume.
   */
  const [freshLanding, setFreshLanding] = React.useState(
    // Founder call, 5-Sep: a NEW browser session always lands fresh — an
    // earlier conversation stays in the history rail, never in the main pane.
    // Within the same session, coming back to Ask resumes the conversation in
    // progress (a board round-trip must not wipe the pane). Hence the flag is
    // per session, not per device.
    () => !params.get("ctx") && !readAskSessionFlag(ASK_VISITED_KEY),
  )
  /**
   * The thread the main pane is allowed to render. Keeping this separate from
   * the latest query result prevents a late refetch or earlier resume response
   * from pairing one rail selection with another thread's messages.
   */
  const [displayedThreadId, setDisplayedThreadId] = React.useState<string | null>(null)
  /**
   * Whether a thread transition is genuinely in flight.
   *
   * This used to be INFERRED as `selectedThreadId !== data.activeThreadId`,
   * which conflated "the pane is showing something other than my target" with
   * "work is happening". Any path that set a target without dispatching a
   * request therefore fenced the UI forever: nothing existed to settle it.
   * Pending-ness is now stated, not derived, and exactly one function clears it.
   */
  const [transitionPending, setTransitionPending] = React.useState(false)
  /**
   * A failed open, surfaced in the pane with a Retry rather than only as a
   * toast. A toast disappears; a user who missed it is left on a screen with
   * no explanation and no way forward.
   */
  const [openError, setOpenError] = React.useState<{ threadId: string; message: string } | null>(null)
  /**
   * A new-thread POST is in flight. The start owns finalisation while it runs,
   * so a stale resume settling underneath it must not release the fence and
   * let a GET race the response it is about to commit.
   */
  const newThreadInFlightRef = React.useRef(false)
  /**
   * Monotonic intent generation for async thread actions. Responses from an
   * older generation must not replace the cache after a newer click or New
   * action has taken ownership of the main pane.
   */
  const intentEpochRef = React.useRef(0)
  function conversationActionError(action: string, err: unknown): string {
    const detail = err instanceof Error ? err.message.trim() : ""
    return detail ? `${action} — ${detail}` : action
  }
  /**
   * A transition owns the conversation cache from this point forward. Abort an
   * older GET before advancing its generation; otherwise its late response can
   * replace the cache after a successful New/resume mutation.
   */
  function beginThreadIntent(): number {
    const intentEpoch = ++intentEpochRef.current
    setTransitionPending(true)
    setOpenError(null)
    setConversationQueriesEnabled(false)
    void qc.cancelQueries({ queryKey: ["conversation"] })
    return intentEpoch
  }
  /**
   * The ONE place a transition ends. Idempotent and epoch-owned: a settlement
   * belonging to a superseded intent can never release the fence that a newer
   * intent is holding, and calling it twice for the same intent is harmless.
   */
  function finalizeTransition(intentEpoch: number) {
    if (intentEpoch !== intentEpochRef.current) return
    setTransitionPending(false)
    setConversationQueriesEnabled(true)
  }
  /**
   * Finalize only if this settlement left no work outstanding for the current
   * target. Deliberately NOT gated on the settled thread's epoch marker: a
   * stale marker must not be able to prevent the CURRENT intent from being
   * released. That coupling is exactly what produced the permanent fence.
   */
  function maybeFinalize(intentEpoch: number) {
    if (newThreadInFlightRef.current) return
    const wanted = wantedThreadIdRef.current
    if (wanted !== null && pendingResumesRef.current.has(wanted)) return
    finalizeTransition(intentEpoch)
  }

  // ── Context arrival ─────────────────────────────────────────────────────
  // A context in the URL starts a new conversation exactly once, then the
  // params are stripped so a refresh doesn't spawn another empty one.
  const handledRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    const kind = params.get("ctx")
    const seeded = params.get("q")
    // ?thread=<id> RESUMES an existing conversation instead of starting one —
    // the pulse editor's follow-up/back links carry the pulse's
    // origin_thread_id here, so "follow up on this pulse" lands in the chat
    // that actually created it (Abhishek, 30-Aug).
    const resumeThread = params.get("thread")
    const key = search

    if (!kind && !seeded && !resumeThread) return
    if (handledRef.current === key) return
    handledRef.current = key

    if (resumeThread) {
      setFreshLanding(false)
      const intentEpoch = beginThreadIntent()
      wantedThreadIdRef.current = resumeThread
      setDisplayedThreadId(resumeThread)
      navigate("/ask", { replace: true })
      if (resumeThread === (data?.activeThreadId ?? null)) {
        maybeFinalize(intentEpoch)
      } else if (pendingResumesRef.current.has(resumeThread)) {
        pendingResumeEpochRef.current.set(resumeThread, intentEpoch)
      } else {
        doResume(resumeThread, intentEpoch)
      }
      return
    }
    // Context arrivals own a dedicated thread. A seeded plain-Ask arrival is
    // still a fresh question and must not append to whichever history item was
    // last active on the server.
    setFreshLanding(Boolean(!kind))

    if (seeded) setInput(seeded)
    const rt = params.get("returnTo")
    if (rt) setReturnTo(rt)
    // "Refine this card": the pulse editor names the card the refinement is
    // FOR, so the return bar can offer replace-in-place rather than append.
    const rc = params.get("replaceCard")
    const rcTitle = params.get("replaceTitle")
    const rcKind = params.get("replaceKind")
    if (rc) setReplaceTarget({ cardId: rc, title: rcTitle ?? "this card", kind: rcKind ?? undefined })

    if (kind) {
      const intentEpoch = beginThreadIntent()
      setDisplayedThreadId(PENDING_NEW_THREAD)
      const ctx: MsgContext = {
        kind,
        ref: params.get("ref"),
        label: params.get("label") ?? kind,
      }
      // The URL params are stripped only AFTER the thread starts. Stripping
      // first meant a slow or failed POST silently dropped the context — the
      // user arrived from a board and landed in a plain conversation with no
      // trace of what they clicked. On failure the params stay, so a refresh
      // retries the same arrival.
      newThreadInFlightRef.current = true
      startThread.mutate(ctx, {
        onSuccess: (state) => {
          if (!commitStartedThread(state, intentEpoch)) return
          navigate("/ask", { replace: true })
        },
        onError: (err) => {
          newThreadInFlightRef.current = false
          if (intentEpoch !== intentEpochRef.current) return
          handledRef.current = null
          setDisplayedThreadId(committedThreadIdRef.current)
          maybeFinalize(intentEpoch)
          toast(conversationActionError("Couldn't open with that context", err))
        },
      })
    } else {
      setDisplayedThreadId(null)
      navigate("/ask", { replace: true })
    }
    // startThread/navigate are stable enough for this one-shot effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search])

  React.useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [data?.messages.length, ask.isPending, data?.activeThreadId])

  const messages = data?.messages ?? []
  const threads = data?.threads ?? []
  const context = data?.activeContext ?? null
  // The brand's preset questions (null for legacy / the demo: built-in sets).
  const presets = usePresetQuestions()
  const suggestions = nextSuggestions(messages, context?.kind, turn, presetSetFor(presets, context?.kind))

  // ── Thread-scoped ask state ──────────────────────────────────────────────
  // These three must be computed before isEmpty / showLanding because both
  // derivations need to distinguish "ask is pending/errored in THIS thread"
  // from "ask is pending/errored in a BACKGROUND thread I navigated away from".
  /**
   * The active-thread ID that the currently in-flight ask was sent from.
   * Captured in dispatch() so the loader, steps, and Stop button are only
   * visible when the user is viewing the originating thread.
   */
  const [askingInThreadId, setAskingInThreadId] = React.useState<string | null>(null)
  /** Ask is running AND the user is still viewing the thread it came from. */
  const askInThisThread = ask.isPending && askingInThreadId === (data?.activeThreadId ?? null)
  /**
   * Ask errored AND the error belongs to the currently viewed thread.
   * A background thread's error must not make an empty destination thread
   * look non-empty (which would hide its starter cards).
   */
  const errInThisThread =
    ask.isError && !ask.isPending && askingInThreadId === (data?.activeThreadId ?? null)

  /** Thread has no messages and no in-flight/errored ask of its own. */
  const isEmpty = messages.length === 0 && !askInThisThread && !errInThisThread
  // History search filters on title + summary; the list can get long fast.
  /** Page one from the server, plus every page the user has loaded since. */
  const loadedThreads = React.useMemo(() => {
    const seen = new Set<string>()
    const out: ThreadSummary[] = []
    for (const t of [...threads, ...(extraPages?.items ?? [])]) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      out.push(t)
    }
    return out
  }, [threads, extraPages])
  const searching = searchTerm.length > 0
  const visibleThreads = searching ? (threadSearch.data?.threads ?? []) : loadedThreads
  /** Cursor for the next page: from the last loaded page, else from page one. */
  const nextCursor = extraPages ? extraPages.cursor : (data?.threadsCursor ?? null)
  const canLoadMore = !searching && Boolean(nextCursor)

  async function loadMoreThreads() {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await fetchThreadPageWithRetry({ cursor: nextCursor })
      setExtraPages((prev) => ({
        items: [...(prev?.items ?? []), ...page.threads],
        cursor: page.nextCursor,
      }))
    } catch (err) {
      toast(conversationActionError("Couldn't load more conversations", err))
    } finally {
      setLoadingMore(false)
    }
  }
  const groups = React.useMemo(() => groupThreads(visibleThreads), [visibleThreads])
  const selectedThreadId = displayedThreadId ?? data?.activeThreadId ?? null
  const open = threads.find((t) => t.id === selectedThreadId) ?? null
  // Switching conversations must not leave a stale rename input editing the
  // newly-opened thread's title.
  React.useEffect(() => {
    setHeaderRenameDraft(null)
  }, [open?.id])
  /** Landing screen over an existing thread — starter questions up front,
   *  the old conversation intact one tap away. Cleared by asking, opening a
   *  conversation, or arriving with a context. */
  const showLanding = freshLanding && !ask.isPending && !errInThisThread
  /**
   * A thread transition is in flight (new conversation starting, or an older
   * one being opened). Rendering the PREVIOUS conversation during this window
   * is what caused the "new conversation briefly shows the old one" flash —
   * the cache still holds the old thread until the response replaces it.
   */
  const switching = transitionPending
  const startingNewConversation =
    switching && displayedThreadId === PENDING_NEW_THREAD

  /**
   * The last question asked in each thread, kept so Retry can resend it.
   *
   * This is keyed by thread because an answer may continue in the background
   * while the user opens another conversation. A page-global question would
   * make the second thread hide its own completed follow-ups.
   */
  const [lastQuestionByThread, setLastQuestionByThread] = React.useState<Record<string, string>>({})
  /** Live pipeline stages for the CURRENT question — reset on every send. */
  const [steps, setSteps] = React.useState<AskStageEvent[]>([])
  /** The done-state steps chip starts collapsed — the answer gets the focus. */
  const [stepsOpen, setStepsOpen] = React.useState(false)
  /** When the current ask was sent — the waiting nudge's clock (WaitingNudge). */
  const [askStartedAt, setAskStartedAt] = React.useState<number | null>(null)
  const lastMunimId = [...messages].reverse().find((m) => m.role === "munim")?.id
  const lastQuestion = data?.activeThreadId ? lastQuestionByThread[data.activeThreadId] ?? "" : ""
  const lastStoredUser = [...messages].reverse().find((m) => m.role === "user")
  const lastStoredAnswer = [...messages].reverse().find((m) => m.role === "munim" && m.answer)
  // A reload has no in-memory question yet, but the latest stored user message
  // is still a safe source for the response-level retry action.
  const retryQuestion = lastQuestion || lastStoredUser?.text || ""
  // Query invalidation runs when the request settles, but the refetch may land
  // a moment later. Do not expose the previous answer's follow-ups during that
  // gap: the current question must be present before its chips can be shown.
  const answerReadyForLastQuestion = Boolean(
    lastQuestion &&
      lastStoredUser?.text === lastQuestion &&
      lastStoredAnswer &&
      new Date(lastStoredAnswer.createdAt).getTime() >= new Date(lastStoredUser.createdAt).getTime(),
  )
  const responseRetryTarget = latestResponseRetryTarget(messages)
  const responseRetryAvailable = canRetryResponse({
    target: responseRetryTarget,
    askInThisThread,
    errInThisThread,
    lastQuestion,
    answerReadyForLastQuestion,
  })
  const activeResponseRetryTarget = responseRetryAvailable ? responseRetryTarget : null

  /**
   * Files picked for the NEXT message. Uploaded at send time, not pick time —
   * uploading on pick would strand orphaned blobs every time someone changes
   * their mind, and the picked list survives a failed send for retry.
   */
  const [pendingFiles, setPendingFiles] = React.useState<File[]>([])
  const [uploading, setUploading] = React.useState(false)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  /** Object preview URLs for picked images; revoked when files change. */
  const previewUrls = React.useMemo(
    () => pendingFiles.map((f) => (isImageFile(f) ? URL.createObjectURL(f) : null)),
    [pendingFiles],
  )
  React.useEffect(
    () => () => previewUrls.forEach((u) => u && URL.revokeObjectURL(u)),
    [previewUrls],
  )

  function pickFiles(list: FileList | File[] | null) {
    if (!list) return
    const incoming = Array.from(list)
    const accepted: File[] = []
    for (const f of incoming) {
      const reason = attachmentRejection(f)
      if (reason) {
        toast(reason)
        continue
      }
      accepted.push(f)
    }
    if (!accepted.length) return
    setPendingFiles((prev) => {
      const merged = [...prev, ...accepted]
      if (merged.length > MAX_ATTACHMENTS) {
        toast(`At most ${MAX_ATTACHMENTS} attachments per message`)
        return merged.slice(0, MAX_ATTACHMENTS)
      }
      return merged
    })
  }

  /**
   * `opts.resumeRunId`: Retry on a failed answer the server checkpointed —
   * the mutation resumes that run first and, when there is nothing to resume
   * or the resume fails, asks the question again (useAsk).
   */
  function send(text: string, responseRetryAttachments?: AttachmentMeta[], opts?: { resumeRunId?: string | null }) {
    // The /skillify and /createskill commands never reach the model — they
    // act on the thread. /createskill takes an optional name: the user's
    // name wins, the LLM still writes the instruction.
    const skillCmd = /^\/(?:skillify|createskill)\b\s*(.*)$/i.exec(text.trim())
    if (skillCmd) {
      setInput("")
      runSkillify(skillCmd[1]?.trim() || undefined)
      return
    }
    const q = text.trim()
    // startThread.isPending: a context arrival's thread creation is still in
    // flight — sending now would land the question in the OLD active thread.
    if (!q || ask.isPending || startThread.isPending || uploading) return
    const bypassComposer = shouldBypassComposerForResponseRetry(responseRetryAttachments)
    const files = bypassComposer ? [] : pendingFiles
    const failedRetryAttachments = attachmentsForFailedRequestRetry({
      question: q,
      failedQuestion: lastQuestion,
      failedAttachments: data?.activeThreadId
        ? lastFailedAttachmentsByThreadRef.current[data.activeThreadId] ?? []
        : [],
    })
    const retryAttachments = responseRetryAttachments ?? failedRetryAttachments
    // The reply target is composer state, same as the text and pending files:
    // a response-retry (resending a failed attempt's exact attachments) reuses
    // that attempt's own request rather than whatever is in the composer now.
    const replyToMessageId = bypassComposer ? undefined : replyTarget?.id
    if (!bypassComposer) {
      setInput("")
      setReplyTarget(null)
    }
    setTurn((t) => t + 1)
    setSteps([])
    setStepsOpen(false)
    setAskStartedAt(Date.now())
    const onStage = (e: AskStageEvent) => setSteps((s) => [...s, e])

    const dispatch = (threadId: string | null, attachments: AttachmentMeta[]) => {
      // A successful send clears the picked files; a failed ask keeps them
      // out of the composer (they're already uploaded) — Retry resends the
      // same question WITHOUT re-uploading, kept separately per thread.
      // Record which thread this ask belongs to so the loader, ThinkingSteps,
      // and Stop button are only visible when the user is viewing that thread.
      const originThreadId = threadId ?? data?.activeThreadId ?? null
      if (originThreadId) lastFailedAttachmentsByThreadRef.current[originThreadId] = attachments
      setAskingInThreadId(originThreadId)
      if (originThreadId) {
        setLastQuestionByThread((previous) => ({ ...previous, [originThreadId]: q }))
      }
      // Fresh abort controller per ask — previous one is already settled.
      const ac = new AbortController()
      askAbortRef.current = ac
      ask.mutate(
        {
          question: q,
          context: null,
          threadId,
          attachments,
          replyToMessageId,
          onStage,
          signal: ac.signal,
          ...(opts?.resumeRunId ? { resumeRunId: opts.resumeRunId } : {}),
        },
        {
          // A completed request now has a persisted user message. Its retry
          // must use that durable message, so clear transient retry state.
          onSuccess: () => {
            if (originThreadId) delete lastFailedAttachmentsByThreadRef.current[originThreadId]
          },
        },
      )
    }

    const uploadThen = async (threadId: string | null) => {
      if (!files.length) {
        dispatch(threadId, retryAttachments)
        return
      }
      setUploading(true)
      try {
        const metas = await uploadAttachments(files)
        setPendingFiles([])
        dispatch(threadId, metas)
      } catch (err) {
        // Upload failed — the question and files both stay in the composer.
        setInput(q)
        toast(err instanceof Error ? err.message : "Couldn't upload the attachments")
      } finally {
        setUploading(false)
      }
    }

    // Failures render inline with a Retry rather than as a toast — a toast
    // disappears, and the user is left staring at a question with no reply.
    // threadId pins this message to the exact conversation being viewed —
    // without it the server has to guess "the active thread," which is what
    // let concurrent conversations for the same account collide (see
    // eval/ask-munim/README.md "Known findings").
    if (freshLanding) {
      // Asking from the landing screen starts a NEW conversation — appending
      // to yesterday's thread from here would be invisible context bleed. Do
      // this even before the initial conversation query resolves: otherwise a
      // null thread ID lets the server choose its historical active thread.
      setFreshLanding(false)
      const intentEpoch = beginThreadIntent()
      setDisplayedThreadId(PENDING_NEW_THREAD)
      newThreadInFlightRef.current = true
      startThread.mutate(null, {
        onSuccess: (state) => {
          const startedThreadId = commitStartedThread(state, intentEpoch)
          if (!startedThreadId) return
          void uploadThen(startedThreadId)
        },
        onError: () => {
          newThreadInFlightRef.current = false
          if (intentEpoch !== intentEpochRef.current) return
          setInput(q)
          setFreshLanding(true)
          setDisplayedThreadId(committedThreadIdRef.current)
          maybeFinalize(intentEpoch)
          toast("Couldn't start a new conversation")
        },
      })
      return
    }
    setFreshLanding(false)
    void uploadThen(data?.activeThreadId ?? null)
  }

  /** Unpersisted failed requests can retry only their own thread's attachments. */
  const lastFailedAttachmentsByThreadRef = React.useRef<Record<string, AttachmentMeta[]>>({})
  /**
   * Abort controller for the currently in-flight ask. A new one is created on
   * every send; calling .abort() drops the SSE connection immediately so the
   * server stops writing (and skips persisting the Munim reply).
   */
  const askAbortRef = React.useRef<AbortController | null>(null)
  /**
   * Set of thread IDs whose resume requests are currently in-flight.
   * Using a Set (not a single ref) so clicking threads A then B both
   * get their own in-flight entry; settling A never clears B's guard.
   */
  const pendingResumesRef = React.useRef<Set<string>>(new Set())
  /**
   * The most recent intent attached to each in-flight target. A second click
   * on the same row does not need a second request; it promotes that existing
   * request to the newer intent generation instead.
   */
  const pendingResumeEpochRef = React.useRef<Map<string, number>>(new Map())
  /**
   * The thread ID the user most recently clicked. Updated on every click,
   * even if a resume for that thread is already pending. After any in-flight
   * resume settles, if the settled thread isn't the last-wanted one AND no
   * other resume for the wanted thread is already in-flight, we fire one
   * more resume to reach the intended state. This implements last-selection-
   * wins even when the network delivers requests out of click order.
   */
  const wantedThreadIdRef = React.useRef<string | null>(null)

  /**
   * Fire a resume request for `threadId` and register its in-flight marker.
   *
   * Uses `mutateAsync` (not `mutate`) so each concurrent call owns its own
   * Promise. TanStack Query's per-call `onSettled` callback passed to `mutate`
   * is only notified for the LAST call on a mutation observer; earlier calls'
   * callbacks are silently dropped, which breaks concurrent resume flows.
   * Attaching `.finally()` directly to the returned Promise guarantees
   * `settleResume` runs for every invocation, regardless of order — which
   * is what makes it safe to treat as the single guaranteed release point.
   */
  function doResume(threadId: string, intentEpoch: number) {
    pendingResumesRef.current.add(threadId)
    pendingResumeEpochRef.current.set(threadId, intentEpoch)
    resumeThread
      .mutateAsync(threadId)
      .then((state) => {
        if (
          pendingResumeEpochRef.current.get(threadId) === intentEpochRef.current &&
          wantedThreadIdRef.current === threadId
        ) {
          commitConversation(state)
        }
      })
      .catch((err) => {
        const isCurrentTarget =
          pendingResumeEpochRef.current.get(threadId) === intentEpochRef.current &&
          wantedThreadIdRef.current === threadId
        // A superseded attempt still has to SETTLE (see .finally); it just must
        // not report its failure over a newer selection the user is waiting on.
        if (!isCurrentTarget) return
        // Do not let a failed resume drive endless corrective retries. Drop the
        // intent, fall back to the conversation actually on screen, and give the
        // user an explicit, retryable error instead of a silent blank pane.
        wantedThreadIdRef.current = null
        setDisplayedThreadId(committedThreadIdRef.current)
        setOpenError({
          threadId,
          message: conversationActionError("Couldn't open that conversation", err),
        })
      })
      // EVERY settlement lands here - success, failure, superseded or not. This
      // is the only guaranteed release point, so nothing above it may return
      // early in a way that skips finalisation.
      .finally(() => settleResume(threadId, intentEpoch))
  }

  /**
   * Commit a New/context start only when it belongs to the latest action.
   * `startedThreadId` is the thread created by the POST, whereas
   * `activeThreadId` is a separately-read snapshot that can be overtaken by a
   * queued resume before the response is assembled.
   */
  function commitStartedThread(state: ConversationState, intentEpoch: number): string | null {
    newThreadInFlightRef.current = false
    if (intentEpoch !== intentEpochRef.current) return null
    commitConversation(state)
    const startedThreadId = state.startedThreadId ?? state.activeThreadId
    wantedThreadIdRef.current = startedThreadId
    setDisplayedThreadId(startedThreadId)
    if (
      state.activeThreadId !== startedThreadId &&
      !pendingResumesRef.current.has(startedThreadId)
    ) {
      doResume(startedThreadId, intentEpoch)
      return startedThreadId
    }
    // Otherwise the started thread is already what the server serves. Release
    // through the shared finalizer, which defers if a resume for this exact
    // thread is still in flight. The old code released only when the pending
    // set was globally empty, so an unrelated in-flight resume left the fence
    // up and its own settlement could not release it either.
    maybeFinalize(intentEpoch)
    return startedThreadId
  }

  /**
   * Called after EVERY resume settles - original, corrective, successful or
   * failed. Settlement has exactly three outcomes, and they are written out
   * rather than left implicit:
   *
   *   CORRECT  - the current target is not this thread and nothing is fetching
   *              it, so last-selection-wins needs one more request.
   *   DEFER    - a resume for the current target is still in flight. It owns
   *              finalisation; releasing here would end "Opening conversation"
   *              while the pane still shows the wrong conversation.
   *   FINALIZE - settlement left no pending resume for the current target.
   *
   * Governing invariant: the finalizer runs exactly when settlement leaves no
   * pending resume for the current target.
   *
   * Termination: CORRECT only fires for a target that is not already pending,
   * and each pass moves one step closer to the user's last intent, so a stable
   * selection stops the loop.
   */
  function settleResume(settledId: string, settledEpoch: number) {
    pendingResumesRef.current.delete(settledId)
    // Clear the marker only if it still describes THIS attempt; a newer click
    // on the same row may have already rebound it to a newer intent.
    if (pendingResumeEpochRef.current.get(settledId) === settledEpoch) {
      pendingResumeEpochRef.current.delete(settledId)
    }

    const intentEpoch = intentEpochRef.current
    const wanted = wantedThreadIdRef.current

    // CORRECT - but never re-fetch what is already on screen.
    if (
      wanted !== null &&
      wanted !== settledId &&
      wanted !== committedThreadIdRef.current &&
      !pendingResumesRef.current.has(wanted)
    ) {
      doResume(wanted, intentEpoch)
      return
    }
    // DEFER and FINALIZE both live in maybeFinalize, which returns early while
    // a resume for the current target is still outstanding.
    maybeFinalize(intentEpoch)
  }

  function openConversation(t: ThreadSummary) {
    // Clear the landing state first: on a fresh landing the active thread is
    // hidden behind the starter screen, and the isActive early-return below
    // would otherwise make clicking it in the rail do nothing.
    if (startThread.isPending) return
    setFreshLanding(false)
    // Record the user's intent BEFORE the isActive guard so that clicking the
    // currently-displayed-as-active thread while a different resume is already
    // in-flight records the intent and triggers a corrective resume when the
    // in-flight one settles. Without this, A→B(in-flight)→A drops the second
    // A click and leaves the user on B.
    const intentEpoch = beginThreadIntent()
    wantedThreadIdRef.current = t.id
    setDisplayedThreadId(t.id)
    if (window.innerWidth < 1024) setHistOpen(false)
    // Already open IN THIS TAB? Compare against the thread this tab is
    // actually displaying - NOT t.isActive.
    //
    // t.isActive is the account-wide active pointer straight off the database
    // row, while data.activeThreadId is this tab's view thread. Per-tab
    // conversations make those two diverge by design: another tab resuming a
    // conversation moves the account pointer without moving this tab. Branching
    // on t.isActive therefore hit a row that looked "already open", returned
    // without dispatching any request, and left the transition raised with
    // nothing in flight to settle it - a permanent "Opening conversation",
    // no error, no retry, surviving reload because the tab pin is restored from
    // sessionStorage. t.isActive remains history metadata for the rail only.
    if (t.id === (data?.activeThreadId ?? null)) {
      maybeFinalize(intentEpoch)
      return
    }
    // Double-tap guard: retain one request, but bind it to the newer intent so
    // its response can commit and release the query fence for this click.
    if (pendingResumesRef.current.has(t.id)) {
      pendingResumeEpochRef.current.set(t.id, intentEpoch)
      return
    }
    doResume(t.id, intentEpoch)
  }

  /**
   * Retry a failed open. The conversation may have been deleted in the
   * meantime, so fall back to clearing the error rather than retrying against
   * a row that no longer exists.
   */
  function retryOpen(threadId: string) {
    const t = threads.find((x) => x.id === threadId)
    if (!t) {
      setOpenError(null)
      return
    }
    openConversation(t)
  }

  /**
   * The one discoverable new-thread action lives in the history rail. The
   * server response replaces the conversation cache with the new empty active
   * thread, so the old thread can never remain selected in the main pane.
   */
  function startNewConversation() {
    if (startThread.isPending) return
    // A late resume from an earlier click must not correct the selection after
    // this new thread wins.
    const intentEpoch = beginThreadIntent()
    wantedThreadIdRef.current = null
    setDisplayedThreadId(PENDING_NEW_THREAD)
    setFreshLanding(false)
    setSteps([])
    setStepsOpen(false)
    newThreadInFlightRef.current = true
    startThread.mutate(null, {
      onSuccess: (state) => {
        if (!commitStartedThread(state, intentEpoch)) return
      },
      onError: (err) => {
        newThreadInFlightRef.current = false
        if (intentEpoch !== intentEpochRef.current) return
        setDisplayedThreadId(committedThreadIdRef.current)
        maybeFinalize(intentEpoch)
        toast(conversationActionError("Couldn't start a new conversation", err))
      },
    })
  }

  function renameThread(t: ThreadSummary, title: string) {
    const trimmed = title.trim()
    if (!trimmed || trimmed === t.title) return
    renameConversation.mutate(
      { id: t.id, title: trimmed },
      {
        // The server may have appended " (2)" etc. to keep titles unique
        // among this account's own conversations — toast what actually saved.
        onSuccess: (state) =>
          toast(`Renamed to “${state.threads?.find((x) => x.id === t.id)?.title ?? trimmed}”`),
        onError: () => toast("Couldn't rename that conversation"),
      },
    )
  }

  function togglePin(t: ThreadSummary) {
    pinConversation.mutate(
      { id: t.id, pinned: !t.pinned },
      {
        onSuccess: () => toast(t.pinned ? `Unpinned “${t.title}”` : `Pinned “${t.title}”`),
        onError: () => toast("Couldn't change that pin"),
      },
    )
  }

  /** Copy one conversation as text — the honest version of "share" until sharing exists. */
  async function copyConversation(t: ThreadSummary) {
    try {
      const r = await fetch(conversationExportUrl(t.id), { credentials: "include" })
      if (!r.ok) throw new Error(String(r.status))
      await navigator.clipboard.writeText(await r.text())
      toast(`Copied “${t.title}”`)
    } catch {
      toast("Couldn't copy that conversation")
    }
  }

  return (
    <div className="relative flex min-h-0 flex-1">
      {/* ── History rail — navigation only ─────────────────────────────── */}
      {histOpen && (
        <button
          type="button"
          aria-label="Close conversations"
          onClick={() => setHistOpen(false)}
          className="absolute inset-0 z-30 bg-black/20 lg:hidden"
        />
      )}
      {histOpen && (
        <aside
          className="absolute inset-y-0 left-0 z-40 flex w-[min(86vw,340px)] shrink-0 flex-col border-r min-h-0 lg:static lg:z-auto lg:w-[var(--ask-rail-width)]"
          style={{
            borderColor: "var(--rule)",
            background: "var(--panel)",
            "--ask-rail-width": `${railWidth}px`,
          } as React.CSSProperties}
        >
          <div
            className="flex items-center gap-1.5 px-4 py-3.5 border-b"
            style={{ borderColor: "var(--rule)" }}
          >
            <button
              onClick={() => setHistOpen(false)}
              title="Collapse conversations"
              aria-label="Collapse conversations"
              className="flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border"
              style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
            >
              <PanelLeftClose className="w-3 h-3" />
            </button>
            <span
              className="flex-1 text-[11px] font-semibold tracking-[0.05em]"
              style={{ color: "var(--mut2)" }}
            >
              CONVERSATIONS
            </span>
          </div>

          <div className="px-2.5 pt-2">
            <input
              value={histQuery}
              onChange={(e) => setHistQuery(e.target.value)}
              placeholder="Search conversations…"
              className="w-full rounded-[9px] border px-2.5 py-1.5 text-[12.5px] outline-none"
              style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
            />
          </div>

          <div className="flex-1 overflow-y-auto min-h-0">
            {/* One deliberate new-thread action lives with conversation
                navigation; the chat header intentionally has none. */}
            <button
              type="button"
              disabled={startThread.isPending || startingNewConversation}
              onClick={startNewConversation}
              aria-busy={startingNewConversation}
              className="mx-1.5 mt-2 flex w-[calc(100%-12px)] items-center gap-2 rounded-[9px] border border-dashed px-2.5 py-2 text-[12.5px] font-medium transition-colors disabled:cursor-wait disabled:opacity-60"
              style={{
                borderColor: startingNewConversation ? "var(--acc)" : "var(--rule2)",
                color: startingNewConversation ? "var(--acc)" : "var(--mut)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "var(--acc)"
                e.currentTarget.style.color = "var(--acc)"
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "var(--rule2)"
                e.currentTarget.style.color = "var(--mut)"
              }}
            >
              {startingNewConversation ? (
                <LoaderCircle className="w-3.5 h-3.5 shrink-0 animate-spin" />
              ) : (
                <Plus className="w-3.5 h-3.5 shrink-0" />
              )}
              {startingNewConversation ? "Starting new conversation…" : "New conversation"}
            </button>
            {searching && threadSearch.isPending ? (
              <p className="text-[12px] px-4 py-3" style={{ color: "var(--mut2)" }}>
                Searching…
              </p>
            ) : visibleThreads.length === 0 ? (
              <p className="text-[12px] px-4 py-3" style={{ color: "var(--mut2)" }}>
                {searching
                  ? "No conversations match."
                  : threads.length === 0
                    ? "No conversations yet."
                    : "No conversations match."}
              </p>
            ) : (
              groups.map(({ group, items }) => (
                <div key={group}>
                  <div
                    className="px-4 pt-3.5 pb-1.5 text-[10px] font-semibold tracking-[0.06em]"
                    style={{ color: "var(--mut2)" }}
                  >
                    {group.toUpperCase()}
                  </div>
                  {items.map((t) => (
                    <ConversationRow
                      key={t.id}
                      thread={{
                        ...t,
                        // During a transition there is no displayed
                        // conversation. Do not leave the old server-active
                        // row highlighted while the main pane is blank.
                        isActive: !showLanding && !switching && t.id === selectedThreadId,
                      }}
                      onOpen={() => openConversation(t)}
                      onTogglePin={() => togglePin(t)}
                      onCopy={() => copyConversation(t)}
                      onDelete={() => setPendingDelete(t)}
                      onRename={(title) => renameThread(t, title)}
                    />
                  ))}
                </div>
              ))
            )}
            {canLoadMore && (
              <button
                type="button"
                onClick={() => void loadMoreThreads()}
                disabled={loadingMore}
                className="w-full text-left px-4 py-3 text-[12px] disabled:opacity-60"
                style={{ color: "var(--mut)" }}
              >
                {loadingMore ? "Loading…" : "Load older conversations"}
              </button>
            )}
          </div>
        </aside>
      )}

      {/* Drag to resize the rail — a working preference, persisted locally.
          Sits OUTSIDE the aside so the aside's border stays clean; invisible
          until hovered. */}
      {histOpen && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize conversations panel"
          className="hidden lg:block w-[5px] shrink-0 cursor-col-resize transition-colors"
          onMouseEnter={(e) => (e.currentTarget.style.background = "var(--rule2)")}
          onMouseLeave={(e) => (e.currentTarget.style.background = "")}
          onPointerDown={(e) => {
            e.preventDefault()
            const startX = e.clientX
            const startW = railWidth
            const move = (ev: PointerEvent) =>
              setRailWidth(Math.min(480, Math.max(200, startW + (ev.clientX - startX))))
            const up = () => {
              window.removeEventListener("pointermove", move)
              window.removeEventListener("pointerup", up)
            }
            window.addEventListener("pointermove", move)
            window.addEventListener("pointerup", up)
          }}
        />
      )}

      {/* ── Open conversation ──────────────────────────────────────────── */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        {/* Conversation chrome stays visible on the landing and thread views so
            collapsing history never removes the control that re-opens it. */}
        <div
          className="px-6 md:px-9 py-2.5 border-b shrink-0"
          style={{ borderColor: "var(--rule)" }}
        >
          <div className="flex items-center gap-2.5 max-w-[820px] w-full mx-auto">
            {!histOpen && (
              <button
                onClick={() => setHistOpen(true)}
                aria-label="Show conversations"
                aria-expanded={false}
                title="Show conversations"
                className="flex items-center justify-center rounded-[9px] border w-[29px] h-[29px] shrink-0"
                style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
              >
                <PanelLeftOpen className="w-3.5 h-3.5" />
              </button>
            )}
            <span className="min-w-0 flex-1">
              {headerRenameDraft !== null && open && !showLanding && !switching ? (
                <input
                  autoFocus
                  value={headerRenameDraft}
                  onChange={(e) => setHeaderRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      renameThread(open, headerRenameDraft)
                      setHeaderRenameDraft(null)
                    }
                    if (e.key === "Escape") setHeaderRenameDraft(null)
                  }}
                  onBlur={() => setHeaderRenameDraft(null)}
                  aria-label="Conversation title"
                  className="block w-full rounded-[7px] border px-1.5 py-0.5 text-[13px] font-medium outline-none"
                  style={{ borderColor: "var(--acc)", background: "var(--surface)", color: "var(--ink)" }}
                />
              ) : (
                <span className="block text-[13px] font-medium truncate">
                  {switching
                    ? startThread.isPending
                      ? "Starting a new conversation…"
                      : "Opening conversation…"
                    : showLanding || !open
                      ? "Ask Munim"
                      : open.title}
                </span>
              )}
              <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                {!switching && open && !showLanding
                  ? `${open.messageCount} message${open.messageCount === 1 ? "" : "s"} · ${relative(open.lastMessageAt)}`
                  : "Ask a new question or open one from history"}
              </span>
            </span>
            {open && !showLanding && !switching && (
              <>
                {/* The rail already carries the one discoverable new-thread
                    action. When it's collapsed on mobile, that action is
                    reachable nowhere else — mirror it here rather than force
                    a trip through "show conversations" first. */}
                {!histOpen && (
                  <button
                    type="button"
                    onClick={startNewConversation}
                    disabled={startThread.isPending || startingNewConversation}
                    aria-label="New conversation"
                    title="New conversation"
                    className="flex items-center justify-center rounded-[9px] border w-[29px] h-[29px] shrink-0 disabled:cursor-wait disabled:opacity-60"
                    style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                  >
                    <SquarePen className="w-3.5 h-3.5" />
                  </button>
                )}
                <ConversationActions
                  thread={open}
                  onTogglePin={() => togglePin(open)}
                  onCopy={() => copyConversation(open)}
                  onDelete={() => setPendingDelete(open)}
                  onRename={() => setHeaderRenameDraft(open.title)}
                />
              </>
            )}
          </div>
        </div>

        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-6 md:px-9 py-7">
          <div className="max-w-[820px] w-full mx-auto">
          {data && conversationError && (
            <div
              role="alert"
              className="mb-4 flex items-center gap-3 rounded-[10px] border px-3 py-2.5 text-[12px]"
              style={{ borderColor: "var(--warn)", background: "var(--surface)", color: "var(--mut)" }}
            >
              <span className="min-w-0 flex-1">
                Munim is reconnecting. Your open conversation is still available.
              </span>
              <button
                type="button"
                disabled={conversationFetching}
                onClick={() => void refetchConversation()}
                className="shrink-0 rounded-[8px] border px-2.5 py-1 font-medium disabled:opacity-60"
                style={{ borderColor: "var(--rule2)", color: "var(--fg)" }}
              >
                {conversationFetching ? "Retrying…" : "Retry"}
              </button>
            </div>
          )}
          {isLoading ? (
            <p className="text-sm" style={{ color: "var(--mut2)" }}>
              Loading conversation…
            </p>
          ) : !data && conversationError ? (
            <div className="animate-rise" role="alert">
              <p className="text-sm" style={{ color: "var(--mut)" }}>
                {conversationError instanceof Error
                  ? conversationError.message
                  : "Couldn't reload this conversation."}
              </p>
              <button
                type="button"
                disabled={conversationFetching}
                onClick={() => void refetchConversation()}
                className="mt-3 rounded-[9px] border px-3 py-1.5 text-[12px] disabled:opacity-60"
                style={{ borderColor: "var(--rule2)", color: "var(--fg)" }}
              >
                {conversationFetching ? "Retrying…" : "Retry"}
              </button>
            </div>
          ) : openError && !askInThisThread ? (
            // A failed open must never leave the pane silently blank. The
            // message stays until the user acts, and Retry re-runs the exact
            // same selection - the incident's transient 503s are retryable.
            <div className="animate-rise">
              <p className="text-sm" style={{ color: "var(--mut)" }}>
                {openError.message}
              </p>
              <div className="flex items-center gap-2 mt-3">
                <button
                  type="button"
                  onClick={() => retryOpen(openError.threadId)}
                  className="text-[12px] rounded-[9px] border px-3 py-1.5"
                  style={{ borderColor: "var(--rule2)", color: "var(--fg)" }}
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => setOpenError(null)}
                  className="text-[12px] px-1.5 py-1.5"
                  style={{ color: "var(--mut2)" }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          ) : switching && !askInThisThread ? (
            // Never show the previous conversation while the switch is in
            // flight — a dedicated transitional state instead of stale content.
            // Exception: if an ask is running in the current thread, show its
            // content instead of the blank transition (the user can see the
            // answer streaming while the new thread switch resolves).
            <div
              className="animate-rise rounded-[12px] border px-4 py-3"
              role="status"
              aria-live="polite"
              aria-busy="true"
              style={{
                borderColor: startingNewConversation ? "var(--acc)" : "var(--rule)",
                background: startingNewConversation ? "var(--acc-soft)" : "var(--surface)",
              }}
            >
              <div className="flex items-center gap-2 text-sm font-medium">
                <LoaderCircle className="h-4 w-4 animate-spin" style={{ color: "var(--acc)" }} />
                {startingNewConversation ? "Starting a new conversation…" : "Opening conversation…"}
              </div>
              <p className="mt-1 text-[12px]" style={{ color: "var(--mut2)" }}>
                {startingNewConversation
                  ? "Creating a fresh space for your next question."
                  : "Loading the selected conversation."}
              </p>
            </div>
          ) : isEmpty || showLanding ? (
            <EmptyState onPick={send} presets={presets} />
          ) : (
            // Keyed on the conversation so switching fades the new thread in
            // rather than hard-cutting between two bodies of text.
            <div key={data?.activeThreadId} className="animate-rise">
              {messages.map((m, mi) => (
                <React.Fragment key={m.id}>
                  {/* Once the answer lands, the thinking auto-collapses into a
                      chip above it — reviewable on tap, out of the way by
                      default so the answer holds the focus. */}
                  {!ask.isPending &&
                    steps.length > 0 &&
                    m.id === lastMunimId &&
                    [...messages].reverse().find((x) => x.role === "user")?.text === lastQuestion && (
                      <ThinkingSteps
                        steps={steps}
                        live={false}
                        open={stepsOpen}
                        onToggle={() => setStepsOpen((o) => !o)}
                      />
                    )}
                  <MessageRow
                    message={m}
                    askedQuestion={messages.slice(0, mi).reverse().find((x) => x.role === "user")?.text}
                    threadContext={data?.activeContext ?? null}
                    repliedToSnippet={
                      m.replyToMessageId
                        ? answerSnippet(messages.find((x) => x.id === m.replyToMessageId))
                        : undefined
                    }
                    onRetry={
                      activeResponseRetryTarget &&
                      !showLanding &&
                      m.id === activeResponseRetryTarget.answerMessageId
                        ? () =>
                            send(
                              activeResponseRetryTarget.question,
                              activeResponseRetryTarget.attachments,
                            )
                        : undefined
                    }
                    followUps={
                      m.id === lastMunimId &&
                      Boolean(m.answer && !askInThisThread && !showLanding) &&
                      (!lastQuestion || answerReadyForLastQuestion)
                        ? suggestions
                        : undefined
                    }
                    onPickSuggestion={send}
                    onReply={setReplyTarget}
                  />
                </React.Fragment>
              ))}
              {/* The question appears the moment it is sent — waiting for the
                  round-trip to show the user their own words reads as the app
                  having swallowed the input. The server copy replaces this row
                  when the answer lands; the guard below hides the optimistic
                  row as soon as the refetched history already contains it
                  (the mutation stays pending through that refetch).
                  Only shown in the thread where the ask was sent — switching to
                  another conversation must not leak this row into its view. */}
              {askInThisThread &&
                lastQuestion &&
                [...messages].reverse().find((m) => m.role === "user")?.text !== lastQuestion && (
                  <div className="py-3.5 border-b" style={{ borderColor: "var(--rule)" }}>
                  <span
                    className="text-[11px] font-semibold tracking-[0.05em]"
                    style={{ color: "var(--mut2)" }}
                  >
                    YOU
                  </span>
                  <div className="mt-1.5 text-[14px] leading-relaxed whitespace-pre-wrap">{lastQuestion}</div>
                </div>
              )}
              {/* Live pipeline steps — every row is a stage that actually ran
                  on the server (SSE), including the planner's own thinking
                  summary. Streams in row by row; collapses when done.
                  Only shown in the thread where the ask originated. */}
              {askInThisThread && steps.length > 0 && <ThinkingSteps steps={steps} live />}
              {/* Dot loader: visible from the moment the ask is sent.
                  The server emits a "reading history" stage event immediately,
                  so the dots are typically followed by the first ThinkingStep
                  within a second. */}
              {askInThisThread && (
                <div className="flex gap-1.5 py-5">
                  {[0, 150, 300].map((d) => (
                    <span
                      key={d}
                      className="w-1.5 h-1.5 rounded-full animate-bounce-dot"
                      style={{ background: "var(--acc)", animationDelay: `${d}ms` }}
                    />
                  ))}
                </div>
              )}
              {/* The waiting heartbeat: nothing while stages keep arriving, a
                  row once ~30s pass with no new one — the guarantee that
                  something visibly moves even through a silent Gemini
                  fallback walk or node retry (WaitingNudge.tsx). */}
              {askInThisThread && askStartedAt && (
                <WaitingNudge since={askStartedAt} lastStageAt={lastStageAtOf(steps)} deadlineMs={deadlineFromSteps(steps)} />
              )}
              {/* Error banner: only shown in the thread where the ask failed.
                  A background thread's error must never surface here. */}
              {errInThisThread && ask.error instanceof DemoAskRefusalError && (
                <DemoAskLimit message={ask.error.message} sampleQuestions={ask.error.sampleQuestions} contactUrl={ask.error.contactUrl} />
              )}
              {errInThisThread && !(ask.error instanceof AskCancelledError) && !(ask.error instanceof DemoAskRefusalError) && (
                <AskFailure
                  message={
                    ask.error instanceof AskError
                      ? ask.error.message
                      : "Munim couldn't answer that right now."
                  }
                  retryable={!(ask.error instanceof AskError) || ask.error.retryable}
                  // A failed run the server checkpointed carries its runId:
                  // Retry resumes it at the node that failed; without one (or
                  // when the resume fails) it asks the question again.
                  onRetry={() =>
                    lastQuestion &&
                    send(lastQuestion, undefined, {
                      resumeRunId: ask.error instanceof AskError ? ask.error.runId : null,
                    })
                  }
                />
              )}
              {returnTo && context?.kind === "pulse" && context.ref && !ask.isPending && (
                <ReturnToPulseBar
                  pulseId={context.ref}
                  pulseLabel={context.label ?? "the pulse"}
                  lastAnswer={[...messages].reverse().find((m) => m.answer)?.answer ?? null}
                  lastQuestion={retryQuestion || null}
                  replaceTarget={replaceTarget}
                  addPulseCard={addPulseCard}
                  replacePulseCard={replacePulseCard}
                  onDone={() => {
                    const dest = returnTo
                    setReturnTo(null)
                    setReplaceTarget(null)
                    navigate(dest)
                  }}
                />
              )}
              {/* Draft round trip (rule 13): the pulse doesn't exist yet, so
                  the new card is appended to the sessionStorage draft, not
                  posted anywhere. */}
              {returnTo && context?.kind === "pulse-draft" && context.ref && !ask.isPending && (
                <ReturnToDraftBar
                  draftKey={context.ref}
                  draftLabel={context.label ?? "the pulse"}
                  lastAnswer={[...messages].reverse().find((m) => m.answer)?.answer ?? null}
                  onDone={() => {
                    const dest = returnTo
                    setReturnTo(null)
                    navigate(dest)
                  }}
                />
              )}
            </div>
          )}
          </div>
        </div>

        {/* ── Composer ─────────────────────────────────────────────────── */}
        <div
          className="border-t px-6 md:px-9 pt-3.5 pb-4 shrink-0"
          style={{ borderColor: "var(--rule)", background: "var(--panel)" }}
        >
          <div className="max-w-[820px] w-full mx-auto">
          {/* Both the context chip and the follow-up suggestions belong to the
              open conversation — on the landing screen they'd be yesterday's
              thread leaking into a fresh start. */}
          {context && !showLanding && (
            <div
              className="inline-flex items-center gap-2 rounded-full px-3 py-1.5 mb-2.5 text-[12px] font-medium"
              style={{ background: "var(--acc-soft)", color: "var(--acc)" }}
            >
              <MunimGlyph size={11} />
              <span>
                {context.kind === "new-board"
                  ? "New board"
                  : context.kind === "pulse-draft"
                    ? `New pulse · ${context.label}`
                    : `${context.kind[0]!.toUpperCase()}${context.kind.slice(1)} · ${context.label}`}
              </span>
              <button
                onClick={() => {
                  // Detach, don't abandon (30-Aug): the context already rode
                  // into the earlier messages, so the ✕ only stops attaching
                  // it to future turns — the conversation continues in place.
                  const id = tabThreadId ?? data?.activeThreadId
                  if (id) detachContext.mutate(id, { onError: () => toast("Couldn't remove the context") })
                }}
                disabled={detachContext.isPending}
                aria-label="Detach context"
                className="opacity-70"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Reply quote chip — the older message the next question follows
              up on (whatsapp-ask-munim-plan §3.4). Dismissible; sending
              clears it automatically (see send()). */}
          {replyTarget && (
            <div
              className="flex items-center gap-2 rounded-[10px] border pl-2.5 pr-2 py-1.5 text-[12px] mb-2.5"
              style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
              data-testid="reply-chip"
            >
              <CornerUpLeft className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--acc)" }} />
              <span className="shrink-0" style={{ color: "var(--mut2)" }}>
                Replying to:
              </span>
              <span className="truncate flex-1" title={replyTarget.snippet}>
                {replyTarget.snippet}
              </span>
              <button
                onClick={() => setReplyTarget(null)}
                aria-label="Cancel reply"
                title="Cancel reply"
                style={{ color: "var(--mut2)" }}
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Picked files preview — removable until sent. Images show a real
              thumbnail; spreadsheets a labelled chip. */}
          {pendingFiles.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap mb-2.5">
              {pendingFiles.map((f, i) => (
                <span
                  key={`${f.name}-${i}`}
                  className="inline-flex items-center gap-2 rounded-[10px] border pl-1.5 pr-2 py-1.5 text-[12px]"
                  style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
                  data-testid={`chip-attachment-${i}`}
                >
                  {previewUrls[i] ? (
                    <img
                      src={previewUrls[i]!}
                      alt={f.name}
                      className="w-7 h-7 rounded-[6px] object-cover"
                    />
                  ) : (
                    <FileSpreadsheet className="w-4 h-4 ml-1" style={{ color: "var(--acc)" }} />
                  )}
                  <span className="max-w-[180px] truncate">{f.name}</span>
                  <span style={{ color: "var(--mut2)" }}>
                    {f.size >= 1024 * 1024
                      ? `${(f.size / 1024 / 1024).toFixed(1)} MB`
                      : `${Math.max(1, Math.round(f.size / 1024))} KB`}
                  </span>
                  <button
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setPendingFiles((prev) => prev.filter((_, j) => j !== i))}
                    disabled={uploading}
                    style={{ color: "var(--mut2)" }}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div
            data-tour="ask-composer"
            className="rounded-[14px] border px-3.5 pt-3 pb-2.5"
            style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/jpeg,image/png,image/gif,image/webp,.csv,.xlsx,.xls"
              className="hidden"
              data-testid="input-attachments"
              onChange={(e) => {
                pickFiles(e.target.files)
                e.target.value = ""
              }}
            />
            <SuggestableTextarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (mentionMatches.length > 0 && (e.key === "Enter" || e.key === "Tab")) {
                  e.preventDefault()
                  setInput(applyMention(input, mentionMatches[0]!))
                  return
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault()
                  send(input)
                }
              }}
              onPaste={(e) => {
                // Screenshots land here — pasting an image from the clipboard
                // attaches it instead of silently doing nothing.
                const files = Array.from(e.clipboardData?.files ?? [])
                if (files.length) {
                  e.preventDefault()
                  pickFiles(files)
                }
              }}
              placeholder={composerHintFor(hintIndex, presets != null)}
              suggestion={suggestions.questions[0]}
              onAcceptSuggestion={setInput}
              aria-label="Ask Munim a question"
              data-testid="input-question"
              className="w-full min-h-[43px] border-0 px-0 py-0 text-[14.5px] leading-[22px] outline-none"
              style={{
                background: "transparent",
                color: "var(--ink)",
              }}
            />
            {mentionMatches.length > 0 && (
              <div
                className="mt-1 rounded-[10px] border overflow-hidden"
                style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
                data-testid="skill-mentions"
              >
                {mentionMatches.map((skill, i) => (
                  <button
                    key={skill.id}
                    onClick={() => setInput(applyMention(input, skill))}
                    data-testid={`mention-${skill.id}`}
                    className="w-full text-left px-3 py-1.5 text-[12.5px] flex items-baseline gap-2"
                    style={{ background: i === 0 ? "var(--hov)" : "transparent" }}
                  >
                    <span className="font-medium shrink-0">@{skill.name}</span>
                    <span className="truncate text-[11px]" style={{ color: "var(--mut2)" }}>
                      {skill.prompt}
                    </span>
                  </button>
                ))}
                <div className="px-3 py-1 text-[10.5px] border-t" style={{ color: "var(--mut2)", borderColor: "var(--rule)" }}>
                  Enter inserts the top match — the instruction lands in the box before you send.
                </div>
              </div>
            )}
            <div className="mt-2 flex items-center justify-between gap-2">
              <ComposerPlusMenu
                disabled={ask.isPending || uploading}
                skills={skillsQuery.data?.skills ?? []}
                canSkillify={Boolean(data?.activeThreadId && (data?.messages.length ?? 0) > 0)}
                skillifyPending={skillify.isPending}
                onPickFiles={() => fileInputRef.current?.click()}
                onUseSkill={(skill) => {
                  // Transparent by design: the prompt lands IN the composer,
                  // editable, never fired invisibly.
                  setInput(skill.prompt)
                }}
                onSkillify={runSkillify}
                onDeleteSkill={(skill) =>
                  deleteSkill.mutate(
                    { id: skill.id },
                    { onSuccess: () => toast(`Deleted skill “${skill.name}”`) },
                  )
                }
              />
              {askInThisThread ? (
                // Stop is only offered in the thread that originated the ask.
                // Switching to another thread lets the answer continue silently.
                <button
                  onClick={() => {
                    askAbortRef.current?.abort()
                    ask.reset()
                  }}
                  data-testid="button-cancel"
                  aria-label="Cancel answer"
                  title="Cancel answer"
                  className="shrink-0 rounded-[10px] px-4 py-2 text-[13px] font-medium flex items-center gap-2"
                  style={{ background: "var(--surface)", border: "1px solid var(--rule2)", color: "var(--ink)" }}
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Stop
                </button>
              ) : (
                <button
                  onClick={() => send(input)}
                  // ask.isPending covers the background-answer case: the user
                  // cannot start a second concurrent ask from a different thread.
                  disabled={!input.trim() || uploading || ask.isPending || startThread.isPending}
                  data-testid="button-send"
                  className="rounded-[10px] px-5 py-2 text-[13px] font-medium disabled:opacity-50"
                  style={{ background: "var(--acc)", color: "#fff" }}
                >
                  {uploading ? "Uploading…" : "Ask"}
                </button>
              )}
            </div>
          </div>

          </div>
        </div>
      </div>

      {/* Deleting a conversation is not undoable, and it is not the browser's
          job to ask — same in-app pattern as deleting a pulse. */}
      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(v) => !v && setPendingDelete(null)}
      >
        <AlertDialogContent
          className="sm:max-w-[440px]"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription style={{ color: "var(--mut)" }}>
              This will permanently remove{" "}
              <span style={{ color: "var(--ink)" }}>{pendingDelete?.title}</span> and its{" "}
              {pendingDelete?.messageCount} message
              {pendingDelete?.messageCount === 1 ? "" : "s"}. Other conversations are untouched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteConversation.isPending}
              style={{ background: "var(--neg)", color: "#fff" }}
              onClick={() => {
                const target = pendingDelete
                if (!target) return
                deleteConversation.mutate(target.id, {
                  onSuccess: () => toast(`Deleted “${target.title}”`),
                  onError: () => toast("Couldn't delete that conversation"),
                  onSettled: () => setPendingDelete(null),
                })
              }}
            >
              {deleteConversation.isPending ? "Deleting…" : "Delete conversation"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ── Pieces ────────────────────────────────────────────────────────────────────

/**
 * A failed question.
 *
 * Deliberately NOT a Munim message. The failure used to come back as a normal
 * answer — stored in history, rendered in an answer card, with actions offering
 * to pin "I ran into a problem…" to a board. This is chrome, not content: it
 * carries no answer actions and disappears the moment a retry succeeds.
 */
function AskFailure({
  message,
  retryable,
  onRetry,
}: {
  message: string
  retryable: boolean
  onRetry: () => void
}) {
  return (
    <div
      className="my-3.5 flex items-start gap-3 rounded-[12px] border px-4 py-3"
      style={{
        borderColor: "color-mix(in srgb, var(--neg) 35%, transparent)",
        background: "color-mix(in srgb, var(--neg) 7%, transparent)",
      }}
    >
      <AlertCircle className="w-4 h-4 mt-[1px] shrink-0" style={{ color: "var(--neg)" }} />
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{message}</div>
        <div className="text-[11.5px] mt-0.5" style={{ color: "var(--mut2)" }}>
          Your question is still here — nothing was saved as an answer.
        </div>
      </div>
      {retryable && (
        <button
          onClick={onRetry}
          className="shrink-0 flex items-center gap-1.5 rounded-[9px] border px-2.5 py-1 text-[12px]"
          style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
        >
          <RefreshCw className="w-3 h-3" />
          Retry
        </button>
      )}
    </div>
  )
}

/**
 * The other half of "Ask Munim to create a card" (PulseComposer.tsx).
 *
 * Arriving here carries `returnTo` — the pulse to go back to — but attaching
 * the card is still an explicit click, not a silent side effect the moment an
 * answer lands. Only shows once the planner has actually matched a registered
 * report type; before that there's nothing real to attach yet.
 */
function ReturnToPulseBar({
  pulseId,
  pulseLabel,
  lastAnswer,
  lastQuestion,
  replaceTarget,
  addPulseCard,
  replacePulseCard,
  onDone,
}: {
  pulseId: string
  pulseLabel: string
  lastAnswer: StoredMessage["answer"]
  lastQuestion: string | null
  /** Set when the journey started from a specific card's "Refine with Munim". */
  replaceTarget: { cardId: string; title: string; kind?: string } | null
  addPulseCard: ReturnType<typeof useAddPulseCard>
  replacePulseCard: ReturnType<typeof useReplacePulseCard>
  onDone: () => void
}) {
  const reportType = lastAnswer?.matchedReportType
  const reportName = lastAnswer?.matchedReportName ?? "this card"

  /**
   * What attaching (or replacing with) this answer writes.
   *
   * A registry-matched answer becomes a report card; anything else becomes an
   * answer card carrying the same {question, answer} recipe AnswerCard's own
   * "Add to a pulse…" stores — one spec shape, whichever door it comes in by.
   * Replace mode accepts both; append mode keeps its report-only behaviour,
   * because appending recipes already has a home on the answer itself.
   */
  const cardBody = reportType
    ? { title: reportName, reportType }
    : lastAnswer
      ? {
          title: (lastQuestion || "Ask Munim card").slice(0, 80),
          kind: "answer" as const,
          cardSpec: { kind: "answer", question: lastQuestion ?? "", answer: lastAnswer, entityRow: null },
        }
      : null

  if (!cardBody) return null
  if (!replaceTarget && !reportType) return null

  const busy = addPulseCard.isPending || replacePulseCard.isPending

  return (
    /* Compact on purpose (30-Aug: the old two-paragraph banner was "too
       big") — what the replacement looks like is the answer directly ABOVE
       this bar, so the bar only names the action. The template caution
       shrinks to one clause. */
    <div
      className="my-3 flex items-center gap-2.5 rounded-[10px] border px-3 py-2 flex-wrap"
      style={{ borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 6%, transparent)" }}
    >
      <div className="min-w-0 flex-1 text-[12.5px]">
        {replaceTarget ? (
          <>
            Replace <strong>“{replaceTarget.title}”</strong> in {pulseLabel} with the answer above?
            {replaceTarget.kind === "tile" && (
              <span className="block text-[11px]" style={{ color: "var(--warn)" }}>
                Swaps the built-in template for this simpler card.
              </span>
            )}
          </>
        ) : (
          <>
            Attach “{reportName}” to <strong>{pulseLabel}</strong>?
          </>
        )}
      </div>
      {replaceTarget && (
        <button
          onClick={() =>
            replacePulseCard.mutate(
              { id: pulseId, cardId: replaceTarget.cardId, ...cardBody },
              {
                onSuccess: () => {
                  toast(`Replaced “${replaceTarget.title}” in ${pulseLabel}`)
                  onDone()
                },
                // The server refuses registry and delivery-wired cards with the
                // reason; show it rather than a generic shrug.
                onError: (err) => toast(err instanceof Error ? err.message : "Couldn't replace that card"),
              },
            )
          }
          disabled={busy}
          className="shrink-0 rounded-[9px] border px-2.5 py-1 text-[12px]"
          style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
        >
          {replacePulseCard.isPending ? "Replacing…" : "Replace & return →"}
        </button>
      )}
      <button
        onClick={() =>
          addPulseCard.mutate(
            { id: pulseId, ...cardBody },
            {
              onSuccess: () => {
                toast(`Added “${cardBody.title}” to ${pulseLabel}`)
                onDone()
              },
              onError: () => toast("Couldn't attach that card"),
            },
          )
        }
        disabled={busy}
        className="shrink-0 rounded-[9px] border px-2.5 py-1 text-[12px]"
        style={
          replaceTarget
            ? { borderColor: "var(--rule2)", color: "var(--mut)" }
            : { borderColor: "var(--acc)", color: "var(--acc)" }
        }
      >
        {addPulseCard.isPending ? "Adding…" : replaceTarget ? "Add as a new card instead" : "Add & return to pulse →"}
      </button>
    </div>
  )
}

/**
 * Draft variant of ReturnToPulseBar (rule 13): the pulse this card is
 * headed for doesn't exist server-side yet, so "adding" it means writing to
 * the sessionStorage draft (features/pulse/draft.ts), not a POST — nothing
 * here can fail on the network.
 */
function ReturnToDraftBar({
  draftKey,
  draftLabel,
  lastAnswer,
  onDone,
}: {
  draftKey: string
  draftLabel: string
  lastAnswer: StoredMessage["answer"]
  onDone: () => void
}) {
  const reportType = lastAnswer?.matchedReportType
  const reportName = lastAnswer?.matchedReportName ?? "this card"

  if (!reportType) return null

  return (
    <div
      className="my-3.5 flex items-center gap-3 rounded-[12px] border px-4 py-3"
      style={{ borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 6%, transparent)" }}
    >
      <div className="min-w-0 flex-1 text-[13px]">
        Add “{reportName}” to <strong>{draftLabel}</strong>?
      </div>
      <button
        onClick={() => {
          const updated = updateDraft(draftKey, (d) => ({
            ...d,
            cards: [...d.cards, { title: reportName, kind: "report" as const, reportType }],
          }))
          if (!updated) {
            toast("That draft is gone — start again from the pulse page")
            return
          }
          toast(`Added “${reportName}” to ${draftLabel}`)
          onDone()
        }}
        className="shrink-0 rounded-[9px] border px-2.5 py-1 text-[12px]"
        style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
      >
        Add & return to pulse →
      </button>
    </div>
  )
}

/**
 * The actions that belong to one conversation.
 *
 * Shared by the open-conversation header and each row's ⋯ menu so the two can
 * never offer different things. Export hits the per-conversation endpoint —
 * downloading the whole history from here would hand over far more than asked.
 */
function ConversationActions({
  thread,
  onTogglePin,
  onCopy,
  onDelete,
  onRename,
  align = "end",
}: {
  thread: ThreadSummary
  onTogglePin: () => void
  onCopy: () => void
  onDelete: () => void
  onRename: () => void
  align?: "start" | "end"
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={`Actions for ${thread.title}`}
          className="flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border shrink-0"
          style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal className="w-3.5 h-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-52">
        <DropdownMenuItem onClick={onRename}>
          <Pencil className="w-3.5 h-3.5" /> Rename conversation
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onTogglePin}>
          {thread.pinned ? (
            <>
              <PinOff className="w-3.5 h-3.5" /> Unpin conversation
            </>
          ) : (
            <>
              <Pin className="w-3.5 h-3.5" /> Pin conversation
            </>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={conversationExportUrl(thread.id)} download>
            <Download className="w-3.5 h-3.5" /> Download this conversation
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onCopy}>
          <Copy className="w-3.5 h-3.5" /> Copy as text
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onDelete} style={{ color: "var(--neg)" }}>
          <Trash2 className="w-3.5 h-3.5" /> Delete conversation
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A row in the list. One click opens the conversation — there is no second step. */
function ConversationRow({
  thread,
  onOpen,
  onTogglePin,
  onCopy,
  onDelete,
  onRename,
}: {
  thread: ThreadSummary
  onOpen: () => void
  onTogglePin: () => void
  onCopy: () => void
  onDelete: () => void
  onRename: (title: string) => void
}) {
  const active = thread.isActive
  // Inline rename, local to the row. null = not renaming; a string = the
  // draft being typed. Mirrors BoardChrome's title-edit pattern.
  const [renameDraft, setRenameDraft] = React.useState<string | null>(null)

  return (
    <div
      className="group flex items-start gap-1.5 px-2.5 py-2 mx-1.5 rounded-[9px] cursor-pointer transition-colors"
      style={{ background: active ? "var(--acc-soft)" : undefined }}
      // The click handler lives ONLY on the inner button. Having it here too
      // meant one click bubbled into TWO onOpen calls in the same tick —
      // both fired before isPending updated, so every open raced two resume
      // requests against each other (visible as doubled POSTs in the logs,
      // and as the intermittent "couldn't open that conversation").
      onMouseEnter={(e) => {
        if (!active) e.currentTarget.style.background = "var(--hov)"
      }}
      onMouseLeave={(e) => {
        if (!active) e.currentTarget.style.background = ""
      }}
    >
      {renameDraft !== null ? (
        // Not a <button> — an <input> can't nest inside one — so the click
        // guard that keeps the rest of the row from opening the conversation
        // has to live here instead.
        <div className="min-w-0 flex-1" onClick={(e) => e.stopPropagation()}>
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                onRename(renameDraft)
                setRenameDraft(null)
              }
              if (e.key === "Escape") setRenameDraft(null)
            }}
            onBlur={() => setRenameDraft(null)}
            aria-label="Conversation title"
            className="block w-full rounded-[7px] border px-1.5 py-0.5 text-[12.5px] font-medium outline-none"
            style={{ borderColor: "var(--acc)", background: "var(--surface)", color: "var(--ink)" }}
          />
          <span className="block text-[10px] mt-1" style={{ color: "var(--mut2)" }}>
            {relative(thread.lastMessageAt)} · {thread.messageCount} message
            {thread.messageCount === 1 ? "" : "s"}
          </span>
        </div>
      ) : (
        <button
          onClick={onOpen}
          className="min-w-0 flex-1 text-left"
          aria-current={active ? "true" : undefined}
        >
          <span className="flex items-center gap-1.5">
            {thread.pinned && (
              <Pin className="w-2.5 h-2.5 shrink-0 fill-current" style={{ color: "var(--acc)" }} />
            )}
            <span
              className="block text-[12.5px] font-medium leading-snug line-clamp-1"
              style={{ color: active ? "var(--acc)" : "var(--ink)" }}
            >
              {thread.title}
            </span>
          </span>
          {/* Title + time · message-count only — no preview snippet. Roughly
              doubles how many conversations fit in the rail without scrolling. */}
          <span className="block text-[10px] mt-0.5" style={{ color: "var(--mut2)" }}>
            {relative(thread.lastMessageAt)} · {thread.messageCount} message
            {thread.messageCount === 1 ? "" : "s"}
          </span>
        </button>
      )}

      {/* Pin gets its own control rather than living only in the ⋯ menu.
          Grouping by Pinned is invisible until something is pinned, so burying
          the only way to pin made the whole feature read as missing. A pinned
          row keeps its control visible; unpinned ones reveal on hover. */}
      <span
        className={cn(
          "shrink-0 flex items-center gap-0.5 transition-opacity",
          thread.pinned
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 focus-within:opacity-100",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={onTogglePin}
              aria-label={thread.pinned ? `Unpin ${thread.title}` : `Pin ${thread.title}`}
              aria-pressed={thread.pinned}
              className="flex items-center justify-center w-[24px] h-[24px] rounded-[8px]"
              style={{ color: thread.pinned ? "var(--acc)" : "var(--mut2)" }}
            >
              <Pin className={cn("w-3 h-3", thread.pinned && "fill-current")} />
            </button>
          </TooltipTrigger>
          <TooltipContent>{thread.pinned ? "Unpin" : "Pin to top"}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={onDelete}
              aria-label={`Delete ${thread.title}`}
              className="flex items-center justify-center w-[24px] h-[24px] rounded-[8px]"
              style={{ color: "var(--mut2)" }}
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </TooltipTrigger>
          <TooltipContent>Delete</TooltipContent>
        </Tooltip>
        <ConversationActions
          thread={thread}
          onTogglePin={onTogglePin}
          onCopy={onCopy}
          onDelete={onDelete}
          onRename={() => setRenameDraft(thread.title)}
          align="start"
        />
      </span>
    </div>
  )
}

function EmptyState({ onPick, presets }: { onPick: (q: string) => void; presets?: AskPresets | null }) {
  const starters = suggestionsFor("none", 0, presetSetFor(presets, "none"))
  return (
    <div className="max-w-[680px] animate-rise">
      <h1
        className="mt-4 font-semibold"
        style={{ fontSize: "clamp(24px, 2.6vw, 32px)", lineHeight: 1.12, letterSpacing: "-0.02em" }}
      >
        What do you want to know?
      </h1>
      <p className="mt-2.5 text-[14px] leading-relaxed max-w-[540px]" style={{ color: "var(--mut)" }}>
        Each question starts its own conversation. Any answer can be pinned to a board or
        scheduled as a pulse.
      </p>
      <div
        className="mt-6 grid gap-3"
        style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(250px, 100%), 1fr))" }}
      >
        {starters.map((s) => (
          <button
            key={s}
            onClick={() => onPick(s)}
            className="text-left rounded-xl border p-4 transition-all"
            style={{
              background: "var(--surface)",
              borderColor: "var(--rule)",
              boxShadow: "var(--shadow-sm)",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.borderColor = "var(--acc)")}
            onMouseLeave={(e) => (e.currentTarget.style.borderColor = "var(--rule)")}
          >
            <MunimGlyph size={15} className="text-[var(--acc)]" />
            <div className="mt-2.5 text-[13px] font-medium leading-snug">{s}</div>
          </button>
        ))}
      </div>
    </div>
  )
}
