import { useQuery, useQueryClient } from "@tanstack/react-query"
import * as React from "react"
import { MunimGlyph } from "@/components/MunimGlyph"
import { MessageRow, ThinkingSteps, type AskStageEvent, type StoredMessage } from "@/features/ask"
import { DEMO_BRAND, DOOR_URL } from "../config"
import { closestQuestions, replayDelays, stepsOf, type DemoAnswer } from "../demo-steps"
import { getJson } from "./demo-fetch"

/** A saved question: a starting one, or a follow-up asked after its `parent` (ask/index.json). */
type Node = { id: string; question: string; parent?: string }

type Turn = {
  key: string
  question: string
  /** The saved node this turn replays; null when the visitor typed something the demo has no answer for. */
  node: Node | null
  answer: DemoAnswer | null
  steps: AskStageEvent[]
  at: string
}

const missText = (close: boolean) =>
  `The demo answers only the questions saved from its sample store. ${close ? "Pick one of the closest below." : "Try one of these."} ` +
  "On your own store, Munim answers whatever you ask, here or on WhatsApp."

/**
 * Agent: Munim's Ask, replayed. Each question was asked once through the real pipeline, with its
 * follow-ups asked as the next turn of the same thread (scripts/capture-demo-answers.ts); the
 * visitor gets the same thread (MessageRow, AnswerCard, ThinkingSteps, ASK NEXT) with the recorded
 * thinking replayed. No LLM call per visitor.
 */
