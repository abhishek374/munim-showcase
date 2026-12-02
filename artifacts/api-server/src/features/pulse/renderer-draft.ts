/**
 * DigestCardDraft from a registry card's model — the missing third leg of
 * resolveCardDraft (wa-adapt.ts).
 *
 * Answer cards and R1–R7 report cards already had draft builders; registry
 * cards (reportType: null, renderer key on card_spec) had none, so wa-adapt
 * refused every card of a registry pulse. This flattens the SAME model the
 * digest and the PNG render — built by buildCardModel, never recomputed —
 * into the headline + driver-rows shape adaptForWhatsApp consumes. Numbers
 * are copied off the model, never derived, keeping the one-model rule.
 */
import type { DigestCardDraft, DriverRow } from "../digest/digest-service.js";
import { formatCurrency } from "./report-builder.js";
import { fmtValue, type WcMetric } from "./cards/inventory-health.js";

const pct1 = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const share = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(1)}%`);

function dirOf(n: number | null | undefined): -1 | 0 | 1 {
  if (n == null || n === 0) return 0;
  return n > 0 ? 1 : -1;
}

function draft(
  title: string,
  value: string,
  deltaPrior: string | null,
  deltaPriorDirection: -1 | 0 | 1,
  drivers: DriverRow[],
  comparisonNote: string | null = null,
): DigestCardDraft {
  return {
    severity: "on_track",
    title,
    value,
    deltaPrior,
    deltaTarget: null,
    deltaPriorDirection,
    deltaTargetDirection: 0,
    comparisonNote,
    driverSummary: null,
    why: null,
    drivers,
    sparkSeries: [],
  };
}

// Shapes mirror the adapters' outputs (features/pulse/adapters/*). Read
// defensively: a missing field degrades a row to "—", never throws.
//
// Drivers carry EVERY row of the model, deliberately untruncated (30-Aug —
// the old top-4 slice here meant the WhatsApp fit's complete-rows guarantee
// faithfully listed "all 4" of an 11-store card). Choosing what to CALL OUT
// is wa-adapt's job; choosing what survives is nobody's.
type Rec = Record<string, unknown>;
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? (v as Rec[]) : []);
const numOr = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "—");

function contribDrivers(rows: Rec[]): DriverRow[] {
  return rows.map((r) => ({
    label: str(r.name),
    value: numOr(r.yest) == null ? "—" : formatCurrency(numOr(r.yest)!),
    delta: numOr(r.delta7Pct) == null ? "vs 7-day —" : `${pct1(numOr(r.delta7Pct)!)} vs 7-day`,
  }));
}

function contribDraft(title: string, rows: Rec[], note: string): DigestCardDraft | null {
  const top = rows[0];
  if (!top) return null;
  const yest = numOr(top.yest);
  return draft(
    title,
    yest == null ? "—" : formatCurrency(yest),
    numOr(top.delta7Pct) == null ? null : `${pct1(numOr(top.delta7Pct)!)} vs 7-day`,
    dirOf(numOr(top.delta7Pct)),
    contribDrivers(rows),
    note,
  );
}

/**
 * Flatten one renderer's model into a draft. Null when this renderer has no
 * flattening yet — the caller then reports the card as not adaptable, which
 * is honest, not a fallback to someone else's numbers.
 */
export function draftFromRendererModel(renderer: string, model: unknown, title: string): DigestCardDraft | null {
  const m = (model ?? {}) as Rec;

  switch (renderer) {
    case "product:health": {
      const channels = arr(m.health);
      const overall = channels[0];
      if (!overall) return null;
      const sales = numOr(overall.sales);
      return draft(
        title,
        sales == null ? "—" : formatCurrency(sales),
        numOr(overall.vsForecast) == null ? null : `${pct1(numOr(overall.vsForecast)!)} vs forecast`,
        dirOf(numOr(overall.vsForecast)),
        channels.map((c) => ({
          label: str(c.label),
          value: numOr(c.sales) == null ? "—" : formatCurrency(numOr(c.sales)!),
          delta: `${share(numOr(c.pctCatalogueSold))} of catalogue sold`,
        })),
        `Yesterday is ${str(m.latest)}.`,
      );
    }
    case "product:maturity": {
      const rows = arr(m.maturity);
      const whole = rows.find((r) => r.isWhole === true) ?? rows[rows.length - 1];
      if (!whole) return null;
      return draft(
        title,
        `${share(numOr(whole.till))} sold to date`,
        null,
        0,
        rows.map((r) => ({
          label: str(r.bucket),
          value: `${share(numOr(r.till))} to date`,
          delta: `${share(numOr(r.webPct))} web`,
        })),
        "Sell-through by days since launch.",
      );
    }
    case "product:contributors":
      return contribDraft(title, arr(m.topContrib), "Yesterday's biggest sellers.");
    case "product:gainers":
      return contribDraft(title, arr(m.gainers), "Biggest movers up vs their own 7-day share.");
    case "product:decliners":
      return contribDraft(title, arr(m.decliners), "Biggest movers down vs their own 7-day share.");
    case "product:category":
      return contribDraft(title, arr(m.categories), "Category performance over the window.");

    case "live:network-now":
    case "live:every-store": {
      const rows = renderer === "live:network-now" ? arr(m.channels) : arr(m.rows);
      const first = rows[0];
      if (!first) return null;
      const sold = numOr(first.sold);
      return draft(
        title,
        sold == null ? "—" : formatCurrency(sold),
        numOr(first.vsFcst) == null ? null : `${pct1(numOr(first.vsFcst)!)} vs forecast`,
        dirOf(numOr(first.vsFcst)),
        rows.map((r) => ({
          label: str(r.label ?? r.name),
          value: numOr(r.sold) == null ? "—" : formatCurrency(numOr(r.sold)!),
          delta: numOr(r.eodProj) == null ? "projection —" : `${formatCurrency(numOr(r.eodProj)!)} projected close`,
        })),
        `Through ${String(numOr(m.cutoffHour) ?? "—")}:00 on ${str(m.latest)}.`,
      );
    }

    case "brief:overall": {
      const channels = arr(m.channels);
      const overall = channels[0];
      if (!overall) return null;
      const sales = numOr(overall.sales);
      return draft(
        title,
        sales == null ? "—" : formatCurrency(sales),
        numOr(overall.vsForecast) == null ? null : `${pct1(numOr(overall.vsForecast)!)} vs forecast`,
        dirOf(numOr(overall.vsForecast)),
        channels.map((c) => ({
          label: str(c.label),
          value: numOr(c.sales) == null ? "—" : formatCurrency(numOr(c.sales)!),
          delta: numOr(c.mtd) == null ? "MTD —" : `${formatCurrency(numOr(c.mtd)!)} MTD`,
        })),
        `Yesterday is ${str(m.latest)}.`,
      );
    }
    case "brief:scorecard": {
      const rows = arr(m.rows);
      const total = (m.total as Rec | undefined) ?? rows[0];
      if (!total) return null;
      const yest = numOr(total.yest);
      return draft(
        title,
        yest == null ? "—" : formatCurrency(yest),
        numOr(total.vsPrevDay) == null ? null : `${pct1(numOr(total.vsPrevDay)!)} vs prev day`,
        dirOf(numOr(total.vsPrevDay)),
        rows.map((r) => ({
          label: str(r.name),
          value: numOr(r.yest) == null ? "—" : formatCurrency(numOr(r.yest)!),
          delta: numOr(r.vsTargetPct) == null ? "vs target —" : `${pct1(numOr(r.vsTargetPct)!)} vs target pace`,
        })),
        `Worst against target first, on ${str(m.latest)}.`,
      );
    }

    case "inventory:health": {
      const hero = m.hero as Rec | undefined;
      const metrics = arr(m.metrics);
      if (!hero && metrics.length === 0) return null;
      const rate = numOr(hero?.rate);
      return draft(
        title,
        rate == null ? "—" : `${rate.toFixed(1)}% in-stock`,
        numOr(hero?.deltaPp) == null ? null : `${pct1(numOr(hero?.deltaPp)!)}pp`,
        dirOf(numOr(hero?.deltaPp)),
        metrics.map((k) => ({
          label: str(k.metric),
          value: fmtValue(numOr(k.yest), k.fmt as WcMetric["fmt"]),
          delta: str(k.targetLabel),
        })),
        `Against ${str(m.prevDay)}.`,
      );
    }
    case "inventory:misses": {
      const misses = arr(m.misses);
      const top = misses[0];
      if (!top) return null;
      const exposure = numOr(top.exposure);
      return draft(
        title,
        exposure == null ? "—" : `${formatCurrency(exposure)} exposed`,
        null,
        -1,
        misses.map((r) => ({
          label: `${str(r.sku)} · ${str(r.store)}`,
          value: numOr(r.exposure) == null ? "—" : formatCurrency(numOr(r.exposure)!),
          delta: str(r.status),
        })),
        `Ranked by what the miss is costing, on ${str(m.latest)}.`,
      );
    }

    case "tile:sales-snapshot": {
      // SnapshotModel: sections -> windows -> {label, network: WindowAgg}.
      const windows = arr(m.sections).flatMap((s) => arr(s.windows));
      const first = windows[0];
      const net = first?.network as Rec | undefined;
      if (!net) return null;
      const sales = numOr(net.sales);
      return draft(
        title,
        sales == null ? "—" : formatCurrency(sales),
        numOr(net.vsExpectedPct) == null ? null : `${pct1(numOr(net.vsExpectedPct)!)} vs expected`,
        dirOf(numOr(net.vsExpectedPct)),
        windows.map((w) => {
          const n = w.network as Rec | undefined;
          return {
            label: str(w.label),
            value: numOr(n?.sales) == null ? "—" : formatCurrency(numOr(n?.sales)!),
            delta: numOr(n?.vsExpectedPct) == null ? "vs expected —" : `${pct1(numOr(n?.vsExpectedPct)!)} vs expected`,
          };
        }),
        `Data through ${str(m.latest)}.`,
      );
    }

    default:
      return null;
  }
}
