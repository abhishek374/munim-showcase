/**
 * Capability gating on the warm-up path (brand contract §1): a brand never
 * has an endpoint its tables cannot answer requested on its behalf — not by a
 * board's warm-up, not by a pulse's sources. On a real Shopify export the web
 * event, site probe, stock and campaign endpoints fail outright.
 *
 * Pure: reads the catalogs, never the database.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { _setCapabilitiesForTest, parseCapabilities } from "../../lib/capabilities.js";
import { BOARD_CATALOG, enqueueWarmingJobs, getBoardWarmEndpoints } from "./board-catalog.js";

// enqueueWarmingJobs' only side effect — recorded, never written to a database.
const queued: string[] = [];
vi.mock("./store.js", () => ({
  enqueueJobIfSnapshotMissing: vi.fn(async (job: { descriptor: { path: string } }) => {
    queued.push(job.descriptor.path);
    return "job";
  }),
}));
import { allConsumers } from "./consumer-catalog.js";
import { PULSES } from "../pulse/pulse-registry.js";

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

/** Endpoints that fail on a Shopify brand without web events, a probe, reliable stock or CRM sends. */
const FAILS_ON_SHOPIFY = /^(web-flow\/|inventory\/|pulse\/inventory|campaigns)/;

const STORES: Parameters<typeof getBoardWarmEndpoints>[1] = [{ storeId: "web", storeType: "online" }];

afterEach(() => _setCapabilitiesForTest(undefined));

describe("legacy mode", () => {
  it("warms every board and every pulse, as before", () => {
    const consumers = allConsumers();
    expect(consumers.filter((c) => c.kind === "board").map((c) => c.slug)).toEqual(Object.keys(BOARD_CATALOG));
    expect(consumers.filter((c) => c.kind === "pulse")).toHaveLength(PULSES.length);
    for (const c of consumers.filter((x) => x.kind === "board")) expect(c.endpoints).toEqual(BOARD_CATALOG[c.slug]);
  });
});

describe("PilotStore on Shopify", () => {
  it("never warms an endpoint the brand's tables cannot answer", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const consumers = allConsumers();
    expect(consumers.map((c) => c.slug)).not.toContain("inventory-aging");
    expect(consumers.map((c) => c.slug)).not.toContain("web-flow");
    expect(consumers.map((c) => c.slug)).not.toContain("pulse:inv");
    for (const c of consumers) {
      for (const ep of c.endpoints) expect(ep.path, `${c.slug} warms ${ep.path}`).not.toMatch(FAILS_ON_SHOPIFY);
    }
  });

  it("the startup warm's defaults-only path applies the same gate (2-Oct-2026: 11 failed jobs at boot)", async () => {
    _setCapabilitiesForTest(PILOTSTORE);
    queued.length = 0;
    await enqueueWarmingJobs("v-test", null, { includeSingleFilterVariants: false });
    expect(queued).toContain("product/top-sellers");
    for (const path of queued) expect(path).not.toMatch(FAILS_ON_SHOPIFY);
    // Legacy: every catalog endpoint is still queued.
    _setCapabilitiesForTest(null);
    queued.length = 0;
    await enqueueWarmingJobs("v-test", null, { includeSingleFilterVariants: false });
    expect(queued).toHaveLength(Object.values(BOARD_CATALOG).flat().length);
  });

  it("drops hidden tiles' endpoints from a visible board's warm-up", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const hourly = getBoardWarmEndpoints("sales-hourly", STORES).map((e) => e.path);
    expect(hourly).toContain("hourly/today");
    expect(hourly).not.toContain("products/status");
    const product = getBoardWarmEndpoints("product-catalogue", STORES).map((e) => e.path);
    expect(product).toContain("product/top-sellers");
    // visible since 7bcf269d: the demand calendar reads occasions + SKU sales, not a drop calendar
    expect(product).toContain("product/demand-calendar");
    for (const slug of Object.keys(BOARD_CATALOG)) {
      for (const ep of getBoardWarmEndpoints(slug, STORES)) expect(ep.path).not.toMatch(FAILS_ON_SHOPIFY);
    }
  });
});
