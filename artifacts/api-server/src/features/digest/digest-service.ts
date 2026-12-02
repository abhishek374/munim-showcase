/**
 * Pulse Digest card generation.
 *
 * Every number in a card (value, deltaPrior, deltaTarget, severity, driver
 * rows) is computed deterministically from real data via report-builder.ts —
 * the same Data Service adapter the WhatsApp reports use. The ONLY thing an
 * LLM is asked to produce is narration OVER those already-computed numbers
 * (title, why, driverSummary) — it is never allowed to invent a figure. This
 * mirrors ask-service.ts's contract: prompt-level JSON schema description +
 * responseMimeType "application/json" + hand-parsed with a deterministic
 * fallback, no Zod (no precedent for it in this codebase).
 *
 * One builder function per digest report type. Each:
 *   1. Fetches its own real data via report-builder.ts (never fabricates).
 *   2. Computes value/deltas/severity with classifyVarianceSeverity().
 *   3. Calls narrateCard() for prose only.
 *   4. Returns a DigestCardDraft, or null if the underlying data isn't
 *      available yet (never writes a card with fabricated numbers).
 */
import { logger } from "../../lib/logger.js";
import { generateLowThinking, replyDiagnostics, type GenResponse } from "../../lib/gemini-reply.js";
import { readDataServiceJson } from "../materializations/index.js";
import {
  getNetworkSummaryData,
  getAllStorePulsesData,
  getAllStoreProfitPulsesData,
  getInventoryData,
  getCampaignData,
  getWeeklyData,
  getCategorySalesData,
  getDropPerformanceData,
  formatCurrency,
} from "../pulse/report-builder.js";
import { registryIdForReportType } from "../pulse/report-meta.js";
import { describeUnbacked, groundWhy, narrationVerifyEnabled, unbackedFigures } from "../pulse/narration-verify.js";
import { getNetworkRevenueTarget } from "../analytics/data/targets.js";

// The one configured model (GEMINI_MODEL, ask/config.ts) — not a pinned literal: the old
// default, gemini-2.5-flash, 404s for keys created after Google closed it to new projects.
import { GEMINI_MODEL } from "../ask/config.js";

// ── Types ──────────────────────────────────────────────────────────────────

export type Severity = "act_today" | "needs_look" | "worth_knowing" | "on_track";

export interface DriverRow {
  label: string;
  value: string;
  delta: string;
}

export interface DigestCardDraft {
  severity: Severity;
  title: string;
  value: string;
  deltaPrior: string | null;
  deltaTarget: string | null;
  deltaPriorDirection: -1 | 0 | 1;
  deltaTargetDirection: -1 | 0 | 1;
  comparisonNote: string | null;
  driverSummary: string | null;
  why: string | null;
  drivers: DriverRow[];
  sparkSeries: number[];
}

function dir(pct: number, deadband = 0.5): -1 | 0 | 1 {
  if (pct > deadband) return 1;
  if (pct < -deadband) return -1;
  return 0;
}

const pct1 = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;

/**
 * Shared severity rule: pct is signed so NEGATIVE always means "bad" (caller
 * is responsible for choosing the sign — e.g. frozen inventory growing is
 * fed in as negative, fill rate dropping is fed in as negative). Positive
 * surprises are never escalated past "worth knowing" regardless of size —
 * matches the README's fixtures (a +14% day is Worth knowing, not Act today).
 */
function classifyVarianceSeverity(
  pct: number,
  { actToday = 15, needsLook = 5 }: { actToday?: number; needsLook?: number } = {},
): Severity {
  const abs = Math.abs(pct);
  if (pct < 0 && abs >= actToday) return "act_today";
  if (abs >= needsLook) return pct < 0 ? "needs_look" : "worth_knowing";
  return "on_track";
}

// ── Narration (the only LLM-touched part) ─────────────────────────────────

interface NarrateInput {
  /** What this card is about, in plain terms — grounds the model. */
  context: string;
  /** The headline finding, already computed — e.g. "network sales closed 4.2% under target". */
  finding: string;
  /** Computed driver rows the model may narrate but must not alter the numbers of. */
  drivers: DriverRow[];
  severity: Severity;
}

