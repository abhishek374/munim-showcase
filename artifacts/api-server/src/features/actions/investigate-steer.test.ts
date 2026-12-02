/**
 * Actions × RCA steering (B5): the background pass never steers (no LLM in
 * the background loop) unless ASK_RCA_STEER_ACTIONS=on. The engine is
 * mocked; only the option the pass hands it is under test.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const flags = vi.hoisted(() => ({ steerActions: false }));

vi.mock("../ask/rca-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ask/rca-engine.js")>();
  return { ...real, runRcaInvestigation: vi.fn(async () => null) };
});
vi.mock("../ask/rca-patterns.js", () => ({
  getRcaPriors: vi.fn(async () => ({ material: [], deadEnds: [], patternCount: 0 })),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("../ask/metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ask/metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn(async () => []) };
});
vi.mock("../ask/config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ask/config.js")>();
  return {
    ...real,
    ASK_GATE_V2: false,
    get ASK_RCA_STEER_ACTIONS() {
      return flags.steerActions;
    },
  };
});

import { investigateTarget } from "./investigate.js";
import { runRcaInvestigation } from "../ask/rca-engine.js";

const mRca = vi.mocked(runRcaInvestigation);
const target = { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq" as const, value: "s2" }], windowDays: 7, entityLabel: "Koramangala" };

beforeEach(() => {
  vi.clearAllMocks();
  flags.steerActions = false;
});

describe("Actions background pass — steering default", () => {
  it("does not steer by default", async () => {
    await investigateTarget(target);
    expect(mRca).toHaveBeenCalledTimes(1);
    expect(mRca.mock.calls[0]![3]).toMatchObject({ steer: false });
  });

  it("steers only when ASK_RCA_STEER_ACTIONS=on", async () => {
    flags.steerActions = true;
    await investigateTarget(target);
    expect(mRca.mock.calls[0]![3]).toMatchObject({ steer: true });
  });
});
