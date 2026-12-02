/**
 * RCA priors per brand (schema 44, parity gap 2): a pattern is saved with the
 * brand it was learned in, and priors read only the request brand's — the
 * demo's investigations never steer PilotStore's, nor the reverse. The pool is
 * a tiny in-memory stand-in that honours the client_id the SQL passes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ rows: [] as { client_id: string | null; primary_metric: string; material_dimensions: unknown; dead_ends: unknown }[] }));

vi.mock("@workspace/db", () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.startsWith("INSERT")) {
        expect(sql).toContain('"client_id"');
        const [client_id, , primary_metric, material, dead] = params as string[];
        store.rows.push({ client_id, primary_metric, material_dimensions: JSON.parse(material), dead_ends: JSON.parse(dead) });
        return { rows: [] };
      }
      expect(sql).toMatch(/WHERE "client_id" = \$1 AND "primary_metric" = \$2/);
      const [client, metric] = params as string[];
      return { rows: store.rows.filter((r) => r.client_id === client && r.primary_metric === metric) };
    }),
  },
}));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { runWithBrand } = await import("../../lib/brand-context.js");
const { getRcaPriors, saveRcaPattern } = await import("./rca-patterns.js");

const pattern = (dim: string, dead: string) => ({
  question: "why did net sales drop",
  primaryMetric: "v4_trading_day.net_sales",
  materialDimensions: [{ dimension: dim, materiality: 0.8 }],
  deadEnds: [dead],
  outcome: "explained" as const,
});

beforeEach(() => {
  store.rows = [
    // Written by pre-44 code: no brand, read by none.
    { client_id: null, primary_metric: "v4_trading_day.net_sales", material_dimensions: [{ dimension: "legacy_dim", materiality: 9 }], dead_ends: [] },
  ];
});

describe("rca_pattern per brand", () => {
  it("the demo saves as 'default' and reads only its own priors (unchanged for a demo-only database)", async () => {
    await saveRcaPattern(pattern("store_id", "channel"));
    expect(store.rows.at(-1)!.client_id).toBe("default");
    const priors = await getRcaPriors("v4_trading_day.net_sales");
    expect(priors).toEqual({ material: ["store_id"], deadEnds: ["channel"], patternCount: 1 });
  });

  it("a brand's patterns and the demo's never mix", async () => {
    await saveRcaPattern(pattern("store_id", "channel"));
    await runWithBrand("t_pilot", () => saveRcaPattern(pattern("sales_channel", "store_id")));
    expect(store.rows.at(-1)!.client_id).toBe("t_pilot");

    const brand = await runWithBrand("t_pilot", () => getRcaPriors("v4_trading_day.net_sales"));
    expect(brand).toEqual({ material: ["sales_channel"], deadEnds: ["store_id"], patternCount: 1 });
    const demo = await getRcaPriors("v4_trading_day.net_sales");
    expect(demo).toEqual({ material: ["store_id"], deadEnds: ["channel"], patternCount: 1 });
  });
});
