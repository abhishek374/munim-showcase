/**
 * A verified proposal previewed ON the digest card (Pulse Studio, Decision 7:
 * "approve where it renders"). Two faces:
 *
 *  - an EDIT of an existing answer card: the proposed table with the rows the
 *    edit removes struck through and tagged REMOVED, rows it adds tagged NEW,
 *    dropped columns struck in the header — the diff the reader is approving;
 *  - a NEW card (ghost at the end of the digest): the card as it would render.
 *
 * Under either, the approval banner. Nothing here writes to the pulse — the
 * host's onApprove does, and only then.
 */
import { AnswerChatCard, answerChatModelOf } from "../renderers/CardRenderers"
import { AnswerCardPreview, CardPreviewImage } from "./CardPreview"
import { diffCardAnswers } from "../lib/card-diff"
import type { CardPreviewState } from "../studio"

function proposedAnswerOf(cardSpec: unknown): unknown {
  return (cardSpec as { answer?: unknown } | null)?.answer
}

function cell(v: unknown): string {
  if (v == null) return ""
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(2)
  return String(v)
}

export function CardEditPreview({ preview, sendTime }: { preview: CardPreviewState; sendTime: string }) {
  const isEdit = preview.cardId !== null
  const proposed = proposedAnswerOf(preview.cardSpec)
  const diff = isEdit && preview.kind === "answer" ? diffCardAnswers(preview.currentAnswer, proposed) : null
  // A diff the client cannot key (recomputed on a different column, prose
  // either side) renders the proposed card itself — never a wrong diff.
  const showDiff = Boolean(diff && diff.confident && diff.rows.length > 0)

  return (
    <div className="flex flex-col gap-3" data-testid="card-edit-preview">
      {diff && showDiff ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]" style={{ borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {diff.columns.map((c) => {
                  const dropped = diff.removedColumns.includes(c)
                  const added = diff.addedColumns.includes(c)
                  return (
                    <th
                      key={c}
                      className="text-left font-semibold px-2 py-1.5 border-b"
                      style={{
                        borderColor: "var(--rule)",
                        color: dropped ? "var(--mut2)" : "var(--mut)",
                        textDecoration: dropped ? "line-through" : undefined,
                      }}
                    >
                      {c}
                      {added && <Tag tone="pos">NEW</Tag>}
                      {dropped && <Tag tone="acc">REMOVED</Tag>}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {diff.rows.map((r, i) => (
                <tr
                  key={`${r.key}-${i}`}
                  data-status={r.status}
                  style={{
                    color: r.status === "removed" ? "var(--mut2)" : "var(--ink)",
                    textDecoration: r.status === "removed" ? "line-through" : undefined,
                    background: r.status === "added" ? "rgba(31,107,79,.06)" : undefined,
                  }}
                >
                  {diff.columns.map((c, j) => (
                    <td key={c} className="px-2 py-1.5 border-b num" style={{ borderColor: "var(--rule)" }}>
                      {cell(r.values[c])}
                      {j === 0 && r.status === "removed" && <Tag tone="acc">REMOVED</Tag>}
                      {j === 0 && r.status === "added" && <Tag tone="pos">NEW</Tag>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : preview.reportType ? (
        <CardPreviewImage reportType={preview.reportType} title={preview.title} />
      ) : answerChatModelOf(preview.cardSpec) ? (
        <AnswerChatCard model={answerChatModelOf(preview.cardSpec)!} />
      ) : (
        <AnswerCardPreview title={preview.title} cardSpec={preview.cardSpec} />
      )}

      <div
        className="flex items-center gap-2.5 flex-wrap rounded-[10px] px-3 py-2.5"
        style={{ background: "rgba(154,98,18,.07)", border: "1px solid rgba(154,98,18,.28)" }}
        data-testid="card-approval-banner"
      >
        <span className="flex-1 min-w-[160px] text-[12px] leading-relaxed" style={{ color: "var(--ink)" }}>
          {isEdit
            ? `Verified against the metric layer. The digest and the ${sendTime} send keep the current card until you approve.`
            : "Verified against the metric layer. Add it to the digest?"}
        </span>
        <button
          onClick={preview.onApprove}
          disabled={preview.busy}
          className="shrink-0 rounded-[9px] px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
          style={{ background: "var(--pos)", color: "#fff" }}
        >
          {preview.busy ? "Applying…" : isEdit ? "Approve" : "Add card"}
        </button>
        <button
          onClick={preview.onDiscard}
          disabled={preview.busy}
          className="shrink-0 rounded-[9px] border px-2.5 py-1.5 text-[12px] disabled:opacity-50"
          style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--surface)" }}
        >
          Discard
        </button>
      </div>
    </div>
  )
}

function Tag({ tone, children }: { tone: "pos" | "acc"; children: string }) {
  return (
    <span
      className="ml-1.5 inline-block rounded-[4px] px-1 py-[1px] text-[9px] font-semibold uppercase align-middle"
      style={{
        letterSpacing: ".05em",
        textDecoration: "none",
        color: tone === "pos" ? "var(--pos)" : "var(--acc)",
        background: tone === "pos" ? "rgba(31,107,79,.12)" : "rgba(179,39,27,.10)",
      }}
    >
      {children}
    </span>
  )
}
