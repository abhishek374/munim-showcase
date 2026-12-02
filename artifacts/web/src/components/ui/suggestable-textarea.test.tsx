import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"
import * as React from "react"
import { SuggestableTextarea } from "./suggestable-textarea"

/** A minimal controlled wrapper — the real callers (Ask.tsx, EditChatPanel.tsx)
 *  own `value` in their own state and pass `onAcceptSuggestion={setInput}`. */
function Controlled({
  suggestion,
  onKeyDown,
  initial = "",
}: {
  suggestion?: string | null
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  initial?: string
}) {
  const [value, setValue] = React.useState(initial)
  return (
    <SuggestableTextarea
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={onKeyDown}
      suggestion={suggestion}
      onAcceptSuggestion={setValue}
      placeholder="Ask a question…"
      aria-label="composer"
    />
  )
}

describe("SuggestableTextarea", () => {
  it("shows the suggestion as ghost text when empty, and Tab commits it as real, editable value", async () => {
    const user = userEvent.setup()
    render(<Controlled suggestion="How is it computed?" />)

    expect(screen.getByTestId("suggestion-ghost")).toHaveTextContent("How is it computed?")

    const textarea = screen.getByLabelText("composer") as HTMLTextAreaElement
    textarea.focus()
    await user.keyboard("{Tab}")

    expect(textarea.value).toBe("How is it computed?")
    // Committed, not sent — this component knows nothing about submitting.
    expect(screen.queryByTestId("suggestion-ghost")).not.toBeInTheDocument()
  })

  it("suppresses the native placeholder while the ghost is showing, to avoid double gray text", () => {
    render(<Controlled suggestion="How is it computed?" />)
    const textarea = screen.getByLabelText("composer") as HTMLTextAreaElement
    expect(textarea.placeholder).toBe("")
  })

  it("falls back to the native placeholder when there is no suggestion", () => {
    render(<Controlled suggestion={undefined} />)
    expect(screen.queryByTestId("suggestion-ghost")).not.toBeInTheDocument()
    expect(screen.getByLabelText("composer")).toHaveAttribute("placeholder", "Ask a question…")
  })

  it("hides the ghost once there is real text, and lets Tab reach the caller's own handler", async () => {
    const user = userEvent.setup()
    const onKeyDown = vi.fn()
    render(<Controlled suggestion="How is it computed?" onKeyDown={onKeyDown} initial="net sales" />)

    expect(screen.queryByTestId("suggestion-ghost")).not.toBeInTheDocument()

    const textarea = screen.getByLabelText("composer") as HTMLTextAreaElement
    textarea.focus()
    await user.keyboard("{Tab}")

    // Not intercepted: the caller's own Tab handling (e.g. @mention accept) runs.
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    expect(textarea.value).toBe("net sales")
  })
})
