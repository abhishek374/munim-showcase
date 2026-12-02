/**
 * Phase 3 — holistic board scan (HANDOFF-actions-across-boards.md §16 last
 * paragraph, §17 last paragraph). Boards: Inventory & Cash (§17.1), Product
 * Catalogue (§20).
 *
 * One LLM call over a board's CURRENT numbers as a whole — compacted to what
 * a person reads off it, a few KB, not the raw rows — asked for a pattern
 * that only shows across several numbers at once (the thing a per-metric
 * threshold cannot see). Output is validated and written to the SAME ledger,
 * tagged `source: "holistic-scan"`, and rendered through the SAME
 * BoardActionItem contract — no second pipeline.
 *
 * One scan, two boards: what differs per board is the digest (which numbers
 * are read together) and the first paragraph of the prompt (what a pattern
 * on THAT board looks like). The rules, the validator, the model call and the
 * ledger write are shared — a third board is a digest and a paragraph.
 *
 * Honesty: the model may only cite figures it was given (the payload is
 * pre-formatted with the client's own inr()/pct(), so it copies rather than
 * re-formats), `why` must state the comparison's basis and never a cause
 * (§5.1 — the same rule as every declarative item, because a holistic
 * pattern is still an observation, not an investigation), and anything that
 * fails those checks is dropped, not softened.
 */
import type { ServiceTier } from "@workspace/integrations-gemini-ai";
import { GEMINI_MODEL } from "../ask/config.js";
import { usageFromResponse, type LlmUsage } from "../ask/llm-usage.js";
import { logger } from "../../lib/logger.js";
import { inr, pct } from "./format.js";
import type { FlaggedEntity } from "./types.js";
import type { HolisticItem } from "./insight-ledger.js";
import { violatesHonestyRule } from "./render-insight.js";
import { PLAIN_LANGUAGE_RULES } from "./board-summary.js";
import { brandHasPhysicalStores } from "./capability-filter.js";
import { INVENTORY_AGING, type SummaryItem } from "./scan/inventory-aging.js";
import { PRODUCT_CATALOGUE, type ExcItem } from "./scan/product-catalogue.js";
import type { ActionSeverity } from "./types.js";

export const HOLISTIC_MODEL = process.env.HOLISTIC_SCAN_MODEL ?? GEMINI_MODEL;
export const HOLISTIC_MAX_ITEMS = 2;

async function snapshot<T>(path: string, query = ""): Promise<T | null> {
  try {
    // Loaded here, not at module top: snapshot.ts reaches the materialization
    // layer and the DB, and the pure digest/prompt tests import this file.
    const { boardEndpointJson } = await import("./scan/snapshot.js");
    return await boardEndpointJson<T>(path, query);
  } catch (err) {
    logger.warn({ err, path }, "holistic-scan: snapshot unavailable — scanning without it");
    return null;
  }
}

type Row = Record<string, unknown>;
const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const maybe = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A share or magnitude that is never a change — no leading sign (§4). */
const share = (v: unknown, digits = 1): string => (maybe(v) == null ? "—" : pct(maybe(v), digits).replace(/^\+/, ""));

function sumBy(rows: Row[], key: string, value: string, top = 5): { [k: string]: string } {
  const acc = new Map<string, number>();
  for (const r of rows) acc.set(String(r[key] ?? "?"), (acc.get(String(r[key] ?? "?")) ?? 0) + n(r[value]));
  return Object.fromEntries(
    [...acc.entries()]
      .sort((a, z) => z[1] - a[1])
      .slice(0, top)
      .map(([k, v]) => [k, inr(v)]),
  );
}

// ── Inventory & Cash ─────────────────────────────────────────────────────────

