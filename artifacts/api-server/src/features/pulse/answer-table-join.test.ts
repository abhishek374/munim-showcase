/**
 * answer-table-join — the multi-column rebuild (tracker row 238).
 * Reproduces the 30-Aug WhatsApp defect: a "Store | Frozen Capital |
 * Freeable by Transfer" card refreshed into label + ONE value, third
 * column silently gone and raw unformatted numbers.
 */
import { describe, it, expect } from "vitest";
import { fallbackAnswerNote, formatPercent, inrCompact, joinBreakdownColumns } from "./answer-table-join.js";

const frozen = {
  metric: "frozen_capital",
  format: "currency" as const,
  values: [
    { label: "Yelahanka", value: 2131803 },
    { label: "JP Nagar", value: 1278255 },
    { label: "Indiranagar", value: 227401 },
  ],
};
const freeable = {
  metric: "transfer_freeable",
  format: "currency" as const,
  values: [
    { label: "JP Nagar", value: 187000 },
    { label: "Indiranagar", value: 25700 },
  ],
};

describe("joinBreakdownColumns", () => {
  it("rebuilds the original multi-column shape, headers reused when they line up", () => {
    const t = joinBreakdownColumns("store_id", [frozen, freeable], [
      "Store",
      "Frozen Capital",
      "Freeable by Transfer",
    ]);
    expect(t!.columns).toEqual(["Store", "Frozen Capital", "Freeable by Transfer"]);
    // Sorted by the primary column descending, like the original answer.
    expect(t!.rows[0]).toEqual({ Store: "Yelahanka", "Frozen Capital": "₹21.3L", "Freeable by Transfer": "—" });
    expect(t!.rows[1]).toEqual({ Store: "JP Nagar", "Frozen Capital": "₹12.8L", "Freeable by Transfer": "₹1.9L" });
    // An entity absent from a secondary re-run shows "—", never a fabricated 0.
    expect(t!.rows[2]!["Freeable by Transfer"]).toBe("₹25.7K");
  });

  it("falls back to prettified metric headers when the snapshot's columns no longer line up", () => {
    const t = joinBreakdownColumns("store_id", [frozen], ["Store", "A", "B", "C"]);
    expect(t!.columns).toEqual(["Store", "Frozen capital"]);
  });

  it("returns null when no breakdown carries rows", () => {
    expect(joinBreakdownColumns("store_id", [{ metric: "x", format: "plain", values: [] }], [])).toBeNull();
  });

  it("formats by the caller-supplied format, never by guessing the metric name (tracker row 238 follow-up, 1-Sep-2026)", () => {
    // "target" contains none of the old regex's keywords (sales|revenue|value|
    // cash|spend|amount|gmv|aov|price|capital|frozen|freeable) — the exact shape
    // of the bug that shipped "3,84,29,000" instead of "₹3.84Cr" on a real pulse.
    // The caller (answer-card.ts) now resolves the format from the metric's real
    // semantic-layer `unit`; this module just trusts the flag it's given.
    const target = {
      metric: "target",
      format: "currency" as const,
      values: [{ label: "Koramangala", value: 38429000 }],
    };
    const points = {
      metric: "points_scored",
      format: "plain" as const,
      values: [{ label: "Koramangala", value: 38429000 }],
    };
    const t = joinBreakdownColumns("store_id", [target], ["Store", "Monthly Target"])!;
    expect(t.rows[0]!["Monthly Target"]).toBe("₹3.84Cr");
    const u = joinBreakdownColumns("store_id", [points], ["Store", "Points"])!;
    expect(u.rows[0]!["Points"]).toBe("3,84,29,000");
  });

  it("formats a percent column to 1 decimal with a % suffix, not a raw ratio (2026-09-02: 'vs_target' shipped '37.045')", () => {
    const vsTarget = {
      metric: "vs_target",
      format: "percent" as const,
      values: [
        { label: "Koramangala", value: 37.045 },
        { label: "Indiranagar", value: 36.7719 },
      ],
    };
    const t = joinBreakdownColumns("store_id", [vsTarget], ["Store", "Vs target"])!;
    expect(t.rows[0]!["Vs target"]).toBe("37.0%");
    expect(t.rows[1]!["Vs target"]).toBe("36.8%");
  });
});

describe("formatPercent", () => {
  it("rounds to 1 decimal with a % suffix, no sign", () => {
    expect(formatPercent(37.045)).toBe("37.0%");
    expect(formatPercent(100)).toBe("100.0%");
    expect(formatPercent(0)).toBe("0.0%");
  });
});

describe("formatting + fallback note", () => {
  it("keeps the house currency ladder", () => {
    expect(inrCompact(21318030)).toBe("₹2.13Cr");
    expect(inrCompact(2131803)).toBe("₹21.3L");
    expect(inrCompact(25700)).toBe("₹25.7K");
    expect(inrCompact(458)).toBe("₹458");
  });

  it("writes a deterministic two-liner from real cells only", () => {
    const t = joinBreakdownColumns("store_id", [frozen], ["Store", "Frozen Capital"])!;
    const note = fallbackAnswerNote(t, "30 Aug");
    expect(note).toContain("Yelahanka");
    expect(note).toContain("₹21.3L");
    expect(note).toContain("30 Aug");
  });
});
