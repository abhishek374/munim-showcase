/**
 * Investigation → panel copy. Pure, deterministic, no LLM.
 *
 * Every string produced here is in the plain-language voice of
 * docs/ACTIONS-RENDERING-GUIDELINES.md §0 (founder, 24-Nov-2026: §0.5 for
 * the `why`, §0.3 for the words), which overrides the WORDING of the older
 * sections but keeps their honesty rules: a row of §5.2 (the `why` table), §6 (the WHAT MOVED IT rows) or §7 (the action
 * line), which were built by cross-checking rca-engine.ts's own "Narration
 * contract" comments. The templates are kept literal on purpose — if a
 * wording here needs to change, change the table in the doc first, then this
 * file, so the two never drift.
 *
 * The one rule that governs all of it (§5.2, stated once): a driver check
 * that shows only correlation — kind "influence", or any co-movement without
 * a verified, quantified share — is never phrased as "caused by". Direct
 * attribution ("X accounts for Y%") is reserved for a `supported` hypothesis
 * and for `component` drivers, where the number is tested evidence or
 * arithmetic. The §19.3 stock-out estimate is a third, MORE hedged register
 * ("an estimated ₹X … assuming normal sell-through — not verified
 * causation"), never the confidence of either of those.
 *
 * §19.2: the paragraph always closes with the three-way breakdown — what was
 * ruled out, what contributes, what could not be measured — so a fully
 * checked, unexplained investigation reads as closed, not blank.
 */
import type { DriverCheck, Hypothesis, Investigation } from "../ask/rca-engine.js";
import type { MetricDef, UnmeasuredFactor } from "../ask/semantic-layer/schema.js";
import { anythingContributes, classifyChecks, classifyDriver, estimableItems, isCalendarSlice, STOCKOUT_DRIVER } from "./classify-checks.js";
import { byUnit, dimLabel, inr, list, pct, shortList } from "./format.js";
import { gapOf } from "./lost-sales.js";
import type { ActionCluster, ActionDriver, InvestigationCheck, RenderedInsight, StockoutLostSales } from "./types.js";

export interface RenderContext {
  /** How the narration names the entity: "Malleshwaram". */
  entityLabel: string;
  /** The semantic layer's declared unit for the primary metric ("INR", "units", "%"). */
  unit?: string;
  /** The primary metric's definition — what says whether a "%" value arrived as a fraction or in percent points (format.ts byUnit). */
  def?: MetricDef;
  /** Window length, for the first driver block's unit tags. */
  windowDays: number;
  /** MetricDef.unmeasured for the primary metric — rendered as "not measurable", never omitted. */
  unmeasured?: UnmeasuredFactor[];
  /** The §19.3 estimate, when the investigation is store-scoped net sales and it ran. */
  lostSales?: StockoutLostSales | null;
  /** The brand has no physical stores (capabilities flag): the action never
   *  sends anyone to a store lead, a floor or another store's stock. */
  noStores?: boolean;
}

/** Words that would turn a measured correlation into a causal claim (§5.1/§5.2). */
export const CAUSAL_WORDS = /\b(because|due to|caused|causes|cause of|the reason)\b/i;

const direction = (delta: number): "up" | "down" => (delta < 0 ? "down" : "up");

function contributorOf(inv: Investigation, h: Hypothesis) {
  return inv.dimensionsScanned.find((s) => s.dimension === h.dimension)?.topContributors.find((c) => c.key === h.contributorKey);
}

/**
 * Log-share of a multiplicative identity (net_sales = bills × ABV): exact
 * arithmetic, not an inference, which is what lets a component driver use
 * direct attribution (§5.2 component row). Null when any leg is undefined
 * or the identity can't be taken in logs (a leg at or below −100%).
 */
export function componentShares(total: number | null, comps: { pctChange: number | null }[]): number[] | null {
  if (total === null || comps.some((c) => c.pctChange === null)) return null;
  const lt = Math.log1p(total / 100);
  if (!Number.isFinite(lt) || lt === 0) return null;
  const shares = comps.map((c) => Math.log1p((c.pctChange as number) / 100) / lt);
  if (shares.some((s) => !Number.isFinite(s))) return null;
  return shares.map((s) => Math.round(s * 100));
}

/**
 * The name a person would say (§0.3): an investigation target's label
 * "DIY Block Set Super Hero - Batman · SKU …4380" reads "Batman #4380" —
 * the last " - " segment of the product name plus the SKU's own number.
 * Any other label (a store, "the whole business", a cohort) is returned as is.
 */