/** The board's numbers, compacted to what a person reads off it — a few KB, not the raw rows. */
export async function inventoryBoardDigest(): Promise<Record<string, unknown>> {
  const [band, scorecard, index, summary, dead, stockouts, transfers, cover] = await Promise.all([
    snapshot<Row>("inventory/stat-band"),
    snapshot<Row>("inventory/scorecard"),
    snapshot<{ rows?: Row[]; bandPct?: number; salesWindowDays?: number }>("inventory/index"),
    snapshot<{ items?: SummaryItem[] }>("inventory/summary", "limit=20"),
    snapshot<{ storeDead?: { rows?: Row[]; value?: number }; networkDead?: { rows?: Row[]; value?: number } }>("inventory/dead-stock"),
    snapshot<{ out?: Row[]; thin?: Row[]; outTotalRiskPerDayInr?: number; outCount?: number; thinCount?: number }>("inventory/stockouts"),
    snapshot<{ rows?: Row[]; total?: number; totalValueReleasedInr?: number }>("inventory/transfers"),
    snapshot<{ bandCounts?: Row; rows?: Row[] }>("inventory/cover"),
  ]);

  const fmtBand = (b: Row | null) => {
    if (!b) return null;
    const cap = b["capitalInStock"] as Row | undefined;
    const frozen = b["frozenCapital"] as Row | undefined;
    const age = b["stockAge"] as Row | undefined;
    const so = b["stockoutsOnSellers"] as Row | undefined;
    const tr = b["freeableByTransfer"] as Row | undefined;
    return {
      date: b["date"],
      capitalInStock: inr(n(cap?.["value"])),
      daysCover: n(cap?.["daysCover"]).toFixed(1),
      daysCoverTargetBand: cap?.["targetBand"],
      frozenCapital: inr(n(frozen?.["value"])),
      frozenPctOfStock: `${n(frozen?.["pctOfStock"]).toFixed(1)}%`,
      frozenTargetPct: `${n(frozen?.["target"])}%`,
      frozenPerishable: inr(n(frozen?.["perishable"])),
      frozenEvergreen: inr(n(frozen?.["evergreen"])),
      avgStockAgeDays: n(age?.["avgDays"]).toFixed(0),
      evergreenAvgDays: n(age?.["evergreenAvgDays"]).toFixed(0),
      evergreenTargetDays: age?.["evergreenTargetDays"],
      stockoutsOnSellers: so?.["count"],
      stockoutRiskPerDay: inr(n(so?.["riskPerDay"])),
      freeableByTransfer: inr(n(tr?.["value"])),
      transferMoves: tr?.["moves"],
    };
  };

  const scoreRows = (rows: Row[] | undefined) =>
    (rows ?? []).map((r) => ({
      label: r["label"],
      stockoutRatePct: `${n(r["stockoutRatePct"]).toFixed(1)}%`,
      frozenCapitalPct: `${n(r["frozenCapitalPct"]).toFixed(1)}%`,
      agedPct: `${n(r["agedPct"]).toFixed(1)}%`,
      daysCover: n(r["daysCover"]).toFixed(1),
      gmroi: n(r["gmroi"]).toFixed(2),
      turns: n(r["turns"]).toFixed(2),
      avgStockAgeDays: n(r["avgStockAgeDays"]).toFixed(0),
    }));

  return {
    statBand: fmtBand(band),
    scorecard: scorecard
      ? { weeks: scoreRows(scorecard["weeks"] as Row[]), months: scoreRows(scorecard["months"] as Row[]), targets: scorecard["targets"] }
      : null,
    inventoryToSalesIndex: index
      ? {
          bandPct: index.bandPct,
          salesWindowDays: index.salesWindowDays,
          rows: (index.rows ?? []).map((r) => ({
            category: r["category"],
            invSharePct: `${n(r["invSharePct"]).toFixed(1)}%`,
            salesSharePct: `${n(r["salesSharePct"]).toFixed(1)}%`,
            index: n(r["index"]).toFixed(0),
            verdict: r["verdict"],
            daysCover: n(r["daysCover"]).toFixed(1),
          })),
        }
      : null,
    alreadyFlaggedItems: (summary?.items ?? []).map((i) => ({ kind: i.kind, headline: i.headline, impact: inr(i.impactInr) })),
    deadStock: dead
      ? {
          networkDeadValue: inr(n(dead.networkDead?.value)),
          networkDeadLines: dead.networkDead?.rows?.length ?? 0,
          networkDeadByCategory: sumBy(dead.networkDead?.rows ?? [], "category", "invValue"),
          networkDeadByStore: sumBy(dead.networkDead?.rows ?? [], "storeName", "invValue"),
          storeDeadValue: inr(n(dead.storeDead?.value)),
          storeDeadLines: dead.storeDead?.rows?.length ?? 0,
          storeDeadByStore: sumBy(dead.storeDead?.rows ?? [], "storeName", "invValue"),
        }
      : null,
    stockouts: stockouts
      ? {
          outCount: stockouts.outCount,
          outRiskPerDay: inr(n(stockouts.outTotalRiskPerDayInr)),
          thinCount: stockouts.thinCount,
          thinByStore: Object.fromEntries(
            Object.entries(
              (stockouts.thin ?? []).reduce<Record<string, number>>((acc, r) => {
                const k = String(r["storeName"] ?? "?");
                acc[k] = (acc[k] ?? 0) + 1;
                return acc;
              }, {}),
            )
              .sort((a, z) => z[1] - a[1])
              .slice(0, 5),
          ),
          thinByCategory: sumBy(stockouts.thin ?? [], "category", "riskPerDayInr"),
        }
      : null,
    transfers: transfers
      ? { moves: transfers.total, valueReleased: inr(n(transfers.totalValueReleasedInr)), topByCategory: sumBy(transfers.rows ?? [], "category", "valueReleasedInr", 3) }
      : null,
    cover: cover
      ? {
          bandCounts: cover.bandCounts,
          shortByCategory: sumBy((cover.rows ?? []).filter((r) => r["band"] === "short"), "category", "invValue"),
          surplusByCategory: sumBy((cover.rows ?? []).filter((r) => r["band"] === "surplus"), "category", "invValue"),
        }
      : null,
  };
}

