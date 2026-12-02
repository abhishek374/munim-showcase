/**
 * adapt(raw) -> the Product & Drops models.
 *
 * Four adapters over three endpoints. One judgement call is recorded here
 * rather than buried, because it changed what a card says:
 *
 *  TOP-SELLERS HAS NO PER-STORE SPLIT, so the sub-line under each product is
 *  its CATEGORY rather than the two stores driving it. The endpoint does not
 *  carry stores at all; inventing them from another source would be a second
 *  derivation of the same card.
 *
 * (The contribution cards' rupees used to be units × list price, worked out
 * here. They are the data service's net sales now — see below.)
 *
 * `aggregates[].sales` is a TOTAL even where `perDay` is true — "7-day average"
 * reports 68.6M over 7 days. Everything below divides by `days` before using it.
 */

import type {
  CategoryRow, ContribRow, HealthChannel, MaturityRow, ProductModel,
} from "../cards/product-shared.js";
import { previousMonthName, isFlagSetIn } from "@workspace/board-grammar";
import { pick, type ResolvedSource } from "../card-models.js";
import { brandChannelModel } from "../../../lib/brand-profile.js";
import { getCapabilities } from "../../../lib/capabilities.js";


// ── Catalogue health ─────────────────────────────────────────────────────────

interface CatalogPane {
  daily: Array<Period>;
  aggregates: Array<Period>;
}
interface Period {
  label: string;
  perDay: boolean;
  sales: number;
  days: number;
  pctSold: number;
  n80: number;
  newSkuShare: number;
  vs: number;
}
interface CatalogResponse {
  latest: string;
  /** Null for a brand: no catalogue targets of its own, so no verdict colour. */
  targets: { pctSoldWeekday: number; pctSoldWeekend: number; skusTo80: number; newSkuShare: [number, number] } | null;
  isWeekend: boolean;
  pulse: Record<string, CatalogPane>;
}

/** Per-day value of a period, since `sales` is always a window total. */
const perDay = (p: Period | undefined) => (p && p.days ? p.sales / p.days : null);

const findAgg = (pane: CatalogPane, label: string) =>
  pane.aggregates.find((a) => a.label.replace(/\s+/g, " ").includes(label));

const PANES: Array<[string, string]> = [
  ["all", "Overall"],
  ["physical", "Retail"],
  ["online", "Web"],
];

export function adaptProductHealth(
  sources: ResolvedSource[],
): Pick<ProductModel, "latest" | "health" | "healthTargets" | "healthNote"> {
  const raw = pick(sources, "product/catalog") as CatalogResponse;
  // A brand with no physical stores has no Retail column — hidden, never a
  // column of ₹0 and dashes (brand contract §1). Legacy keeps all three.
  const retail = isFlagSetIn(getCapabilities(), "has_physical_stores");
  // Channel model: a one-channel brand's Web column repeats Overall — Overall
  // alone, with a note naming the channel. Legacy: null, all panes as before.
  const model = brandChannelModel();
  const overallOnly = model != null && !model.breakdown;
  const prevMonth = previousMonthName(raw.latest);

  const panes = PANES.filter(([key]) => (retail || key !== "physical") && (!overallOnly || key === "all"));
  const health: HealthChannel[] = panes.flatMap(([key, label]) => {
    const pane = raw.pulse[key];
    if (!pane) return [];
    const today = pane.daily[0];
    const week = findAgg(pane, "7-day average");
    const lastMonth = findAgg(pane, `${prevMonth} · total`);   // the previous full month's pane

    return [{
      label,
      sales: today?.sales ?? 0,
      vsForecast: today?.vs ?? null,
      // Against last month's AVERAGE DAY, so the per-day division matters.
      vsLastMonthDay: (() => {
        const lm = perDay(lastMonth);
        return lm && today ? (today.sales / lm - 1) * 100 : null;
      })(),
      pctCatalogueSold: today?.pctSold ?? null,
      skusTo80: today?.n80 ?? 0,
      newSkuYestPct: today?.newSkuShare ?? null,
      newSku7dPct: week?.newSkuShare ?? null,
    }];
  });

  // Targets travel WITH the model so no renderer hardcodes one. The board
  // applies the weekday/weekend figure to this same metric — see
  // ProductTiles.tsx — so the pulse uses it too rather than the design note's
  // 95%, which the shipped board does not use.
  return {
    latest: raw.latest,
    health,
    healthNote: model?.overallNote ?? null,
    healthTargets: raw.targets
      ? {
          pctSoldMin: raw.isWeekend ? raw.targets.pctSoldWeekend : raw.targets.pctSoldWeekday,
          skusTo80Min: raw.targets.skusTo80,
          newSkuLo: raw.targets.newSkuShare[0],
          newSkuHi: raw.targets.newSkuShare[1],
          isWeekend: raw.isWeekend,
        }
      : null,
  };
}

