/**
 * adapt(raw) -> LiveNetworkModel, from `hourly/today` + `targets`.
 *
 * The endpoint already carries the intraday shape this card was invented to
 * show: per hour it gives the actual, the expected, and an 80% band (`lo`/`hi`)
 * struck from that channel's own history. So the caret is no longer a threshold
 * this file invents — an hour is flagged when the data service says it fell
 * outside its own range, which is the same judgement the board makes.
 *
 * Nothing here is presentation. Bars carry values and a state; the fraction of
 * the tallest bar is computed by whichever rendition draws them.
 */

import type { LiveNetworkModel, Channel, ChannelBar } from "../cards/live-network-now.js";
import { isFlagSetIn } from "@workspace/board-grammar";
import { pick, type ResolvedSource } from "../card-models.js";
import { getCapabilities } from "../../../lib/capabilities.js";
import { brandChannelModel } from "../../../lib/brand-profile.js";

/** The shape `hourly/today` returns. Only the fields this card reads. */
interface HourlyToday {
  date: string;
  nowHour: number;
  channels: Record<string, {
    plan: number;
    soldSoFar: number;
    expectedByNow: number;
    hours: Array<{ hour: number; actual: number; expected: number; lo: number; hi: number }>;
  }>;
  /** The stores with a plan today — what the channel model is derived from. */
  stores?: Array<{ storeId: string; storeName: string; storeType: string }>;
}

interface TargetsResponse {
  // The field is `target`, not `targetInr` — checked against the endpoint.
  rows: Array<{ storeId: string; month: string; target: number }>;
}

/** The endpoint's channel keys, and what the card calls them. */
const CHANNELS: Array<[string, string]> = [
  ["all", "Overall"],
  ["stores", "Retail"],
  ["web", "Web"],
];

export function adaptLiveNetworkNow(sources: ResolvedSource[]): LiveNetworkModel {
  const hourly = pick(sources, "hourly/today") as HourlyToday;
  const targets = pick(sources, "targets") as TargetsResponse;

  const month = hourly.date.slice(0, 7);
  const monthRows = (targets.rows ?? []).filter((r) => r.month === month);
  const stores = hourly.stores ?? [];
  const onlineIds = new Set(stores.filter((s) => s.storeType === "online").map((s) => s.storeId));
  if (onlineIds.size === 0) onlineIds.add("web");
  const sumWhere = (keep: (storeId: string) => boolean) =>
    monthRows.filter((r) => keep(r.storeId)).reduce((a, r) => a + r.target, 0);
  /** A channel's month target, by its key (channel model keys). */
  const monthTargetOf = (key: string): number =>
    key === "all"
      ? sumWhere(() => true)
      : key === "stores"
        ? sumWhere((id) => !onlineIds.has(id))
        : key === "web"
          ? sumWhere((id) => onlineIds.has(id))
          : sumWhere((id) => `online:${id}` === key);

  // The month's target spread across the day by the day's share of the month's
  // plan. `plan` is the forecast for today, so the ratio of today's plan to the
  // channel's whole-month target is what turns a monthly number into a daily
  // one — the same calendar weighting the board's pace tile uses, rather than
  // a flat 1/31.
  const dayTargetFor = (planToday: number, monthPlanShare: number, monthTarget: number) =>
    monthPlanShare > 0 ? monthTarget * monthPlanShare : planToday;

  // The channel model (@workspace/board-grammar, docs/features/boards.md
  // "Channels"): legacy keeps Overall / Retail / Web; a brand draws Overall
  // plus each channel named from the data, or Overall alone (with a note
  // naming it) when it has one channel — Web IS Overall there, and drawing
  // both is the same column twice (2-Oct-2026, PilotStore). No hand-off to the
  // every-store card without physical stores.
  const hasStores = isFlagSetIn(getCapabilities(), "has_physical_stores");
  const model = brandChannelModel(stores);
  const wanted: Array<[string, string]> = !model
    ? CHANNELS
    : [["all", "Overall"], ...(model.breakdown ? model.channels.map((c): [string, string] => [c.key, c.label]) : [])];

  const channels: Channel[] = [];
  for (const [key, label] of wanted) {
    const c = hourly.channels[key];
    if (!c) continue;

    // STRICTLY before nowHour. "By 16:00" means the hours that have finished;
    // the 16:00 slot is still trading and reads zero, which drew a full-width
    // red bar announcing a collapse that had not happened. The endpoint's own
    // soldSoFar agrees — it sums the completed hours only.
    const hoursShown = c.hours.filter((h) => h.hour < hourly.nowHour);
    const bars: ChannelBar[] = hoursShown.map((h) => ({
      hour: h.hour,
      value: h.actual,
      // The data service's own 80% band decides this, not a rule invented here.
      state: h.actual < h.lo ? "bad" : h.actual > h.hi ? "warn" : "ok",
    }));

    // Share of the day that has landed, from the shape rather than the clock.
    const expectedWhole = c.hours.reduce((a, h) => a + h.expected, 0);
    const share = expectedWhole > 0 ? c.expectedByNow / expectedWhole : 0;
    const eodProj = share > 0 ? c.soldSoFar / share : c.soldSoFar;

    const monthTarget = monthTargetOf(key);
    const dayTarget = dayTargetFor(c.plan, monthTarget > 0 ? c.plan / monthTarget : 0, monthTarget);

    channels.push({
      label,
      sold: c.soldSoFar,
      // vs the FORECAST, which is what expectedByNow is. The gap below is
      // against the TARGET. Two different questions, two different baselines.
      vsFcst: c.expectedByNow > 0 ? (c.soldSoFar / c.expectedByNow - 1) * 100 : null,
      eodProj,
      dayTarget,
      gapToTarget: eodProj - dayTarget,
      bars,
    });
  }

  const first = channels[0];
  return {
    latest: hourly.date,
    cutoffHour: hourly.nowHour,
    fromHour: first?.bars[0]?.hour ?? hourly.nowHour,
    channels,
    storesCard: hasStores,
    overallNote: model?.overallNote ?? null,
  };
}
