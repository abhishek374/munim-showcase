/**
 * Server-side flagging for Sales Deep Dive (`network-pulse:needs-you`).
 *
 * Same stance as scan/inventory-aging.ts and scan/product-catalogue.ts: the
 * client provider (web features/actions/providers/network-pulse.ts)
 * computes the board's three items inside a React hook — worst store against
 * yesterday's expectation, worst store against month pace, the 28-day forward
 * view — and a background job cannot call that. This is the same three rules
 * over the same six snapshots the board reads (BOARD_CATALOG "network-pulse"),
 * producing the fields the ledger needs (id, severity, impact, title) so the
 * two can never disagree about which store is flagged.
 *
 * What IS shared rather than copied: the pace arithmetic (`buildPaceRows`) and
 * the window aggregation (`aggregateWindow`) come from @workspace/board-grammar
 * on both sides — one formula. The id derivation, the −3 / −8 cutoffs and the
 * title strings are copied, not shared (no common pure lib for the item
 * contract yet; Phase 1b's generic scanner, HANDOFF §10.2, subsumes both).
 * A change to either side must be mirrored — the `itemId` equality is the join
 * between a ledger row and the item the board renders, and the title is what
 * "Also flagged as …" names on the other surfaces.
 *
 * Entity (§18.3): both store items name a real store, keyed by the data
 * service's stable `storeId`, so a store flagged against expectation AND
 * against pace is ONE ledger row with two refs — one real-world thing, one
 * investigation (the store's own net-sales week, §17.1 call 2, the same
 * target the inventory items resolve to for that store). The forward-28
 * note names no entity but investigates the whole business's last 28 days
 * (`networkTarget`, 2-Oct-2026) — the trend its forecast extends.
 */
import { aggregateWindow, buildPaceRows, forwardForecast28, monthName, wholePct, type PaceForecastRow, type PaceTargetRow, type TradingRow } from "@workspace/board-grammar";
import { inr, pct } from "../format.js";
import { networkTarget, storeTarget } from "../investigation-target.js";
import type { ScannedActionItem } from "../types.js";

export const NETWORK_PULSE = { slug: "network-pulse", title: "Sales Deep Dive", tile: "network-pulse:needs-you" } as const;

/** The board's own cutoffs (client network-pulse.ts) — a −3 % miss is flagged, −8 % is act-today. */
export const FLAG_GAP_PCT = -3;
export const ACT_TODAY_GAP_PCT = -8;

export interface StoreDescriptor {
  storeId: string;
  storeName: string;
}

/** Everything the three rules read — the six endpoints of BOARD_CATALOG "network-pulse". */
export interface NetworkPulseInputs {
  latest: string | null | undefined;
  stores: StoreDescriptor[];
  storeRows: TradingRow[];
  netRows: TradingRow[];
  forwardNetRows: { forecastNetSales: number; date?: string }[];
  storeForecastRows: PaceForecastRow[];
  targets: PaceTargetRow[];
}

function addDaysISO(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number);
  const x = new Date(y!, m! - 1, day! + n);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

function storeItem(storeId: string, name: string, rest: Pick<ScannedActionItem, "itemId" | "severity" | "impactRupees" | "title" | "figures">): ScannedActionItem {
  return {
    boardSlug: NETWORK_PULSE.slug,
    boardTitle: NETWORK_PULSE.title,
    sourceTileKey: NETWORK_PULSE.tile,
    ...rest,
    entity: { kind: "store", id: storeId, label: name },
    // The executor's dimension resolver maps the store NAME the board shows to
    // its id (investigation-target.ts) — the same target the inventory scan
    // builds for a stock-out at this store, so the two share one engine run.
    target: storeTarget(name),
  };
}