interface NarrateOutput {
  title: string;
  why: string;
  driverSummary: string;
}

const NARRATION_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    why: { type: "string" },
    driverSummary: { type: "string" },
  },
  required: ["title", "why", "driverSummary"],
};

/**
 * Three short strings, a few hundred tokens at most; 4,096 is a cap they
 * cannot reach. The cap counts thought tokens (lib/gemini-reply.ts), so the
 * call also runs thinkingLevel LOW — it narrates numbers it was given.
 */
const NARRATION_MAX_OUTPUT_TOKENS = 4096;

/** Deterministic fallback used when the model call fails or returns
 *  unparseable JSON — never blocks card generation on Gemini being down. */
function fallbackNarration(input: NarrateInput): NarrateOutput {
  return {
    title: input.finding,
    why: "",
    driverSummary: input.drivers[0] ? `${input.drivers[0].label} moved the most` : "",
  };
}

/**
 * The prompt above says "do not invent, adjust, or restate any number"; this
 * is the check the prompt cannot be (narration-verify.ts). A figure in the
 * model's title/why/driverSummary that binds to nothing the card was given —
 * the finding, the context line, the driver rows — aborts the whole model
 * narration and ships the deterministic fallback, exactly as a failed Gemini
 * call does; the rejected figure is named in the log. A `why` that offers a
 * cause the driver rows do not name loses that clause (or that sentence).
 * PULSE_NARRATION_VERIFY=off restores the unchecked prose.
 */
function verifiedNarration(n: NarrateOutput, input: NarrateInput): NarrateOutput {
  if (!narrationVerifyEnabled()) return n;
  const sources = [input.context, input.finding, ...input.drivers.flatMap((d) => [d.label, d.value, d.delta])];
  const unbacked = unbackedFigures({ title: n.title, why: n.why, driverSummary: n.driverSummary }, sources);
  if (unbacked.length) {
    logger.warn(
      { context: input.context, unbacked: describeUnbacked(unbacked) },
      "narrateCard: model prose stated a figure the card was not given — using deterministic fallback",
    );
    return fallbackNarration(input);
  }
  const grounded = groundWhy(n.why, input.drivers.map((d) => d.label));
  if (grounded.dropped.length) {
    logger.warn({ context: input.context, dropped: grounded.dropped }, "narrateCard: removed a cause the driver rows do not name");
  }
  return grounded.text === n.why ? n : { ...n, why: grounded.text };
}

async function narrateCard(input: NarrateInput): Promise<NarrateOutput> {
  const driverLines = input.drivers
    .map((d) => `- ${d.label}: ${d.value} (${d.delta})`)
    .join("\n");

  const prompt = `You are writing ONE card for a retail owner's daily digest. You are given
already-computed, real numbers. Do not invent, adjust, or restate any number
differently than given — narrate them, nothing more.

CONTEXT: ${input.context}
SEVERITY: ${input.severity}
COMPUTED FINDING: ${input.finding}
COMPUTED DRIVER ROWS (do not change these numbers):
${driverLines || "(none)"}

Return JSON with exactly these keys:
{
  "title": "one sentence, sentence case, states the finding plainly (not a headline, not a question)",
  "why": "1-3 sentences of plain-language explanation of why this happened, grounded ONLY in the driver rows given — no invented causes",
  "driverSummary": "one short clause naming what moved it, e.g. 'Two stores carry the whole gap'"
}`;

  // Kept for the catch: a reply that does not parse is logged with its finish
  // reason and thought tokens, which is what tells truncation from bad JSON.
  let response: GenResponse | undefined;
  try {
    response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: NARRATION_SCHEMA,
        maxOutputTokens: NARRATION_MAX_OUTPUT_TOKENS,
      },
    });
    const text = response.text ?? "";
    const parsed = JSON.parse(text) as Partial<NarrateOutput>;
    const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : input.finding;
    const why = typeof parsed.why === "string" ? parsed.why.trim() : "";
    const driverSummary = typeof parsed.driverSummary === "string" ? parsed.driverSummary.trim() : "";
    return verifiedNarration({ title, why, driverSummary }, input);
  } catch (err) {
    logger.warn(
      { err, context: input.context, ...replyDiagnostics(response) },
      response
        ? "narrateCard: the reply was not JSON narration — using deterministic fallback"
        : "narrateCard: Gemini call failed — using deterministic fallback",
    );
    return fallbackNarration(input);
  }
}

