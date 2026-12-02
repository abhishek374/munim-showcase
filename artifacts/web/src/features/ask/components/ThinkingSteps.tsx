import type { AskStageEvent } from "../api"

/**
 * The thinking display, shared by the Ask page and the board dock (the dock
 * used to show only "Munim is working…" while the same SSE stages streamed
 * server-side — Abhishek, 1-Sep). Live: rows stream in one by one (each is a
 * real server-side stage, straight off the SSE feed). Done: auto-collapsed to
 * a one-line "Thought for Xs" chip above the answer — expandable to review
 * the trail, out of the way so the answer holds the focus.
 */
export function ThinkingSteps({
  steps,
  live,
  open = false,
  onToggle,
}: {
  steps: AskStageEvent[]
  live: boolean
  open?: boolean
  onToggle?: () => void
}) {
  if (!steps.length) return null
  const first = steps[0]?.at
  const last = steps[steps.length - 1]?.at
  const secs = first && last ? Math.max(1, Math.round((last - first) / 1000)) : null
  const list = (
    <div className="flex flex-col gap-1.5">
      {steps.map((s, i) => {
        const latest = live && i === steps.length - 1
        return (
          <div
            key={i}
            className="animate-step-in flex items-start gap-2 text-[12px] leading-relaxed"
            style={{ color: latest ? "var(--ink)" : "var(--mut2)" }}
          >
            <span
              className="mt-[5px] w-1.5 h-1.5 rounded-full shrink-0"
              style={{ background: latest ? "var(--acc)" : "var(--rule)" }}
            />
            <span className={s.stage === "thinking" ? "italic" : ""}>{s.detail ?? s.stage}</span>
          </div>
        )
      })}
    </div>
  )
  if (live) return <div className="pt-4 pb-1">{list}</div>
  return (
    <div className="pt-3.5">
      <button
        onClick={onToggle}
        className="flex items-center gap-1.5 text-[11.5px]"
        style={{ color: "var(--mut2)" }}
      >
        <span
          className="inline-block"
          style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}
        >
          ›
        </span>
        Thought for {secs ?? "a few"}s · {steps.length} step{steps.length === 1 ? "" : "s"}
      </button>
      {open && <div className="mt-2 pl-1 animate-rise">{list}</div>}
    </div>
  )
}
