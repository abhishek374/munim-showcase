/**
 * adapt(raw) -> both Morning Brief models, from `trading/day` + `forecast/stores`
 * + `targets` + `meta`.
 *
 * One computation, two projections. The overall card and the store scorecard
 * are the same arithmetic viewed at two grains, so they are derived together
 * and sliced at the end — two functions would be two chances for the card that
 * says "8 of 11 stores behind" to disagree with the card listing them.
 *
 * Two source notes that decide correctness:
 *
 *  - "vs forecast" reads `forecastNetSales` off `trading/day`, which is the
 *    same column the Sales Deep Dive board's stat band uses. It is NOT the same
 *    number as `forecast/stores`, and only this one reproduces the board's
 *    "+6.7% vs expected".
 *  - The month's calendar shape comes from `forecast/stores?horizon=all`, the
 *    same series and the same horizon the board's pace tile fetches
 *    (`useV3ForecastStores("all")` in SalesBoard.tsx). `horizon=forward` returns
 *    future days only, so mixing it with trading/day's forecast column built the
 *    share out of two different forecast series and read 33.7% where the board
 *    says 35.5%. One question, one source.
 */

import type { BriefChannel, MorningBriefOverallModel } from "../cards/morning-brief-overall.js";
import type { BriefStoreRow, MorningBriefScorecardModel } from "../cards/morning-brief-scorecard.js";
import { pick, type ResolvedSource } from "../card-models.js";

interface TradingDay {
  latest: string;
  rows: Array<{ date: string; storeId: string; netSales: number; forecastNetSales: number | null }>;
}
interface ForecastStores {
  rows: Array<{ date: string; storeId: string; forecastNetSales: number }>;
}
interface Targets {
  // The field is `target`, not `targetInr` — checked against the endpoint.
  rows: Array<{ storeId: string; month: string; target: number }>;
}
interface Meta {
  stores: Array<{ storeId: string; storeName: string }>;
}

const WEB = "web";
/** The forecast's calendar share, clamped as the board tile clamps it. */
const clamp = (v: number) => Math.min(Math.max(v, 0.02), 0.98);

function pctOf(a: number, b: number | null): number | null {
  return b ? (a / b - 1) * 100 : null;
}