// ── Product Catalogue ────────────────────────────────────────────────────────

/** The seven snapshots BOARD_CATALOG "product-catalogue" warms — what the board's tiles read. */
export interface ProductCataloguePayloads {
  catalog: Row | null;
  winnersLosers: { rows?: Row[] } | null;
  topSellers: { panes?: Record<string, { rows?: Row[]; average?: Row }> } | null;
  skuMaturity: { panes?: Record<string, { whole?: Row; cohorts?: Row[] }>; worstCohort?: Row | null } | null;
  attributes: { dims?: { value?: Row[] } } | null;
  demandCalendar: { nearestSignal?: Row | null; ahead?: Row[]; behind?: Row[] } | null;
  exceptions: { items?: ExcItem[] } | null;
}

/**
 * Pure: the board's numbers compacted to what a person reads off it — the
 * stat band and its windows (catalog), the winner / decliner quadrants and
 * the largest genuine decliners (winners-losers), category share and index
 * (attributes), the 30-day top sellers against the catalogue average, cohort
 * maturity against the whole-catalogue curve, and the demand calendar's
 * nearest occasion with what worked last year. ~5 KB. Every figure is
 * pre-formatted so the model copies rather than re-formats.
 */
/**
 * What the brand's data can say. An online-only brand (no physical stores)
 * has no retail/web split — every SKU is "0 / 100" and 100% web, which only
 * invites a "sells in one channel only" pattern that is no pattern — and
 * "network" means a chain of stores. Without trusted stock counts the
 * category index (sales share ÷ stock share) is 0 for every category.
 * Defaults are legacy: everything shown.
 */
export interface DigestBrand {
  noStores?: boolean;
  stockReliable?: boolean;
}

/** Categories carried into the digest: the largest by 30-day sales. A Shopify catalogue has ~180 (34 KB of a 42 KB digest). */
export const DIGEST_MAX_CATEGORIES = 25;

