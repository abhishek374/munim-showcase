import * as React from "react"

type AutoGrowTextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  maxHeight?: number
}

function resizeTextarea(element: HTMLTextAreaElement, maxHeight: number) {
  element.style.height = "auto"
  const nextHeight = Math.min(element.scrollHeight, maxHeight)
  element.style.height = `${nextHeight}px`
  element.style.overflowY = element.scrollHeight > maxHeight ? "auto" : "hidden"
}

export const AutoGrowTextarea = React.forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  ({ maxHeight = 144, onInput, rows = 1, style, value, ...props }, forwardedRef) => {
    const textareaRef = React.useRef<HTMLTextAreaElement>(null)

    React.useImperativeHandle(forwardedRef, () => textareaRef.current as HTMLTextAreaElement)

    React.useLayoutEffect(() => {
      if (textareaRef.current) resizeTextarea(textareaRef.current, maxHeight)
    }, [maxHeight, value])

    return (
      <textarea
        {...props}
        ref={textareaRef}
        rows={rows}
        value={value}
        onInput={(event) => {
          resizeTextarea(event.currentTarget, maxHeight)
          onInput?.(event)
        }}
        style={{ resize: "none", overflowY: "hidden", ...style }}
      />
    )
  },
)

AutoGrowTextarea.displayName = "AutoGrowTextarea"