function computeBrief(sources: ResolvedSource[]) {
  const trading = pick(sources, "trading/day") as TradingDay;
  const forward = pick(sources, "forecast/stores") as ForecastStores;
  const targets = pick(sources, "targets") as Targets;
  const meta = pick(sources, "meta") as Meta;

  const rows = trading.rows ?? [];
  const latest = trading.latest;
  const month = latest.slice(0, 7);
  const monthStart = `${month}-01`;

  const days = [...new Set(rows.map((r) => r.date))].sort();
  const i = days.indexOf(latest);
  const prevDay = days[i - 1] ?? latest;
  const last7 = new Set(days.slice(Math.max(i - 6, 0), i + 1));

  // The four most recent same-weekday dates before the latest one.
  const weekdayOf = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
  const wd = weekdayOf(latest);
  const sameWeekdays = new Set(days.filter((d) => d < latest && weekdayOf(d) === wd).slice(-4));

  const names = new Map((meta.stores ?? []).map((s) => [s.storeId, s.storeName]));
  const monthTarget = new Map(
    (targets.rows ?? []).filter((t) => t.month === month).map((t) => [t.storeId, t.target]),
  );

  // ── Per store: the day, the windows, and the month ────────────────────────
  interface Acc {
    yest: number; yestFcst: number; prev: number;
    last7: number; last7n: number;
    wkdy: number; wkdyN: number;
    mtd: number;
  }
  const acc = new Map<string, Acc>();
  const get = (id: string) => {
    if (!acc.has(id)) {
      acc.set(id, { yest: 0, yestFcst: 0, prev: 0, last7: 0, last7n: 0, wkdy: 0, wkdyN: 0, mtd: 0 });
    }
    return acc.get(id)!;
  };

  for (const r of rows) {
    const a = get(r.storeId);
    if (r.date === latest) { a.yest += r.netSales; a.yestFcst += r.forecastNetSales ?? 0; }
    if (r.date === prevDay) a.prev += r.netSales;
    if (last7.has(r.date)) { a.last7 += r.netSales; a.last7n += 1; }
    if (sameWeekdays.has(r.date)) { a.wkdy += r.netSales; a.wkdyN += 1; }
    if (r.date >= monthStart && r.date <= latest) a.mtd += r.netSales;
  }

  // The month's forecast shape, whole and elapsed, from ONE series.
  const fcMonth = new Map<string, { gone: number; whole: number }>();
  for (const r of forward.rows ?? []) {
    if (r.date.slice(0, 7) !== month) continue;
    const f = fcMonth.get(r.storeId) ?? { gone: 0, whole: 0 };
    f.whole += r.forecastNetSales;
    if (r.date <= latest) f.gone += r.forecastNetSales;
    fcMonth.set(r.storeId, f);
  }

  const shareOf = (id: string) => {
    const f = fcMonth.get(id);
    return f && f.whole > 0 ? clamp(f.gone / f.whole) : 0;
  };

  const storeIds = [...acc.keys()].filter((id) => id !== WEB && monthTarget.has(id));

  const storeRows: BriefStoreRow[] = storeIds.map((id) => {
    const a = acc.get(id)!;
    const target = monthTarget.get(id) ?? 0;
    const shouldBe = target * shareOf(id);
    return {
      storeId: id,
      name: names.get(id) ?? id,
      yest: a.yest,
      vsPrevDay: pctOf(a.yest, a.prev),
      mtd: a.mtd,
      pctOfTarget: target ? (a.mtd / target) * 100 : null,
      vsTargetPct: pctOf(a.mtd, shouldBe),
      vsTargetRupees: a.mtd - shouldBe,
    };
  }).sort((x, y) => (x.vsTargetPct ?? 0) - (y.vsTargetPct ?? 0));   // worst first

  // ── Retail aggregate, and the month-elapsed yardstick ─────────────────────
  const sum = (f: (a: Acc) => number, ids: string[]) => ids.reduce((s, id) => s + f(acc.get(id)!), 0);
  const retailTarget = storeIds.reduce((s, id) => s + (monthTarget.get(id) ?? 0), 0);
  const retailShouldBe = storeIds.reduce((s, id) => s + (monthTarget.get(id) ?? 0) * shareOf(id), 0);
  const retailMtd = sum((a) => a.mtd, storeIds);
  const n = storeIds.length || 1;

  // The yardstick is the retail aggregate's own share, not a mean of per-store
  // shares — averaging ratios would over-weight the smallest stores.
  const monthElapsedPct = retailTarget ? (retailShouldBe / retailTarget) * 100 : 0;

  const total: BriefStoreRow = {
    name: "Total retail",
    yest: sum((a) => a.yest, storeIds),
    vsPrevDay: pctOf(sum((a) => a.yest, storeIds), sum((a) => a.prev, storeIds)),
    mtd: retailMtd,
    pctOfTarget: retailTarget ? (retailMtd / retailTarget) * 100 : null,
    vsTargetPct: pctOf(retailMtd, retailShouldBe),
    vsTargetRupees: retailMtd - retailShouldBe,
  };
  const average: BriefStoreRow = {
    name: "Average store",
    yest: total.yest / n,
    vsPrevDay: total.vsPrevDay,
    mtd: total.mtd / n,
    pctOfTarget: total.pctOfTarget,
    vsTargetPct: total.vsTargetPct,
    vsTargetRupees: total.vsTargetRupees / n,
  };

  // ── Channels ──────────────────────────────────────────────────────────────
  const all = [...acc.keys()];
  const channelOf = (label: string, ids: string[]): BriefChannel => {
    const yest = sum((a) => a.yest, ids);
    const fcst = sum((a) => a.yestFcst, ids);
    const l7 = sum((a) => a.last7, ids);
    const l7n = Math.max(...ids.map((id) => acc.get(id)!.last7n), 1);
    const wk = sum((a) => a.wkdy, ids);
    const wkN = Math.max(...ids.map((id) => acc.get(id)!.wkdyN), 1);
    const mtd = sum((a) => a.mtd, ids);
    const target = ids.reduce((s, id) => s + (monthTarget.get(id) ?? 0), 0);
    return {
      label,
      sales: yest,
      vsForecast: pctOf(yest, fcst),
      last7Avg: l7n ? l7 / l7n : null,
      vsSameWeekdays: wkN ? pctOf(yest, wk / wkN) : null,
      mtd,
      target,
      targetAchievedPct: target ? (mtd / target) * 100 : null,
    };
  };

  const channels: BriefChannel[] = [
    channelOf("Overall", all.filter((id) => monthTarget.has(id))),
    channelOf("Retail", storeIds),
    channelOf("Web", all.filter((id) => id === WEB)),
  ];

  return { latest, prevDay, monthElapsedPct, channels, storeRows, average, total };
}

export function adaptMorningBriefOverall(sources: ResolvedSource[]): MorningBriefOverallModel {
  const b = computeBrief(sources);
  return {
    latest: b.latest,
    prevDay: b.prevDay,
    monthElapsedPct: b.monthElapsedPct,
    channels: b.channels,
    // Only what the hand-off strip needs — the full rows are card 2's model.
    rows: b.storeRows.map((r) => ({ name: r.name, vsTargetPct: r.vsTargetPct })),
  };
}

export function adaptMorningBriefScorecard(sources: ResolvedSource[]): MorningBriefScorecardModel {
  const b = computeBrief(sources);
  return {
    latest: b.latest,
    monthElapsedPct: b.monthElapsedPct,
    rows: b.storeRows,
    average: b.average,
    total: b.total,
  };
}