export function productCatalogueDigestFrom(p: ProductCataloguePayloads, brand: DigestBrand = {}): Record<string, unknown> {
  const noStores = brand.noStores === true;
  const noStock = brand.stockReliable === false;
  const cat = p.catalog;
  const band = (cat?.["statBand"] as Row | undefined) ?? undefined;
  const targets = (cat?.["targets"] as Row | undefined) ?? undefined;
  const sales = band?.["sales"] as Row | undefined;
  const pctSold = band?.["pctSold"] as Row | undefined;
  const to80 = band?.["skusTo80"] as Row | undefined;
  const newShare = band?.["newSkuShare"] as Row | undefined;
  const newBand = targets?.["newSkuShare"] as [number, number] | undefined;
  const aggregates = ((cat?.["pulse"] as Row | undefined)?.["all"] as Row | undefined)?.["aggregates"] as Row[] | undefined;

  const wl = p.winnersLosers?.rows ?? [];
  const quadrants: Record<string, number> = {};
  for (const r of wl) quadrants[String(r["quad"] ?? "?")] = (quadrants[String(r["quad"] ?? "?")] ?? 0) + 1;
  const vel = (r: Row, k: string) => maybe((r["vel"] as Row | undefined)?.[k]);
  const skuLine = (r: Row) => ({
    name: r["name"],
    category: r["cat"],
    quadrant: r["quad"],
    sales30d: inr(n(r["s30"])),
    ...(noStores ? { shareOfSales30dPct: share(r["contrib"]) } : { networkContributionPct: share(r["contrib"]) }),
    velocity30dVsPrior30: pct(vel(r, "d30")),
    velocity7dVsPrior7: pct(vel(r, "d7")),
    yesterdayVsOwn7dAvg: pct(vel(r, "yday")),
    ...(noStores ? {} : { retailWebSplit: r["split"] }),
    price: inr(n(r["price"])),
  });
  const winners = wl.filter((r) => r["quad"] === "Winner").sort((a, z) => n(z["s30"]) - n(a["s30"])).slice(0, 5).map(skuLine);
  const outsideBand = wl.filter((r) => r["quad"] === "Protect" || r["quad"] === "Exit?").sort((a, z) => n(z["s30"]) - n(a["s30"])).slice(0, 5).map(skuLine);
  const decliners = wl
    .filter((r) => (vel(r, "d30") ?? 0) < 0)
    .sort((a, z) => n(z["s30"]) * Math.abs(vel(z, "d30") ?? 0) - n(a["s30"]) * Math.abs(vel(a, "d30") ?? 0))
    .slice(0, 6)
    .map(skuLine);

  const categoryDim = (p.attributes?.dims?.value ?? []).find((d) => d["code"] === "__category__");
  const categories = [...((categoryDim?.["rows"] as Row[] | undefined) ?? [])]
    .sort((a, z) => n(z["sales30"]) - n(a["sales30"]))
    .slice(0, DIGEST_MAX_CATEGORIES)
    .map((r) => ({
    category: r["value"],
    sales30d: inr(n(r["sales30"])),
    salesShare30dPct: share(r["share30"]),
    salesShare7dPct: share(r["share7"]),
    salesShareYesterdayPct: share(r["shareYest"]),
    ...(noStock ? {} : { indexVs30d: n(r["index"]).toFixed(0) }),
    topSkus: ((r["topSkus"] as Row[] | undefined) ?? []).slice(0, 2).map((s) => `${String(s["name"])} (${share(s["sharePct"], 0)} of the category)`),
  }));

  const pane = p.topSellers?.panes?.["d30|all"];
  const topSellers = (pane?.rows ?? []).slice(0, 8).map((r) => ({
    rank: r["rank"],
    name: r["name"],
    category: r["cat"],
    units30d: n(r["u30"]).toLocaleString("en-IN"),
    units7d: n(r["u7"]).toLocaleString("en-IN"),
    unitsYesterday: n(r["unitsYest"]).toLocaleString("en-IN"),
    ...(noStores ? {} : { webSharePct: share(r["webShare"]) }),
    price: inr(n(r["price"])),
  }));
  const avg = pane?.average;

  const maturity = p.skuMaturity?.panes?.["all"];
  const curve = (r: Row | undefined) =>
    r
      ? {
          label: r["label"],
          skus: r["n"],
          measured: r["nMeas"],
          soldByD5Pct: share(r["d5"], 0),
          soldByD15Pct: share(r["d15"], 0),
          soldByD30Pct: share(r["d30"], 0),
          soldToDatePct: share(r["till"], 0),
          ...(noStores ? {} : { webSharePct: share(r["web"]) }),
          avgPrice: inr(n(r["price"])),
        }
      : null;
  const cohorts = (maturity?.cohorts ?? []).slice(0, 4).map((r) => ({
    ...curve(r),
    milestone: r["milestoneKey"],
    gapVsCatalogueAtMilestone: pct(maybe(r["gap"]), 0),
    read: r["read"],
  }));

  const dc = p.demandCalendar;
  const nearest = dc?.nearestSignal ?? null;
  const occasion = (r: Row) => ({
    name: r["name"],
    daysOut: r["daysOut"],
    peak: r["peak"],
    lastComparable: r["lastComparable"],
    whatWorkedLastYear: r["whatWorked"],
    signal: r["signal"],
    categoryUpliftLastYear: (((r["drill"] as Row | undefined)?.["cats"] as Row[] | undefined) ?? [])
      .slice(0, 3)
      .map((c) => `${String(c["name"])} ${pct(maybe(c["uplift"]), 0)}`),
  });

  const flagged = (p.exceptions?.items ?? []).map((it) =>
    it.type === "decliningSku"
      ? { type: it.type, name: it.name, outsideBand: it.outside, sales30d: inr(it.s30) }
      : it.type === "behindCohort"
        ? { type: it.type, name: it.label, milestone: it.key }
        : { type: it.type, name: it.name, daysOut: it.daysOut, expected: inr(it.fwdTotal), ...(it.fwdDays != null && it.fwdDays < it.windowDays ? { forecastCoversDays: `${it.fwdDays} of ${it.windowDays}` } : {}) },
  );

  return {
    latest: cat?.["latest"] ?? null,
    statBand: band
      ? {
          salesYesterday: inr(n(sales?.["value"])),
          vsExpectedPct: pct(maybe(sales?.["vs"])),
          ...(noStores ? {} : { retail: inr(n(sales?.["retail"])), web: inr(n(sales?.["web"])) }),
          pctOfRangeSold: share(pctSold?.["value"]),
          // A brand without its own targets has none: null, never "0% (weekday)".
          pctOfRangeSoldTarget: ((t) => (t == null ? null : `${t}% (${cat?.["isWeekend"] ? "weekend" : "weekday"})`))(
            maybe(cat?.["isWeekend"] ? targets?.["pctSoldWeekend"] : targets?.["pctSoldWeekday"]),
          ),
          activeOfRanged: `${n(pctSold?.["active"])} of ${n(pctSold?.["ranged"])}`,
          skusTo80PctOfSales: to80?.["value"],
          skusTo80Target: targets?.["skusTo80"],
          newSkuSharePct: share(newShare?.["value"]),
          newSkuShareTargetBand: newBand ? `${newBand[0]}–${newBand[1]}%` : null,
          newestSkuAgeDays: newShare?.["newestAgeDays"],
        }
      : null,
    windows: (aggregates ?? []).map((a) => ({
      label: a["label"],
      sales: inr(n(a["sales"])),
      expected: inr(n(a["expected"])),
      vsExpectedPct: pct(maybe(a["vs"])),
      activeOfRanged: `${n(a["active"])} of ${n(a["ranged"])}`,
      skusTo80PctOfSales: a["n80"],
    })),
    quadrants,
    winners,
    outsideForecastBand: outsideBand,
    largestDecliners30d: decliners,
    categories,
    topSellers30d: { rows: topSellers, catalogueAverage: avg ? { units30d: n(avg["u30"]).toLocaleString("en-IN"), ...(noStores ? {} : { webSharePct: share(avg["webShare"]) }), price: inr(n(avg["price"])) } : null },
    maturity: maturity ? { wholeCatalogue: curve(maturity.whole), recentCohorts: cohorts, worstCohort: p.skuMaturity?.worstCohort ?? null } : null,
    demandCalendar: dc
      ? {
          nearest: nearest
            ? {
                name: nearest["name"],
                daysOut: nearest["daysOut"],
                windowDays: nearest["windowDays"],
                expectedOverWindow: maybe(nearest["fwdTotal"]) == null ? "beyond the forecast" : inr(n(nearest["fwdTotal"])),
                ...(typeof nearest["fwdDays"] === "number" && nearest["fwdDays"] < n(nearest["windowDays"])
                  ? { forecastCoversDays: `${nearest["fwdDays"]} of ${n(nearest["windowDays"])}` }
                  : {}),
                vsRecentDaysPct: pct(maybe(nearest["vsRecent"])),
                lastYearUpliftVsBaselinePct: pct(maybe(nearest["up"])),
                whatWorkedLastYear: nearest["worked"],
                signal: nearest["signal"],
              }
            : null,
          ahead: (dc.ahead ?? []).slice(0, 4).map(occasion),
          behind: (dc.behind ?? []).slice(0, 3).map((r) => ({ name: r["name"], window: r["window"], headline: r["headline"], status: r["status"] })),
        }
      : null,
    alreadyFlaggedItems: flagged,
  };
}