function draftFrom(
  narration: NarrateOutput,
  fields: Omit<DigestCardDraft, "title" | "why" | "driverSummary">,
): DigestCardDraft {
  return { ...fields, title: narration.title, why: narration.why || null, driverSummary: narration.driverSummary || null };
}

// ── Builders — one per digest report type ─────────────────────────────────

const CURRENT_PERIOD = () => new Date().toISOString().slice(0, 7); // "YYYY-MM"

export async function buildDailyCloseCard(): Promise<DigestCardDraft | null> {
  const summary = await getNetworkSummaryData();
  const stores = await getAllStorePulsesData();
  if (!summary || !stores) return null;

  const target = getNetworkRevenueTarget(CURRENT_PERIOD());
  const dayOfMonth = summary.dayOfMonth;
  const daysInMonth = summary.daysInMonth;
  const proRatedTarget =
    target > 0 && dayOfMonth && daysInMonth ? Math.round((target / daysInMonth) * dayOfMonth) : null;
  const mtdActual = summary.mtdActual;
  const targetGapPct =
    proRatedTarget && mtdActual !== null ? ((mtdActual - proRatedTarget) / proRatedTarget) * 100 : null;

  const baselinePct = summary.salesVs4wkAvgPct;
  const severity = classifyVarianceSeverity(targetGapPct ?? baselinePct, { actToday: 12, needsLook: 4 });

  const sortedByVariance = [...stores].sort((a, b) => a.salesVs4wkAvgPct - b.salesVs4wkAvgPct);
  const drivers: DriverRow[] = sortedByVariance.slice(0, 2).concat(sortedByVariance.slice(-2)).map((s) => ({
    label: s.storeName,
    value: formatCurrency(s.salesYesterday),
    delta: pct1(s.salesVs4wkAvgPct),
  }));

  const finding = `Network sales closed at ${formatCurrency(summary.totalSalesYesterday)}, ${pct1(baselinePct)} vs the usual ${summary.baselineWeekday}${
    targetGapPct !== null ? `, ${pct1(targetGapPct)} vs the pro-rated month target` : ""
  }`;

  const narration = await narrateCard({
    context: "Daily Close · Network — yesterday's network revenue vs its usual weekday and vs the month target",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: formatCurrency(summary.totalSalesYesterday),
    deltaPrior: pct1(baselinePct) + " d/d",
    deltaTarget: targetGapPct !== null ? `${pct1(targetGapPct)} vs target` : null,
    deltaPriorDirection: dir(baselinePct),
    deltaTargetDirection: targetGapPct !== null ? dir(targetGapPct) : 0,
    comparisonNote: `against a ${summary.baselineWeekday} target${proRatedTarget ? ` of ${formatCurrency(proRatedTarget)} pro-rated to date` : ""}`,
    drivers,
    sparkSeries: [],
  });
}

export async function buildInventoryWatchCard(): Promise<DigestCardDraft | null> {
  const inv = await getInventoryData();
  if (!inv) return null;

  // No stored working-capital target exists — the adapter's own comment notes
  // ₹30L as the operational cap referenced elsewhere; used here as the same
  // reference point rather than inventing a second one.
  const CAP = 3_000_000;
  const capGapPct = ((CAP - inv.totalInventoryValue) / CAP) * 100; // negative = over cap
  const severity = classifyVarianceSeverity(capGapPct, { actToday: 30, needsLook: 10 });

  const drivers: DriverRow[] = inv.byStore.slice(0, 4).map((s) => ({
    label: s.storeName,
    value: formatCurrency(s.frozenValue),
    delta: `${s.skusOver90d} SKUs 90d+`,
  }));

  const finding = `${formatCurrency(inv.totalInventoryValue)} is frozen in aged stock, ${
    capGapPct < 0 ? `${pct1(-capGapPct)} over` : `${pct1(capGapPct)} under`
  } the ${formatCurrency(CAP)} working cap`;

  const narration = await narrateCard({
    context: "Inventory Watch — aged stock frozen value vs the working-capital cap",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: formatCurrency(inv.totalInventoryValue),
    deltaPrior: null,
    deltaTarget: `${capGapPct < 0 ? "+" : "-"}${formatCurrency(Math.abs(CAP - inv.totalInventoryValue))} vs cap`,
    deltaPriorDirection: 0,
    deltaTargetDirection: capGapPct < 0 ? -1 : 1,
    comparisonNote: `the working cap for aged stock is ${formatCurrency(CAP)}`,
    drivers,
    sparkSeries: [],
  });
}

