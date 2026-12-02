/**
 * Pure timer logic — no network, no database. Real time is faked so the
 * 120s/180s/240s/300s schedule can be exercised in milliseconds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startProgressNotices } from "./progress-notice.js";
import type { CloudSender } from "./cloud-client.js";

function fakeSender(): { sent: string[]; sender: CloudSender } {
  const sent: string[] = [];
  return {
    sent,
    sender: {
      async sendText(_to, body) {
        sent.push(body);
        return { ok: true, wamid: `wamid.${sent.length}` };
      },
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("startProgressNotices", () => {
  it("sends nothing before the first scheduled delay", async () => {
    const { sent, sender } = fakeSender();
    startProgressNotices(sender, "919876543210");
    await vi.advanceTimersByTimeAsync(119_000);
    expect(sent).toHaveLength(0);
  });

  it("sends the staged messages in order as time passes", async () => {
    const { sent, sender } = fakeSender();
    startProgressNotices(sender, "919876543210");

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("longer than expected");

    await vi.advanceTimersByTimeAsync(60_000); // -> 180s total
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("about a minute more");
  });

  it("stop() cancels every not-yet-fired timer", async () => {
    const { sent, sender } = fakeSender();
    const progress = startProgressNotices(sender, "919876543210");

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(1);

    progress.stop();
    await vi.advanceTimersByTimeAsync(400_000);
    // Only the one that had already fired before stop() — nothing after.
    expect(sent).toHaveLength(1);
  });

  it("a failed send never throws out of the timer", async () => {
    const sender: CloudSender = {
      sendText: async () => {
        throw new Error("network blip");
      },
    };
    startProgressNotices(sender, "919876543210");
    await vi.advanceTimersByTimeAsync(120_000);
    // Reaching this line at all is the assertion: a rejected sendText must
    // not escape the timer callback as an unhandled rejection.
    expect(true).toBe(true);
  });
});
