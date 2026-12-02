/**
 * Edit-with-Munim — the shared in-place editing chat panel.
 *
 * `EditChatPanel` is the shell every host reuses (boards, pulses): one
 * conversation per entity (thread id persisted per key), rendered either as
 * a slide-over sheet or the Studio dock the page reflows beside, answers with
 * an inline proposal slot. Nothing mutates until the user approves — the
 * consumers wire Approve to their ordinary REST endpoints.
 *
 * Lifted out of features/boards (Pulse Studio, 2-Sep): the pulse dock is the
 * board dock — same header, composer, history and context strip. What differs
 * per host is a prop, never a fork.
 */
import { useEffect, useImperativeHandle, useRef, useState, type MutableRefObject, type ReactNode } from "react"
import { Clock, Eraser, MessageSquarePlus, X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { SuggestableTextarea } from "@/components/ui/suggestable-textarea"
import { MunimGlyph } from "@/components/MunimGlyph"
import { ThinkingSteps } from "@/features/ask/components/ThinkingSteps"
import { WaitingNudge, deadlineFromSteps, lastStageAtOf } from "@/features/ask/components/WaitingNudge"
import { useAsk, AskError, type AskAnswer, type AskStageEvent, type MsgContext } from "@/features/ask/api"
import { ComposerPlusMenu } from "@/features/ask/components/ComposerPlusMenu"
import {
  attachmentRejection,
  uploadAttachments,
  MAX_ATTACHMENTS,
  type AttachmentMeta,
} from "@/features/ask/api"
import { useSkills, useSkillify, useDeleteSkill } from "@/features/ask/skills-api"
import { applyMention, atTokenOf, matchSkills } from "@/features/ask/skill-mentions"
import { HINT_ROTATE_MS } from "@/features/ask/composer-hints"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/** "undo that" / "revert" / "roll back" typed in the dock — a version move
 *  handled in code, never sent to the model. Exported for tests. */
export const UNDO_COMMAND_RE =
  /^(?:please\s+)?(?:undo(?:\s+(?:that|this|it|the\s+last(?:\s+change)?|last(?:\s+change)?))?|revert(?:\s+(?:that|this|it|the\s+last(?:\s+change)?))?|roll\s*back)\s*[.!]?$/i

/** One server thread's messages, mapped to the dock's shape. Restored
 *  messages render read-only (no proposal slot) — see PanelMessage.restored. */
async function fetchThreadMessages(threadId: string): Promise<PanelMessage[]> {
  const r = await fetch(`${BASE}/api/conversation?threadId=${encodeURIComponent(threadId)}`, {
    credentials: "include",
  })
  if (!r.ok) throw new Error(String(r.status))
  const j = (await r.json()) as {
    messages?: { role: string; text: string; answer?: AskAnswer | null }[]
  }
  return (j.messages ?? []).map((s) => ({
    role: s.role === "user" ? ("user" as const) : ("munim" as const),
    text: s.text ?? "",
    answer: s.answer ?? undefined,
    restored: true,
  }))
}

function relTime(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000))
  if (mins < 60) return `${mins}m`
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h`
  return `${Math.round(mins / (60 * 24))}d`
}

interface DockThread {
  id: string
  title: string
  preview: string | null
  lastMessageAt: string
}

export interface PanelMessage {
  role: "user" | "munim"
  text: string
  answer?: AskAnswer
  /** Set once this message's proposal has been applied. */
  applied?: boolean
  dismissed?: boolean
  /** Rehydrated from the server thread after a page refresh — readable
   * history, but no live proposal block: the board may have changed since,
   * and re-applying a stale proposal would double a tile. */
  restored?: boolean
  /** The SSE stage trail that produced this answer — rendered collapsed
   * above the message, same as the Ask page. */
  steps?: AskStageEvent[]
  /** The context the question was asked under — consumers scope their
   * proposal slot by it (a card-scoped answer previews on THAT card). */
  context?: MsgContext | null
  /** A host-posted note, not a model turn (the amber follow-through after an
   * approve, "N cards added since the phone layout"). */
  note?: "warn" | "info"
  /** Chips under a note — "Redraw card 01 now" / "Keep it". */
  actions?: { label: string; onClick: () => void }[]
}

/** What a host can drive from outside the panel — the entry points that
 *  pre-fill or send, and notes Munim posts without a model turn. */
export interface EditChatPanelHandle {
  /** Put text in the composer, cursor at the end, nothing sent. */
  seedComposer: (text: string) => void
  /** Send text as if the user typed it (goes through commandIntercept first). */
  submit: (text: string) => void
  /** Append a Munim note to the thread. */
  postNote: (text: string, opts?: { tone?: "warn" | "info"; actions?: { label: string; onClick: () => void }[] }) => void
}

export interface ProposalSlotApi {
  /** Flip the message to applied and toast `label`; when `undo` is given the
   *  toast carries a clickable Undo action (a spec-version move). */
  markApplied: (label: string, undo?: () => void) => void
  markDismissed: () => void
}

export function EditChatPanel({
  context,
  threadKey,
  title,
  description,
  emptyHint,
  open,
  onOpenChange,
  proposalSlot,
  commandIntercept,
  overflowMenu,
  variant = "sheet",
  contextLabel,
  hints,
  initialMessages,
  historyRef,
  promptChips,
  onWidenContext,
  widenLabel = "whole pulse",
  handleRef,
}: {
  context: MsgContext
  threadKey: string
  title: string
  description: string
  emptyHint: ReactNode
  open: boolean
  onOpenChange: (v: boolean) => void
  /**
   * "sheet" = the original slide-over. "dock" = the Studio posture (B5):
   * a right rail the caller places in its own layout, so the board grid
   * REFLOWS beside it instead of being covered.
   */
  variant?: "sheet" | "dock"
  /** The "In context:" chip — a tile's title, or "Whole board". */
  contextLabel?: string
  /** Rotating composer placeholders (the dock teaches its own magic words). */
  hints?: readonly string[]
  /** Seed messages — thread rehydration and tests. */
  initialMessages?: PanelMessage[]
  /** Context ref whose past conversations the history menu lists (a board's
   *  slug). Omitting it hides the history and ⋮ controls. */
  historyRef?: string
  /** Default prompts as chips above the composer, set by context; clicking
   *  one sends it. */
  promptChips?: readonly string[]
  /** Renders the dotted "whole pulse" link at the right of the context strip —
   *  widens the context without clearing the thread. */
  onWidenContext?: () => void
  widenLabel?: string
  /** Imperative handle for hosts: seed/submit the composer, post notes. */
  handleRef?: MutableRefObject<EditChatPanelHandle | null>
  /** Renders the inline preview/approve block under a munim message. `all`
   * is the whole conversation so far — consumers use it to decide how many
   * design variants to offer (one on a first pass, the full set in a loop). */
  proposalSlot: (m: PanelMessage, idx: number, api: ProposalSlotApi, all: PanelMessage[]) => ReactNode | null
  /** Deterministic chat commands ("undo that") — return a reply promise to
   * handle the message in code and skip the model, null to let the ask
   * pipeline have it. The reply lands in the thread as a Munim message. */
  commandIntercept?: (question: string) => Promise<string> | null
  /** The dock header's ⋮ menu (board-specific extras). Receives the live
   * thread id and the thread-switcher so Summarize-and-continue can land in
   * its freshly seeded conversation. */
  overflowMenu?: (api: { threadId: string | null; pickThread: (id: string) => Promise<void> }) => ReactNode
}) {
  const [messages, setMessages] = useState<PanelMessage[]>(initialMessages ?? [])
  const [input, setInput] = useState("")
  const [threadId, setThreadId] = useState<string | null>(() => localStorage.getItem(threadKey))

  // A page refresh kept the thread id (localStorage) but lost the messages
  // (component state) — the dock came back empty while the SERVER still had
  // the whole conversation (Abhishek, 31-Aug). Rehydrate once from the
  // conversation the thread id names; a dead id is cleared so the next ask
  // starts a fresh thread instead of 404ing forever.
  useEffect(() => {
    if (!threadId || (initialMessages?.length ?? 0) > 0) return
    let cancelled = false
    ;(async () => {
      try {
        const restored = await fetchThreadMessages(threadId)
        if (cancelled || !restored.length) return
        // a send racing the rehydrate wins — live state beats history
        setMessages((m) => (m.length > 0 ? m : restored))
      } catch {
        if (!cancelled) {
          localStorage.removeItem(threadKey)
          setThreadId(null)
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // mount-only by design: rehydration is a refresh concern, not a live one
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Resume an older conversation from the history menu (31-Aug, the
   *  Claude-plugin pattern): switch the persisted thread id and load its
   *  messages. The abandoned thread stays on the server — history, not loss. */
  async function pickThread(id: string) {
    if (id === threadId) return
    setThreadId(id)
    localStorage.setItem(threadKey, id)
    setMessages([])
    try {
      setMessages(await fetchThreadMessages(id))
    } catch {
      toast("Couldn't load that conversation")
    }
  }
  const ask = useAsk()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [hintIndex, setHintIndex] = useState(0)

  // Live thinking trail (Ask-page parity, 1-Sep): the same server-side SSE
  // stages stream here too — the dock just never passed onStage, so it sat
  // on "Munim is working…" for the whole 15-20s pipeline. The ref mirrors
  // the state so onSuccess can attach the finished trail to the message
  // without a stale closure.
  const [liveSteps, setLiveSteps] = useState<AskStageEvent[]>([])
  const liveStepsRef = useRef<AskStageEvent[]>([])
  const [openStepsIdx, setOpenStepsIdx] = useState<number | null>(null)
  /** When the current ask was sent — the waiting nudge's clock (WaitingNudge). */
  const [waitingSince, setWaitingSince] = useState<number | null>(null)

  // Attachments — main-composer parity (Abhishek, 2-Sep: "the option to add
  // photos is only available in the main AskMunim"). Same gate, same upload
  // path; the + menu's files item renders because onPickFiles is wired.
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  function pickFiles(list: FileList | File[] | null) {
    if (!list) return
    const accepted: File[] = []
    for (const f of Array.from(list)) {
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

  // Skills parity with the main Ask composer (31-Aug): the same + menu and
  // @-mention picker, minus file attach — the dock's send path has no upload.
  const skillsQuery = useSkills()
  const skillify = useSkillify()
  const deleteSkill = useDeleteSkill()
  const atToken = atTokenOf(input)
  const mentionMatches =
    atToken !== null ? matchSkills(skillsQuery.data?.skills ?? [], atToken) : []

  function runSkillify() {
    if (!threadId || messages.length === 0) {
      toast("Nothing to save yet — ask something first.")
      return
    }
    skillify.mutate(
      { threadId },
      {
        onSuccess: (skill) => toast(`Saved as a skill: “${skill.name}”`),
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't save the skill"),
      },
    )
  }

  // Same teaching-placeholder loop as the Ask composer, dock-specific words.
  useEffect(() => {
    if (input || !hints || hints.length < 2) return
    const t = window.setInterval(() => setHintIndex((i) => (i + 1) % hints.length), HINT_ROTATE_MS)
    return () => window.clearInterval(t)
  }, [input, hints])

  /**
   * Abhishek's "Clear agent context" (29-Aug): drop the thread so Munim
   * starts clean — long edit sessions otherwise drag every old tile
   * discussion into each new question. Applied edits are board state, not
   * chat state, so nothing on the board is touched.
   */
  function clearContext() {
    setMessages([])
    setThreadId(null)
    localStorage.removeItem(threadKey)
    toast("Fresh conversation — Munim's context is cleared. The old one stays under the history clock.")
  }

  // First fill (open/rehydrate) JUMPS to the latest message — a smooth
  // scroll fired before layout settles left the reopened dock sitting at
  // the TOP of the restored conversation (Abhishek, 2-Sep). Later updates
  // glide. The rAF defers the jump past the render that inserted the rows.
  const hasAutoScrolled = useRef(false)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const first = !hasAutoScrolled.current
    if (messages.length > 0) hasAutoScrolled.current = true
    const frame = window.requestAnimationFrame(() => {
      el.scrollTo?.({ top: el.scrollHeight, behavior: first ? "auto" : "smooth" })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [messages, ask.isPending, liveSteps])

  function send() {
    sendText(input.trim())
  }

  function sendText(question: string) {
    if (!question || ask.isPending) return
    setInput("")
    setMessages((m) => [...m, { role: "user", text: question }])
    // A code-handled command never reaches the model — same posture as
    // /skillify in the main composer.
    const handled = commandIntercept?.(question)
    if (handled) {
      handled
        .then((reply) => setMessages((m) => [...m, { role: "munim", text: reply }]))
        .catch((e) =>
          setMessages((m) => [
            ...m,
            { role: "munim", text: e instanceof Error ? e.message : "That didn't work — try again." },
          ]),
        )
      return
    }
    setLiveSteps([])
    liveStepsRef.current = []
    setWaitingSince(Date.now())
    const dispatch = (attachments: AttachmentMeta[]) =>
      ask.mutate(
        {
          question,
          threadId,
          context,
          ...(attachments.length ? { attachments } : {}),
          onStage: (e) => {
            liveStepsRef.current = [...liveStepsRef.current, e]
            setLiveSteps(liveStepsRef.current)
          },
        },
        {
          onSuccess: (a) => {
            if (a.threadId && a.threadId !== threadId) {
              setThreadId(a.threadId)
              localStorage.setItem(threadKey, a.threadId)
            }
            setMessages((m) => [...m, { role: "munim", text: a.answer ?? "", answer: a, steps: liveStepsRef.current, context }])
            setLiveSteps([])
          },
          onError: (e) => {
            const msg = e instanceof AskError ? e.message : "Munim couldn't answer that right now."
            setMessages((m) => [...m, { role: "munim", text: msg, steps: liveStepsRef.current }])
            setLiveSteps([])
          },
        },
      )
    if (!pendingFiles.length) {
      dispatch([])
      return
    }
    // Upload first, then ask — same order as the main composer. A failed
    // upload keeps the files picked and puts the question back so nothing
    // is silently lost.
    setUploading(true)
    uploadAttachments(pendingFiles)
      .then((metas) => {
        setPendingFiles([])
        dispatch(metas)
      })
      .catch((err) => {
        // Undo the optimistic user bubble too — the question is back in the
        // composer, so a retry must not show it twice.
        setMessages((m) => m.slice(0, -1))
        setInput(question)
        toast(err instanceof Error ? err.message : "Couldn't upload the attachments")
      })
      .finally(() => setUploading(false))
  }

  useImperativeHandle(
    handleRef,
    () => ({
      seedComposer: (text) => setInput(text),
      submit: (text) => sendText(text.trim()),
      postNote: (text, opts) =>
        setMessages((m) => [...m, { role: "munim", text, note: opts?.tone ?? "info", actions: opts?.actions }]),
    }),
    // sendText closes over live state; a fresh handle per render is correct
  )

  const slotApi = (idx: number): ProposalSlotApi => ({
    markApplied: (label: string, undo?: () => void) => {
      setMessages((m) => m.map((msg, i) => (i === idx ? { ...msg, applied: true } : msg)))
      toast(label, undo ? { action: { label: "Undo", onClick: undo } } : undefined)
    },
    markDismissed: () => setMessages((m) => m.map((msg, i) => (i === idx ? { ...msg, dismissed: true } : msg))),
  })

  const messagesEl = (
    <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-3">
      {messages.length === 0 && (
        <div className="text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
          {emptyHint}
        </div>
      )}
      {messages.map((m, i) =>
        m.role === "user" ? (
          <div
            key={i}
            data-testid="dock-user-message"
            className="self-end max-w-[85%] rounded-[12px] px-3 py-2 text-[13px] whitespace-pre-wrap"
            style={{ background: "var(--acc-soft)", color: "var(--ink)" }}
          >
            {m.text}
          </div>
        ) : m.note ? (
          <div
            key={i}
            data-testid={`dock-note-${m.note}`}
            className="self-start max-w-full w-full rounded-[10px] border px-3 py-2 text-[12px] leading-relaxed flex flex-col gap-2"
            style={
              m.note === "warn"
                ? { borderColor: "rgba(154,98,18,.28)", background: "rgba(154,98,18,.07)", color: "var(--ink)" }
                : { borderColor: "var(--rule)", background: "var(--hov)", color: "var(--mut)" }
            }
          >
            <span className="whitespace-pre-wrap">{m.text}</span>
            {m.actions && m.actions.length > 0 && (
              <span className="flex flex-wrap gap-1.5">
                {m.actions.map((a) => (
                  <button
                    key={a.label}
                    onClick={a.onClick}
                    className="rounded-full border px-2.5 py-1 text-[11.5px] font-medium"
                    style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
                  >
                    {a.label}
                  </button>
                ))}
              </span>
            )}
          </div>
        ) : (
          <div key={i} className="self-start max-w-full w-full flex flex-col gap-2">
            {(m.steps?.length ?? 0) > 0 && (
              <ThinkingSteps
                steps={m.steps!}
                live={false}
                open={openStepsIdx === i}
                onToggle={() => setOpenStepsIdx((v) => (v === i ? null : i))}
              />
            )}
            <div className="text-[13px] leading-relaxed whitespace-pre-wrap">{m.text}</div>
            {!m.restored && proposalSlot(m, i, slotApi(i), messages)}
          </div>
        ),
      )}
      {ask.isPending && (
        <>
          {liveSteps.length > 0 ? (
            <ThinkingSteps steps={liveSteps} live />
          ) : (
            <div className="text-[12px] animate-pulse" style={{ color: "var(--mut2)" }}>
              Munim is working…
            </div>
          )}
          {/* The waiting heartbeat — same clock as the Ask page's
              (WaitingNudge.tsx): a row once ~30s pass with no new stage, so
              a silent Gemini fallback walk or node retry never leaves the
              dock frozen with no explanation. */}
          {waitingSince && (
            <WaitingNudge since={waitingSince} lastStageAt={lastStageAtOf(liveSteps)} deadlineMs={deadlineFromSteps(liveSteps)} />
          )}
        </>
      )}
    </div>
  )

  const composerEl = (
    <div className="border-t" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
      {mentionMatches.length > 0 && (
        <div
          className="mx-3 mt-2 rounded-[10px] border overflow-hidden"
          style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
          data-testid="dock-skill-mentions"
        >
          {mentionMatches.map((skill, i) => (
            <button
              key={skill.id}
              onClick={() => setInput(applyMention(input, skill))}
              data-testid={`dock-mention-${skill.id}`}
              className="w-full text-left px-3 py-1.5 text-[12.5px] flex items-baseline gap-2"
              style={{ background: i === 0 ? "var(--hov)" : "transparent" }}
            >
              <span className="font-medium shrink-0">@{skill.name}</span>
              <span className="truncate text-[11px]" style={{ color: "var(--mut2)" }}>
                {skill.prompt}
              </span>
            </button>
          ))}
        </div>
      )}
      {/* Same shape as the real Ask composer (design ruling: "composer
          matches the real Ask composer") — ONE rounded card, borderless
          input on top, + and Ask inside a bottom row. The old layout put
          the + OUTSIDE a pill input, which read as a different product
          (Abhishek, 31-Aug screenshot comparison). */}
      <div className="px-3 py-3">
        {promptChips && promptChips.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5" data-testid="dock-prompt-chips">
            {promptChips.map((chip) => (
              <button
                key={chip}
                onClick={() => sendText(chip)}
                disabled={ask.isPending || uploading}
                className="rounded-full border px-2.5 py-1 text-[11.5px] disabled:opacity-50"
                style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--surface)" }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.borderColor = "var(--acc)"
                  e.currentTarget.style.background = "color-mix(in srgb, var(--acc) 6%, transparent)"
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = "var(--rule2)"
                  e.currentTarget.style.background = "var(--surface)"
                }}
              >
                {chip}
              </button>
            ))}
          </div>
        )}
        <div
          className="rounded-[14px] border px-3.5 pt-3 pb-2.5"
          style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/jpeg,image/png,image/gif,image/webp,.csv,.xlsx,.xls"
            className="hidden"
            data-testid="dock-input-attachments"
            onChange={(e) => {
              pickFiles(e.target.files)
              e.target.value = ""
            }}
          />
          {pendingFiles.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5" data-testid="dock-pending-files">
              {pendingFiles.map((f, i) => (
                <span
                  key={`${f.name}-${i}`}
                  className="inline-flex items-center gap-1 rounded-[8px] border px-2 py-0.5 text-[11.5px]"
                  style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                >
                  {f.name}
                  <button
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setPendingFiles((prev) => prev.filter((_, j) => j !== i))}
                    className="rounded-[4px] p-0.5"
                    style={{ color: "var(--mut2)" }}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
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
                send()
              }
            }}
            placeholder={hints?.[hintIndex % (hints.length || 1)] ?? "Describe the change…"}
            suggestion={promptChips?.[0]}
            onAcceptSuggestion={setInput}
            aria-label="Describe the board change"
            className="w-full min-h-[40px] border-0 bg-transparent p-0 text-[13px] leading-5 outline-none resize-none"
            style={{ color: "var(--ink)" }}
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <ComposerPlusMenu
              disabled={ask.isPending || uploading}
              skills={skillsQuery.data?.skills ?? []}
              canSkillify={Boolean(threadId && messages.length > 0)}
              skillifyPending={skillify.isPending}
              onPickFiles={() => fileInputRef.current?.click()}
              onUseSkill={(skill) => setInput(skill.prompt)}
              onSkillify={runSkillify}
              onDeleteSkill={(skill) =>
                deleteSkill.mutate(
                  { id: skill.id },
                  { onSuccess: () => toast(`Deleted skill “${skill.name}”`) },
                )
              }
            />
            <button
              onClick={send}
              disabled={ask.isPending || uploading || !input.trim()}
              className="rounded-[10px] px-3.5 py-1.5 text-[13px] font-medium disabled:opacity-50"
              style={{ background: "var(--acc)", color: "var(--surface)" }}
            >
              {uploading ? "Uploading…" : "Ask"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  const clearButton = (
    <button
      onClick={clearContext}
      aria-label="Clear Munim's context"
      title="Clear Munim's context — start a fresh thread (applied edits stay)"
      className="rounded-[8px] p-1.5"
      style={{ color: "var(--mut2)" }}
      onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
      onMouseLeave={(e) => (e.currentTarget.style.background = "")}
    >
      <Eraser className="w-3.5 h-3.5" />
    </button>
  )

  // The Claude-plugin header pattern (31-Aug): clock = this window's past
  // conversations (the SERVER's thread list scoped to this board — real
  // across devices, not a local index), ⊕ = start a new conversation (the
  // old one stays under the clock; nothing is deleted).
  const headerHistory = historyRef && (
    <>
      <DockHistoryControls historyRef={historyRef} currentThreadId={threadId} onPick={pickThread} />
      <button
        onClick={clearContext}
        aria-label="Start a new conversation"
        title="Start a new conversation — clears Munim's context; the old one stays under the clock"
        data-testid="dock-new-conversation"
        className="rounded-[8px] p-1.5"
        style={{ color: "var(--mut2)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
      >
        <MessageSquarePlus className="w-3.5 h-3.5" />
      </button>
    </>
  )

  if (variant === "dock") {
    if (!open) return null
    return (
      /* Desktop: an inset floating card the grid reflows around — margins on
         three sides and a rounded border, so it reads as a panel BESIDE the
         board rather than a wall against the viewport edge (31-Aug: flush +
         border-only felt cramped next to the PowerPoint-plugin reference).
         Small screens keep the full-height overlay. */
      <aside
        data-testid="board-dock"
        data-no-print
        className="w-full lg:w-[400px] xl:w-[460px] shrink-0 flex flex-col lg:sticky lg:top-[var(--topbar-h,0px)] lg:h-[calc(100dvh-var(--topbar-h,0px))] lg:py-3 lg:pr-3 lg:pl-1 max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:z-50 max-lg:max-w-[420px] max-lg:shadow-2xl max-lg:border-l"
        style={{ borderColor: "var(--rule2)", background: "var(--bg)" }}
        aria-label={title}
      >
      <div
        className="relative flex flex-col flex-1 min-h-0 lg:rounded-[14px] lg:border overflow-hidden"
        style={{ borderColor: "var(--rule2)", background: "var(--bg)", boxShadow: "var(--shadow-sm)" }}
      >
        <div className="px-4 py-3 border-b flex items-center gap-2" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
          <MunimGlyph size={15} />
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-semibold truncate">{title}</div>
          </div>
          {headerHistory || clearButton}
          {historyRef && overflowMenu?.({ threadId, pickThread })}
          <button
            onClick={() => onOpenChange(false)}
            aria-label="Close the Munim panel"
            className="rounded-[8px] p-1.5"
            style={{ color: "var(--mut2)" }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
        {contextLabel && (
          <div
            className="px-4 py-1.5 text-[11px] flex items-center gap-1.5 border-b"
            style={{ background: "var(--hov)", color: "var(--mut)", borderColor: "var(--rule)" }}
            data-testid="dock-context-chip"
          >
            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: "var(--acc)" }} />
            <span className="flex-1 min-w-0 truncate">In context: {contextLabel}</span>
            {onWidenContext && (
              <button
                onClick={onWidenContext}
                data-testid="dock-widen-context"
                title={`Widen to the ${widenLabel}`}
                className="shrink-0 text-[10.5px] underline decoration-dotted underline-offset-2"
                style={{ color: "var(--acc)" }}
              >
                {widenLabel}
              </button>
            )}
          </div>
        )}
        {messagesEl}
        {composerEl}
      </div>
      </aside>
    )
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-[440px] flex flex-col p-0 gap-0" style={{ background: "var(--bg)" }}>
        <SheetHeader className="px-4 py-3 border-b" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
          <SheetTitle className="text-[14px] flex items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <MunimGlyph size={15} />
              {title}
            </span>
            {clearButton}
          </SheetTitle>
          <SheetDescription className="text-[11.5px]">{description}</SheetDescription>
        </SheetHeader>
        {messagesEl}
        {composerEl}
      </SheetContent>
    </Sheet>
  )
}
export function DockHistoryControls({
  historyRef,
  currentThreadId,
  onPick,
  defaultOpen,
}: {
  historyRef: string
  currentThreadId: string | null
  onPick: (id: string) => void
  /** Test hook: Radix menus don't open from synthetic clicks in jsdom. */
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const threadsQuery = useQuery({
    queryKey: ["board-threads", historyRef],
    enabled: open,
    queryFn: async (): Promise<{ threads: DockThread[] }> => {
      const r = await fetch(
        `${BASE}/api/conversation/threads?ref=${encodeURIComponent(historyRef)}&limit=20`,
        { credentials: "include" },
      )
      if (!r.ok) throw new Error("Couldn't load history")
      return r.json() as Promise<{ threads: DockThread[] }>
    },
  })
  const iconBtn = "rounded-[8px] p-1.5"

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            aria-label="Conversation history"
            title="Past conversations on this board"
            data-testid="dock-history"
            className={iconBtn}
            style={{ color: "var(--mut2)" }}
          >
            <Clock className="w-3.5 h-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[280px] max-h-[340px] overflow-y-auto">
          {threadsQuery.isPending && (
            <DropdownMenuLabel className="text-[11px] font-normal" style={{ color: "var(--mut2)" }}>
              Loading history…
            </DropdownMenuLabel>
          )}
          {threadsQuery.data?.threads.length === 0 && (
            <DropdownMenuLabel className="text-[11px] font-normal" style={{ color: "var(--mut2)" }}>
              No past conversations on this board yet.
            </DropdownMenuLabel>
          )}
          {threadsQuery.data?.threads.map((t) => (
            <DropdownMenuItem
              key={t.id}
              onClick={() => onPick(t.id)}
              data-testid={`dock-thread-${t.id}`}
              className="flex items-baseline gap-2"
            >
              <span
                className="flex-1 min-w-0 truncate text-[12.5px]"
                style={t.id === currentThreadId ? { fontWeight: 600 } : undefined}
              >
                {t.title}
              </span>
              <span className="shrink-0 text-[10.5px]" style={{ color: "var(--mut2)" }}>
                {t.id === currentThreadId ? "current" : relTime(t.lastMessageAt)}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