export function shortEntity(label: string): string {
  const m = /^(.*?)\s*·\s*SKU\s*…?\s*(\w+)$/.exec(label.trim());
  if (!m) return label;
  const name = m[1]!.trim();
  const short = name.includes(" - ") ? name.slice(name.lastIndexOf(" - ") + 3).trim() : name;
  return `${short || name} #${m[2]}`;
}

/** The check could not judge the move: no usual range (an untested check, or a
 *  band of 0, which no real series has). Never printed as ±0.0%. */
const untestedCheck = (a: { typicalDeviationPct: number; untested?: boolean }): boolean => Boolean(a.untested) || !(a.typicalDeviationPct > 0);

/** The usual-range clause, only when there is one. */
function swingText(a: { typicalDeviationPct: number; untested?: boolean }): string {
  return untestedCheck(a) ? "too little history to know its usual range" : `normally moves about ${a.typicalDeviationPct.toFixed(1)}% either way`;
}

/** "fall" or "rise", for the investigation's own total. */
const changeWord = (inv: Investigation): string => (inv.totalDelta.delta < 0 ? "fall" : "rise");

/** A change as whole-percent words for a sentence (§0.4): "74% less than", "9% more than". The panel keeps one decimal. */
function lessOrMore(p: number): string {
  const r = Math.round(Math.abs(p));
  return r === 0 ? "about the same as" : p < 0 ? `${r}% less than` : `${r}% more than`;
}

function whyNotAnAnomaly(inv: Investigation, ctx: RenderContext): string {
  const a = inv.anomalyCheck!;
  const fmt = (v: number) => byUnit(v, ctx.unit, ctx.def);
  const name = shortEntity(ctx.entityLabel);
  // §0.4: one window per card, named — the investigation reads its own window
  // (28 days for a SKU), which may differ from the card's, so it says which.
  const window = `the last ${ctx.windowDays} days`;
  // Never call an untested move normal (24-Nov-2026: −74.4% printed as
  // "within its normal range … usual swing ±0.0%"). §0.4 "could not tell".
  if (untestedCheck(a)) {
    return (
      `Munim could not tell whether this is unusual: ${name} has too little history to know its normal level. ` +
      `In ${window} it sold ${fmt(a.observed)}, ${lessOrMore(a.deviationPct)} the ${fmt(a.expected)} we expected.`
    );
  }
  // §0.5 "Normal for it": a measured fact, stated plainly, nothing to look
  // for — plus the figures behind the verdict (§1.1).
  return (
    `Sales in ${window} were normal for ${name}: ${fmt(a.observed)}, ${lessOrMore(a.deviationPct)} the ${fmt(a.expected)} a normal period gives. ` +
    `They usually move by about ${Math.round(a.typicalDeviationPct)}% either way, so there is nothing to look for.`
  );
}

function whyExplained(inv: Investigation, h: Hypothesis, ctx: RenderContext): string {
  const c = contributorOf(inv, h);
  const share = h.verification?.contributionPct ?? 0;
  const name = `${dimLabel(h.dimension)} "${h.contributorKey}"`;
  // §0.5 "Explained": attribute with the verified numbers. A share past 100%
  // is real arithmetic (other parts moved the other way and offset it) —
  // shown as such, never trimmed to look tidier.
  const went = c
    ? `it went from ${byUnit(c.prior, ctx.unit, ctx.def)} to ${byUnit(c.current, ctx.unit, ctx.def)}`
    : `it went ${direction(inv.totalDelta.delta)}`;
  const offset = share > 100 ? " (more than all of it: other parts moved the other way)" : "";
  return `${name} accounts for ${share}% of the ${changeWord(inv)}${offset}: ${went} in the same period.`;
}

function whyInProgress(inv: Investigation): string {
  // §5.2 row "partial / inconclusive": what was checked, what showed nothing,
  // what wasn't reached. Never a single cause.
  const scanned = inv.dimensionsScanned.map((s) => dimLabel(s.dimension));
  const verified = inv.hypotheses.map((h) => h.verification?.contributionPct).filter((p): p is number => typeof p === "number");
  const best = verified.length
    ? Math.max(...verified.map((p) => Math.abs(p)))
    : Math.round(Math.max(0, ...inv.dimensionsScanned.map((s) => s.materiality)) * 100);
  const checked = !scanned.length
    ? `Munim could not break this number down.`
    : best > 0
      ? `Munim checked ${shortList(scanned)}. None of them made up more than ${best}% of the change.`
      : `Munim checked ${shortList(scanned)}. None of them made up any of the change.`;
  const skipped = inv.dimensionsSkipped.map(dimLabel);
  const notReached = skipped.length ? ` Not checked yet: ${shortList(skipped)}.` : "";
  return checked + notReached;
}

