/**
 * Sales board copy that depends on what the brand's data can show.
 *
 * Copy must not point at numbers the reader cannot see: a brand with no unit
 * costs has no margin anywhere on the board, a one-channel brand has no
 * channel switch, and a brand with no drop calendar has no drops to check
 * (PilotStore, 4-Oct-2026). Legacy mode (everything available) reads exactly
 * as before.
 */

export interface SalesCopyInputs {
  /** Gross margin is computable (unit costs entered). */
  margin: boolean
  /** The tile draws a channel switch (more than one channel). */
  channelSwitch: boolean
  /** The brand has a drop calendar. */
  drops: boolean
}

export function categoriesCopy(c: SalesCopyInputs): { subtitle: string; action: string } {
  const pick = c.channelSwitch ? "Pick the metrics and the channel" : "Pick the metrics"
  return {
    subtitle:
      "Biggest first, over the same windows as every other card. " +
      (c.margin
        ? `${pick} — margin varies a lot between categories, so a mix shift moves the blended margin on its own.`
        : `${pick}.`),
    action: c.drops
      ? "Watch share, not just sales: a category that loses share two weeks running needs its drop calendar checked before its pricing."
      : "Watch share, not just sales: a category that loses share two weeks running needs its range and listings checked before its pricing.",
  }
}

export function productsCopy(c: SalesCopyInputs): { subtitle: string; action: string } {
  return {
    subtitle:
      "Lists over one set of columns. The window they are ranked on is a switch, not a fixed choice — yesterday for a reaction, 30 days for a decision. " +
      (c.channelSwitch ? "Pick the metrics and the channel too." : "Pick the metrics too."),
    action: c.margin
      ? "A faller with healthy margin is usually availability. A faller with collapsing margin is already being marked down — check which before you reorder."
      : "A faller is usually availability or a markdown — check whether it is out of stock or being discounted before you reorder.",
  }
}
