/**
 * One message of an Ask conversation (YOU / MUNIM) and the "ASK NEXT" follow-ups under the latest
 * answer. Moved out of pages/Ask.tsx unchanged so the public demo's Agent section renders the same
 * thread rows as the app.
 */
import { CornerUpLeft, FileSpreadsheet } from "lucide-react"
import { MunimGlyph } from "@/components/MunimGlyph"
import { attachmentUrl, type MsgContext, type StoredMessage } from "../api"
import { messageTimestamp } from "../message-time"
import { AnswerCard } from "./AnswerCard"

/** Follow-ups are part of the completed response, not composer chrome. */
export function AskNext({
  suggestions,
  onPick,
}: {
  suggestions: { questions: string[]; generated: boolean }
  onPick: (question: string) => void
}) {
  if (!suggestions.questions.length) return null

  return (
    <div className="mt-3 flex items-center gap-2 flex-wrap">
      <span
        className="inline-flex items-center gap-1 text-[10.5px] font-semibold tracking-[0.04em]"
        style={{ color: "var(--mut2)" }}
      >
        {suggestions.generated && <MunimGlyph size={10} />}
        ASK NEXT
      </span>
      {suggestions.questions.map((suggestion) => (
        <button
          key={suggestion}
          onClick={() => onPick(suggestion)}
          className="rounded-full border px-3 py-1.5 text-[12px] transition-colors"
          style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
          onMouseEnter={(e) => {
            e.currentTarget.style.borderColor = "var(--acc)"
            e.currentTarget.style.color = "var(--acc)"
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.borderColor = "var(--rule2)"
            e.currentTarget.style.color = "var(--mut)"
          }}
        >
          {suggestion}
        </button>
      ))}
    </div>
  )
}

/**
 * A munim message's `text` is the transcript copy of the answer — kept in the
 * DB for history previews, exports and model context — while the AnswerCard
 * is the PRESENTATION of the same answer. Rendering both showed the identical
 * paragraph twice. Structural rule: when a card is present, the card is the
 * single visible source of the answer; message text renders above it only
 * when it actually says something the card doesn't (extra commentary,
 * disclaimers). Prose-only and failed answers have no card and render as
 * plain text exactly as before.
 */
function textIsRedundantWithCard(message: StoredMessage): boolean {
  const a = message.answer
  if (!a) return false
  const text = (message.text ?? "").trim()
  if (!text) return true
  return [a.answer, a.headline, a.summary].some(
    (candidate) => typeof candidate === "string" && candidate.trim() === text,
  )
}

/**
 * A short, one-line preview of a stored answer for the composer's "Replying
 * to:" quote chip — headline/summary/prose, whichever exists first, never
 * the raw table/chart data. Purely cosmetic; the actual context the model
 * sees is built server-side from the full stored answer (buildReplyToBlock).
 */
export function answerSnippet(message: StoredMessage | undefined): string {
  if (!message) return "an earlier message"
  const a = message.answer
  const raw = (
    (typeof a?.headline === "string" && a.headline) ||
    (typeof a?.summary === "string" && a.summary) ||
    (typeof a?.answer === "string" && a.answer) ||
    message.text ||
    ""
  ).replace(/\s+/g, " ").trim()
  if (!raw) return "an earlier message"
  return raw.length > 90 ? `${raw.slice(0, 90)}…` : raw
}

export function MessageRow({
  message,
  askedQuestion,
  threadContext,
  repliedToSnippet,
  onRetry,
  onReply,
  followUps,
  onPickSuggestion,
}: {
  message: StoredMessage
  /** The user's question this answer replies to — the card's name source.
   *  Without it the card was titled by its own first sentence (Abhishek,
   *  2-Sep: "This is a single report view because…" as a pulse heading). */
  askedQuestion?: string
  threadContext?: MsgContext | null
  /** Set when `message.replyToMessageId` resolves to a loaded message — a
   *  short preview of what THIS message was a reply to, shown above it. */
  repliedToSnippet?: string
  onRetry?: () => void
  /** Bubbles a Reply click up with the target message id + a display snippet. */
  onReply?: (target: { id: string; snippet: string }) => void
  followUps?: { questions: string[]; generated: boolean }
  onPickSuggestion?: (question: string) => void
}) {
  const isUser = message.role === "user"
  const stamp = messageTimestamp(message.createdAt)
  return (
    <div className="py-3.5 border-b" style={{ borderColor: "var(--rule)" }}>
      <div className="flex items-center gap-2 flex-wrap">
        <span
          className="text-[11px] font-semibold tracking-[0.05em]"
          style={{ color: isUser ? "var(--mut2)" : "var(--acc)" }}
        >
          {isUser ? "YOU" : "MUNIM"}
        </span>
        {message.context && (
          <span
            className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
            style={{ background: "var(--acc-soft)", color: "var(--acc)" }}
          >
            {message.context.label ?? message.context.kind}
          </span>
        )}
        {stamp && (
          <time
            dateTime={message.createdAt}
            title={stamp.full}
            className="ml-auto text-[10.5px] tabular-nums"
            style={{ color: "var(--mut2)", opacity: 0.75 }}
            data-no-print
          >
            {stamp.short}
          </time>
        )}
      </div>
      {repliedToSnippet && (
        <div
          className="mt-1 flex items-center gap-1.5 text-[11.5px]"
          style={{ color: "var(--mut2)" }}
          data-testid="replied-to-indicator"
        >
          <CornerUpLeft className="w-3 h-3 shrink-0" />
          <span className="truncate">{repliedToSnippet}</span>
        </div>
      )}
      {message.text && !textIsRedundantWithCard(message) && (
        <div className="mt-1.5 text-[14px] leading-relaxed whitespace-pre-wrap">{message.text}</div>
      )}
      {/* Persisted attachments — images render inline (served through the
          authenticated download endpoint), files as labelled chips. */}
      {message.attachments && message.attachments.length > 0 && (
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          {message.attachments.map((a, i) =>
            a.mimeType.startsWith("image/") ? (
              <a
                key={`${a.objectPath}-${i}`}
                href={attachmentUrl(a.objectPath)}
                target="_blank"
                rel="noreferrer"
                title={a.name}
              >
                <img
                  src={attachmentUrl(a.objectPath)}
                  alt={a.name}
                  className="max-h-[180px] max-w-[280px] rounded-[10px] border object-cover"
                  style={{ borderColor: "var(--rule2)" }}
                />
              </a>
            ) : (
              <a
                key={`${a.objectPath}-${i}`}
                href={attachmentUrl(a.objectPath)}
                download={a.name}
                className="inline-flex items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-[12px]"
                style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
              >
                <FileSpreadsheet className="w-4 h-4" style={{ color: "var(--acc)" }} />
                <span className="max-w-[220px] truncate">{a.name}</span>
              </a>
            ),
          )}
        </div>
      )}
      {message.answer && (
        <AnswerCard
          answer={message.answer}
          question={askedQuestion ?? message.text}
          threadContext={threadContext}
          onRetry={onRetry}
          onReply={onReply ? () => onReply({ id: message.id, snippet: answerSnippet(message) }) : undefined}
        />
      )}
      {followUps && onPickSuggestion && <AskNext suggestions={followUps} onPick={onPickSuggestion} />}
    </div>
  )
}