function whyComponents(inv: Investigation): string | null {
  // §5.2 row "component": arithmetic decomposition may attribute directly.
  // Ratio decomposition first (ABV = net_sales ÷ bills), then component
  // drivers of a product identity (net_sales = bills × ABV).
  if (inv.components?.length === 2) {
    const drv = inv.components.find((c) => c.driver) ?? inv.components[0]!;
    const other = inv.components.find((c) => c !== drv)!;
    return `${drv.displayName} is the part that changed (${pct(drv.pctChange)}); ${other.displayName} changed ${pct(other.pctChange)}.`;
  }
  const comps = (inv.driverChecks ?? []).filter((d) => d.kind === "component" && d.status === "ok");
  if (comps.length !== 2) return null;
  const shares = componentShares(inv.totalDelta.pctChange, comps);
  if (!shares) return null;
  const [i, j] = Math.abs(shares[0]!) >= Math.abs(shares[1]!) ? [0, 1] : [1, 0];
  // A share at or past 100% means the other leg moved the OTHER way — say
  // that, rather than "the rest sits in" a leg that offset the move.
  if (shares[i]! >= 100) {
    return `${comps[i]!.displayName} accounts for all of the change; ${comps[j]!.displayName} moved the other way (${pct(comps[j]!.pctChange)}).`;
  }
  return `${comps[i]!.displayName} accounts for ${shares[i]}% of the change; ${comps[j]!.displayName} accounts for the rest.`;
}

function whyInfluences(inv: Investigation, checks: InvestigationCheck[]): string[] {
  // §5.2 row "influence": hedged, never "caused by". Only the ones that were
  // themselves anomalous — a driver within its own range is ruled out, and
  // saying so belongs in the breakdown and the rows, not here. The stock-out
  // driver, when the estimate ran, is narrated by whyLostSales instead.
  const estimated = checks.some((c) => c.kind === "estimate");
  return (inv.driverChecks ?? [])
    .filter((d) => d.kind === "influence" && d.status === "ok" && d.anomalous === true && d.pctChange !== null)
    .filter((d) => !(estimated && d.metric === STOCKOUT_DRIVER))
    .map((d) => `${d.displayName} also went ${direction(d.pctChange as number)} in the same period. This may be linked; it is not proven.`);
}

/**
 * §5.2 row "stock-out estimate" (§19.3): its own register — "an estimated
 * ₹X, roughly Y% of the gap, assuming normal sell-through — not verified
 * causation". The assumptions are stated every time it renders; when the
 * entity is not behind its baseline the sentence says so, so the estimate
 * is never read as explaining a shortfall that isn't there.
 */
function whyLostSales(ls: StockoutLostSales | null | undefined, ctx: RenderContext): string | null {
  if (!ls) return null;
  const est = estimableItems(ls);
  if (!est.length) return null;
  const lead = est[0]!;
  const who =
    est.length === 1
      ? `${lead.skuName} (out of stock ${lead.zeroDays} of ${ls.windowDays} days)`
      : `${est.length} products (${shortList(est.map((i) => i.skuName), 3)})`;
  const share = ls.pctOfGap === null ? "" : `, roughly ${ls.pctOfGap < 1 ? "under 1" : ls.pctOfGap}% of the shortfall`;
  const velocity = est.length === 1 && lead.velocityPerDay !== null ? ` (${lead.velocityPerDay.toFixed(1)} units a day)` : "";
  const notShort =
    ls.gapInr !== null && ls.gapInr >= 0 ? ` ${shortEntity(ctx.entityLabel)} is not behind what we expected this period, so this does not explain a shortfall.` : "";
  return (
    `Being out of stock on ${who} cost about ${inr(ls.totalInr)}${share}. This is an estimate, not proven: it assumes normal sales on the days in stock${velocity} ` +
    `and that buyers did not switch to another product or store.${notShort}`
  );
}

/**
 * §19.2 — the closing breakdown. Every checked factor named in exactly one
 * bucket; absent factors stated, never omitted. The fully-ruled-out case
 * leads with the count so it reads as a finished investigation.
 */