export async function productCatalogueDigest(): Promise<Record<string, unknown>> {
  const [catalog, winnersLosers, topSellers, skuMaturity, attributes, demandCalendar, exceptions] = await Promise.all([
    snapshot<Row>("product/catalog"),
    snapshot<{ rows?: Row[] }>("product/winners-losers"),
    snapshot<{ panes?: Record<string, { rows?: Row[]; average?: Row }> }>("product/top-sellers"),
    snapshot<{ panes?: Record<string, { whole?: Row; cohorts?: Row[] }>; worstCohort?: Row | null }>("product/sku-maturity"),
    snapshot<{ dims?: { value?: Row[] } }>("product/attributes"),
    snapshot<{ nearestSignal?: Row | null; ahead?: Row[]; behind?: Row[] }>("product/demand-calendar"),
    snapshot<{ items?: ExcItem[] }>("product/exceptions"),
  ]);
  const { getCapabilities } = await import("../../lib/capabilities.js");
  const caps = getCapabilities();
  return productCatalogueDigestFrom(
    { catalog, winnersLosers, topSellers, skuMaturity, attributes, demandCalendar, exceptions },
    caps ? { noStores: caps.flags.has_physical_stores !== true, stockReliable: caps.flags.stock_reliable !== false } : {},
  );
}

// ── The scan ─────────────────────────────────────────────────────────────────

const SEVERITIES: ActionSeverity[] = ["act_today", "needs_look", "worth_knowing"];

