/**
 * Deterministic delivery suggestions (no ML).
 *
 * Channel ranking (per PRD §3):
 *   1. Tag overlap — pulse metric tags ∩ channel function tag (strongest)
 *   2. Cadence affinity — channel already receives ≥1 pulse of same cadence
 *   3. Co-occurrence — channels previously subscribed together to any pulse
 * Suggest the top 2 pre-checked; show all remaining channels unchecked.
 *
 * Time suggestion, in priority order:
 *   1. Store opening time − 30 min (morning/daily pulses, when store hours known)
 *   2. Modal send time of the channel's existing active subscriptions
 *   3. Cadence default (daily 7:30, weekly Mon 8:00, bi-weekly 8:00)
 */
import type { Channel, PulseSubscription } from "@workspace/db";

// Store opening time (network default). Real store hours would come from a
// store-hours table; the network opens at 10:00, so morning pulses suggest 9:30.
const STORE_OPEN_HOUR = 10;

export interface ChannelSuggestion {
  channelId: string;
  suggested: boolean; // pre-checked (top 2)
  reason: string | null; // stated reason for the suggestion, or null when unsuggested
  score: number;
}

/**
 * Infer function-tag-like keywords from a pulse's metric tables / report type.
 * The pulse "tags" are derived from its metric table names and report id so we
 * can overlap them against a channel's single function tag.
 */
export function pulseTags(reportType: string, metricTables: string[]): Set<string> {
  const tags = new Set<string>();
  const rt = reportType.toLowerCase();

  // Report-type heuristics
  if (rt.includes("stock") || rt.includes("inventory")) tags.add("inventory");
  if (rt.includes("trading") || rt.includes("sales") || rt.includes("morning")) tags.add("sales");
  if (rt.includes("cash") || rt.includes("weekly") || rt.includes("finance")) tags.add("finance");
  if (rt.includes("morning") || rt.includes("weekly")) tags.add("ops");
  // Morning brief / weekly review are leadership-relevant
  if (rt.includes("morning") || rt.includes("weekly")) tags.add("leadership");

  // Metric-table heuristics
  for (const table of metricTables) {
    const t = table.toLowerCase();
    if (t.includes("inventory") || t.includes("stock")) tags.add("inventory");
    if (t.includes("order") || t.includes("billing") || t.includes("sales")) tags.add("sales");
    if (t.includes("campaign")) tags.add("sales");
  }

  return tags;
}

/**
 * Rank registered, active channels for a pulse. Returns every channel with a
 * `suggested` flag (top 2 by score, score > 0) and a stated reason.
 */
export function rankChannels(params: {
  reportType: string;
  cadence: string;
  metricTables: string[];
  channels: Channel[];
  subscriptions: PulseSubscription[]; // all subscriptions (for affinity + co-occurrence)
}): ChannelSuggestion[] {
  const { reportType, cadence, metricTables, channels, subscriptions } = params;
  const tags = pulseTags(reportType, metricTables);

  // Cadence affinity: which channels already receive a pulse of this cadence?
  // We approximate cadence from the subscription's reportType mapping since the
  // subscription stores reportType, and same reportType ⇒ same cadence.
  const cadenceChannels = new Set<string>();
  for (const s of subscriptions) {
    if (!s.channelId || !s.enabled) continue;
    // Same reportType family shares cadence
    if (s.reportType === reportType) cadenceChannels.add(s.channelId);
  }

  // Co-occurrence: channels that share a pulse with a channel already tied to
  // this pulse's reportType. Build channel→pulses map.
  const channelPulses = new Map<string, Set<string>>();
  for (const s of subscriptions) {
    if (!s.channelId) continue;
    if (!channelPulses.has(s.channelId)) channelPulses.set(s.channelId, new Set());
    channelPulses.get(s.channelId)!.add(s.reportType);
  }
  // Channels already subscribed to this exact pulse
  const alreadyOnThisPulse = new Set(
    subscriptions.filter((s) => s.reportType === reportType && s.channelId).map((s) => s.channelId!),
  );
  // Pulses those channels co-receive
  const coPulses = new Set<string>();
  for (const cid of alreadyOnThisPulse) {
    for (const p of channelPulses.get(cid) ?? []) coPulses.add(p);
  }

  const scored: ChannelSuggestion[] = channels
    .filter((c) => c.active)
    .map((c) => {
      let score = 0;
      let reason: string | null = null;

      // 1. Tag overlap (strongest — weight 3)
      if (tags.has(c.functionTag)) {
        score += 3;
        reason = "matches metric tags";
      }
      // 2. Cadence affinity (weight 2)
      if (cadenceChannels.has(c.id)) {
        score += 2;
        if (!reason) reason = "gets similar reports";
      }
      // 3. Co-occurrence (weight 1)
      const cPulses = channelPulses.get(c.id) ?? new Set();
      const cooccurs = [...cPulses].some((p) => coPulses.has(p) && p !== reportType);
      if (cooccurs) {
        score += 1;
        if (!reason) reason = "often paired with these reports";
      }

      return { channelId: c.id, suggested: false, reason: score > 0 ? reason : null, score };
    });

  // Sort by score desc, then registeredAt (stable via display order preserved)
  scored.sort((a, b) => b.score - a.score);

  // Pre-check top 2 with score > 0
  let checked = 0;
  for (const s of scored) {
    if (checked >= 2) break;
    if (s.score > 0) {
      s.suggested = true;
      checked++;
    }
  }

  return scored;
}