export function whyBreakdown(inv: Investigation, checks: InvestigationCheck[]): string | null {
  if (!checks.length) return null;
  const names = (xs: InvestigationCheck[]) => shortList(xs.map((c) => c.factor));
  const leadSlice = inv.outcome === "explained" ? inv.hypotheses.find((h) => h.verification?.verdict === "supported") : undefined;
  const leadName = leadSlice ? `${dimLabel(leadSlice.dimension)} "${leadSlice.contributorKey}"` : null;
  const contributes = checks.filter((c) => c.outcome === "contributes" && (c.kind === "component" || c.kind === "segment") && c.factor !== leadName);
  const consistent = checks.filter((c) => c.outcome === "contributes" && c.kind === "influence");
  const ruled = checks.filter((c) => c.outcome === "ruled-out");
  const undecided = checks.filter((c) => c.outcome === "inconclusive");
  const notMeasured = checks.filter((c) => c.outcome === "not-measurable" && c.kind !== "absent");
  const absent = checks.filter((c) => c.kind === "absent");
  const measured = checks.filter((c) => c.outcome !== "not-measurable");

  const parts: string[] = [];
  if (!anythingContributes(checks) && measured.length) {
    parts.push(`In all, Munim checked ${measured.length} thing${measured.length === 1 ? "" : "s"}; none of them explains it.`);
  }
  if (contributes.length) parts.push(`Part of the change: ${names(contributes)}.`);
  // "not proven", not "not confirmed": the honesty test pins "confirmed" to a
  // sentence end so it can never be read as a verdict mid-list.
  if (consistent.length) parts.push(`Moved at the same time, not proven: ${names(consistent)}.`);
  if (ruled.length) parts.push(`Ruled out: ${names(ruled)}.`);
  if (undecided.length) parts.push(`Checked, could not tell: ${names(undecided)}.`);
  if (notMeasured.length) parts.push(`Not checked this period: ${names(notMeasured)}.`);
  if (absent.length) parts.push(`No data to check: ${list(absent.map((c) => c.factor.toLowerCase()))}.`);
  return parts.length ? parts.join(" ") : null;
}

export function renderWhy(inv: Investigation, ctx: RenderContext, checks: InvestigationCheck[] = classifyChecks(inv, ctx)): string {
  if (inv.outcome === "not-an-anomaly" && inv.anomalyCheck) return whyNotAnAnomaly(inv, ctx);
  const supported = inv.hypotheses.filter((h) => h.verification?.verdict === "supported");
  const lead = inv.outcome === "explained" && supported[0] ? whyExplained(inv, supported[0], ctx) : whyInProgress(inv);
  const parts = [lead, whyComponents(inv), ...whyInfluences(inv, checks), whyLostSales(ctx.lostSales, ctx), whyBreakdown(inv, checks)].filter(
    (s): s is string => Boolean(s),
  );
  return parts.join(" ");
}

function driverRow(d: DriverCheck, check: InvestigationCheck): ActionDriver {
  // §6 Phase 2 addition — one row per driver check, in the same shape as a
  // provider row. An unavailable driver still renders: it is itself
  // information ("do not speculate about it", the engine's own contract).
  const unitOf = d.metric.includes("net_sales") || d.metric.includes("revenue") || d.metric.includes("bill_value") ? "INR" : undefined;
  if (d.status === "unavailable") return { label: d.displayName, value: "—", unit: "not measured this period" };
  // The tag names the §19.2 bucket. Two different comparisons, never mixed:
  // the verdict is against the driver's OWN weekday baseline (deviationPct);
  // the plain movement is against the window before (pctChange).
  const own = pct(d.deviationPct ?? d.pctChange);
  const unit =
    check.kind === "estimate"
      ? "estimate below — not proven"
      : check.outcome === "contributes"
        ? d.kind === "influence"
          ? `${own} against its normal level — moved at the same time, not proven`
          : `${own} against its normal level — part of the change`
        : check.outcome === "ruled-out"
          ? // The bucket's own evidence is the tag: normal for it, moved the
            // other way, or — for the stock-out driver with the estimate — no
            // proven seller ran out of stock.
            check.detail === "within its normal range"
            ? "normal for it — ruled out"
            : check.detail.includes("moved the other way")
              ? `${own} against its normal level — moved the other way, ruled out`
              : check.detail === "no proven seller sat at zero stock this window"
                ? "no best-seller ran out of stock this period — ruled out"
                : `${check.detail} — ruled out`
          : d.pctChange === null
            ? "no figure for the period before"
            : `${pct(d.pctChange)} against the period before — could not tell`;
  return { label: d.displayName, value: byUnit(d.current, unitOf), unit };
}

