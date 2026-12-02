import * as React from "react"
import { AutoGrowTextarea } from "./auto-grow-textarea"

export type SuggestableTextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  maxHeight?: number
  value: string
  /**
   * The next suggested question — shown as inline ghost text in place of the
   * native placeholder while the composer is empty, exactly like the chip
   * it mirrors. Tab commits it into the real, editable value (it does not
   * send it) — the same "press Tab for the suggestion" affordance ChatGPT
   * and Claude's own composers use (Abhishek, 8-Sep).
   */
  suggestion?: string | null
  /** Called with `suggestion` when Tab commits it. Wire this to whatever
   *  sets the controlled `value` — this component never mutates it itself. */
  onAcceptSuggestion?: (text: string) => void
}

/**
 * Wraps AutoGrowTextarea with the ghost-suggestion overlay. Only meaningful
 * while `value` is empty: there is no typed prefix to align ghost text
 * after, so it can sit exactly where the native placeholder would, styled
 * with the same className/style as the real textarea for pixel-perfect
 * alignment (a second, identical border/background drawn on top of the
 * first is visually indistinguishable from one).
 *
 * Callers that also handle Tab for something else (e.g. @mention
 * autocomplete) should check their own condition first — this only acts
 * when `value` is empty, and a mention popup implies non-empty input, so
 * the two never actually compete in practice.
 */
export const SuggestableTextarea = React.forwardRef<HTMLTextAreaElement, SuggestableTextareaProps>(
  ({ suggestion, onAcceptSuggestion, onKeyDown, value, placeholder, className, style, ...props }, forwardedRef) => {
    const innerRef = React.useRef<HTMLTextAreaElement>(null)
    React.useImperativeHandle(forwardedRef, () => innerRef.current as HTMLTextAreaElement)

    const showGhost = Boolean(suggestion) && value.length === 0

    function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
      if (e.key === "Tab" && showGhost && suggestion) {
        e.preventDefault()
        onAcceptSuggestion?.(suggestion)
        // The controlled value lands on the next render — grab the caret
        // once it does rather than racing it.
        requestAnimationFrame(() => {
          const el = innerRef.current
          if (el) el.setSelectionRange(el.value.length, el.value.length)
        })
        return
      }
      onKeyDown?.(e)
    }

    return (
      <div className="relative">
        {showGhost && (
          <div
            aria-hidden
            data-testid="suggestion-ghost"
            className={className}
            style={{ ...style, position: "absolute", inset: 0, color: "var(--mut2)", pointerEvents: "none" }}
          >
            {suggestion}
          </div>
        )}
        <AutoGrowTextarea
          {...props}
          ref={innerRef}
          value={value}
          placeholder={showGhost ? undefined : placeholder}
          className={className}
          style={style}
          onKeyDown={handleKeyDown}
        />
      </div>
    )
  },
)

SuggestableTextarea.displayName = "SuggestableTextarea"
