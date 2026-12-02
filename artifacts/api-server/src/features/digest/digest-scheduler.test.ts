/**
 * Contract: refresh_mode cron derivation for create-step (non-builtin)
 * pulses — decoupled from cadence/sendTime/days, which stay the WhatsApp
 * send schedule (HANDOFF-pulse-create-step.md §4B, rule 03).
 *
 * 'daily' fires once, before 06:00 IST; 'live' fires hourly. Both jitter the
 * minute deterministically per pulse id so many pulses on the same mode
 * don't all fire in the same instant, and re-registering the same pulse
 * (e.g. after a restart) always yields the same cron string.
 */
import { describe, it, expect } from "vitest";
import { cronForRefreshMode, jitterMinute } from "./digest-scheduler.js";

describe("jitterMinute", () => {
  it("is deterministic for the same pulse id", () => {
    const id = "11111111-1111-1111-1111-111111111111";
    expect(jitterMinute(id)).toBe(jitterMinute(id));
  });

  it("stays within 0-59", () => {
    const ids = [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
      "33333333-3333-3333-3333-333333333333",
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    ];
    for (const id of ids) {
      const minute = jitterMinute(id);
      expect(minute).toBeGreaterThanOrEqual(0);
      expect(minute).toBeLessThanOrEqual(59);
    }
  });

  it("differs across pulse ids (not a constant)", () => {
    const minutes = new Set(
      Array.from({ length: 20 }, (_, i) =>
        jitterMinute(`00000000-0000-0000-0000-${String(i).padStart(12, "0")}`),
      ),
    );
    expect(minutes.size).toBeGreaterThan(1);
  });
});

describe("cronForRefreshMode", () => {
  const pulseId = "11111111-1111-1111-1111-111111111111";

  it("daily fires once a day, hour 5 (before 06:00 IST)", () => {
    const cron = cronForRefreshMode("daily", pulseId)!;
    const [minute, hour, dom, month, dow] = cron.split(" ");
    expect(hour).toBe("5");
    expect(dom).toBe("*");
    expect(month).toBe("*");
    expect(dow).toBe("*");
    expect(Number(minute)).toBeGreaterThanOrEqual(0);
    expect(Number(minute)).toBeLessThanOrEqual(59);
  });

  it("live fires every hour", () => {
    const cron = cronForRefreshMode("live", pulseId)!;
    const [minute, hour, dom, month, dow] = cron.split(" ");
    expect(hour).toBe("*");
    expect(dom).toBe("*");
    expect(month).toBe("*");
    expect(dow).toBe("*");
    expect(Number(minute)).toBeGreaterThanOrEqual(0);
    expect(Number(minute)).toBeLessThanOrEqual(59);
  });

  it("uses the same jittered minute for daily and live on the same pulse", () => {
    const dailyMinute = cronForRefreshMode("daily", pulseId)!.split(" ")[0];
    const liveMinute = cronForRefreshMode("live", pulseId)!.split(" ")[0];
    expect(dailyMinute).toBe(liveMinute);
  });

  it("falls back to daily's cron shape for an unknown refresh_mode", () => {
    const cron = cronForRefreshMode("bogus", pulseId)!;
    expect(cron.split(" ")[1]).toBe("5");
  });

  it("off registers nothing — the card deliberately keeps its last numbers", () => {
    expect(cronForRefreshMode("off", pulseId)).toBeNull();
  });
});
