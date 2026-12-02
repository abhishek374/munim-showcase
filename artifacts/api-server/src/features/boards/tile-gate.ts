/**
 * Tile gating for spec boards — the brand contract's tile rule applied to a
 * BoardSpec (d2c `.agents/specs/munim-brand-contract.md` §1).
 *
 * A tile is kept iff every metric it declares is `yes`/`partial` for this
 * brand (and any brand flag it needs is set — store-grain tiles need physical
 * stores). A "what needs you today" tile declares no metrics of its own: it
 * summarises the board, so it is kept only while the board keeps at least one
 * other tile — otherwise it would be the only thing left on a board whose
 * data is absent.
 *
 * Legacy (no capabilities.json): the spec is returned unchanged — the same
 * object, so nothing downstream can tell the gate exists.
 *
 * Deliberately does not import board-specs.ts (which imports this): the
 * board-level rules that need the spec table live in board-capabilities.ts.
 */
import { isTileVisibleIn, type MaybeCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import type { BoardSpec, TileSpec } from "./board-specs.js";

/** Tiles that list a board's action items rather than metrics. */
export function isActionsTile(t: Pick<TileSpec, "vizKind">): boolean {
  return t.vizKind === "actions-today";
}

export function isSpecTileVisible(t: Pick<TileSpec, "key" | "metrics">, caps: MaybeCapabilities = getCapabilities()): boolean {
  return isTileVisibleIn(caps, t.key, t.metrics);
}

/** The spec as this brand sees it: hidden tiles removed. Unchanged (same object) in legacy mode. */
export function gateBoardSpec(spec: BoardSpec, caps: MaybeCapabilities = getCapabilities()): BoardSpec {
  if (!caps) return spec;
  const content = spec.tiles.filter((t) => !isActionsTile(t) && isSpecTileVisible(t, caps));
  // An actions tile that declares the metrics its items read (brand-mode Web
  // Flow: the Pixel's exposures) also needs those fed, not just a sibling tile.
  const tiles = spec.tiles.filter((t) =>
    isActionsTile(t) ? content.length > 0 && (!t.metrics?.length || isSpecTileVisible(t, caps)) : content.includes(t),
  );
  return { ...spec, tiles };
}
