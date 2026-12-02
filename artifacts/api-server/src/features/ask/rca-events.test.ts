/**
 * ASK_RCA_EVENTS — the pure part: which questions ask what a dated event did,
 * and how a measured event reads in the evidence block.
 */
import { describe, expect, it } from "vitest";
import { eventInQuestion, eventLines, type EventReading } from "./rca-events.js";

const VOCAB = [
  { phrase: "friendship day", name: "Friendship Day" },
  { phrase: "raksha bandhan", name: "Raksha Bandhan" },
  { phrase: "christmas", name: "Christmas" },
  { phrase: "diwali", name: "diwali" },
  { phrase: "rakhi", name: "raksha_bandhan" },
];
const ask = (q: string) => eventInQuestion(q, VOCAB);

describe("eventInQuestion", () => {
  it("a named occasion whose effect is asked", () => {
    expect(ask("Did Raksha Bandhan lift sales?")).toEqual({ kind: "occasion", name: "Raksha Bandhan" });
    expect(ask("How much did Friendship Day add to sales this year?")).toEqual({ kind: "occasion", name: "Friendship Day" });
    expect(ask("What was the impact of our Diwali sale?")).toEqual({ kind: "occasion", name: "diwali" });
    expect(ask("Did rakhi help orders in 2025?")).toEqual({ kind: "occasion", name: "raksha_bandhan", year: 2025 });
    expect(ask("Did Christmas lift orders last year?")).toEqual({ kind: "occasion", name: "Christmas", lastYear: true });
  });

  it("something that began on a date the question gives", () => {
    expect(ask("Did launching GoKwik checkout on 5 August lift our orders?")).toEqual({ kind: "onset", day: 5, month: 8, label: "5 August" });
    expect(ask("What happened to average order value after GoKwik went live on 5 August?")).toEqual({ kind: "onset", day: 5, month: 8, label: "5 August" });
    expect(ask("Did the price change on Aug 5th, 2026 hurt sales?")).toMatchObject({ kind: "onset", day: 5, month: 8, year: 2026 });
    expect(ask("What was the effect of the new checkout since 2026-08-05?")).toEqual({ kind: "onset", day: 5, month: 8, year: 2026, label: "2026-08-05" });
  });

  it("a figure for some dates is not an event question", () => {
    expect(ask("What were sales during Diwali week?")).toBeNull();
    expect(ask("Show orders since 5 August")).toBeNull();
    expect(ask("How many orders on Friendship Day?")).toBeNull();
  });

  it("a why-question about a window is not an onset, and two dates are a period", () => {
    expect(ask("Why did orders drop in the first week of September?")).toBeNull();
    expect(ask("Why did orders drop since 8 September?")).toBeNull();
    expect(ask("Did sales change after we moved from 1 September to 7 September pricing?")).toBeNull();
  });

  it("an effect question with no date and no occasion is not read as an event", () => {
    expect(ask("Did the price increase last month hurt sales?")).toBeNull();
  });

  it("a why-question that names an occasion is still about that occasion", () => {
    expect(ask("Why did Friendship Day not lift sales?")).toEqual({ kind: "occasion", name: "Friendship Day" });
  });
});

describe("eventLines", () => {
  const onset: EventReading = {
    name: "what began on 2026-08-05",
    kind: "onset",
    asked: true,
    verdict: "no-measurable-effect",
    event: { start: "2026-08-05", end: "2026-09-01" },
    days: 28,
    actual: 2666,
    expected: 2564,
    absoluteEffect: 102,
    relativeEffectPct: 4,
    bandPct: 18.4,
    reference: { days: 16, from: "2026-07-18", to: "2026-08-04" },
    referencePerDay: 91.56,
    baseline: "level",
    confidence: "firm",
    confounders: ["level shift 2026-07-09 to 2026-07-18", "Friendship Day on 2026-08-02"],
  };

  it("an onset: the verdict, both figures, the band, the reference and what else was near", () => {
    const text = eventLines([onset], "fact_order.orders").join("\n");
    expect(text).toContain("EVENT EFFECTS on fact_order.orders");
    expect(text).toContain("what began on 2026-08-05 (from 2026-08-05) — the event the question asks about: NO MEASURABLE EFFECT over 28 days");
    expect(text).toContain("2666 against 2564 expected (+4%, +102; anything inside ±18.4% is normal day-to-day variation here)");
    expect(text).toContain("expected from: 16 reference days (2026-07-18 to 2026-08-04), 91.56 a day, level baseline; confidence firm");
    expect(text).toContain("also near it: level shift 2026-07-09 to 2026-07-18; Friendship Day on 2026-08-02");
    expect(text).not.toMatch(/caused|because of|due to/i);
  });

  it("an occasion: the days that stood out, the whole range, and days not counted as its effect", () => {
    const occasion: EventReading = {
      name: "Christmas",
      kind: "occasion",
      asked: false,
      verdict: "lift",
      event: { start: "2025-12-09", end: "2025-12-27", peak: "2025-12-25" },
      actual: 48216,
      expected: 21034,
      absoluteEffect: 27182,
      relativeEffectPct: 129.2,
      bandPct: 30.8,
      effectiveWindow: { start: "2025-12-11", end: "2025-12-22", days: 12, leadDays: 14 },
      rangeEffect: { days: 19, actual: 66163, expected: 33304, absoluteEffect: 32859, relativeEffectPct: 98.7, bandPct: 27, verdict: "lift" },
      otherStandouts: [{ start: "2025-07-29", end: "2025-07-31", direction: "below", relativeEffectPct: -32.4, daysBeforePeak: 2 }],
      reference: { days: 21, from: "2025-11-25", to: "2026-01-10" },
      confidence: "indicative",
    };
    const text = eventLines([occasion, onset], "m").join("\n");
    expect(text.indexOf("what began on")).toBeLessThan(text.indexOf("Christmas"));          // the asked event leads
    expect(text).toContain("Christmas (peak 2025-12-25, searched 2025-12-09 to 2025-12-27) — falls near the window: ABOVE EXPECTED on 2025-12-11 to 2025-12-22 (12 days, starting 14 days before the peak)");
    expect(text).toContain("the whole searched range (19 days): 66163 against 33304 expected (+98.7%; band ±27%)");
    expect(text).toContain("not counted as its effect: below expected on 2025-07-29 to 2025-07-31 (-32.4%), 2 days before the peak");
    expect(text).toContain("confidence indicative");
  });

  it("an event that could not be measured says why", () => {
    const text = eventLines([{ name: "diwali", kind: "occasion", asked: true, verdict: "cannot-tell", reason: "it starts on 2026-10-21, after the last day on record (2026-10-04)" }], "m").join("\n");
    expect(text).toContain("diwali — the event the question asks about: CANNOT TELL — it starts on 2026-10-21, after the last day on record (2026-10-04).");
  });

  it("no readings, no block", () => {
    expect(eventLines([], "m")).toEqual([]);
  });
});
