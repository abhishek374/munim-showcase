/**
 * adapt(raw) -> EveryStoreStatusModel, from `trading/hour` + `trading/day` +
 * `hourly/today` + `forecast/stores` + `targets` + `meta`.
 *
 * Judgement call, recorded because it is an approximation:
 *
 * `trading/hour` gives per-store ACTUALS by hour but carries no forecast, and
 * only for one date — so a store's own intraday curve is not available without
 * 28 dated requests. Instead each store's expectation uses ITS OWN daily
 * forecast scaled by the NETWORK's elapsed share of the day, which `hourly/today`
 * already computes. Stores keep near-identical trading hours, so the shape is
 * shared even where the level is not; what differs between stores — the size of
 * the day — comes from each store's own forecast.
 *
 * The consequence worth knowing: a single store whose day is unusually
 * front- or back-loaded will read slightly off. The alternative was to rebuild
 * per-store curves from scratch, which is the same numbers derived a second
 * way, and drift is what this seam exists to stop.
 */

import type { EveryStoreStatusModel, StatusRow } from "../cards/every-store-status.js";
import { pick, type ResolvedSource } from "../card-models.js";

interface TradingHour {
  date: string;
  rows: Array<{ hour: number; storeId: string; netSales: number }>;
}
interface TradingDay {
  latest: string;
  rows: Array<{ date: string; storeId: string; forecastNetSales: number | null }>;
}
interface HourlyToday {
  date: string;
  nowHour: number;
  channels: Record<string, { hours: Array<{ hour: number; expected: number }>; expectedByNow: number }>;
}
interface ForecastStores {
  rows: Array<{ date: string; storeId: string; forecastNetSales: number }>;
}
interface Targets { rows: Array<{ storeId: string; month: string; target: number }> }
interface Meta { stores: Array<{ storeId: string; storeName: string }> }

const WEB = "web";
const clamp = (v: number) => Math.min(Math.max(v, 0.02), 0.98);

export function adaptLiveEveryStore(sources: ResolvedSource[]): EveryStoreStatusModel {
  const hour = pick(sources, "trading/hour") as TradingHour;
  const day = pick(sources, "trading/day") as TradingDay;
  const net = pick(sources, "hourly/today") as HourlyToday;
  const fc = pick(sources, "forecast/stores") as ForecastStores;
  const targets = pick(sources, "targets") as Targets;
  const meta = pick(sources, "meta") as Meta;

  const latest = hour.date;
  const month = latest.slice(0, 7);
  const nowHour = net.nowHour;

  // The network's share of its day that has landed — the shape every store
  // borrows. Strictly before nowHour: the current hour is still trading.
  const all = net.channels.all;
  const wholeExpected = (all?.hours ?? []).reduce((s, h) => s + h.expected, 0);
  const share = wholeExpected > 0 ? clamp((all?.expectedByNow ?? 0) / wholeExpected) : 0;

  const names = new Map((meta.stores ?? []).map((s) => [s.storeId, s.storeName]));
  const monthTarget = new Map(
    (targets.rows ?? []).filter((t) => t.month === month).map((t) => [t.storeId, t.target]),
  );

  // Today's forecast per store, and the month's, so a monthly target becomes a
  // daily one on the forecast's calendar rather than a flat 1/31.
  const todayFc = new Map<string, number>();
  for (const r of day.rows ?? []) {
    if (r.date === latest) todayFc.set(r.storeId, r.forecastNetSales ?? 0);
  }
  const monthFc = new Map<string, number>();
  for (const r of fc.rows ?? []) {
    if (r.date.slice(0, 7) === month) {
      monthFc.set(r.storeId, (monthFc.get(r.storeId) ?? 0) + r.forecastNetSales);
    }
  }

  const sold = new Map<string, number>();
  for (const r of hour.rows ?? []) {
    if (r.hour >= nowHour) continue;
    sold.set(r.storeId, (sold.get(r.storeId) ?? 0) + r.netSales);
  }

  const build = (id: string): StatusRow | null => {
    const target = monthTarget.get(id);
    if (target == null) return null;
    const s = sold.get(id) ?? 0;
    const fcToday = todayFc.get(id) ?? 0;
    const fcMonth = monthFc.get(id) ?? 0;
    const dayTarget = fcMonth > 0 ? target * (fcToday / fcMonth) : fcToday;
    const expectedByNow = fcToday * share;
    const eodProj = share > 0 ? s / share : s;
    return {
      storeId: id,
      name: names.get(id) ?? id,
      sold: s,
      vsFcst: expectedByNow > 0 ? (s / expectedByNow - 1) * 100 : null,
      eodProj,
      gapToTarget: eodProj - dayTarget,
      dayTarget,
    };
  };

  const rows = [...sold.keys()]
    .filter((id) => id !== WEB)
    .map(build)
    .filter((r): r is StatusRow => r !== null)
    .sort((a, b) => (a.vsFcst ?? 0) - (b.vsFcst ?? 0));   // worst first

  const n = rows.length || 1;
  const sum = (f: (r: StatusRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const soldT = sum((r) => r.sold);
  const projT = sum((r) => r.eodProj);
  const tgtT = sum((r) => r.dayTarget);
  const expT = rows.reduce((a, r) => a + (todayFc.get(r.storeId ?? "") ?? 0) * share, 0);

  const total: StatusRow = {
    name: "Total retail",
    sold: soldT,
    vsFcst: expT > 0 ? (soldT / expT - 1) * 100 : null,
    eodProj: projT,
    gapToTarget: projT - tgtT,
    dayTarget: tgtT,
  };
  const average: StatusRow = {
    name: "Average store",
    sold: soldT / n,
    vsFcst: total.vsFcst,
    eodProj: projT / n,
    gapToTarget: (projT - tgtT) / n,
    dayTarget: tgtT / n,
  };

  return { latest, cutoffHour: nowHour, rows, average, total };
}
