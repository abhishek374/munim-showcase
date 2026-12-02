/**
 * presentation.hideSections on the Live · Network now PNG (30-Aug).
 *
 * The contract under test is additive-ness: with no flag the card draws
 * exactly as before, and each hidden section strictly shrinks the card.
 * Height is read from the PNG's IHDR chunk (bytes 20–23, big-endian) so the
 * assertions are about geometry, not fragile byte-for-byte snapshots.
 */
import { describe, it, expect } from "vitest";
import {
  renderLiveNetworkNow,
  LIVE_NETWORK_SECTIONS,
  type LiveNetworkModel,
} from "./live-network-now.js";

const MODEL: LiveNetworkModel = {
  latest: "2026-08-30",
  cutoffHour: 16,
  fromHour: 10,
  channels: [
    {
      label: "Overall",
      sold: 4_930_000,
      vsFcst: 4.7,
      eodProj: 11_500_000,
      dayTarget: 11_000_000,
      gapToTarget: 520_000,
      bars: [10, 11, 12, 13, 14, 15].map((hour, i) => ({ hour, value: 500_000 + i * 90_000, state: "ok" as const })),
    },
    {
      label: "Retail",
      sold: 4_270_000,
      vsFcst: 4.3,
      eodProj: 10_000_000,
      dayTarget: 9_590_000,
      gapToTarget: 410_000,
      bars: [10, 11, 12, 13, 14, 15].map((hour, i) => ({ hour, value: 420_000 + i * 80_000, state: "ok" as const })),
    },
  ],
};

function pngHeight(png: Buffer): number {
  return png.readUInt32BE(20);
}

describe("renderLiveNetworkNow · hideSections", () => {
  it("draws identically when no presentation is given", () => {
    const plain = renderLiveNetworkNow(MODEL);
    const explicit = renderLiveNetworkNow(MODEL, { hideSections: [] });
    expect(plain.equals(explicit)).toBe(true);
  });

  it("each hidden section strictly shrinks the card", () => {
    const full = pngHeight(renderLiveNetworkNow(MODEL));
    let prev = full;
    const accumulated: string[] = [];
    for (const s of LIVE_NETWORK_SECTIONS) {
      accumulated.push(s.id);
      const h = pngHeight(renderLiveNetworkNow(MODEL, { hideSections: [...accumulated] }));
      expect(h).toBeLessThan(prev);
      prev = h;
    }
  });

  it("hiding only the hourly band keeps the numbers panel (card is still substantial)", () => {
    const h = pngHeight(renderLiveNetworkNow(MODEL, { hideSections: ["hourly"] }));
    // Header (70) + numbers table + notes + alert + footer — far above a
    // header-and-footer-only husk.
    expect(h).toBeGreaterThan(300);
  });

  it("unknown section ids are ignored", () => {
    const plain = renderLiveNetworkNow(MODEL);
    const bogus = renderLiveNetworkNow(MODEL, { hideSections: ["no-such-section"] });
    expect(plain.equals(bogus)).toBe(true);
  });
});
