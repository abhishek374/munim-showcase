import { describe, expect, it } from "vitest";
import { pick, pickWhere, type ResolvedSource } from "./card-models.js";

const src = (endpoint: string, params: Record<string, string>, data: unknown): ResolvedSource => ({
  endpoint,
  params,
  canonicalKey: `v3:${endpoint}?${Object.entries(params).map(([k, v]) => `${k}=${v}`).join("&")}`,
  data,
});

describe("source selection", () => {
  it("picks the only call to an endpoint", () => {
    expect(pick([src("targets", {}, { rows: [1] })], "targets")).toEqual({ rows: [1] });
  });

  /**
   * The snapshot table asks trading/day at two grains. Returning the first
   * would hand the adapter network rows where it asked for channel rows, and
   * every number below that is quietly wrong — so this must throw, not guess.
   */
  it("refuses to guess when an endpoint is declared twice", () => {
    const sources = [
      src("trading/day", { grain: "network" }, { rows: ["net"] }),
      src("trading/day", { grain: "channel" }, { rows: ["chan"] }),
    ];
    expect(() => pick(sources, "trading/day")).toThrow(/declared 2 times/);
    expect(() => pick(sources, "trading/day")).toThrow(/pickWhere/);
  });

  it("selects by params when an endpoint is called more than once", () => {
    const sources = [
      src("trading/day", { grain: "network" }, { rows: ["net"] }),
      src("trading/day", { grain: "channel" }, { rows: ["chan"] }),
    ];
    expect(pickWhere(sources, "trading/day", { grain: "channel" })).toEqual({ rows: ["chan"] });
    expect(pickWhere(sources, "trading/day", { grain: "network" })).toEqual({ rows: ["net"] });
  });

  it("names what was actually declared when nothing matches", () => {
    expect(() => pickWhere([src("targets", {}, {})], "trading/day", { grain: "store" })).toThrow(
      /trading\/day\?grain=store/,
    );
  });
});