export function renderDrivers(inv: Investigation, ctx: RenderContext, checks: InvestigationCheck[] = classifyChecks(inv, ctx)): ActionDriver[] {
  const fmt = (v: number | null | undefined) => byUnit(v, ctx.unit, ctx.def);
  const rows: ActionDriver[] = [];
  const window = `last ${ctx.windowDays} days`;

  // §6: the first block is the plainest fact — observed, expected, gap.
  if (inv.anomalyCheck) {
    const a = inv.anomalyCheck;
    rows.push(
      { label: "Actual", value: fmt(a.observed), unit: window },
      { label: "Expected", value: fmt(a.expected), unit: untestedCheck(a) ? "what we expected" : "what a normal period gives" },
      { label: "Difference", value: fmt(a.observed - a.expected), unit: `${pct(a.deviationPct)} · ${swingText(a)}` },
    );
  } else {
    rows.push(
      { label: "This period", value: fmt(inv.totalDelta.current), unit: window },
      { label: "Period before", value: fmt(inv.totalDelta.prior), unit: `the ${ctx.windowDays} days before` },
      { label: "Change", value: fmt(inv.totalDelta.delta), unit: pct(inv.totalDelta.pctChange) },
    );
  }

  for (const c of inv.components ?? []) {
    rows.push({ label: c.displayName, value: byUnit(c.current, undefined), unit: `${pct(c.pctChange)} against the period before${c.driver ? " — the part that changed" : ""}` });
  }
  for (const d of inv.driverChecks ?? []) rows.push(driverRow(d, classifyDriver(d, inv, ctx.lostSales)));

  // §19.3 — the estimate block, in its own register: the total against the
  // gap, then each SKU with the inputs the number came from.
  const ls = ctx.lostSales;
  if (ls && estimableItems(ls).length) {
    const share = ls.pctOfGap === null ? "not against a shortfall" : `about ${ls.pctOfGap < 1 ? "under 1" : ls.pctOfGap}% of the shortfall`;
    rows.push({ label: "Lost to stock-outs (estimate)", value: inr(ls.totalInr), unit: `${share} · assumes normal sales, no switching` });
    for (const i of estimableItems(ls).slice(0, 3)) {
      rows.push({
        label: `${i.skuName} — out of stock ${i.zeroDays} of ${ls.windowDays} days`,
        value: inr(i.estInr),
        unit: `${(i.velocityPerDay ?? 0).toFixed(1)} a day × ${inr(i.priceInr)} · estimate`,
      });
    }
  }

  // The lead slice is the one the paragraph attributed; every other
  // "supported" slice past 100% is the same rupees counted again through a
  // different axis (the engine's own note: shares "may exceed 1 when moves
  // offset"), and a calendar attribute is never a lever. Say so on the row
  // instead of printing five "supported" verdicts for one move (5-Sep).
  const lead = inv.outcome === "explained" ? inv.hypotheses.find((h) => h.verification?.verdict === "supported") : undefined;
  for (const h of inv.hypotheses) {
    if (!h.verification) continue;
    const c = contributorOf(inv, h);
    const share = h.verification.contributionPct;
    const calendar = h.verification.verdict === "supported" && isCalendarSlice(h.dimension, h.contributorKey);
    const verdict = calendar
      ? "a calendar effect, nothing to act on"
      : h.verification.verdict === "supported"
        ? h !== lead && share !== null && share > 100
          ? "overlaps the main part, not extra"
          : "checked: part of the change"
        : h.verification.verdict === "refuted"
          ? "ruled out"
          : "could not tell";
    rows.push({
      label: `${dimLabel(h.dimension)}: ${h.contributorKey}`,
      value: c ? fmt(c.current) : "—",
      unit: `${share === null ? "—" : `${share}%`} of the change — ${verdict}`,
    });
  }

  // §19.2 — absent factors are rows too: stated, never omitted.
  for (const c of checks) if (c.kind === "absent") rows.push({ label: c.factor, value: "—", unit: "no data to check" });
  return rows;
}

const BILLS = "v4_trading_day.bills";
const ABV = "v4_trading_day.avg_bill_value";
const CAMPAIGNS = "campaigns.incremental_revenue";

