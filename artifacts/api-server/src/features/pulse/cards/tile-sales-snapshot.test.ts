import { describe, expect, it } from "vitest";
import { buildSnapshotModel, type TradingRow } from "@workspace/board-grammar";
import { adaptTileSalesSnapshot } from "../adapters/tile-sales-snapshot.js";
import { channelGroups, dataColumns, snapshotRows } from "./tile-sales-snapshot.js";
import { buildCardModel } from "../card-models.js";
import { renderPulseCard, isRendererKey } from "../pulse-registry.js";
import type { ResolvedSource } from "../card-models.js";

function row(date: string, storeId: string, netSales: number, bills: number): TradingRow {
  return {
    date,
    storeId,
    netSales,
    grossSales: netSales,
    discount: 0,
    cogs: 0,
    units: bills * 2,
    bills,
    forecastNetSales: netSales * 0.95,
    baseline: null,
    grossProfit: netSales,
    baselineProfit: null,
  };
}

const DAYS = ["2026-08-04", "2026-08-05", "2026-08-06", "2026-08-07", "2026-08-08"];
const NET = DAYS.map((d, i) => row(d, "network", 1_000_000 + i * 10_000, 500 + i));
const CHAN = DAYS.flatMap((d, i) => [
  row(d, "STORES", 900_000 + i * 8_000, 450 + i),
  row(d, "web", 100_000 + i * 2_000, 50),
]);

const sources: ResolvedSource[] = [
  {
    endpoint: "trading/day",
    params: { grain: "network" },
    canonicalKey: "v3:trading/day?grain=network",
    data: { latest: "2026-08-08", rows: NET },
  },
  {
    endpoint: "trading/day",
    params: { grain: "channel" },
    canonicalKey: "v3:trading/day?grain=channel",
    data: { latest: "2026-08-08", rows: CHAN },
  },
];

describe("tile:sales-snapshot", () => {
  /**
   * The claim the whole design rests on. The board builds its model in the
   * browser and the adapter builds it on the server; if those are two
   * implementations, the digest and the WhatsApp image eventually disagree and
   * a reader cannot tell which to believe. They are one function, and this
   * proves the adapter adds nothing of its own beyond selecting the sources.
   */
  it("produces exactly what the board's own builder produces", () => {
    const fromAdapter = adaptTileSalesSnapshot(sources);
    const fromBoard = buildSnapshotModel(
      "2026-08-08",
      NET,
      CHAN.filter((r) => r.storeId === "STORES"),
      CHAN.filter((r) => r.storeId === "web"),
    );
    expect(fromAdapter).toEqual(fromBoard);
  });

  it("picks the right grain for each channel", () => {
    const m = adaptTileSalesSnapshot(sources);
    const yesterday = m.sections[0]?.windows[0];
    expect(yesterday?.network?.sales).toBe(1_040_000);
    expect(yesterday?.retail?.sales).toBe(932_000);
    expect(yesterday?.web?.sales).toBe(108_000);
    // Retail + web must reconstitute the network total, or the grains are crossed.
    expect((yesterday?.retail?.sales ?? 0) + (yesterday?.web?.sales ?? 0)).toBe(
      yesterday?.network?.sales,
    );
  });

  it("keeps a collapsed section's first window, as the tile does", () => {
    const m = adaptTileSalesSnapshot(sources);
    const label = m.sections[0]!.label;

    const open = snapshotRows(m, undefined);
    const shut = snapshotRows(m, { collapsed: [label] });

    const bodyIn = (rows: ReturnType<typeof snapshotRows>) =>
      rows.filter((r) => !r.section).length;

    expect(bodyIn(shut)).toBeLessThan(bodyIn(open));
    // Collapsed, not hidden — the heading and one window survive.
    expect(shut.some((r) => r.section === label)).toBe(true);
    expect(bodyIn(shut)).toBeGreaterThan(0);
  });

  it("refuses to build when the two grains are not both declared", () => {
    expect(() => adaptTileSalesSnapshot([sources[0]!])).toThrow(/grain=channel/);
  });

  /**
   * Through the REGISTRY, not around it.
   *
   * The tests above import adapt/render directly, so they passed while the card
   * was registered in neither ADAPTERS nor RENDERERS — the functions worked and
   * nothing could reach them. buildCardModel and renderPulseCard are how the
   * scheduler, the model endpoint and the digest all get here, so that is what
   * has to be exercised.
   */
  describe("wiring", () => {
    it("is a renderer the registry knows", () => {
      expect(isRendererKey("tile:sales-snapshot")).toBe(true);
    });

    it("builds its model through buildCardModel", () => {
      const model = buildCardModel("tile:sales-snapshot", sources) as {
        latest: string;
        sections: unknown[];
      };
      expect(model.latest).toBe("2026-08-08");
      expect(model.sections.length).toBeGreaterThan(0);
    });

    it("draws a PNG through renderPulseCard, and honours presentation", () => {
      const model = buildCardModel("tile:sales-snapshot", sources);
      const full = renderPulseCard("tile:sales-snapshot", model);
      expect(full.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      // A collapsed section means fewer rows, so a shorter image.
      const collapsed = renderPulseCard("tile:sales-snapshot", model, { collapsed: ["Each day"] });
      expect(collapsed.length).toBeLessThan(full.length);
    });
  });

  /**
   * The card's words follow the tile (5-Oct-2026): the demo / legacy chain
   * reads Network · Bills · Avg bill with Retail and Website groups; a brand
   * with no physical stores reads All channels · Orders · AOV, and a
   * one-channel brand draws no Website group (it would repeat the total).
   */
  describe("wording", () => {
    const labels = (l: { retail: boolean; web: boolean }) => dataColumns(l).map((c) => c.label);

    it("legacy (the demo) keeps the chain's words and all three groups", () => {
      const l = { retail: true, web: true };
      expect(channelGroups(l)).toEqual(["Network", "Retail stores", "Website"]);
      expect(labels(l)).toEqual(["Window", ...Array(3).fill(["Sales", "Bills", "Avg bill"]).flat()]);
    });

    it("an online one-channel brand reads All channels · Orders · AOV, with no Website group", () => {
      const l = { retail: false, web: false };
      expect(channelGroups(l)).toEqual(["All channels"]);
      expect(labels(l)).toEqual(["Window", "Sales", "Orders", "AOV"]);
      const m = adaptTileSalesSnapshot(sources);
      // Window + one triple per row: the Website cells are not drawn either.
      const body = snapshotRows(m, undefined, false, false).filter((r) => !r.section);
      expect(body.every((r) => r.cells.length === 4)).toBe(true);
    });

    it("an online brand with several channels keeps the Website group, in its own words", () => {
      const l = { retail: false, web: true };
      expect(channelGroups(l)).toEqual(["All channels", "Website"]);
      expect(labels(l)).not.toContain("Bills");
    });
  });
});
