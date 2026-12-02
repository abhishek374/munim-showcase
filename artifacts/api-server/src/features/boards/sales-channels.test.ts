/**
 * The channel model (@workspace/board-grammar `salesChannelModel`,
 * docs/features/boards.md "Channels") — one rule for the board tiles and the
 * pulse cards: legacy keeps Retail stores + Website; a brand derives its
 * channels from the stores that carry sales and, with exactly one, shows
 * Overall alone with a note naming it.
 */
import { describe, expect, it } from "vitest";
import { breakdownChannels, previousMonthName, salesChannelModel, sourceLabel } from "@workspace/board-grammar";

const web = { storeId: "web", storeName: "Online store", storeType: "online" };
const stocking = { storeId: "loc-1", storeName: "PilotStore HSR", storeType: "stocking-location" };
const shop = (i: number) => ({ storeId: `s${i}`, storeName: `Store ${i}`, storeType: "physical" });

describe("salesChannelModel", () => {
  it("legacy (no brand): Retail stores and Website, always broken out, no note", () => {
    const m = salesChannelModel([shop(1), shop(2), { ...web, storeName: "Online Store" }], null);
    expect(m.channels.map((c) => [c.key, c.label])).toEqual([
      ["stores", "Retail stores"],
      ["web", "Website"],
    ]);
    expect(m.breakdown).toBe(true);
    expect(m.overallNote).toBeNull();
  });

  it("a one-channel brand: Overall alone, the note names the channel and its source", () => {
    const m = salesChannelModel([web, stocking], { source: "shopify" });
    expect(m.breakdown).toBe(false);
    expect(breakdownChannels(m)).toEqual([]);
    expect(m.overallNote).toBe("Overall = Online store (Shopify), the only channel connected");
  });

  it("several channels: Overall plus each, named from the data, retail first", () => {
    const m = salesChannelModel(
      [
        { storeId: "amzn", storeName: "Amazon", storeType: "online" },
        shop(1),
        web,
        { storeId: "fk", storeName: "Flipkart", storeType: "online" },
      ],
      { source: "shopify" },
    );
    expect(m.breakdown).toBe(true);
    expect(m.overallNote).toBeNull();
    expect(m.channels.map((c) => [c.key, c.label])).toEqual([
      ["stores", "Retail stores"],
      ["online:amzn", "Amazon"],
      ["online:web", "Online store"],
      ["online:fk", "Flipkart"],
    ]);
  });

  it("retail + one website on a brand: both, the website keeps the payloads' `web` key", () => {
    const m = salesChannelModel([shop(1), web], { source: null });
    expect(m.channels.map((c) => c.key)).toEqual(["stores", "web"]);
    expect(m.breakdown).toBe(true);
  });

  it("names the source politely", () => {
    expect(sourceLabel("shopify")).toBe("Shopify");
    expect(sourceLabel("woo_commerce")).toBe("Woo Commerce");
    expect(sourceLabel("")).toBeNull();
  });
});

describe("previousMonthName (Catalogue health's last-month pane)", () => {
  it("is computed from the data's latest day, never a fixed month", () => {
    expect(previousMonthName("2026-10-01")).toBe("September");
    expect(previousMonthName("2026-08-31")).toBe("July");
    expect(previousMonthName("2027-01-05")).toBe("December");
  });
});
