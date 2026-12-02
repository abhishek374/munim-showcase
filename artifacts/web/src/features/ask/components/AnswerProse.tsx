/**
 * The answer's prose, laid out (founder, 20-Nov-2026: "recommendation first,
 * then the insights, then the data"). The server writes line 1 as the bottom
 * line and the insights as "• " lines (answer-layout.ts); the code's own
 * notes (Window:, Convention:, _Data as of …_) come as separate paragraphs.
 *
 *   - the opening lines before any bullet: the bottom line, set heavier;
 *   - "• " lines: a list;
 *   - a code note paragraph: small and muted, under the prose.
 *
 * A one-paragraph answer renders exactly as before.
 */
const CODE_LINE_RE =
  /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/

const BULLET_RE = /^[•\-*]\s+/

/** "_Data as of …_" → "Data as of …": the italics markers are for WhatsApp. */
const stripItalics = (s: string) => s.replace(/^_(.*)_$/s, "$1")

export function AnswerProse({ text }: { text: string }) {
  const paras = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paras.length <= 1 && !text.includes("\n")) {
    return <p className="text-[14px] font-medium leading-relaxed">{text}</p>
  }
  const prose = paras.filter((p) => !CODE_LINE_RE.test(p))
  const notes = paras.filter((p) => CODE_LINE_RE.test(p))
  return (
    <div data-testid="answer-prose">
      {prose.map((para, i) => {
        const lines = para.split("\n").map((l) => l.trim()).filter(Boolean)
        const lead = [] as string[]
        const bullets = [] as string[]
        const tail = [] as string[]
        for (const l of lines) {
          if (BULLET_RE.test(l)) bullets.push(l.replace(BULLET_RE, ""))
          else if (bullets.length) tail.push(l)
          else lead.push(l)
        }
        return (
          <div key={i} className={i ? "mt-2" : undefined}>
            {lead.length > 0 && (
              <p
                className={i === 0 ? "text-[14.5px] font-semibold leading-snug" : "text-[13.5px] leading-relaxed"}
                style={i === 0 ? { color: "var(--ink)" } : undefined}
              >
                {lead.join(" ")}
              </p>
            )}
            {bullets.length > 0 && (
              <ul className="mt-2 flex flex-col gap-1.5 pl-4 list-disc text-[13.5px] leading-relaxed marker:text-[var(--mut2)]">
                {bullets.map((b, j) => (
                  <li key={j}>{b}</li>
                ))}
              </ul>
            )}
            {tail.length > 0 && <p className="mt-2 text-[13.5px] leading-relaxed">{tail.join(" ")}</p>}
          </div>
        )
      })}
      {notes.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1">
          {notes.map((n, i) => (
            <p key={i} className="text-[11.5px] leading-snug" style={{ color: "var(--mut2)" }}>
              {stripItalics(n)}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}