/** The rules every board's prompt ends with — the validator below enforces the ones it can. */
const RULES = `Rules, all mandatory:
- Every number you write must be copied verbatim from the JSON you are given (already formatted). Never compute or round a new figure; you may sum figures only when you show the addends.
- title: what happened, in everyday words: the thing, then what happened to it ("Soft Toy is selling slowly before Christmas"), no trailing period, never a command.
- body: two sentences. First the numbers: now, then before or expected, one time window ("₹43.1k in the last 30 days, 1.7% of all sales"). Then what it likely means, with "may" when it is not measured.
- action: one step the owner can take, imperative, concrete, never "look into this".
- contextLine: how it was measured, in one plain line ("Compared with last year's Secret Santa weeks").
- why: which numbers were read together, in plain words. NEVER name a cause. Forbidden words: because, due to, caused, reason.
- evidence: 2 to 5 rows of {label, value, unit}, values copied from the JSON.
- severity: act_today only if money is being lost today; needs_look for a structural imbalance; worth_knowing for an opportunity.
- impactInr: a plain integer rupee figure taken from (or summed from) the evidence — no formatting. Every ₹ figure it is made of must be an evidence row; an impact the evidence does not show is discarded.
- patternKey: a short stable snake_case id for the pattern (same pattern next week → same key).
- entity: the ONE category, SKU or store the pattern is about, as {"kind": "category" | "sku" | "store", "id": "<the exact name as it appears in the JSON>"} — or null when the pattern genuinely spans several. This is how the app recognises that your pattern and a board's own flag are the same thing.
Return a JSON array (possibly empty) of at most ${HOLISTIC_MAX_ITEMS} objects with keys: patternKey, entity, severity, impactInr, title, body, action, contextLine, why, evidence. Return [] if nothing spans several numbers.

How to write title, body, action, contextLine, why and every evidence label (docs/ACTIONS-RENDERING-GUIDELINES.md §0):
${PLAIN_LANGUAGE_RULES}`;

/** What a board is, and what a cross-number pattern on it looks like. The rest of the prompt is shared. */
export interface HolisticBoardSpec {
  slug: string;
  title: string;
  framing: string;
  /** The framing for a brand with no physical stores, when the board's differs. */
  framingNoStores?: string;
  digest: () => Promise<Record<string, unknown>>;
}

export const INVENTORY_HOLISTIC: HolisticBoardSpec = {
  slug: INVENTORY_AGING.slug,
  title: INVENTORY_AGING.title,
  framing:
    "You read a retail inventory board the way an experienced founder would, looking for ONE or TWO patterns that are only visible when several numbers are read together — a category that is both over-stocked on the index AND carrying the dead stock, a store that is short on cover AND holds the thin stock-outs, frozen capital rising while turns fall. A single number past its target is NOT a pattern; the board already flags those (see alreadyFlaggedItems — never restate one of them).",
  digest: inventoryBoardDigest,
};

export const PRODUCT_HOLISTIC: HolisticBoardSpec = {
  slug: PRODUCT_CATALOGUE.slug,
  title: PRODUCT_CATALOGUE.title,
  framing:
    "You read a retail product catalogue board the way an experienced founder would, looking for ONE or TWO patterns that are only visible when several numbers are read together — a category whose sales share is rising while its top SKUs are all 30-day decliners, a winner that sells almost only in one channel while the coming occasion's what-worked list leans on it, a category the coming occasion lifted last year that has no winner and a falling share today, a recent cohort behind the catalogue curve in the same category that leads the decliners. A single SKU outside its forecast band, one cohort behind its curve or one upcoming occasion is NOT a pattern; the board already flags those (see alreadyFlaggedItems — never restate one of them).",
  framingNoStores:
    "You read the product catalogue board of an online-only store the way an experienced founder would, looking for ONE or TWO patterns that are only visible when several numbers are read together — a category whose sales share is rising while its top SKUs are all 30-day decliners, a category the coming occasion lifted last year that has no winner and a falling share today, a recent cohort behind the catalogue curve in the same category that leads the decliners. Every sale is online: never call anything a store, a channel split or a network. A single SKU outside its forecast band, one cohort behind its curve or one upcoming occasion is NOT a pattern; the board already flags those (see alreadyFlaggedItems — never restate one of them).",
  digest: productCatalogueDigest,
};

export function systemPromptFor(spec: Pick<HolisticBoardSpec, "framing" | "framingNoStores">, noStores = false): string {
  return `${(noStores && spec.framingNoStores) || spec.framing}\n\n${RULES}`;
}

interface RawHolistic {
  patternKey?: unknown;
  entity?: unknown;
  severity?: unknown;
  impactInr?: unknown;
  title?: unknown;
  body?: unknown;
  action?: unknown;
  contextLine?: unknown;
  why?: unknown;
  evidence?: unknown;
}

const ENTITY_KINDS = ["category", "sku", "store"] as const;

/**
 * The entity the model named, if it is one of the three kinds and its id is a
 * string that literally appears in the digest the model was shown — a name it
 * invented is dropped to null (the pattern still stands; it just merges with
 * nothing). Without a digest to check against, the kind is all that is checked.
 */
export function entityOfRaw(v: unknown, digestText?: string): FlaggedEntity | null {
  if (!v || typeof v !== "object") return null;
  const e = v as { kind?: unknown; id?: unknown };
  const kind = ENTITY_KINDS.find((k) => k === e.kind);
  const id = typeof e.id === "string" ? e.id.trim() : "";
  if (!kind || !id) return null;
  if (digestText !== undefined && !digestText.includes(id)) return null;
  return { kind, id, label: id };
}

