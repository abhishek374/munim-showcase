/**
 * /api/targets is gated server-side by `has_targets` (parity gap 4,
 * 6-Oct-2026): the web already hid the Targets page for a brand without
 * targets, but the API still served and accepted them. The demo (legacy, no
 * capabilities) and a brand that has targets keep every route as before.
 * The target store is mocked — this pins the gate, not the storage.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  getAllTargets: vi.fn(() => [{ entityId: "S1", metric: "revenue", period: "2026-10", value: 100 }]),
  getTargets: vi.fn(() => ({ rows: [] })),
  setTarget: vi.fn(async (e: Record<string, unknown>) => e),
  setTargetsBulk: vi.fn(async (rows: unknown[]) => rows.length),
  TARGET_METRICS: ["revenue", "bills", "avgBill", "sellThrough", "attachRate"],
  TARGET_GRAINS: ["store", "category", "region", "network"],
}));
vi.mock("../data/targets.js", () => store);

const { _setCapabilitiesForTest, parseCapabilities } = await import("../../../lib/capabilities.js");
const { default: targetsRouter } = await import("./targets.js");

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);
const WITH_TARGETS = { ...PILOTSTORE, flags: { ...PILOTSTORE.flags, has_targets: true } };

function app() {
  const a = express();
  a.use(express.json());
  a.use("/targets", targetsRouter);
  return a;
}

const patchBody = { entityId: "S1", metric: "revenue", grain: "store", period: "2026-10", value: 5 };

beforeEach(() => vi.clearAllMocks());
afterEach(() => _setCapabilitiesForTest(undefined));

describe("/api/targets — has_targets gate", () => {
  it("the demo (legacy, no capabilities) keeps every route unchanged", async () => {
    _setCapabilitiesForTest(null);
    const list = await request(app()).get("/targets");
    expect(list.status).toBe(200);
    expect(list.body).toEqual([{ entityId: "S1", metric: "revenue", period: "2026-10", value: 100 }]);
    expect((await request(app()).get("/targets?metric=revenue&grain=store")).status).toBe(200);
    expect((await request(app()).patch("/targets").send(patchBody)).status).toBe(200);
    expect((await request(app()).post("/targets/bulk").send({ entries: [patchBody] })).status).toBe(200);
    expect((await request(app()).put("/targets/S1/revenue/2026-10").send({ value: 5 })).status).toBe(200);
    expect(store.setTarget).toHaveBeenCalledTimes(2);
    expect(store.setTargetsBulk).toHaveBeenCalledTimes(1);
  });

  it("PilotStore (has_targets false): 404 on every read and write, and the store is never touched", async () => {
    expect(PILOTSTORE.flags.has_targets).toBe(false);
    _setCapabilitiesForTest(PILOTSTORE);
    const responses = [
      await request(app()).get("/targets"),
      await request(app()).get("/targets?metric=revenue&grain=store"),
      await request(app()).patch("/targets").send(patchBody),
      await request(app()).post("/targets/bulk").send({ entries: [patchBody] }),
      await request(app()).put("/targets/S1/revenue/2026-10").send({ value: 5 }),
    ];
    for (const r of responses) {
      expect(r.status).toBe(404);
      expect(r.body.code).toBe("no_targets");
    }
    expect(store.getAllTargets).not.toHaveBeenCalled();
    expect(store.getTargets).not.toHaveBeenCalled();
    expect(store.setTarget).not.toHaveBeenCalled();
    expect(store.setTargetsBulk).not.toHaveBeenCalled();
  });

  it("a brand that has targets keeps the routes", async () => {
    _setCapabilitiesForTest(WITH_TARGETS);
    expect((await request(app()).get("/targets")).status).toBe(200);
    expect((await request(app()).patch("/targets").send(patchBody)).status).toBe(200);
  });
});