/** Pure: the three rules, in the board's order, with the client's exact ids, bands, impacts and titles. */
export function translate(input: NetworkPulseInputs): ScannedActionItem[] {
  const { latest } = input;
  const items: ScannedActionItem[] = [];
  if (!latest) return items;
  const storeNames = new Map(input.stores.map((s) => [s.storeId, s.storeName]));

  // 1. The store furthest below what was expected of it yesterday.
  const ydayStores = input.storeRows
    .filter((r) => r.date === latest && r.forecastNetSales)
    .map((r) => ({
      storeId: r.storeId,
      name: storeNames.get(r.storeId) ?? r.storeId,
      gap: (r.netSales / (r.forecastNetSales as number) - 1) * 100,
      sales: r.netSales,
      expected: r.forecastNetSales as number,
    }))
    .sort((a, b) => a.gap - b.gap);
  const worst = ydayStores[0];
  if (worst && worst.gap < FLAG_GAP_PCT) {
    items.push(
      storeItem(worst.storeId, worst.name, {
        itemId: `store-vs-expected:${worst.storeId}`,
        severity: worst.gap <= ACT_TODAY_GAP_PCT ? "act_today" : "needs_look",
        impactRupees: Math.max(worst.expected - worst.sales, 0),
        title: `${worst.name} sold ${wholePct(worst.gap)} less than forecast yesterday`,
        figures: [
          { label: "Sales yesterday", value: inr(worst.sales) },
          { label: "Forecast for yesterday", value: inr(worst.expected) },
          { label: "Against forecast", value: pct(worst.gap) },
        ],
      }),
    );
  }

  // 2. The store furthest behind the pace its month target needs.
  const paceRows = buildPaceRows({
    storeRows: input.storeRows,
    storeNames,
    targets: input.targets,
    forecastStoreRows: input.storeForecastRows,
    latest,
  });
  const worstPace = paceRows[0];
  if (worstPace && (worstPace.vsPace ?? 0) < FLAG_GAP_PCT) {
    items.push(
      storeItem(worstPace.storeId, worstPace.name, {
        itemId: `store-vs-pace:${worstPace.storeId}`,
        severity: (worstPace.vsPace ?? 0) <= ACT_TODAY_GAP_PCT ? "act_today" : "needs_look",
        impactRupees: Math.max(worstPace.shouldBe - worstPace.mtd, 0),
        title: `${worstPace.name} is behind its ${monthName(latest)} target`,
        figures: [
          { label: "Sales so far this month", value: inr(worstPace.mtd) },
          { label: `${monthName(latest)} target`, value: inr(worstPace.target) },
          { label: "Where it should be by now", value: inr(worstPace.shouldBe) },
        ],
      }),
    );
  }

  // 3. What the next 28 days look like — a forecast note, never an entity.
  const fwd28 = forwardForecast28(input.forwardNetRows, latest);
  const prev28 = aggregateWindow(input.netRows, { key: "p28", label: "", note: "", from: addDaysISO(latest, -27), to: latest, days: 1 });
  if (fwd28 && prev28) {
    items.push({
      boardSlug: NETWORK_PULSE.slug,
      boardTitle: NETWORK_PULSE.title,
      sourceTileKey: NETWORK_PULSE.tile,
      itemId: "forward-28",
      severity: "worth_knowing",
      impactRupees: Math.abs(fwd28 - prev28.totalSales),
      title: `Sales over the next 28 days should be about ${inr(fwd28)}`,
      figures: [
        { label: "Forecast, next 28 days", value: inr(fwd28) },
        { label: "Actual sales, last 28 days", value: inr(prev28.totalSales) },
        { label: "Change", value: pct((fwd28 / prev28.totalSales - 1) * 100) },
      ],
      entity: null,
      target: networkTarget(),
    });
  }

  return items;
}

interface TradingPayload {
  latest?: string;
  rows?: TradingRow[];
}

export async function scanNetworkPulse(): Promise<ScannedActionItem[]> {
  // Loaded here, not at module top — see scan/inventory-aging.ts.
  const { boardEndpointJson } = await import("./snapshot.js");
  const [meta, stores, network, forwardNet, storeForecast, targets] = await Promise.all([
    boardEndpointJson<{ latest?: string; stores?: StoreDescriptor[] }>("meta", ""),
    boardEndpointJson<TradingPayload>("trading/day", "grain=store"),
    boardEndpointJson<TradingPayload>("trading/day", "grain=network"),
    boardEndpointJson<{ rows?: { forecastNetSales: number; date?: string }[] }>("forecast/network", "horizon=forward"),
    boardEndpointJson<{ rows?: PaceForecastRow[] }>("forecast/stores", "horizon=all"),
    boardEndpointJson<{ rows?: PaceTargetRow[] }>("targets", ""),
  ]);
  return translate({
    latest: network.latest ?? meta.latest,
    stores: meta.stores ?? [],
    storeRows: stores.rows ?? [],
    netRows: network.rows ?? [],
    forwardNetRows: forwardNet.rows ?? [],
    storeForecastRows: storeForecast.rows ?? [],
    targets: targets.rows ?? [],
  });
}
