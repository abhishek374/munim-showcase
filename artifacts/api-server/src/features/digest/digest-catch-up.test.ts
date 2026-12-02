/**
 * Contract: reading today's digest starts the refresh a suspended prod
 * machine skipped (digest-catch-up.ts), once per cooldown, never for a past
 * date, and never where DELIVERY_SCHEDULER=off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COOLDOWN_MS,
  RETRY_MS,
  catchUpDigest,
  pulsesNeedingCatchUp,
  resetCatchUpCooldowns,
} from "./digest-catch-up.js";
import type { DigestBoard, DigestBoardGroup } from "./digest-store.js";

const NOW = Date.parse("2026-11-24T12:00:00Z");
const TODAY = "2026-11-24";

function group(over: Partial<DigestBoardGroup>): DigestBoardGroup {
  return {
    pulseId: "p",
    pulseName: "P",
    cadence: "daily",
    boardSlug: null,
    originThreadId: null,
    order: 0,
    cards: [],
    ...over,
  };
}

function card(runAt: string) {
  return {
    id: "c",
    cardId: null,
    title: "t",
    subtitle: null,
    accent: "ink" as const,
    index: 1,
    total: 1,
    runAt,
    renderer: null,
    model: null,
  };
}

function board(groups: DigestBoardGroup[], date = TODAY): DigestBoard {
  return { businessDate: date, dates: [], latestRunAt: null, subscriptions: groups.length, groups };
}

describe("pulsesNeedingCatchUp", () => {
  it("picks a pulse with no card today", () => {
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })]);
    expect(pulsesNeedingCatchUp(b, TODAY, NOW)).toEqual(["a"]);
  });

  it("picks an hourly pulse whose newest card is over an hour old", () => {
    const b = board([
      group({ pulseId: "stale", cadence: "hourly", cards: [card("2026-11-24T10:30:00Z")] }),
      group({ pulseId: "fresh", cadence: "hourly", cards: [card("2026-11-24T11:30:00Z")] }),
      group({ pulseId: "daily", cadence: "daily", cards: [card("2026-11-24T00:30:00Z")] }),
    ]);
    expect(pulsesNeedingCatchUp(b, TODAY, NOW)).toEqual(["stale"]);
  });

  it("never touches a past date", () => {
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })], "2026-11-20");
    expect(pulsesNeedingCatchUp(b, TODAY, NOW)).toEqual([]);
  });
});

describe("catchUpDigest", () => {
  const saved = process.env.DELIVERY_SCHEDULER;
  beforeEach(() => {
    resetCatchUpCooldowns();
    delete process.env.DELIVERY_SCHEDULER;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DELIVERY_SCHEDULER;
    else process.env.DELIVERY_SCHEDULER = saved;
  });

  it("kicks a waiting pulse once per cooldown", () => {
    const trigger = vi.fn().mockResolvedValue(true);
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })]);
    expect(catchUpDigest(b, TODAY, trigger, NOW)).toEqual(["a"]);
    expect(catchUpDigest(b, TODAY, trigger, NOW + 4000)).toEqual([]);
    expect(catchUpDigest(b, TODAY, trigger, NOW + COOLDOWN_MS + 1)).toEqual(["a"]);
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it("does nothing where DELIVERY_SCHEDULER=off", () => {
    process.env.DELIVERY_SCHEDULER = "off";
    const trigger = vi.fn().mockResolvedValue(true);
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })]);
    expect(catchUpDigest(b, TODAY, trigger, NOW)).toEqual([]);
    expect(trigger).not.toHaveBeenCalled();
  });

  it("retries a failed refresh after RETRY_MS, not the full cooldown", async () => {
    const trigger = vi.fn().mockRejectedValue(new Error("502 while waking"));
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })]);
    expect(catchUpDigest(b, TODAY, trigger, NOW)).toEqual(["a"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(catchUpDigest(b, TODAY, trigger, NOW + 4000)).toEqual([]);
    expect(catchUpDigest(b, TODAY, trigger, NOW + RETRY_MS + 1)).toEqual(["a"]);
  });

  it("retries a refresh that built nothing", async () => {
    const trigger = vi.fn().mockResolvedValue(false);
    const b = board([group({ pulseId: "a", awaitingFirstRefresh: true })]);
    catchUpDigest(b, TODAY, trigger, NOW);
    await new Promise((r) => setTimeout(r, 0));
    expect(catchUpDigest(b, TODAY, trigger, NOW + RETRY_MS + 1)).toEqual(["a"]);
  });
});
