/**
 * Contract: model-written pulse/digest prose ships only when every figure in
 * it binds to a figure the model was given; a hero/secondary VALUE binds
 * only byte for byte; a digest `why` may not offer a cause the driver rows
 * do not name. Pure module — no Gemini, no data service, no database.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  allowedFigures,
  backedHero,
  backedSecondary,
  describeUnbacked,
  exactBackedValue,
  groundWhy,
  isBacked,
  narrationVerifyEnabled,
  statedFigures,
  unbackedFigures,
} from "./narration-verify.js";

afterEach(() => vi.unstubAllEnvs());

describe("statedFigures — what the prose claims, in the validator's reading", () => {
  it("reads ₹ amounts with Cr/L/K/k, percentages and grouped numbers; ignores small counts and years", () => {
    const got = statedFigures("HSR led at ₹2.4L (+4.2%) across 11 stores in 2026; ₹4.5k on 1,234 bills.");
    expect(got.map((f) => f.value)).toEqual([240_000, 4.2, 4_500, 1_234]);
    expect(got.map((f) => f.token.trim())).toEqual(["₹2.4L", "4.2%", "₹4.5k", "1,234"]);
  });

  it("returns nothing for prose without figures", () => {
    expect(statedFigures("Two stores carry the whole gap.")).toEqual([]);
  });
});

describe("isBacked / unbackedFigures — a stated figure must bind to a given one within its displayed precision", () => {
  const driverRows = ["HSR: ₹2,41,300 (+4.2%)", "Whitefield: ₹1,98,000 (-3.1%)"];

  it("accepts the card's own numbers, re-rounded to the precision shown", () => {
    expect(unbackedFigures({ title: "HSR led at ₹2.4L, up 4.2%", why: "Whitefield slipped 3.1% to ₹1.98L" }, driverRows)).toEqual([]);
  });

  it("names a figure the card was never given", () => {
    const got = unbackedFigures({ title: "HSR led at ₹2.9L", why: "the network total was ₹6.1L" }, driverRows);
    expect(got.map((u) => `${u.field}:${u.token}`)).toEqual(["title:₹2.9L", "why:₹6.1L"]);
    expect(describeUnbacked(got)).toBe("title: ₹2.9L, why: ₹6.1L");
  });

  it("rejects a re-rounding wider than the displayed precision allows (₹2.5L for ₹2,41,300)", () => {
    expect(unbackedFigures({ note: "about ₹2.5L" }, driverRows)).toHaveLength(1);
  });

  it("accepts the ×100 twin of a raw ratio (0.042 backs 4.2%)", () => {
    expect(isBacked({ token: "4.2%", value: 4.2 }, allowedFigures(["sell-through 0.042"]))).toBe(true);
  });

  it("ignores sign — a delta quoted either way round is the same figure", () => {
    expect(unbackedFigures({ why: "down 3.1%" }, ["(-3.1%)"])).toEqual([]);
    expect(unbackedFigures({ why: "−3.1%" }, ["+3.1%"])).toEqual([]);
  });

  it("skips empty and null fields", () => {
    expect(unbackedFigures({ title: "", why: null, driverSummary: undefined }, driverRows)).toEqual([]);
  });
});

describe("groundWhy — the digest `why` may only attribute to the driver rows", () => {
  const labels = ["HSR", "Whitefield"];

  it("drops a sentence that offers a festival as the reason and keeps the one naming driver rows", () => {
    const got = groundWhy("Sales fell 12% because of the festival week. HSR and Whitefield carry the gap, driven by HSR.", labels);
    expect(got.text).toBe("HSR and Whitefield carry the gap, driven by HSR.");
    expect(got.dropped).toHaveLength(1);
  });

  it("cuts a causal clause that names no driver row and keeps the fact", () => {
    const got = groundWhy("Network sales fell 12% this week, driven by weaker footfall.", labels);
    expect(got.text).toBe("Network sales fell 12% this week.");
    expect(got.dropped).toHaveLength(1);
  });

  it("may empty the field when every sentence is an unbacked cause", () => {
    expect(groundWhy("This reflects a natural post-festive normalisation.", labels).text).toBe("");
  });

  it("leaves plain description untouched", () => {
    const why = "HSR contributed most of the shortfall. Whitefield was flat.";
    expect(groundWhy(why, labels)).toEqual({ text: why, dropped: [] });
  });
});

describe("exactBackedValue / backedSecondary — WhatsApp slots bind byte for byte", () => {
  const drivers = [
    { label: "HSR Layout", value: "₹2,41,300" },
    { label: "Whitefield", value: "₹1,98,000" },
    { label: "Koramangala", value: "₹1,77,500" },
    { label: "Indiranagar", value: "₹1,20,000" },
  ];
  const given = ["₹6.1L", ...drivers.map((d) => d.value)];

  it("keeps an exact given value (trimmed) and falls back on anything else", () => {
    expect(exactBackedValue(" ₹2,41,300 ", given, "₹6.1L")).toBe("₹2,41,300");
    expect(exactBackedValue("₹2.4L", given, "₹6.1L")).toBe("₹6.1L");
    expect(exactBackedValue(undefined, given, "₹6.1L")).toBe("₹6.1L");
    expect(exactBackedValue("", given, "₹6.1L")).toBe("₹6.1L");
  });

  it("keeps exact rows, corrects a re-typed value when the label names a driver, drops the rest, caps at 3", () => {
    const got = backedSecondary(
      [
        { label: "HSR", value: "₹2,41,300" },
        { label: "Whitefield", value: "₹1.98L" },
        { label: "Network avg", value: "₹1.84L" },
        { label: "Koramangala", value: "₹1,77,500" },
        { label: "Indiranagar", value: "₹1,20,000" },
      ],
      drivers,
      ["₹6.1L"],
    );
    expect(got.kept).toEqual([
      { label: "HSR", value: "₹2,41,300" },
      { label: "Whitefield", value: "₹1,98,000" },
      { label: "Koramangala", value: "₹1,77,500" },
    ]);
    expect(got.corrected).toEqual(["Whitefield: ₹1.98L → ₹1,98,000"]);
    expect(got.dropped).toEqual(["Network avg: ₹1.84L"]);
  });

  // The three shapes the 27-Sep Part D run (real cards, real Gemini) lost a tile to.
  it("keeps a given delta used as a tile, a value with no number in it, and a value with its delta glued on", () => {
    const got = backedSecondary(
      [
        { label: "Reorder SKUs", value: "9 reorder SKUs" },
        { label: "Match Rate", value: "n/a" },
        { label: "Network GP", value: "₹28.5L (+13.8%)" },
      ],
      [
        { label: "Match rate", value: "n/a (all recipients identified)" },
        { label: "Jayanagar", value: "₹2.9L" },
        { label: "JP Nagar", value: "₹2.9L" },
      ],
      ["₹28.5L", "+13.8% d/d", "9 reorder SKUs"],
    );
    expect(got.kept).toEqual([
      { label: "Reorder SKUs", value: "9 reorder SKUs" },
      { label: "Match Rate", value: "n/a" },
      { label: "Network GP", value: "₹28.5L" },
    ]);
    expect(got.corrected).toEqual(["Network GP: ₹28.5L (+13.8%) → ₹28.5L"]);
    expect(got.dropped).toEqual([]);
  });

  it("still drops a figure no given value backs, and one that two different given values back", () => {
    const got = backedSecondary(
      [
        { label: "Network Margin", value: "35.9%" },
        { label: "Top store", value: "₹2.4L" },
      ],
      [
        { label: "HSR Layout", value: "₹2,41,300" },
        { label: "JP Nagar", value: "₹2,38,900" },
      ],
      ["₹28.5L"],
    );
    expect(got.kept).toEqual([]);
    expect(got.dropped).toEqual(["Network Margin: 35.9%", "Top store: ₹2.4L"]);
  });
});

describe("backedHero — label, value and delta belong to ONE given row", () => {
  const headline = { label: "Network sales closed 4.2% under target", value: "₹18.6L", deltaPrior: "-4.2%", deltaTarget: "-6.0%" };
  const drivers = [
    { label: "HSR Layout", value: "₹2,41,300", delta: "-12.4%" },
    { label: "Whitefield", value: "₹1,98,000", delta: "-3.1%" },
    { label: "Koramangala", value: "₹1,77,500", delta: "+1.0%" },
  ];

  it("ships the model's hero untouched when it is the headline, or a driver row, as given", () => {
    expect(backedHero({ label: "Network", value: "₹18.6L", deltaText: "-6.0% vs target" }, headline, drivers)).toEqual({
      label: "Network", value: "₹18.6L", deltaText: "-6.0% vs target", boundTo: "headline", deltaGiven: false, changes: [],
    });
    expect(backedHero({ label: "HSR", value: "₹2,41,300", deltaText: "-12.4%" }, headline, drivers)).toEqual({
      label: "HSR", value: "₹2,41,300", deltaText: "-12.4%", boundTo: "driver", deltaGiven: false, changes: [],
    });
  });

  it("never puts the headline value under a driver's label: a re-typed driver value becomes that row's own", () => {
    const got = backedHero({ label: "HSR Layout", value: "₹2.4L", deltaText: "-12.4%" }, headline, drivers);
    expect(got).toMatchObject({ label: "HSR Layout", value: "₹2,41,300", deltaText: "-12.4%", boundTo: "driver" });
    expect(got.changes).toEqual(["hero value ₹2.4L → ₹2,41,300"]);
  });

  it("finds the row by its figure when the label was shortened and the value re-typed", () => {
    const got = backedHero({ label: "HSR", value: "₹2.4L", deltaText: "-12.4%" }, headline, drivers);
    expect(got).toMatchObject({ label: "HSR", value: "₹2,41,300", deltaText: "-12.4%", boundTo: "driver" });
  });

  it("trusts an exact driver label over a value taken from another row", () => {
    const got = backedHero({ label: "Whitefield", value: "₹18.6L" }, headline, drivers);
    expect(got).toMatchObject({ label: "Whitefield", value: "₹1,98,000", boundTo: "driver" });
  });

  it("replaces a delta borrowed from another row with the hero row's own", () => {
    const driver = backedHero({ label: "Whitefield", value: "₹1,98,000", deltaText: "-12.4%" }, headline, drivers);
    expect(driver).toMatchObject({ value: "₹1,98,000", deltaText: "-3.1%", deltaGiven: true });
    const head = backedHero({ label: "Network", value: "₹18.6L", deltaText: "-12.4%" }, headline, drivers);
    expect(head).toMatchObject({ value: "₹18.6L", deltaText: "-4.2%", deltaGiven: true });
  });

  it("keeps a delta with no figure in it, and an omitted one stays omitted", () => {
    expect(backedHero({ label: "HSR Layout", value: "₹2,41,300", deltaText: "sharpest fall" }, headline, drivers).deltaText).toBe("sharpest fall");
    expect(backedHero({ label: "HSR Layout", value: "₹2,41,300" }, headline, drivers).deltaText).toBeUndefined();
  });

  it("ships the draft's headline WHOLE when the hero binds to nothing, or to two rows", () => {
    const whole = { label: headline.label, value: "₹18.6L", deltaText: "-4.2%", boundTo: "none", deltaGiven: true };
    expect(backedHero({ label: "Network avg", value: "₹1.84L", deltaText: "-3.1%" }, headline, drivers)).toMatchObject(whole);
    const twins = [...drivers, { label: "JP Nagar", value: "₹2,38,900", delta: "+0.4%" }];
    expect(backedHero({ label: "Top store", value: "₹2.4L" }, headline, twins)).toMatchObject(whole);
  });

  // 27-Sep Part D run, Profit per store: Jayanagar and JP Nagar both showed
  // ₹2.9L, and "JP Nagar GP · ₹2.9L · +36.2%" shipped with Jayanagar's +33.3%.
  describe("two rows showing the same value", () => {
    const profit = { label: "Network gross profit closed at ₹28.5L", value: "₹28.5L", deltaPrior: "+13.8% d/d", deltaTarget: null };
    const stores = [
      { label: "Whitefield", value: "₹2.5L", delta: "+0.9%" },
      { label: "Jayanagar", value: "₹2.9L", delta: "+33.3%" },
      { label: "JP Nagar", value: "₹2.9L", delta: "+36.2%" },
    ];

    it("the hero's label picks the row, so its own delta stays", () => {
      expect(backedHero({ label: "JP Nagar GP", value: "₹2.9L", deltaText: "+36.2%" }, profit, stores)).toEqual({
        label: "JP Nagar GP", value: "₹2.9L", deltaText: "+36.2%", boundTo: "driver", deltaGiven: false, changes: [],
      });
      expect(backedHero({ label: "JP Nagar GP", value: "₹2.9L", deltaText: "+33.3%" }, profit, stores)).toMatchObject({
        value: "₹2.9L", deltaText: "+36.2%", deltaGiven: true,
      });
    });

    it("the hero's delta picks the row when the label does not", () => {
      expect(backedHero({ label: "Top mover", value: "₹2.9L", deltaText: "+36.2%" }, profit, stores)).toMatchObject({
        value: "₹2.9L", deltaText: "+36.2%", deltaGiven: false,
      });
    });

    it("a tie nothing breaks keeps the value and ships no delta it cannot place", () => {
      expect(backedHero({ label: "Top mover", value: "₹2.9L", deltaText: "+0.9%" }, profit, stores)).toMatchObject({
        value: "₹2.9L", deltaText: undefined, boundTo: "driver", deltaGiven: true,
      });
      expect(backedHero({ label: "Top mover", value: "₹2.9L" }, profit, stores)).toMatchObject({
        value: "₹2.9L", deltaText: undefined, deltaGiven: false,
      });
    });
  });

  it("a driver row that restates the headline figure owns the headline's deltas", () => {
    const roi = { label: "Campaign 12 is running at a -4.6× ROI", value: "-4.6×", deltaPrior: null, deltaTarget: "-560.0% vs breakeven" };
    const rows = [
      { label: "Lift", value: "0.2pp", delta: "vs holdout" },
      { label: "ROI", value: "-4.6×", delta: "" },
    ];
    expect(backedHero({ label: "ROI", value: "-4.6×", deltaText: "-560.0% vs breakeven" }, roi, rows)).toEqual({
      label: "ROI", value: "-4.6×", deltaText: "-560.0% vs breakeven", boundTo: "driver", deltaGiven: false, changes: [],
    });
  });
});

describe("narrationVerifyEnabled — PULSE_NARRATION_VERIFY", () => {
  it("is on by default and off only on the literal 'off'", () => {
    vi.stubEnv("PULSE_NARRATION_VERIFY", "");
    expect(narrationVerifyEnabled()).toBe(true);
    vi.stubEnv("PULSE_NARRATION_VERIFY", "OFF");
    expect(narrationVerifyEnabled()).toBe(false);
    vi.stubEnv("PULSE_NARRATION_VERIFY", "on");
    expect(narrationVerifyEnabled()).toBe(true);
  });
});
