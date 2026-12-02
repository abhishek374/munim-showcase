/**
 * The hourly board's "as of" clock (NOW_HOUR): the fixed 16:00 in legacy mode
 * (the demo fixtures and the warm-list are keyed on it), the brand's
 * wall-clock hour with a brand folder.
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOARD_SPECS, getBoardSpec, withFreshnessCopy } from "./board-specs.js";
import { setFreshness } from "../../lib/freshness.js";
import { boardNowHour, resetBrandCache } from "../../lib/brand-profile.js";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
});

describe("sales-hourly board clock", () => {
  it("is 16:00 in legacy mode, the same spec object as before", () => {
    const spec = getBoardSpec("sales-hourly")!;
    expect(spec).toBe(BOARD_SPECS["sales-hourly"]);
    expect(spec.tiles[0]!.params).toEqual({ nowHour: 16 });
    expect(spec.subtitle).toContain("The board stands at 16:00");
  });

  it("follows the brand's wall clock with a brand folder", () => {
    process.env["MUNIM_BRAND_DIR"] = FIXTURE;
    resetBrandCache();
    const hour = boardNowHour();
    const spec = getBoardSpec("sales-hourly")!;
    expect(spec.tiles[0]!.params).toEqual({ nowHour: hour });
    expect(spec.subtitle).toContain(`The board stands at ${hour}:00`);
    // Boards without an hour are unchanged.
    expect(getBoardSpec("inventory-aging")).toEqual(BOARD_SPECS["inventory-aging"]);
  });
});

describe("sales-hourly copy once today is not synced (d2c freshness)", () => {
  const SYNCED_THROUGH_1_OCT = {
    dataThrough: "2026-10-02T00:00:00+05:30",
    lastDay: "2026-10-01",
    lastSyncAt: "2026-10-02T03:23:09Z",
    timezone: "Asia/Kolkata",
    notSyncedFrom: "2026-10-02T00:00:00+05:30",
  };

  afterEach(() => setFreshness(null));

  it("says the board shows the last synced day whole, not 'stands at HH:00'", () => {
    const spec = withFreshnessCopy(BOARD_SPECS["sales-hourly"]!, SYNCED_THROUGH_1_OCT);
    expect(spec.subtitle).toContain("shows the last synced day, 1 Oct, as a whole day");
    expect(spec.subtitle).not.toContain("stands at");
    const band = spec.tiles.find((t) => t.key === "sales-hourly:now-band")!;
    expect(band.subtitle).toBe("1 Oct, the last synced day, against the whole day before it.");
  });

  it("is applied over the brand copy in brand mode", () => {
    process.env["MUNIM_BRAND_DIR"] = FIXTURE;
    resetBrandCache();
    setFreshness(SYNCED_THROUGH_1_OCT);
    const spec = getBoardSpec("sales-hourly")!;
    expect(spec.subtitle).toContain("Today is not synced yet");
    expect(spec.tiles.find((t) => t.key === "sales-hourly:now-band")?.subtitle).toBe(
      "1 Oct, the last synced day, against the whole day before it.",
    );
  });

  it("changes nothing while the data is live, for other boards, or in legacy mode", () => {
    const live = { ...SYNCED_THROUGH_1_OCT, notSyncedFrom: null };
    expect(withFreshnessCopy(BOARD_SPECS["sales-hourly"]!, live)).toBe(BOARD_SPECS["sales-hourly"]);
    expect(withFreshnessCopy(BOARD_SPECS["product-catalogue"]!, SYNCED_THROUGH_1_OCT)).toBe(BOARD_SPECS["product-catalogue"]);
    setFreshness(SYNCED_THROUGH_1_OCT);
    expect(getBoardSpec("sales-hourly")).toBe(BOARD_SPECS["sales-hourly"]);
  });
});
