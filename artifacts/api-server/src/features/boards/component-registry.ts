/**
 * Component vocabulary — layer 1 of the standardized-board design (Phase A).
 *
 * The bespoke tile renderers (`inv-cover`, `inv-dead-stock`, `stores-now`…) are
 * really instances of a small set of component TYPES. This file is the ONE home
 * of each type's design contract — frame, slots, interaction, locked rules,
 * colour rule, defaults — board- AND pulse-agnostic. A tile in board-specs.ts
 * only NAMES its component (via vizKind → component_id here) and fills slots; the
 * design detail lives here once, never per tile.
 *
 * The inventory board needs 6 types; the Sales / Hourly / Product boards add
 * chart, dated-grid, dual-table and row-drill types to the SAME registry — this
 * is the board-agnostic vocabulary, derived from the signed-off board specs
 * (HANDOFF-*-board-combined-v1) whose mockups are the source of truth.
 *
 * A board gets the context layer once it is SPEC-DRIVEN (its tiles live in
 * board-specs.ts with a vizKind mapped below). Only `sales-hourly` and
 * `inventory-aging` are spec-driven today. Sales (`network-pulse`) and Product
 * Drops (`product-drops`) are COMMITTED but still bespoke page code
 * (SalesBoard.tsx / Drops.tsx) — as inventory once was before f8e78e9 migrated
 * it — and the v4 Products & Drops redesign is uncommitted working-tree work.
 * Their component types are pre-registered here so the vocabulary is complete;
 * vizKind wiring lands when each board is migrated to spec-driven.
 *
 * Phase A uses this to GROUND Ask: resolveContext() cherry-picks the one
 * contract in play (editing a tile) or lists the menu (new tile), so Ask
 * generates standardized specs that hit the right columns / grain / verdict /
 * number grammar — without the founder re-typing the design rules each time.
 * No renderer change yet; Phase B builds the generic renderers that consume the
 * same contracts and makes a generated tile BE the component.
 *
 * Single source of truth: this typed module. `componentRegistryJson()` derives
 * the JSON mirror from it, so there is no hand-copied JSON that can drift.
 *
 * The founder rulings locked 2026-08-20 are encoded in the `locked` rules:
 *  - number grammar: ≤4 integer digits + ≤2 decimals, L→Cr at ≥1 Cr
 *  - summary_queue: single-tap resolve (not the 4-chip model), trigger-gated regen
 *  - every metric carries a baseline comparison; ask, never fabricate one
 * Design law source: docs/BOARD-DESIGN-GUIDELINES.md.
 */

/** A slot the component reads. `shape` is a human/LLM-readable type sketch. */
export interface SlotContract {
  required: boolean;
  shape: string;
  note?: string;
}

export interface ComponentContract {
  /** Stable id a tile names to select this component. */
  component_id: string;
  version: number;
  /** "tile" = titled/legended TileCard shell; "strip" = bare (stat band). */
  frame: "tile" | "strip";
  /** One line: when Ask should reach for this component for a NEW tile. */
  use_when: string;
  /** The tiles that are instances of this type today. */
  instances: string[];
  slots: Record<string, SlotContract>;
  /** Interaction grammar the renderer applies (disclosure, folding, drill). */
  interaction: string;
  /** Rules the shell enforces — Ask must not fight these. */
  locked: string[];
  /** How colour is assigned (always a verdict past a printed threshold). */
  colour_rule: string;
  /** Documented defaults for optional slots (so Ask needn't ask about them). */
  defaults: Record<string, string>;
  /** Optional? Not every board includes this component. */
  optional: boolean;
  /** The Phase-B generic React renderer that will consume this contract. */
  renderer: string;
}

// The number-grammar rule, repeated into every component's locked set so a tile
// of any type formats identically. Founder ruling 2026-08-20.
const DIGIT_BUDGET =
  "number grammar: ≤2 decimals AND ≤4 integer (non-decimal) digits; up-unit to shed digits (₹ Indian format, L→Cr at ≥1 Cr, e.g. 19.17 Cr not 1917 L)";
const BASELINE_RULE =
  "every metric carries a baseline comparison (target, else last-70 avg, else forecast); never fabricate one — if none is given/derivable, ask the founder which to use";

