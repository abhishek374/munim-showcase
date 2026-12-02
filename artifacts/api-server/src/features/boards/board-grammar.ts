/**
 * The Board Grammar — the machine-readable law every generated board obeys.
 *
 * Founder ruling 2026-08-28 (the Board Studio plan, §3). Three parts:
 *
 *   1. Comparison policy BY METRIC TYPE — which windows, which baseline, which
 *      aggregations a tile shows. Typed policy, never per-tile taste. For
 *      ratio metrics the benchmark order is target → forecast → trailing
 *      run-rate (this supersedes the older "target, else last-70 avg, else
 *      forecast" ordering in the component registry's BASELINE_RULE).
 *   2. Data honesty tiers — REAL (metric-layer computed, quiet default),
 *      SAMPLE (dummy, watermarked, never narrated as insight), PROVIDED
 *      (owner-typed, labeled with its date so a stale hardcode announces
 *      itself).
 *   3. Hard caps + theme lock — ≤10 tiles (HARD: past it the answer is a
 *      second board, not an eleventh tile), ≤6 stat-band KPIs, components
 *      only from the registry, cosmetic deviations carry the caveat line.
 *
 * This module is pure: it validates a BoardDraft and answers policy questions.
 * It fetches nothing and imports nothing that does.
 */
import { COMPONENT_REGISTRY } from "./component-registry.js";

/** Past this the board does not load well and does not read well. HARD cap. */
export const MAX_TILES = 10;
/** The stat band carries at most this many KPIs; detail lives a tile deeper. */
export const MAX_STAT_KPIS = 6;
/** Soft target — a board past this many tiles gets a "consider splitting" nudge. */
export const RECOMMENDED_TILES = 8;

export type MetricKind = "additive" | "ratio" | "gauge";

export type DataTier = "real" | "sample" | "provided";

export interface ComparisonPolicy {
  /** Windows the tile shows, in order. */
  windows: string[];
  /** The baseline comparison, stated as the rule the tile prints. */
  baseline: string;
  /** Aggregations shown across the windows. */
  aggregations: ("total" | "average" | "delta")[];
}

/**
 * The typed comparison policy. The planner picks the row by metric kind —
 * a tile never invents its own window set.
 */
export const COMPARISON_POLICY: Record<MetricKind, ComparisonPolicy> = {
  additive: {
    windows: ["last 7 days", "month to date", "last month"],
    baseline: "MTD vs last month at the same point (pace); last 7d vs trailing 30d daily average",
    aggregations: ["total", "average"],
  },
  ratio: {
    windows: ["last 7 days", "month to date"],
    // Founder 28-Aug: for percentages average and total collapse into one
    // number, so the comparison IS the content — benchmark in this order.
    baseline: "vs target if set, else vs forecast if available, else vs trailing run-rate (7d vs 30d average)",
    aggregations: ["average"],
  },
  gauge: {
    windows: ["latest"],
    baseline: "delta vs prior period",
    aggregations: ["delta"],
  },
};

export const THEME_DEVIATION_CAVEAT = "deviates from the prescribed theme";

/** One metric or value a tile displays, with its provenance. */
export interface DraftTileMetric {
  name: string;
  kind: MetricKind;
  tier: DataTier;
  /**
   * Required when tier is "provided": the date the owner supplied the number
   * (ISO), printed on the tile so a stale hardcode announces itself.
   */
  providedOn?: string;
}

export interface BoardDraftTile {
  key: string;
  title: string;
  /** A component_id from COMPONENT_REGISTRY — nothing else renders. */
  component: string;
  metrics: DraftTileMetric[];
  /** Set when the tile strays from the theme; must carry the caveat. */
  themeDeviation?: string;
}

export interface BoardDraft {
  slug: string;
  title: string;
  /** One line: the single decision this board serves ("one board, one purpose"). */
  purpose: string;
  /** Permanent scope constraint printed in the header, e.g. "Online channel only". */
  scopeNote?: string;
  tiles: BoardDraftTile[];
}

export interface GrammarVerdict {
  ok: boolean;
  /** Violations of hard law — the draft must not build. */
  errors: string[];
  /** Deviations to surface in the plan card — the draft may build. */
  warnings: string[];
}

function isStatBand(componentId: string): boolean {
  return componentId === "stat_band";
}

/**
 * Validate a board draft against the grammar. Pure; suitable for both the
 * plan-card stage (before anything builds) and the build stage (as the last
 * gate before a spec is written).
 */
export function validateBoardDraft(draft: BoardDraft): GrammarVerdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!draft.purpose?.trim()) {
    errors.push("The board has no stated purpose — one board, one purpose is law.");
  }

  if (draft.tiles.length === 0) {
    errors.push("The board has no tiles.");
  }
  if (draft.tiles.length > MAX_TILES) {
    errors.push(
      `${draft.tiles.length} tiles exceeds the hard cap of ${MAX_TILES}. ` +
        `Past ${MAX_TILES} the page will not load or read well — start a second board instead.`,
    );
  } else if (draft.tiles.length > RECOMMENDED_TILES) {
    warnings.push(
      `${draft.tiles.length} tiles is over the recommended ${RECOMMENDED_TILES} — consider splitting before it grows further.`,
    );
  }

  const seenKeys = new Set<string>();
  draft.tiles.forEach((tile, index) => {
    const where = `tile ${index + 1} ("${tile.title || tile.key}")`;

    if (seenKeys.has(tile.key)) errors.push(`Duplicate tile key "${tile.key}".`);
    seenKeys.add(tile.key);

    if (!COMPONENT_REGISTRY[tile.component]) {
      errors.push(
        `${where} names unregistered component "${tile.component}" — only registry components render. ` +
          `A genuinely new shape is a registry proposal, not an inline one-off.`,
      );
    }

    if (isStatBand(tile.component) && tile.metrics.length > MAX_STAT_KPIS) {
      errors.push(
        `${where} carries ${tile.metrics.length} KPIs — the stat band caps at ${MAX_STAT_KPIS}; detail lives one tile deeper.`,
      );
    }

    for (const metric of tile.metrics) {
      if (metric.tier === "provided" && !metric.providedOn) {
        errors.push(
          `${where}: "${metric.name}" is owner-provided but carries no providedOn date — a hardcode without a date cannot announce its staleness.`,
        );
      }
    }

    if (tile.themeDeviation) {
      warnings.push(`${where} ${THEME_DEVIATION_CAVEAT}: ${tile.themeDeviation}`);
    }
  });

  // The anchor rule: the summary layer opens the board. A stat band anywhere
  // but first is a warning (some boards legitimately have none).
  const statIndex = draft.tiles.findIndex((t) => isStatBand(t.component));
  if (statIndex > 0) {
    warnings.push("The stat band is not the first tile — the summary layer should anchor top-left.");
  }

  const sampleCount = draft.tiles.reduce(
    (n, t) => n + t.metrics.filter((m) => m.tier === "sample").length,
    0,
  );
  if (sampleCount > 0) {
    warnings.push(
      `${sampleCount} metric${sampleCount === 1 ? "" : "s"} on sample data — watermarked on the tile, and Munim will not narrate them as insight.`,
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * The comparison row a tile of this metric kind must show — the plan card
 * prints exactly this, and the build stage binds windows from it.
 */
export function comparisonPolicyFor(kind: MetricKind): ComparisonPolicy {
  return COMPARISON_POLICY[kind];
}
