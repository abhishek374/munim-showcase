/**
 * "Add to a pulse…" — the pulse host of the ONE target list (TargetPicker,
 * board-picker design §2.9). Replaces the hand-rolled dialog that lived in
 * AnswerCard (its own create mode, its own hover handlers). The pulse the
 * conversation came from is suggested first with its reason; "New pulse" is
 * the create row, prefilled with the card title.
 */
import * as React from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  TargetPicker,
  type TargetGroup,
  type TargetItem,
  type TargetPickerHandle,
} from "@/features/boards/components/TargetPicker"
import type { PulseView } from "../pulses-api"

/** From this many pulses the list gets a search field and headings. */
const SEARCH_THRESHOLD = 8

export function PulsePickerDialog({
  open,
  onOpenChange,
  pulses,
  originPulseId,
  defaultName,
  busy,
  createBusy,
  onPick,
  onCreate,
  note,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pulses: PulseView[]
  /** The pulse the conversation came from ("Ask Munim for a follow-up"). */
  originPulseId?: string | null
  /** The card title — a new pulse's prefilled name. */
  defaultName: string
  busy?: boolean
  createBusy?: boolean
  onPick: (pulse: PulseView) => void
  onCreate: (name: string) => void
  /** Above the list — e.g. the cards a multi-card answer adds. */
  note?: React.ReactNode
}) {
  const pickerRef = React.useRef<TargetPickerHandle>(null)
  const { groups, searchable, highlightedId } = React.useMemo(() => {
    const origin = originPulseId ? pulses.find((p) => p.id === originPulseId) : undefined
    const item = (p: PulseView, reason?: string): TargetItem => ({
      id: p.id,
      label: p.name,
      meta: `${p.cards.length} card${p.cards.length === 1 ? "" : "s"}`,
      ...(reason ? { reason } : {}),
      keywords: [p.sourceLabel ?? ""],
      testId: `pulse-picker-option-${p.id}`,
    })
    const suggested = origin ? [item(origin, "the pulse you came from")] : []
    const rest = pulses.filter((p) => p.id !== origin?.id).map((p) => item(p))
    const searchable = pulses.length >= SEARCH_THRESHOLD
    const groups: TargetGroup[] = searchable
      ? [
          ...(suggested.length ? [{ id: "suggested", heading: "Suggested", items: suggested }] : []),
          { id: "all", heading: "All pulses", showCount: true, items: rest },
        ]
      : [{ id: "pulses", items: [...suggested, ...rest] }]
    return { groups, searchable, highlightedId: origin?.id ?? pulses[0]?.id ?? null }
  }, [pulses, originPulseId])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        onEscapeKeyDown={(e) => {
          if (pickerRef.current?.back()) e.preventDefault()
        }}
        className="sm:max-w-[420px] p-0 gap-0 overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
      >
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle className="text-base">Add to a pulse</DialogTitle>
        </DialogHeader>
        {note}
        <div className="border-t" style={{ borderColor: "var(--rule)" }}>
          <TargetPicker
            ref={pickerRef}
            groups={groups}
            highlightedId={highlightedId}
            searchable={searchable}
            searchPlaceholder="Find a pulse…"
            listLabel="Pulses"
            noun="pulse"
            footer={`${pulses.length} pulse${pulses.length === 1 ? "" : "s"}`}
            busy={busy}
            onPick={(id) => {
              const p = pulses.find((x) => x.id === id)
              if (p) onPick(p)
            }}
            create={{
              rowLabel: "New pulse",
              defaultName,
              nameLabel: "Pulse name",
              submitLabel: "Create and add",
              busy: createBusy,
              onCreate: (name) => onCreate(name),
            }}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}