export const COMPONENT_REGISTRY: Record<string, ComponentContract> = {
  stat_band: {
    component_id: "stat_band",
    version: 1,
    frame: "strip",
    use_when:
      "a board's headline KPIs — 3–4 big numbers, each with its own baseline, shown as a bare strip above the tiles",
    instances: ["inventory-aging:stat-band"],
    slots: {
      stats: {
        required: true,
        shape:
          "[{ label, value:{metric}, comparison:{kind:target|band|baseline, of}, foot?, tone_rule?, drill? }]",
        note: "3–4 cards; more than 4 stops reading as a glance. `drill` (optional, soft guideline) points a KPI at the rows that compose it",
      },
    },
    interaction: "none — a glance strip, no disclosure, no controls",
    locked: [
      "3–4 KPIs max (a glance, not a table)",
      "value 29px; a share carries no sign, a delta carries its sign, a rate its unit",
      "colour only past a printed threshold; running/MTD never coloured vs a closed target",
      BASELINE_RULE,
      DIGIT_BUDGET,
    ],
    colour_rule: "per-stat: value past its baseline → --neg / --pos, else --ink",
    defaults: { foot: "the baseline in words (e.g. 'target 55–65 days')" },
    optional: true,
    renderer: "StatBand",
  },

  sectioned_table: {
    component_id: "sectioned_table",
    version: 1,
    frame: "tile",
    use_when:
      "a per-row list (SKUs, SKU×store, categories, stores, windows) — flat, ranked worst-first, band-split, section-split, or faceted one-table-per-dimension; each row typically ends in a verdict or read",
    instances: [
      "inventory-aging:cover",
      "inventory-aging:dead-stock",
      "inventory-aging:stockouts",
      "inventory-aging:index",
    ],
    slots: {
      columns: {
        required: true,
        shape:
          "[{ key, label, type:num|text|combined|stacked|verdict, unit?, align? }] — 'combined' is one '/' cell ('657 · ₹3.8L'); 'stacked' is a main value + a muted sub-line (the 'metric and its expectation share ONE cell' rule, e.g. Sales with a vs-expected sub); never split either into two columns",
      },
      row_source: {
        required: true,
        shape: "{ metric, grain, rank_by? } — rank_by set makes it a ranked (worst-first) table",
      },
      sections: {
        required: false,
        shape:
          "[{ id, title, filter, default_open }] — labelled sections, OR band-derived (short/healthy/surplus/aged), OR mode-switched (e.g. Winners&losers: band mode Accelerating/Declining vs quadrant mode, chosen by a control), OR omitted for a flat table",
      },
      control: {
        required: false,
        shape:
          "one control, OR a `.cardbar` of several (the guidelines-B4 exception, only when they can't fit one header line). Kinds: segment-toggle (channel Overall/Retail/Website), window-toggle (7/15/30, 'ranked-on'), store-selector, quadrant multi-select, cross-select (× across dimensions), row-changing accent control (`.cbrank`, own line, changes WHICH rows appear — and may change the velocity formula)",
        note: "a single control renders top-right of the header; a multi-control cardbar sits right-aligned below the header",
      },
      facet: {
        required: false,
        shape:
          "{ by: dimension } — render ONE sub-table per facet value (e.g. attributes: a table per category/colour/character), each a tr.sec header with its own totals + a per-row + that opens its top-10 (cap 10)",
      },
      verdict: {
        required: false,
        shape: "{ badge_from, phrase_from } — a coloured badge word + short imperative phrase (or a plain '→ Inventory' hand-off on the Product board)",
      },
    },
    interaction:
      "±-outline toggle on the section row (col 1); collapsed shows top 5, + reveals all; a large flat list may page (e.g. 50/page) instead; a faceted table's rows drill to top-10 on +; same-shape sections share ONE <table> so columns stay aligned",
    locked: [
      "same-shape sections = ONE <table>, never two stacked tables (different shapes → dual_table)",
      "only tr.sec / tr.tot bold — no data cell (incl. column 1) is bold",
      "verdict = coloured badge word + short imperative phrase (unless the column is already the verb)",
      "combined '/' and stacked-sub cells are ONE cell each; a stacked cell = main value + muted sub-line",
      "one control sits top-right of the header; a multi-control `.cardbar` is the B4 exception, used only when controls can't fit one line — kept to right-aligned rows",
      "a row-changing control is accent-coloured on its own line (it changes which rows appear, not just columns)",
      "colour only past a printed threshold; a red cell carries a verb; context rows/shares are --mut2, never a verdict colour",
      "numeric cells --mut not --mut2; missing = —",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell: value crosses its printed threshold → colour class",
    defaults: {
      sections_open: "action-bearing sections open, reference sections collapsed",
      control: "none",
    },
    optional: false,
    renderer: "SectionedTable",
  },

  ranked_action_list: {
    component_id: "ranked_action_list",
    version: 1,
    frame: "tile",
    use_when:
      "a ranked list — either the headline 'do these in order' action list (ranked by ₹ impact, small tail folded) OR a plain 'what actually sold' reference (top products / top sellers, no verdict), both with a total row",
    instances: ["inventory-aging:transfers"],
    slots: {
      columns: {
        required: true,
        shape: "[{ key, label, type, unit?, align? }] — includes a rank (#) column",
      },
      row_source: { required: true, shape: "{ metric, grain, rank_by }" },
      fold_threshold: {
        required: false,
        shape: "{ value, label } — action lists fold the small tail behind '+ show N more under ₹X'",
      },
      paging: {
        required: false,
        shape: "{ per_page } — a long plain ranking pages instead of folding (e.g. top sellers 50/page)",
      },
      total_row: {
        required: true,
        shape:
          "{ label, value_metric } — a SUM for an action list (total ₹ freed), or a recomputed RATIO for a reference list ('average per selling SKU'); a ratio is never a column-sum",
      },
    },
    interaction:
      "ranked highest-impact (or highest-value) first; an action list folds the small tail behind a ₹ threshold, a long reference list pages (N/page) — never both",
    locked: [
      "ranked strictly by the chosen measure (₹ impact for actions, units/sales for a reference list)",
      "total row bold; for an action list the ₹ is only real once the unit sells (say so in the legend); a ratio total is recomputed, never summed",
      "only tr.sec / tr.tot bold",
      DIGIT_BUDGET,
    ],
    colour_rule: "the released-value column is --pos; source/idle cover is --warn",
    defaults: { fold_threshold: "₹10,000" },
    optional: false,
    renderer: "RankedActionList",
  },

  scorecard_table: {
    component_id: "scorecard_table",
    version: 1,
    frame: "tile",
    use_when:
      "a small fixed set of KPIs read across time rows (weeks then month-closes) against a target row",
    instances: ["inventory-aging:scorecard"],
    slots: {
      rows: {
        required: true,
        shape: "[{ label, running? }] — running (MTD) rows never coloured vs a closed target",
      },
      columns: {
        required: true,
        shape:
          "[{ key, label, target, colour_rule: ceiling|band|floor }] — each KPI its own direction",
      },
      target_row: { required: true, shape: "{ per-column target string, muted }" },
    },
    interaction: "static table; an MTD marker flags the running row",
    locked: [
      "the running (MTD) row is never coloured against a closed-period target",
      "target row muted; only tr.sec / tr.tot bold",
      "each KPI coloured by its own direction (ceiling ≤, band, floor ≥)",
      BASELINE_RULE,
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell vs the column target, by that column's ceiling/band/floor direction",
    defaults: {},
    optional: false,
    renderer: "ScorecardTable",
  },

  monthly_snapshot: {
    component_id: "monthly_snapshot",
    version: 1,
    frame: "tile",
    use_when:
      "a slow scorecard read month-on-month — metrics as rows, months as columns, a target column, optional category drill",
    instances: ["inventory-aging:ageing-gmroi"],
    slots: {
      metrics: {
        required: true,
        shape: "[{ label, sub?, format, target, colour_rule: ceiling|band|floor }]",
      },
      periods: { required: true, shape: "{ source: months, running flag on the current month }" },
      breakdown: {
        required: false,
        shape: "{ by, default_open, month_selector } — per-category detail for the selected month",
      },
    },
    interaction:
      "dates ARE the columns here (the month grid is the point); running month carries an MTD marker; a ±-outline opens the category breakdown",
    locked: [
      "dates as columns only because the month grid is the point (else dates are rows)",
      "running month MTD marker; colour fires only past the target bar",
      "a high GMROI on low turns can still be healthy — colour is a flag, not a verdict",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell vs the metric's target bar, by ceiling/band/floor; running month uncoloured",
    defaults: { breakdown: "open, defaulting to the running month" },
    optional: false,
    renderer: "MonthlySnapshot",
  },

  summary_queue: {
    component_id: "summary_queue",
    version: 1,
    frame: "tile",
    use_when:
      "the board's 'what needs you today' block — the cross-tile issues ranked by rupee impact, each single-tap resolvable",
    instances: ["inventory-aging:summary", "sales-hourly:summary"],
    slots: {
      items: {
        required: true,
        shape: "{ source: metric, rank_by: ₹-impact, dedup: one-root-issue-per-item }",
      },
      item_shape: {
        required: true,
        shape: "{ headline, line (≤2 lines), action } — a coloured kind bar on the left",
      },
    },
    interaction:
      "single-tap an item to resolve it (records the action; tapping again undoes before it persists); 'show more' expands past the first 4",
    locked: [
      "ranked strictly by ₹ impact, one root issue per item (dedup)",
      "single-tap resolve — records the action; NOT the four-chip Acknowledge/Done/Incorrect/Snooze model",
      "trigger-gated regen: an item with no new trigger is kept as-is (resolution state preserved); only a new trigger mints a new item",
      "persist_until = resolved by tap OR superseded by a new trigger",
      "description/line ≤2 lines; minimise whitespace",
      DIGIT_BUDGET,
    ],
    colour_rule: "the left kind-bar carries the tone (stockout --neg, transfer --pos, dead-stock --warn)",
    defaults: {},
    optional: true,
    renderer: "SummaryQueue",
  },

  // ── Types the Sales / Hourly / Product boards add (pre-registered) ──────────
  // Live vizKind wiring exists only for spec-driven boards (Hourly today);
  // Sales (bespoke SalesBoard.tsx) and Products & Drops (not yet built) list
  // their intended tiles as "(planned)" until they become spec-driven.

  dated_grid: {
    component_id: "dated_grid",
    version: 1,
    frame: "tile",
    use_when:
      "a store×day matrix where dates ARE the columns — the sanctioned dates-as-columns exception (only ONE such card per board)",
    instances: ["network-pulse:store-day-grid (planned — Sales not yet spec-driven)"],
    slots: {
      rows: { required: true, shape: "{ source: stores (or the dimension being gridded) }" },
      date_columns: { required: true, shape: "{ window: last N days, latest right }" },
      cell: {
        required: true,
        shape: "{ value:{metric}, colour_vs: that row-day's OWN forecast, threshold }",
      },
    },
    interaction:
      "static grid; each cell coloured against that store-day's own demand forecast, only past a threshold",
    locked: [
      "the ONLY dates-as-columns card on a board, and it declares itself so (guidelines A4)",
      "cell colour vs that row-day's OWN forecast, past a threshold only — never a flat scale",
      "every other dimension card keeps dates in the compact window set, not columns",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell: sales vs that store-day's own forecast, past a threshold",
    defaults: { date_columns: "last 14 days" },
    optional: true,
    renderer: "DatedGrid",
  },

  band_columns_chart: {
    component_id: "band_columns_chart",
    version: 1,
    frame: "tile",
    use_when:
      "an 'is this inside normal?' read — a column per period against the RANGE the forecast allows, coloured only when a bar leaves the band",
    instances: ["sales-hourly:today-fill"],
    slots: {
      columns: { required: true, shape: "{ source: per-period value (e.g. per-hour sales) }" },
      band: {
        required: true,
        shape: "{ source: the forecast interval for each period (a range, not a line) }",
      },
      series: { required: false, shape: "{ channels: [overall, stores, web] — one band per channel }" },
      context_line: { required: false, shape: "{ e.g. 7-day average — drawn as --mut2, never a target }" },
    },
    interaction:
      "a bar takes colour only when it leaves the band — red below, green above; inside the band is ink however far from the forecast line",
    locked: [
      "a BAND, not a single forecast line (a line implies precision the model lacks — guidelines A2)",
      "context lines (7-day avg) are --mut2, never a verdict colour",
      "a bar is coloured only when it leaves its stated range; the range edge is the threshold, not the forecast line",
      "the hourly ranges sum back to the day's interval (a decomposition, not an independent model)",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-bar vs its band edge (below → --neg, above → --pos), else ink",
    defaults: { series: "Overall, plus stores and web" },
    optional: true,
    renderer: "BandColumnsChart",
  },

  cumulative_line_chart: {
    component_id: "cumulative_line_chart",
    version: 1,
    frame: "tile",
    use_when:
      "where a period will land — cumulative lines, one colour per channel, SOLID through the last complete day then DASHED as forecast",
    instances: ["sales-hourly:week-month"],
    slots: {
      lines: { required: true, shape: "{ series: channels, each cumulative on one honest shared scale }" },
      split: {
        required: true,
        shape: "{ solid: actual through the last COMPLETE day, dashed: forecast beyond it }",
      },
    },
    interaction:
      "today is never plotted as a completed actual — an incomplete day is dashed-forecast only, so no invented right-hand slump",
    locked: [
      "a separate line per channel, never a stacked column on a time axis (guidelines A2)",
      "solid = actual through the last complete day; dashed = forecast; today is not an actual",
      "one honest shared scale (web is a tenth of retail because it IS a tenth)",
      DIGIT_BUDGET,
    ],
    colour_rule: "one fixed colour per channel; no threshold colouring (this is a trajectory, not a verdict)",
    defaults: {},
    optional: true,
    renderer: "CumulativeLineChart",
  },

  dual_table: {
    component_id: "dual_table",
    version: 1,
    frame: "tile",
    use_when:
      "two DIFFERENTLY-shaped tables in one tile — e.g. out-of-stock + biggest-sellers, or a cohort grid + an age-contribution grid",
    instances: [
      "sales-hourly:product-status",
      "products-drops:sku-maturity (planned — Products board not yet built)",
    ],
    slots: {
      tables: {
        required: true,
        shape: "[{ title, columns:[…], row_source:{metric,grain} }] — exactly two, each its own shape",
      },
    },
    interaction: "each table renders independently in its own shape; a shared filter may drive both",
    locked: [
      "two shapes = two <table> elements, NEVER nested into one (guidelines B5/G.6 — the exact drift the SKU-maturity mockup got wrong)",
      "each table follows the sectioned_table cell grammar (no bold data cells, verdict = badge + phrase)",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell within each table, on its own thresholds",
    defaults: {},
    optional: true,
    renderer: "DualTable",
  },

  row_drill_panel: {
    component_id: "row_drill_panel",
    version: 1,
    frame: "tile",
    use_when:
      "occasion/event rows where TAPPING a row opens a full detail panel — a disclosure primitive distinct from the ± outline",
    instances: [
      "products-drops:demand-calendar-ahead (planned — Products board not yet built)",
      "products-drops:demand-calendar-behind (planned — Products board not yet built)",
    ],
    slots: {
      rows: { required: true, shape: "{ columns:[…], row_source:{metric, grain} } — the collapsed list" },
      detail_panel: {
        required: true,
        shape:
          "{ blocks: [what-worked, top-SKUs, ramp/curve chart, prepare/carry-forward checklist] } — opens on row tap",
      },
    },
    interaction:
      "tap a row → its detail panel (occrow → occdet); this is a SEPARATE primitive from the ± outline — never swap one for the other",
    locked: [
      "the row-tap detail panel and the ± outline are both intentional and distinct — never replace one with the other (guidelines B4)",
      "on the Product board every card hands the stock verb to Inventory — the panel's action is '→ Inventory', never 'clear/reorder' here",
      DIGIT_BUDGET,
    ],
    colour_rule: "the row's signal/status badge carries the tone; the panel's charts colour past their own thresholds",
    defaults: { detail_panel: "closed — opens on row tap" },
    optional: true,
    renderer: "RowDrillPanel",
  },

  faceted_table: {
    component_id: "faceted_table",
    version: 1,
    frame: "tile",
    use_when:
      "one sub-table PER dimension value (a table per category / colour / character…) — the same shape repeated across facets, each its own small table",
    instances: ["product-catalogue:attributes"],
    slots: {
      tables: {
        required: true,
        shape:
          "[{ title, dataset, columns:[{key,label,type,format?,align?}] }] — 2+ facet sub-tables, each bound to its own executed dataset (dN); every column.key is a real key in that dataset's rows",
      },
    },
    interaction: "each facet renders as its own <table>, stacked; a shared filter/mode may drive all of them",
    locked: [
      "one <table> per facet — never nest facets into a single grid",
      "each facet follows the sectioned_table cell grammar (no bold data cells, verdict = badge + phrase)",
      DIGIT_BUDGET,
    ],
    colour_rule: "per-cell within each facet, on its own thresholds",
    defaults: {},
    optional: true,
    renderer: "DualTable",
  },
};

/**
 * vizKind (board-specs.ts) → component_id. The bridge that lets resolveContext
 * name a built-in tile's component. Hourly-board vizKinds are not yet mapped to
 * component types (they predate this vocabulary); they resolve to undefined and
 * are simply not annotated — safe and additive.
 */
export const VIZKIND_TO_COMPONENT: Record<string, string> = {
  // "What needs you today" on every board (ActionsTodayTile)
  "actions-today": "summary_queue",
  // Inventory & Cash board (spec-driven)
  "inv-stat-band": "stat_band",
  "inv-scorecard": "scorecard_table",
  "inv-stockouts": "sectioned_table",
  "inv-transfers": "ranked_action_list",
  "inv-cover": "sectioned_table",
  "inv-dead-stock": "sectioned_table",
  "inv-index": "sectioned_table",
  "inv-ageing-gmroi": "monthly_snapshot",
  // Hourly sales deep dive (spec-driven) — component set from
  // HANDOFF-sales-hourly-board-combined-v1 §2.
  "stores-now": "sectioned_table",
  "today-fill": "band_columns_chart",
  "week-month": "cumulative_line_chart",
  "product-status": "dual_table",
  // Product Catalogue board (spec-driven) — the ported v4 mockup.
  "prod-stat-band": "stat_band",
  "prod-catalog-pulse": "sectioned_table",
  "prod-sku-maturity": "dual_table",
  "prod-top-sellers": "ranked_action_list",
  "prod-winners-losers": "sectioned_table",
  "prod-attributes": "sectioned_table",
  "prod-calendar-ahead": "row_drill_panel",
  "prod-calendar-behind": "row_drill_panel",
  // Sales (network-pulse) and Products & Drops are NOT spec-driven yet, so they
  // have no vizKinds to map here. Their card→component classification lives in
  // the specs (HANDOFF-sales-board-combined-v1, HANDOFF-product-board-combined-v1)
  // and every component they use is registered above — wiring lands when those
  // boards are migrated to / built as spec boards.
};

export function getComponent(id: string | undefined): ComponentContract | undefined {
  return id ? COMPONENT_REGISTRY[id] : undefined;
}

export function componentForVizKind(vizKind: string | undefined): ComponentContract | undefined {
  return getComponent(vizKind ? VIZKIND_TO_COMPONENT[vizKind] : undefined);
}

/** Derive the JSON mirror from the one typed source (no hand-copied file). */
export function componentRegistryJson(): string {
  return JSON.stringify(COMPONENT_REGISTRY, null, 2);
}

/**
 * Cherry-pick: render ONE component's contract compactly for the context block
 * (editing a tile — Ask changes only the asked slot, the grammar is surfaced so
 * it stays inside the design law). Kept terse so it doesn't bloat the prompt.
 */
export function renderContractForContext(c: ComponentContract): string {
  const slots = Object.entries(c.slots)
    .map(([k, s]) => `    - ${k}${s.required ? " (required)" : ""}: ${s.shape}${s.note ? ` — ${s.note}` : ""}`)
    .join("\n");
  const locked = c.locked.map((l) => `    - ${l}`).join("\n");
  return [
    `COMPONENT "${c.component_id}" (v${c.version}, frame: ${c.frame}) — ${c.use_when}`,
    `  Slots:`,
    slots,
    `  Interaction: ${c.interaction}`,
    `  Locked rules (do not fight these):`,
    locked,
    `  Colour: ${c.colour_rule}`,
  ].join("\n");
}

/**
 * The menu: one line per component so Ask can pick the fitting type for a NEW
 * tile, then (only for the chosen one) reason from its full contract. Optional
 * components are marked so a board can omit them.
 */
export function renderComponentMenu(): string {
  const lines = Object.values(COMPONENT_REGISTRY)
    .map((c) => `  - ${c.component_id}${c.optional ? " (optional)" : ""}: ${c.use_when}`)
    .join("\n");
  return [`COMPONENT VOCABULARY — a new tile picks ONE of these and fills its slots:`, lines].join("\n");
}