/**
 * A ₹ figure as an evidence row shows it ("₹47.9k", "−₹1.2L", "₹15,053", or a
 * bare number with unit "₹"/"INR"), with the half-step its display rounds to.
 * Null when the row is not a rupee amount.
 */
export function rupeesOf(row: { value: string; unit?: string }): { value: number; tolerance: number } | null {
  const isInr = row.value.includes("₹") || /^(₹|inr|rs\.?)$/i.test((row.unit ?? "").trim());
  if (!isInr) return null;
  const m = /^([−-])?\s*₹?\s*([−-])?\s*([\d,]+(?:\.(\d+))?)\s*(Cr|L|k|K)?$/.exec(row.value.trim());
  if (!m) return null;
  const scale = m[5] === "Cr" ? 1e7 : m[5] === "L" ? 1e5 : m[5] ? 1e3 : 1;
  const decimals = m[4]?.length ?? 0;
  const value = Number(m[3]!.replace(/,/g, "")) * scale * (m[1] || m[2] ? -1 : 1);
  return Number.isFinite(value) ? { value, tolerance: (scale * 10 ** -decimals) / 2 + 0.5 } : null;
}

/**
 * The model's ₹ impact, kept only when it is one of the evidence rows' rupee
 * figures or a sum of some of them (the rule tells it to show the addends);
 * otherwise 0 — an impact nobody can trace is not ranked on (4-Oct-2026: a
 * PilotStore pattern claimed ₹47,900, the sum of three SKUs' sales its evidence
 * never listed). Compared within each figure's display rounding.
 */
export function groundedImpact(impact: number, evidence: { value: string; unit?: string }[]): number {
  if (impact === 0) return 0;
  const figures = evidence.map(rupeesOf).filter((f): f is { value: number; tolerance: number } => f !== null).map((f) => ({ ...f, value: Math.abs(f.value) }));
  const n = Math.min(figures.length, 12);
  for (let mask = 1; mask < 1 << n; mask++) {
    let sum = 0;
    let tol = 0;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) {
        sum += figures[i]!.value;
        tol += figures[i]!.tolerance;
      }
    }
    if (Math.abs(sum - impact) <= tol) return impact;
  }
  return 0;
}

/** Structural + honesty validation. Drops, never repairs. */
export function validateHolistic(raw: unknown, digestText?: string): HolisticItem[] {
  if (!Array.isArray(raw)) return [];
  const out: HolisticItem[] = [];
  for (const r of raw as RawHolistic[]) {
    // The absent case (T2b, 27-Sep): a null, a string or a number in the
    // array is not a pattern — skipped, never dereferenced, never repaired.
    if (!r || typeof r !== "object") {
      logger.info({ raw: r }, "holistic-scan: dropped a non-object entry");
      continue;
    }
    const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
    const patternKey = str(r.patternKey)?.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") ?? null;
    const severity = SEVERITIES.find((s) => s === r.severity) ?? null;
    const title = str(r.title);
    const body = str(r.body);
    const action = str(r.action);
    const contextLine = str(r.contextLine);
    const why = str(r.why);
    const impact = typeof r.impactInr === "number" && Number.isFinite(r.impactInr) ? Math.abs(r.impactInr) : null;
    const evidence = Array.isArray(r.evidence)
      ? (r.evidence as Row[])
          .map((e) => ({ label: str(e["label"]), value: str(e["value"]), unit: str(e["unit"]) ?? undefined }))
          .filter((e): e is { label: string; value: string; unit: string | undefined } => Boolean(e.label && e.value))
      : [];
    if (!patternKey || !severity || !title || !body || !action || !contextLine || !why || impact === null || evidence.length < 2) {
      logger.info({ raw: r }, "holistic-scan: dropped a malformed pattern");
      continue;
    }
    if (violatesHonestyRule(why) || violatesHonestyRule(body) || /^(check|fix|review|look)\b/i.test(title)) {
      logger.info({ title }, "holistic-scan: dropped a pattern that broke the honesty/title rule");
      continue;
    }
    const grounded = groundedImpact(impact, evidence);
    if (grounded === 0 && impact > 0) logger.info({ title, impactInr: impact }, "holistic-scan: ₹ impact not traceable to the evidence rows — dropped to 0");
    out.push({ patternKey, severity, impactInr: grounded, title: title.replace(/\.$/, ""), body, action, contextLine, why, drivers: evidence, entity: entityOfRaw(r.entity, digestText) });
    if (out.length >= HOLISTIC_MAX_ITEMS) break;
  }
  return out;
}

/**
 * Duplication, checked in code (founder, 19-Nov-2026). The prompt already tells
 * the model never to restate an alreadyFlaggedItems entry; this enforces it on
 * structure alone: a pattern about the same entity (same kind and id, or an id
 * equal to the rule item's label) or with the same title as one of the board's
 * rule items is dropped. No wording is judged.
 */
