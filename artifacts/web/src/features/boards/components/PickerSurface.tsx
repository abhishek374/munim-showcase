/**
 * Where a target picker opens from an inline trigger (board-picker design
 * §2.8): a Radix Popover anchored below the trigger on desktop, the same
 * content in a Radix Dialog bottom sheet under 640px. One component, two
 * hosts, chosen by a media query. Esc inside the create sub-state goes back to
 * the list (the picker's back()), otherwise it closes and Radix returns focus
 * to the trigger.
 */
import * as React from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import type { TargetPickerHandle } from "./TargetPicker"

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = React.useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches,
  )
  React.useEffect(() => {
    if (typeof window.matchMedia !== "function") return
    const mq = window.matchMedia(query)
    const on = () => setMatches(mq.matches)
    on()
    mq.addEventListener?.("change", on)
    return () => mq.removeEventListener?.("change", on)
  }, [query])
  return matches
}

export function PickerSurface({
  open,
  onOpenChange,
  trigger,
  label,
  pickerRef,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The trigger button ("Change board"). */
  trigger: React.ReactElement<{ onClick?: React.MouseEventHandler }>
  /** Accessible name of the popover / sheet ("Choose a board"). */
  label: string
  pickerRef?: React.RefObject<TargetPickerHandle | null>
  children: React.ReactNode
}) {
  const sheet = useMediaQuery("(max-width: 639px)")
  const onEscapeKeyDown = (e: KeyboardEvent) => {
    if (pickerRef?.current?.back()) e.preventDefault()
  }

  if (sheet) {
    return (
      <>
        {React.cloneElement(trigger, { onClick: () => onOpenChange(true) })}
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent
            aria-describedby={undefined}
            onEscapeKeyDown={onEscapeKeyDown}
            className="p-0 gap-0 overflow-hidden top-auto bottom-0 left-0 translate-x-0 translate-y-0 max-w-none w-full rounded-t-[14px] rounded-b-none motion-reduce:animate-none"
            style={{ background: "var(--surface)", borderColor: "var(--rule2)" }}
          >
            <DialogTitle className="sr-only">{label}</DialogTitle>
            <div className="pt-8">{children}</div>
          </DialogContent>
        </Dialog>
      </>
    )
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        collisionPadding={12}
        aria-label={label}
        onEscapeKeyDown={onEscapeKeyDown}
        className="w-[360px] max-w-[calc(100vw-24px)] p-0 overflow-hidden rounded-[12px] motion-reduce:animate-none"
        style={{ background: "var(--surface)", borderColor: "var(--rule2)", boxShadow: "var(--shadow)" }}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}