export function DemoAgent() {
  const client = useQueryClient()
  const list = useQuery({ queryKey: ["demo", "ask"], queryFn: () => getJson<{ questions: Node[] }>("/api/demo/ask") })
  const nodes = list.data?.questions ?? []
  const roots = nodes.filter((n) => !n.parent)

  const [turns, setTurns] = React.useState<Turn[]>([])
  const [live, setLive] = React.useState<AskStageEvent[] | null>(null)
  const [openSteps, setOpenSteps] = React.useState<string | null>(null)
  const [input, setInput] = React.useState("")
  const timers = React.useRef<number[]>([])
  const endRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), [])

  const busy = live !== null
  const asked = new Set(turns.map((t) => t.node?.id).filter(Boolean))

  const reveal = () => window.setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 30)

  async function ask(node: Node) {
    if (busy) return
    const key = `${node.id}-${Date.now()}`
    const at = new Date().toISOString()
    setInput("")
    setLive([])
    setTurns((t) => [...t, { key, question: node.question, node, answer: null, steps: [], at }])
    reveal()
    let answer: DemoAnswer
    try {
      answer = await client.fetchQuery({
        queryKey: ["demo", "ask", node.id],
        queryFn: () => getJson<DemoAnswer>(`/api/demo/ask/${encodeURIComponent(node.id)}`),
      })
    } catch {
      setLive(null)
      setTurns((t) => t.filter((x) => x.key !== key))
      return
    }
    const steps = stepsOf(answer)
    const delays = replayDelays(steps)
    delays.forEach((d, i) => timers.current.push(window.setTimeout(() => setLive(steps.slice(0, i + 1)), d)))
    const done = (delays[delays.length - 1] ?? 0) + 500
    timers.current.push(
      window.setTimeout(() => {
        setLive(null)
        setTurns((t) => t.map((x) => (x.key === key ? { ...x, answer, steps } : x)))
        reveal()
      }, done),
    )
  }

  function submit(text: string) {
    const typed = text.trim()
    if (!typed || busy) return
    const exact = nodes.find((n) => n.question.toLowerCase() === typed.toLowerCase())
    const best = closestQuestions(typed, nodes, 1)[0]
    const hit = exact ?? (best && best.score >= 0.75 ? best.item : null)
    if (hit) return void ask(hit)
    setInput("")
    setTurns((t) => [...t, { key: `typed-${Date.now()}`, question: typed, node: null, answer: null, steps: [], at: new Date().toISOString() }])
    reveal()
  }

  /** ASK NEXT under the latest turn: its own follow-ups that were answered, then fresh starting questions. */
  function nextFor(turn: Turn): { questions: string[]; generated: boolean } {
    if (!turn.node) {
      const close = closestQuestions(turn.question, nodes, 3).map((x) => x.item)
      const pool = close.length ? close : roots
      return { questions: pool.filter((n) => !asked.has(n.id)).slice(0, 3).map((n) => n.question), generated: false }
    }
    const rootId = turn.node.parent ?? turn.node.id
    const children = nodes.filter((n) => n.parent === rootId && !asked.has(n.id))
    const fresh = roots.filter((n) => !asked.has(n.id))
    const questions = [...children, ...fresh].slice(0, children.length ? 2 : 3).map((n) => n.question)
    return { questions, generated: children.length > 0 }
  }

  const byQuestion = (q: string) => nodes.find((n) => n.question === q)
  const pick = (q: string) => {
    const n = byQuestion(q)
    if (n) void ask(n)
  }

  if (list.isSuccess && roots.length === 0) {
    return <p className="text-[13px]" style={{ color: "var(--mut)" }}>The agent’s sample answers are being prepared.</p>
  }

  const last = turns[turns.length - 1]
  const hints = input.trim() ? closestQuestions(input, nodes, 4).map((x) => x.item) : []

  return (
    <div className="max-w-[880px]">
      {turns.length === 0 ? (
        <Starters roots={roots} onPick={(n) => void ask(n)} />
      ) : (
        <div className="flex items-center justify-between gap-3 pb-1">
          <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
            A conversation with Munim about {DEMO_BRAND}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setTurns([])
              setOpenSteps(null)
            }}
            className="text-[12px] rounded-[8px] border px-2.5 py-1 disabled:opacity-50"
            style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
          >
            New conversation
          </button>
        </div>
      )}

      {turns.map((t) => {
        const isLast = t === last
        const user: StoredMessage = { id: `${t.key}-q`, role: "user", text: t.question, context: null, answer: null, createdAt: t.at }
        const munim: StoredMessage | null = t.answer
          ? { id: `${t.key}-a`, role: "munim", text: String(t.answer.answer ?? ""), context: null, answer: t.answer, createdAt: t.at }
          : !t.node
            ? { id: `${t.key}-a`, role: "munim", text: missText(closestQuestions(t.question, nodes, 1).length > 0), context: null, answer: null, createdAt: t.at }
            : null
        return (
          <React.Fragment key={t.key}>
            <MessageRow message={user} />
            {munim && t.steps.length > 0 && (
              <ThinkingSteps
                steps={t.steps}
                live={false}
                open={openSteps === t.key}
                onToggle={() => setOpenSteps((o) => (o === t.key ? null : t.key))}
              />
            )}
            {munim && (
              <MessageRow
                message={munim}
                askedQuestion={t.question}
                {...(isLast && !busy ? { followUps: nextFor(t), onPickSuggestion: pick } : {})}
              />
            )}
          </React.Fragment>
        )
      })}

      {live && (
        <>
          <ThinkingSteps steps={live} live />
          <div className="flex gap-1.5 py-5">
            {[0, 150, 300].map((d) => (
              <span key={d} className="w-1.5 h-1.5 rounded-full animate-bounce-dot" style={{ background: "var(--acc)", animationDelay: `${d}ms` }} />
            ))}
          </div>
        </>
      )}
      <div ref={endRef} />

      <div className="mt-4 rounded-[14px] border px-3.5 pt-3 pb-2.5" style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              submit(input)
            }
          }}
          rows={1}
          placeholder={`Ask about ${DEMO_BRAND}’s sales, ads, stock or stores…`}
          aria-label="Ask Munim a question"
          className="w-full min-h-[43px] resize-none border-0 px-0 py-0 text-[14.5px] leading-[22px] outline-none"
          style={{ background: "transparent", color: "var(--ink)" }}
        />
        {hints.length > 0 && (
          <div className="mt-1 rounded-[10px] border overflow-hidden" style={{ borderColor: "var(--rule2)" }} role="listbox" aria-label="Saved questions">
            {hints.map((n, i) => (
              <button
                key={n.id}
                type="button"
                role="option"
                aria-selected={i === 0}
                onClick={() => void ask(n)}
                disabled={busy}
                className="w-full text-left px-3 py-1.5 text-[12.5px]"
                style={{ background: i === 0 ? "var(--hov)" : "transparent" }}
              >
                {n.question}
              </button>
            ))}
          </div>
        )}
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
            Sample store: saved answers, replayed.{" "}
            <a href={DOOR_URL} className="underline" style={{ color: "var(--acc)" }}>
              Ask about your own store
            </a>
          </span>
          <button
            type="button"
            onClick={() => submit(input)}
            disabled={!input.trim() || busy}
            className="rounded-[10px] px-5 py-2 text-[13px] font-medium disabled:opacity-50"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            Ask
          </button>
        </div>
      </div>
    </div>
  )
}

/** The empty state, laid out as the app's Ask landing: one card per starting question. */
function Starters({ roots, onPick }: { roots: Node[]; onPick: (n: Node) => void }) {
  return (
    <div>
      <h3 className="font-semibold" style={{ fontSize: "clamp(20px, 2.2vw, 26px)", lineHeight: 1.15, letterSpacing: "-0.02em" }}>
        What do you want to know?
      </h3>
      <p className="mt-2 text-[13.5px] leading-relaxed max-w-[560px]" style={{ color: "var(--mut)" }}>
        Pick a question. Munim shows its thinking, answers with the figures and suggests what to ask next.
      </p>
      <div className="mt-5 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(230px, 100%), 1fr))" }}>
        {roots.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() => onPick(n)}
            className="text-left rounded-xl border p-4 transition-colors hover:border-[var(--acc)]"
            style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
          >
            <MunimGlyph size={15} className="text-[var(--acc)]" />
            <div className="mt-2.5 text-[13px] font-medium leading-snug">{n.question}</div>
          </button>
        ))}
      </div>
    </div>
  )
}