export function dropRepeatedPatterns(
  items: HolisticItem[],
  ruleItems: Array<{ title: string; entity: FlaggedEntity | null }>,
): { kept: HolisticItem[]; dropped: string[] } {
  const norm = (s: string): string => s.trim().toLowerCase();
  const titles = new Set(ruleItems.map((r) => norm(r.title)));
  const entities = ruleItems.map((r) => r.entity).filter((e): e is FlaggedEntity => Boolean(e));
  const kept: HolisticItem[] = [];
  const dropped: string[] = [];
  for (const it of items) {
    const sameEntity =
      it.entity != null &&
      entities.some((e) => e.kind === it.entity!.kind && (norm(e.id) === norm(it.entity!.id) || norm(e.label) === norm(it.entity!.id) || norm(e.label) === norm(it.entity!.label)));
    if (sameEntity || titles.has(norm(it.title))) dropped.push(it.title);
    else kept.push(it);
  }
  return { kept, dropped };
}

/** The ledger write, loaded lazily (it pulls in the database client) and never allowed to throw. */
async function recordHolisticUsage(spec: HolisticBoardSpec, call: LlmUsage | undefined, ms: number, failure?: unknown): Promise<void> {
  try {
    const { recordLlmCall } = await import("../ask/llm-usage-ledger.js");
    await recordLlmCall(`holistic scan · ${spec.title}`, call, { source: "actions-holistic", totalMs: ms }, failure);
  } catch (err) {
    logger.warn({ err, board: spec.slug }, "holistic-scan: usage ledger write failed");
  }
}

export interface HolisticRun {
  items: HolisticItem[];
  ms: number;
  digestBytes: number;
  raw?: string;
}

export async function holisticScan(spec: HolisticBoardSpec): Promise<HolisticRun> {
  const started = performance.now();
  const digest = await spec.digest();
  const digestText = JSON.stringify(digest);
  try {
    // Lazy: the Gemini client throws at import time without credentials, and
    // this module is reachable from the scheduler's dynamic import — loading
    // the pass must never fail just because a process cannot run the LLM half.
    const { ai } = await import("@workspace/integrations-gemini-ai");
    const response = await ai.models.generateContent({
      model: HOLISTIC_MODEL,
      contents: [{ role: "user", parts: [{ text: `Board: ${spec.title}. Numbers:\n${digestText}` }] }],
      config: {
        // Background pass (background-pass.ts), nobody waiting: Flex, half
        // price. Pinned here so live traffic's default tier never applies.
        serviceTier: "flex" as ServiceTier,
        systemInstruction: systemPromptFor(spec, !brandHasPhysicalStores()),
        responseMimeType: "application/json",
        temperature: 0,
        // A pattern-extraction call, not a reasoning marathon: the first run
        // spent 56 s and its whole output budget on 2.5-flash's thinking and
        // returned no JSON at all. Bounded thinking, generous output.
        thinkingConfig: { thinkingBudget: 1024 },
        maxOutputTokens: 8192,
      },
    });
    // Metered like every Ask call: one run row + one usage row under its own
    // source, so the background pass's spend shows in GET /api/ask/llm-usage
    // (2-Oct-2026: it ran unrecorded, and its cost could only be estimated).
    void recordHolisticUsage(spec, usageFromResponse("holistic-scan", HOLISTIC_MODEL, response), performance.now() - started);
    const text = (response.text ?? "[]").replace(/^```(?:json)?\s*|\s*```$/g, "");
    let parsed: unknown = [];
    try {
      parsed = JSON.parse(text);
    } catch {
      logger.warn(
        { board: spec.slug, text: text.slice(0, 400), finishReason: response.candidates?.[0]?.finishReason, usage: response.usageMetadata },
        "holistic-scan: non-JSON response — treated as no pattern",
      );
    }
    return { items: validateHolistic(parsed, digestText), ms: performance.now() - started, digestBytes: digestText.length, raw: text };
  } catch (err) {
    logger.warn({ err, board: spec.slug }, "holistic-scan: model call failed — no holistic items this pass");
    // A failed call is still a turn the ledger should show (a 503 is not
    // billed, so it records zero tokens).
    void recordHolisticUsage(spec, undefined, performance.now() - started, err);
    return { items: [], ms: performance.now() - started, digestBytes: digestText.length };
  }
}

export const holisticScanInventory = (): Promise<HolisticRun> => holisticScan(INVENTORY_HOLISTIC);
export const holisticScanProductCatalogue = (): Promise<HolisticRun> => holisticScan(PRODUCT_HOLISTIC);

/** Percent helper re-exported for callers that format holistic evidence themselves. */
export { pct };