/** Cadence-default send time as "HH:MM". */
export function cadenceDefaultTime(cadence: string): { time: string; days: string } {
  switch (cadence) {
    case "weekly":
      return { time: "08:00", days: "1" }; // Monday
    case "bi-weekly":
      return { time: "08:00", days: "1" };
    case "daily":
    default:
      return { time: "07:30", days: "*" };
  }
}

export interface TimeSuggestion {
  time: string; // "HH:MM"
  reason: string | null;
}

/**
 * Suggest a send time for a pulse × channel. Returns the primary suggestion
 * plus alternates. Deterministic.
 */
export function suggestTimes(params: {
  cadence: string;
  channelId?: string;
  subscriptions: PulseSubscription[];
  storeHoursKnown?: boolean;
}): { primary: TimeSuggestion; alternates: string[] } {
  const { cadence, channelId, subscriptions, storeHoursKnown = true } = params;
  const isMorning = cadence === "daily";

  // 1. Store opening − 30 min (morning/daily pulses)
  if (isMorning && storeHoursKnown) {
    const openMinusHalf = STORE_OPEN_HOUR * 60 - 30; // minutes
    const hh = String(Math.floor(openMinusHalf / 60)).padStart(2, "0");
    const mm = String(openMinusHalf % 60).padStart(2, "0");
    return {
      primary: { time: `${hh}:${mm}`, reason: "before store open" },
      alternates: ["08:00", "09:00"],
    };
  }

  // 2. Modal send time of the channel's existing active subscriptions
  if (channelId) {
    const times = subscriptions
      .filter((s) => s.channelId === channelId && s.enabled && s.sendTime)
      .map((s) => s.sendTime!) as string[];
    if (times.length > 0) {
      const freq = new Map<string, number>();
      for (const t of times) freq.set(t, (freq.get(t) ?? 0) + 1);
      const modal = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      return {
        primary: { time: modal, reason: "matches your other reports" },
        alternates: ["08:00", "09:00"],
      };
    }
  }

  // 3. Cadence default (no fabricated reason)
  const def = cadenceDefaultTime(cadence);
  return { primary: { time: def.time, reason: null }, alternates: ["08:00", "09:00"] };
}

/** Convert "HH:MM" + days ("*" or "1,5") into a 5-field cron expression. */
export function timeToCron(time: string, days: string): string {
  const [hh, mm] = time.split(":").map((n) => parseInt(n, 10));
  const dow = days === "*" || !days ? "*" : days;
  return `${mm} ${hh} * * ${dow}`;
}

/** Parse a cron expression back into { time, days }. */
export function cronToTime(cron: string): { time: string; days: string } {
  const parts = cron.trim().split(/\s+/);
  const min = parts[0] ?? "0";
  const hour = parts[1] ?? "0";
  const dow = parts[4] ?? "*";
  const time = `${String(parseInt(hour, 10)).padStart(2, "0")}:${String(parseInt(min, 10)).padStart(2, "0")}`;
  return { time, days: dow };
}
