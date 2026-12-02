import { describe, expect, it } from "vitest";
import { figuresOf, translate, type ExcItem } from "./product-catalogue.js";

describe("product-catalogue scan — the card's own figures", () => {
  it("Batman (prod 23-Nov-2026): now, before, and the listing that gained", () => {
    const batman = {
      type: "decliningSku", name: "DIY Block Set Super Hero - Batman #4380", shortName: "Batman #4380", skuId: "53342320984380",
      outside: false, s30: 31_075, contrib: 1.25, vel: -54.6, velKey: "d30",
      family: { listings: 4, s30: 189_315, s30Prior: 74_264, top: { name: "x", shortName: "Batman #8668", s30: 85_562, s30Prior: 15_469 } },
    } as ExcItem;
    expect(figuresOf(batman)).toEqual([
      { label: "Sales, last 30 days", value: "₹31.1k" },
      { label: "Sales, the 30 days before", value: "₹68.4k" },
      { label: "Change in sales", value: "\u221254.6%" },
      { label: "Share of all sales, last 30 days", value: "1.3%" },
      { label: "Batman #8668, last 30 days", value: "₹85.6k (the 30 days before: ₹15.5k)" },
      { label: "All 5 listings of this product, last 30 days", value: "₹2.2L (the 30 days before: ₹1.4L)" },
    ]);
    expect(translate([batman])[0].figures).toHaveLength(6);
  });
  it("an occasion: forecast, the days just gone, last year", () => {
    const occ = { type: "opportunity", name: "Secret Santa", daysOut: 27, windowDays: 24, fwdTotal: 1_404_120, fwdDays: 16, vsRecent: -3.09, up: 116.1 } as ExcItem;
    expect(figuresOf(occ).map((f) => f.value)).toEqual(["₹14.0L", "₹14.5L", "+116.1%"]);
  });
});