// ── SKU maturity ─────────────────────────────────────────────────────────────

interface MaturityCohort {
  label: string;
  note: string;
  n: number;
  d0: number; d5: number; d15: number; d30: number; till: number;
  web: number;
  read?: string;
}
interface MaturityResponse {
  latest: string;
  panes: Record<string, { whole: MaturityCohort; cohorts: MaturityCohort[] }>;
}

/**
 * The endpoint models maturity as a SELL-THROUGH CURVE per launch cohort —
 * where each cohort stood by day 0, 5, 15 and 30 after launch — not as a
 * split of yesterday's units by launch age. The card follows the endpoint,
 * because the endpoint is what the board's own tile shows and the pulse
 * agreeing with the board outranks the pulse keeping its first draft.
 */
export function adaptProductMaturity(sources: ResolvedSource[]): Pick<ProductModel, "latest" | "maturity"> {
  const raw = pick(sources, "product/sku-maturity") as MaturityResponse;
  const pane = raw.panes.all;

  const toRow = (c: MaturityCohort, isWhole: boolean): MaturityRow => ({
    bucket: isWhole ? "Whole catalogue" : c.label,
    note: isWhole ? c.note : `${c.n} SKU${c.n === 1 ? "" : "s"}`,
    d0: c.d0, d5: c.d5, d15: c.d15, d30: c.d30, till: c.till,
    webPct: c.web,
    isWhole,
  });

  return {
    latest: raw.latest,
    maturity: [
      ...(pane?.cohorts ?? []).map((c) => toRow(c, false)),
      ...(pane?.whole ? [toRow(pane.whole, true)] : []),
    ],
  };
}

// ── Contributors / gainers / decliners ──────────────────────────────────────
//
// The data service computes every figure on these three cards — net sales,
// the shares of the WHOLE catalogue's day, the move against the 7 days before,
// the gainer/decliner floor and the three selections (`product/top-sellers`
// `contrib`). Until 2-Oct-2026 this file rebuilt them from the units panes as
// units × list price and took shares of the listed rows only, a second
// computation that disagreed with the board (Socks – Sushi 5.3% vs 5.4%).
// What is left here is renaming fields onto the card's row shape.

interface ContribSourceRow {
  skuId: string;
  name: string;
  cat: string;
  subcategory?: string | null;
  netYest: number;
  shareYest: number;
  sharePrior7: number;
  deltaPct: number | null;
  deltaNet: number;
  webYest: number | null;
  webPrior7: number | null;
}
interface ContribBlock {
  window7: [string, string];
  top: number;
  gainFloor: number;
  contributors: ContribSourceRow[];
  gainers: ContribSourceRow[];
  decliners: ContribSourceRow[];
}
interface TopSellersResponse {
  latest: string;
  contrib?: ContribBlock;
}

function toContribRow(r: ContribSourceRow): ContribRow {
  return {
    sku: r.skuId,
    name: r.name,
    yest: r.netYest,
    sharePct: r.shareYest,
    shr7Pct: r.sharePrior7,
    delta7Pct: r.deltaPct,
    deltaRupees: r.deltaNet,
    webYestPct: r.webYest ?? 0,
    web7Pct: r.webPrior7 ?? r.webYest ?? 0,
    // The category, not the stores — see the note at the top of this file.
    stores: r.cat,
    subcategory: r.subcategory ?? null,
  };
}

function contribBlock(sources: ResolvedSource[]): { latest: string; block: ContribBlock } {
  const raw = pick(sources, "product/top-sellers") as TopSellersResponse;
  const block: ContribBlock = raw.contrib ?? {
    window7: ["", ""], top: 0, gainFloor: 0, contributors: [], gainers: [], decliners: [],
  };
  return { latest: raw.latest, block };
}

function contribModel(sources: ResolvedSource[], pickRows: (b: ContribBlock) => Partial<Record<"topContrib" | "gainers" | "decliners", ContribSourceRow[]>>) {
  const { latest, block } = contribBlock(sources);
  const chosen = pickRows(block);
  return {
    latest,
    window7: block.window7[0] ? block.window7 : null,
    contribTop: block.top,
    gainFloor: block.gainFloor,
    topContrib: (chosen.topContrib ?? []).map(toContribRow),
    gainers: (chosen.gainers ?? []).map(toContribRow),
    decliners: (chosen.decliners ?? []).map(toContribRow),
  };
}

export function adaptProductContributors(sources: ResolvedSource[]) {
  return contribModel(sources, (b) => ({ topContrib: b.contributors }));
}

export function adaptProductGainers(sources: ResolvedSource[]) {
  return contribModel(sources, (b) => ({ gainers: b.gainers }));
}

export function adaptProductDecliners(sources: ResolvedSource[]) {
  return contribModel(sources, (b) => ({ decliners: b.decliners }));
}

// ── Category performance is in its own file (product-category.ts) ───────────
export type { CategoryRow };
