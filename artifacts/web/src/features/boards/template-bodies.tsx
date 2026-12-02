/**
 * Live bodies for card-library templates.
 *
 * A library card on a custom board used to render only its metadata (metric
 * chips) unless it came from an Ask answer — the card library was a list of
 * names, not of working tiles. This map gives a template a real body: the
 * same component the built-in boards draw, so a person composing their own
 * board gets the same tile, not a copy.
 *
 * Keyed by template id (card-templates.ts). A template without an entry keeps
 * the metadata view until it gets one.
 */
import type { ComponentType } from "react"
import { ActionsTodayTile, parseActionsScope } from "@/features/actions/components/ActionsTodayTile"

export const NEEDS_YOU_TODAY_TEMPLATE_ID = "needs-you-today"

export interface TemplateBodyCard {
  id: string
  vizType: string
  /** Free-form per-card settings stored on the card spec (e.g. `boards`). */
  params?: Record<string, unknown>
}

function NeedsYouTodayBody({ card }: { card: TemplateBodyCard }) {
  // Default "all": every board with a feed, honouring the pane's mute — the
  // whole point of this tile on a personal board is one place to look.
  return <ActionsTodayTile scope={parseActionsScope(card.params?.boards)} collapseAt={4} />
}

const BODIES: Record<string, ComponentType<{ card: TemplateBodyCard }>> = {
  [NEEDS_YOU_TODAY_TEMPLATE_ID]: NeedsYouTodayBody,
}

/** The live body for a library card, or null for the metadata fallback. */
export function templateBody(card: TemplateBodyCard): ComponentType<{ card: TemplateBodyCard }> | null {
  if (card.vizType === "actions") return NeedsYouTodayBody
  return BODIES[card.id] ?? null
}