export async function buildCampaignsCard(): Promise<DigestCardDraft | null> {
  const camp = await getCampaignData();
  if (!camp) return null;

  // ROI of 1.0 = breakeven; treat as the implicit "target".
  const roiGapPct = (camp.roi - 1) * 100;
  const severity = classifyVarianceSeverity(roiGapPct, { actToday: 999, needsLook: 20 }); // campaigns never escalate to act_today — no same-day deadline

  const drivers: DriverRow[] = [
    { label: "Lift", value: `${camp.liftPp.toFixed(1)}pp`, delta: "vs holdout" },
    { label: "Incremental revenue", value: formatCurrency(camp.incrementalRevenue), delta: "" },
    { label: "Match rate", value: camp.matchRatePct === null ? "n/a (all recipients identified)" : `${camp.matchRatePct.toFixed(1)}%`, delta: "" },
    { label: "ROI", value: `${camp.roi.toFixed(1)}×`, delta: "" },
  ];

  const finding = `${camp.campaignName} is running at ${camp.roi.toFixed(1)}× ROI, ${camp.liftPp.toFixed(1)}pp lift over its holdout group`;

  const narration = await narrateCard({
    context: "Campaigns — holdout-based attribution for the most recent campaign",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: `${camp.roi.toFixed(1)}×`,
    deltaPrior: null,
    deltaTarget: `${pct1(roiGapPct)} vs breakeven`,
    deltaPriorDirection: 0,
    deltaTargetDirection: dir(roiGapPct),
    comparisonNote: `breakeven is 1.0× ROI; holdout group isolates the true lift`,
    drivers,
    sparkSeries: [],
  });
}

export async function buildHourlyStoreSalesCard(): Promise<DigestCardDraft | null> {
  // /data/v3/pulse/network-hourly is fetched directly here rather than through
  // report-builder.ts — no existing WhatsApp report renders this dataset, so
  // there's no adapter wrapper to reuse yet. Kept inline rather than adding a
  // one-caller adapter function.
  let raw: {
    date: string;
    vsAvgPct: number | null;
    projectedTotal: number;
    sevenDayAvgTotal: number;
    rows: Array<{ hour: number; today: number; sevenDayAvg: number }>;
  };
  try {
    raw = (
      await readDataServiceJson<typeof raw>("/data/v3/pulse/network-hourly", {
        allowStale: false,
        priority: 1,
      })
    ).data;
  } catch (err) {
    logger.error({ err }, "buildHourlyStoreSalesCard: Data Service fetch failed");
    return null;
  }
  if (raw.vsAvgPct === null) return null;

  const severity = classifyVarianceSeverity(raw.vsAvgPct, { actToday: 20, needsLook: 8 });
  const lastRows = raw.rows.slice(-4);
  const drivers: DriverRow[] = lastRows.map((r) => ({
    label: `${r.hour}:00`,
    value: formatCurrency(r.today),
    delta: r.sevenDayAvg ? pct1(((r.today - r.sevenDayAvg) / r.sevenDayAvg) * 100) : "—",
  }));

  const finding = `Network sales are running ${pct1(raw.vsAvgPct)} vs the 7-day average pace, cumulative ${formatCurrency(raw.projectedTotal)}`;

  const narration = await narrateCard({
    context: "Hourly Store Sales — cumulative network revenue by hour vs its own 7-day pace curve, rewritten every run",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: formatCurrency(raw.projectedTotal),
    deltaPrior: pct1(raw.vsAvgPct) + " vs pace",
    deltaTarget: null,
    deltaPriorDirection: dir(raw.vsAvgPct),
    deltaTargetDirection: 0,
    comparisonNote: "the 7-day average pacing curve — this card is rewritten every run",
    drivers,
    sparkSeries: raw.rows.map((r) => r.today),
  });
}