/**
 * §7 / §19.4 — the recommendation, pulled FROM whichever driver moved. Only
 * for a shortfall that a lever explains; null otherwise (see
 * RenderedInsight.action for what the client does with a null). The stock-
 * out line reuses the Inventory & Cash summary's own wording
 * (data-service v3.py, "Transfer from a store holding idle cover, or raise
 * a PO."), so the same fix reads the same on both surfaces.
 */
export function renderAction(inv: Investigation, ctx: RenderContext, checks: InvestigationCheck[] = classifyChecks(inv, ctx)): string | null {
  if (inv.outcome === "not-an-anomaly") return null;
  if (gapOf(inv) >= 0) return null; // a rise needs no fix
  // A slice that explains the move (an occasion in the prior window, a
  // category) is not a lever at this store — the why narrates it; the
  // item keeps its own line.
  if (inv.outcome === "explained") return null;

  const byMetric = new Map((inv.driverChecks ?? []).map((d) => [d.metric, d]));
  const contributes = (metric: string): DriverCheck | undefined => {
    const d = byMetric.get(metric);
    return d && classifyDriver(d, inv, ctx.lostSales).outcome === "contributes" ? d : undefined;
  };
  const own = (d: DriverCheck) => pct(d.deviationPct ?? d.pctChange);
  const name = shortEntity(ctx.entityLabel);

  const ls = ctx.lostSales;
  const est = ls ? estimableItems(ls) : [];
  if (est.length) {
    const lead = est[0]!;
    const what = est.length === 1 ? lead.skuName : `${shortList(est.map((i) => i.skuName), 2)}`;
    const sat =
      est.length === 1
        ? `${lead.skuName} was out of stock ${lead.zeroDays} of ${ls!.windowDays} days`
        : `${est.length} products were out of stock this period`;
    return ctx.noStores ? `Restock ${what} or raise a PO: ${sat}.` : `Move stock of ${what} from a store that is not selling it, or raise a PO: ${sat}.`;
  }
  const stockout = contributes(STOCKOUT_DRIVER);
  if (stockout) return `Check stock at ${name} on Inventory & Cash: it ran out of stock more often than usual (${own(stockout)} against normal).`;

  const bills = contributes(BILLS);
  const abv = contributes(ABV);
  if (bills || abv) {
    const shares = bills && abv ? componentShares(inv.totalDelta.pctChange, [bills, abv]) : null;
    const basketLeads = abv && (!bills || (shares !== null && Math.abs(shares[1]!) > Math.abs(shares[0]!)));
    if (basketLeads) return `Check prices and range ${ctx.noStores ? "for" : "at"} ${name}: the average ${ctx.noStores ? "order" : "bill"} is what changed (${own(abv!)} against normal).`;
    if (ctx.noStores) return `Check what changed on the site for ${name}: orders fell ${own(bills!)} against normal. Look at traffic, ads, checkout and best-sellers that are out of stock.`;
    return `Ask the store lead what changed at ${name}: bills fell ${own(bills!)} against normal. Check staffing, opening hours and shelf stock.`;
  }
  const campaigns = contributes(CAMPAIGNS);
  if (campaigns) return `Check whether ${name} was in this week's campaign messages: sales from campaigns fell ${own(campaigns)} along with sales.`;
  return null;
}

export function renderInsight(inv: Investigation, ctx: RenderContext): RenderedInsight {
  const checks = classifyChecks(inv, ctx);
  return {
    verdict: inv.outcome,
    why: renderWhy(inv, ctx, checks),
    drivers: renderDrivers(inv, ctx, checks),
    action: renderAction(inv, ctx, checks),
    checks,
    lostSales: ctx.lostSales ?? null,
  };
}

/**
 * T4 — the one line a clustered row's body gains (ACTIONS-RENDERING-GUIDELINES
 * §13). The root names the count through its label; a child says which root
 * it belongs to. Ledger facts only — the label was built from the target's
 * entity and window, never from any row's wording.
 */
export function renderClusterLine(cluster: ActionCluster): string {
  return cluster.role === "child" ? `part of: ${cluster.label}` : cluster.label;
}

/** A body with its cluster line appended as one trailing sentence. */
export function withClusterLine(body: string, cluster: ActionCluster): string {
  return `${body.replace(/\s+$/, "")} ${renderClusterLine(cluster)}.`;
}

/** Kept exported for the holistic scan's validator — same rule, same words. */
export function violatesHonestyRule(text: string): boolean {
  return CAUSAL_WORDS.test(text);
}

// `inr` is re-exported so callers rendering an item's own impact use the same formatter.
export { inr };
