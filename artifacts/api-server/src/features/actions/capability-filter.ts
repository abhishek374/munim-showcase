/**
 * Capability gating for "what needs you today" (brand contract §1).
 *
 * An action item is a claim about a board's numbers, so it is shown only when
 * the brand's data feeds what it claims: its board must be visible, and the
 * tile or metrics the item's rule reads must be visible / available
 * (`scanItemRequirement` in @workspace/board-grammar — the browser applies the
 * same rule to its providers' items). A board this brand cannot see is not
 * scanned at all.
 *
 * Every function is a pass-through in legacy mode (no capabilities.json).
 *
 * Imports board-capabilities.ts directly, not the boards index: the index
 * pulls in the boards routes, which import pulse, which imports actions.
 * Same deep-import precedent as ask/metric-context.ts → boards/board-specs.ts.
 */
import { isFlagSetIn, isScanItemVisibleIn, type ScanItemRef } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { hiddenTileKeys, isBoardVisible } from "../boards/board-capabilities.js";

/** Is this board scanned / listed at all? Always true in legacy mode. */
export function isActionBoardVisible(slug: string): boolean {
  return isBoardVisible(slug);
}

/** Keep the items this brand's data can stand behind. Returns the same array in legacy mode. */
export function filterVisibleItems<T extends ScanItemRef>(items: T[]): T[] {
  const caps = getCapabilities();
  if (!caps) return items;
  const hidden = new Set(hiddenTileKeys(caps));
  return items.filter((it) => isBoardVisible(it.boardSlug, caps) && isScanItemVisibleIn(caps, hidden, it));
}

/**
 * Does the brand sell through physical stores? True in legacy mode. False for
 * an online-only brand (PilotStore's Shopify export: one `web` "store"), where
 * an action must never send anyone to a store lead or a shop floor, and where
 * a per-store reading of a metric is the business total read twice.
 */
export function brandHasPhysicalStores(): boolean {
  return isFlagSetIn(getCapabilities(), "has_physical_stores");
}