export async function buildWeeklyReviewCard(): Promise<DigestCardDraft | null> {
  const week = await getWeeklyData();
  if (!week) return null;
  const cats = await getCategorySalesData(); // drivers only — card still builds without it

  const wowPct = week.salesVsPriorWeekPct;
  const severity = wowPct === null ? "worth_knowing" : classifyVarianceSeverity(wowPct, { actToday: 999, needsLook: 5 });

  const drivers: DriverRow[] = (cats?.rows ?? []).slice(0, 4).map((c) => ({
    label: c.category,
    value: formatCurrency(c.weekSales),
    delta: c.vsPriorWeekPct !== null ? pct1(c.vsPriorWeekPct) : "—",
  }));

  const finding = `Week sales closed at ${formatCurrency(week.weekSales)}${
    wowPct !== null ? `, ${pct1(wowPct)} vs the prior week` : ""
  }`;

  const narration = await narrateCard({
    context: "Weekly Review — week sales, bills, and category mix vs the prior week",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: formatCurrency(week.weekSales),
    deltaPrior: wowPct !== null ? `${pct1(wowPct)} w/w` : null,
    deltaTarget: null,
    deltaPriorDirection: wowPct !== null ? dir(wowPct) : 0,
    deltaTargetDirection: 0,
    comparisonNote: `the week ending ${week.weekEnding}, against the prior seven days`,
    drivers,
    sparkSeries: [],
  });
}

export async function buildDropPerformanceCard(): Promise<DigestCardDraft | null> {
  const drop = await getDropPerformanceData();
  if (!drop) return null;

  // Sell-through is judged against its own reorder threshold: >=70% is the
  // reorder trigger the adapter already encodes; stuck cash is the bad sign.
  const severity =
    drop.stuckCash > 0
      ? "needs_look"
      : drop.networkSellthroughPct >= 70
        ? "worth_knowing"
        : "on_track";

  const drivers: DriverRow[] = drop.rows.slice(0, 4).map((r) => ({
    label: r.skuName,
    value: `${r.sellthroughPct.toFixed(1)}%`,
    delta: "sell-through",
  }));

  const finding = `${drop.dropName} is at ${drop.networkSellthroughPct.toFixed(1)}% sell-through after ${drop.daysLive} days${
    drop.stuckCash > 0 ? `, ${formatCurrency(drop.stuckCash)} stuck in slow SKUs` : ""
  }`;

  const narration = await narrateCard({
    context: "Drop Performance — the active drop's sell-through, reorder candidates, and stuck cash",
    finding,
    drivers,
    severity,
  });

  return draftFrom(narration, {
    severity,
    value: `${drop.networkSellthroughPct.toFixed(1)}%`,
    deltaPrior: null,
    deltaTarget: drop.stuckCash > 0 ? `${formatCurrency(drop.stuckCash)} stuck` : `${drop.reorderSkus} reorder SKUs`,
    deltaPriorDirection: 0,
    deltaTargetDirection: drop.stuckCash > 0 ? -1 : 1,
    comparisonNote: `${drop.daysLive} days live · 70% sell-through is the reorder trigger`,
    drivers,
    sparkSeries: [],
  });
}

