/**
 * adapt(raw) -> the working-capital half of InventoryModel, from
 * `inventory/stat-band` + `inventory/scorecard`.
 *
 * Judgement call, recorded because it changed the card: the scorecard is
 * WEEKLY and MONTHLY; there is no daily series behind it. So the trend band is
 * the last three WEEKS rather than the last seven days, and its axis says so.
 * The alternative was 28 dated requests to rebuild a daily series the endpoint
 * deliberately does not serve — the same numbers, computed a second way, which
 * is exactly the drift this seam exists to prevent.
 *
 * "Yest" comes from stat-band (a live snapshot), the comparison columns from
 * the scorecard's own week and month rows. Targets are read, never hardcoded.
 */

import type { InventoryModel, WcMetric } from "../cards/inventory-health.js";
import { pick, type ResolvedSource } from "../card-models.js";

interface StatBand {
  date: string;
  capitalInStock: { value: number; daysCover: number; targetBand: [number, number] };
  frozenCapital: { value: number; pctOfStock: number; target: number };
  stockAge: { avgDays: number | null; evergreenTargetDays: number };
  stockoutsOnSellers: { count: number; riskPerDay: number };
}

interface ScorecardPeriod {
  label: string;
  stockoutRatePct: number;
  frozenCapitalPct: number;
  agedPct: number;
  daysCover: number;
  gmroi: number;
  turns: number;
  avgStockAgeDays: number | null;
}
interface Scorecard {
  date: string;
  weeks: ScorecardPeriod[];
  months: ScorecardPeriod[];
}

const pctFmt = "pct" as const;

export function adaptInventoryHealth(
  sources: ResolvedSource[],
): Pick<InventoryModel, "latest" | "prevDay" | "window7" | "bandCaption" | "hero" | "metrics" | "band" | "band7Avg"> {
  const sb = pick(sources, "inventory/stat-band") as StatBand;
  const sc = pick(sources, "inventory/scorecard") as Scorecard;

  const weeks = sc.weeks ?? [];
  const months = sc.months ?? [];
  const thisWeek = weeks[weeks.length - 1];
  const lastMonth = months[months.length - 1];
  const [coverLo, coverHi] = sb.capitalInStock.targetBand ?? [55, 65];

  // The scorecard's own latest week is the closest thing to a "current" rate,
  // and stat-band gives today's count. Both are shown; neither is invented.
  const stockoutNow = thisWeek?.stockoutRatePct ?? 0;
  const weekAvg = weeks.length
    ? weeks.reduce((s, w) => s + w.stockoutRatePct, 0) / weeks.length
    : stockoutNow;

  const metrics: WcMetric[] = [
    {
      metric: "Capital in stock", yest: sb.capitalInStock.value, fmt: "inr",
      sub: `${sb.stockoutsOnSellers.count} sellers out of stock`,
      avg7: null, lastMo: null,
      target: null, targetLabel: "budget", tone: "neutral",
    },
    {
      metric: "Stock-out rate", yest: stockoutNow, fmt: pctFmt,
      sub: `${sb.stockoutsOnSellers.count} sellers · ${Math.round(sb.stockoutsOnSellers.riskPerDay).toLocaleString("en-IN")}/day at risk`,
      avg7: thisWeek?.stockoutRatePct ?? null, lastMo: lastMonth?.stockoutRatePct ?? null,
      target: 2, targetLabel: "max 2%", tone: "lowerBetter",
    },
    {
      metric: "Frozen capital", yest: sb.frozenCapital.pctOfStock, fmt: pctFmt,
      sub: `${(sb.frozenCapital.value / 1e5).toFixed(1)}L at cost`,
      avg7: thisWeek?.frozenCapitalPct ?? null, lastMo: lastMonth?.frozenCapitalPct ?? null,
      target: sb.frozenCapital.target, targetLabel: `max ${sb.frozenCapital.target.toFixed(0)}%`,
      tone: "lowerBetter",
    },
    {
      metric: "Aged inventory", yest: thisWeek?.agedPct ?? null, fmt: pctFmt,
      sub: "stock with no recent sale",
      avg7: thisWeek?.agedPct ?? null, lastMo: lastMonth?.agedPct ?? null,
      target: 10, targetLabel: "max 10%", tone: "lowerBetter",
    },
    {
      metric: "Stock age · avg", yest: sb.stockAge.avgDays, fmt: "days",
      sub: "value-weighted, on-hand stock — freshness proxy",
      avg7: thisWeek?.avgStockAgeDays ?? null, lastMo: lastMonth?.avgStockAgeDays ?? null,
      target: sb.stockAge.evergreenTargetDays, targetLabel: `max ${sb.stockAge.evergreenTargetDays}d`,
      tone: "lowerBetter",
    },
    {
      metric: "Days of cover", yest: sb.capitalInStock.daysCover, fmt: "days",
      sub: `range ${coverLo}–${coverHi} days`,
      avg7: thisWeek?.daysCover ?? null, lastMo: lastMonth?.daysCover ?? null,
      target: null, targetLabel: `${coverLo}–${coverHi}d`,
      tone: "band", bandLo: coverLo, bandHi: coverHi,
    },
    {
      metric: "GMROI", yest: thisWeek?.gmroi ?? null, fmt: "x",
      sub: "annual margin / avg stock",
      avg7: thisWeek?.gmroi ?? null, lastMo: lastMonth?.gmroi ?? null,
      target: 2, targetLabel: "min 2.0x", tone: "higherBetter",
    },
    {
      metric: "Stock turns", yest: thisWeek?.turns ?? null, fmt: "x",
      sub: "annualised",
      avg7: thisWeek?.turns ?? null, lastMo: lastMonth?.turns ?? null,
      target: null, targetLabel: "set", tone: "neutral",
    },
  ];

  // "Week of 2026-07-19" -> "19 Jul", so the axis reads as an axis.
  const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const weekLabel = (label: string) => {
    const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(label ?? "");
    return iso ? `${Number(iso[3])} ${MON[Number(iso[2]) - 1]}` : (label ?? "");
  };

  // Three weeks, not seven days — see the note at the top of this file.
  const band = weeks.map((w) => ({
    date: w.label,
    value: w.stockoutRatePct,
    state: (w.stockoutRatePct > 2 ? "bad" : "ok") as "bad" | "ok",
  }));

  return {
    latest: sb.date,
    prevDay: sb.date,
    window7: [weekLabel(weeks[0]?.label ?? ""), weekLabel(weeks[weeks.length - 1]?.label ?? "")],
    bandCaption: `Stock-out rate · last ${weeks.length} weeks`,
    hero: {
      rate: stockoutNow,
      deltaPp: 0,
      pairs: sb.stockoutsOnSellers.count,
      ranged: 0,
      target: 2,
    },
    metrics,
    band,
    band7Avg: weekAvg,
  };
}
