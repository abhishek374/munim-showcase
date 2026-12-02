/**
 * Catch-up on read (24-Nov-2026, founder: "save cost").
 *
 * Prod suspends when idle (fly.intelligence-prod.toml, auto_stop "suspend"),
 * and the digest crons live in that process, so a sleeping machine skips them.
 * PilotStore's digest then read "waiting for first refresh" every day.
 * Instead of keeping prod awake, reading today's digest starts the refresh a
 * card missed: a pulse with no card today, or an hourly pulse whose newest
 * card is over an hour old. The page already polls every 4 s while a pulse
 * waits (useDigestBoard), so the card appears a few seconds later.
 *
 * Fire-and-forget: the GET never waits on a build. A pulse is kicked at most
 * once per COOLDOWN_MS per process, because the page polls while it waits.
 * Off where DELIVERY_SCHEDULER=off (dev shares prod's database).
 */
import { logger } from "../../lib/logger.js";
import { deliverySchedulerEnabled } from "../../lib/delivery-gate.js";
import type { DigestBoard } from "./digest-store.js";

export const COOLDOWN_MS = 10 * 60 * 1000;
export const HOURLY_STALE_MS = 60 * 60 * 1000;
export const RETRY_MS = 30 * 1000;

/** The pulses on this board that missed a refresh. Pure, for tests. */
export function pulsesNeedingCatchUp(board: DigestBoard, today: string, now: number): string[] {
  if (board.businessDate !== today) return [];
  const out: string[] = [];
  for (const g of board.groups) {
    if (g.awaitingFirstRefresh && g.cards.length === 0) {
      out.push(g.pulseId);
      continue;
    }
    if (g.cadence === "hourly" && g.cards.length > 0) {
      const newest = Math.max(...g.cards.map((c) => Date.parse(c.runAt) || 0));
      if (now - newest > HOURLY_STALE_MS) out.push(g.pulseId);
    }
  }
  return out;
}

const lastKick = new Map<string, number>();

/** Test hook: forget the cooldowns. */
export function resetCatchUpCooldowns(): void {
  lastKick.clear();
}

/**
 * Starts the refresh for each pulse that missed one, without awaiting it.
 * Returns the pulse ids kicked (for logs and tests).
 */
export function catchUpDigest(
  board: DigestBoard,
  today: string,
  trigger: (pulseId: string) => Promise<boolean>,
  now: number = Date.now(),
): string[] {
  if (!deliverySchedulerEnabled()) return [];
  const kicked: string[] = [];
  for (const pulseId of pulsesNeedingCatchUp(board, today, now)) {
    const last = lastKick.get(pulseId);
    if (last !== undefined && now - last < COOLDOWN_MS) continue;
    lastKick.set(pulseId, now);
    kicked.push(pulseId);
    // A failed build retries after RETRY_MS, not the full cooldown: the data
    // service sleeps too and answers 502 while it wakes (seen on prod 24-Nov).
    const retrySoon = () => lastKick.set(pulseId, now - COOLDOWN_MS + RETRY_MS);
    trigger(pulseId).then(
      (ok) => {
        if (!ok) retrySoon();
      },
      (err) => {
        retrySoon();
        logger.warn({ err, pulseId }, "Digest catch-up refresh failed");
      },
    );
  }
  if (kicked.length) logger.info({ pulseIds: kicked }, "Digest catch-up: refresh started on read");
  return kicked;
}