export async function buildProfitPerStoreCard(): Promise<DigestCardDraft | null> {
  const stores = await getAllStoreProfitPulsesData();
  if (!stores || stores.length === 0) return null;

  const networkProfit = stores.reduce((sum, s) => sum + s.grossProfitYesterday, 0);
  // Reconstruct each store's own baseline INR from its (real, service-
  // computed) vs-baseline % — algebra on already-computed numbers, not a
  // second baseline computation — so the network figure weights by size
  // instead of averaging store percentages (never average a ratio).
  const impliedBaselineTotal = stores.reduce(
    (sum, s) => sum + s.grossProfitYesterday / (1 + s.grossProfitVsBaselinePct / 100),
    0,
  );
  const networkVsBaselinePct = impliedBaselineTotal > 0 ? ((networkProfit - impliedBaselineTotal) / impliedBaselineTotal) * 100 : 0;
  const avgMargin =
    stores.filter((s) => s.marginPct !== null).length > 0
      ? stores.reduce((sum, s) => sum + s.grossProfitYesterday, 0) > 0
        ? (stores.reduce((sum, s) => sum + (s.marginPct ?? 0) * s.grossProfitYesterday, 0)) /
          stores.reduce((sum, s) => sum + s.grossProfitYesterday, 0)
        : null
      : null;

  const severity = classifyVarianceSeverity(networkVsBaselinePct, { actToday: 15, needsLook: 5 });

  const sortedByVariance = [...stores].sort((a, b) => a.grossProfitVsBaselinePct - b.grossProfitVsBaselinePct);
  const drivers: DriverRow[] = sortedByVariance.slice(0, 2).concat(sortedByVariance.slice(-2)).map((s) => ({
    label: s.storeName,
    value: formatCurrency(s.grossProfitYesterday),
    delta: pct1(s.grossProfitVsBaselinePct),
  }));

  const finding = `Network gross profit closed at ${formatCurrency(networkProfit)}, ${pct1(networkVsBaselinePct)} vs the usual ${stores[0]!.baselineWeekday}${
    avgMargin !== null ? `, ${avgMargin.toFixed(1)}% margin` : ""
  }`;

  const narration = await narrateCard({
    context: "Profit per store — yesterday's network gross profit vs its weekday-matched baseline, by store",
    finding,
    drivers,
    severity,
  });

  // Network-level 7-day trend: sum each store's own trailing series by index
  // (all stores fetched for the same latest date, so indices line up).
  const trendLen = Math.min(...stores.map((s) => s.profitTrend7d.length));
  const sparkSeries = Array.from({ length: trendLen }, (_, i) => stores.reduce((sum, s) => sum + s.profitTrend7d[i]!, 0));

  return draftFrom(narration, {
    severity,
    value: formatCurrency(networkProfit),
    deltaPrior: pct1(networkVsBaselinePct) + " d/d",
    deltaTarget: null,
    deltaPriorDirection: dir(networkVsBaselinePct),
    deltaTargetDirection: 0,
    comparisonNote: `against a ${stores[0]!.baselineWeekday} weekday-matched profit baseline`,
    drivers,
    sparkSeries,
  });
}

/**
 * The R1–R7 WhatsApp report types map onto digest builders too, so a pulse a
 * user creates from Ask Munim (whose cards are R-typed — the WhatsApp
 * renderer's registry) feeds their digest exactly like a seeded pulse. The
 * product model this serves: a pulse is the raw tracked thing; the digest
 * subscription and the WhatsApp schedule are two independent actions on top.
 * Keyed by registry id (R1…R7, plus R9) rather than reportType code so
 * derived slugs (R3_CLOSE_OF_DAY etc.) never drift out of sync with this
 * table. R8 (Store Scorecard) has no builder — a pre-existing gap (its
 * per-store table doesn't fit this single-value severity-card shape); R9
 * (Profit per store) gets one below as a network-level summary of the same
 * per-store breakdown the pulse card and board tile render in full.
 */
const REGISTRY_TO_BUILDER: Record<string, () => Promise<DigestCardDraft | null>> = {
  R1: buildDailyCloseCard,
  R2: buildHourlyStoreSalesCard,
  R3: buildDailyCloseCard,
  R4: buildWeeklyReviewCard,
  R5: buildInventoryWatchCard,
  R6: buildDropPerformanceCard,
  R7: buildCampaignsCard,
  R9: buildProfitPerStoreCard,
};

/** Resolve a supported report card to its digest builder. */
export function builderForReportType(reportType: string | null | undefined): (() => Promise<DigestCardDraft | null>) | null {
  if (!reportType) return null;
  const registryId = registryIdForReportType(reportType);
  return registryId ? (REGISTRY_TO_BUILDER[registryId] ?? null) : null;
}
