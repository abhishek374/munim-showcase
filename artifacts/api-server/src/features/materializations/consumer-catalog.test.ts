/**
 * Tests for the scheduled-consumer catalog: boards and registry pulses on the
 * ONE refresh scheduler.
 *
 * The catalog half is pure unit tests. The runDueWindows half uses the same
 * real-Postgres conventions as scheduler.test.ts — synthetic far-future `now`,
 * a unique per-run dataVersion, and cleanup keyed on that prefix — so it
 * cannot collide with a real scheduler tick on the shared database.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import { pool } from "@workspace/db";
import {
  allConsumers,
  consumerBySlug,
  pulseConsumerSlug,
  buildSortedQuery,
  BOARD_CATALOG,
  buildCanonicalKey,
  runDueWindows,
  windowKeyFor,
  getRefreshWindow,
  getGeneration,
} from "./index.js";
import { PULSES } from "../pulse/pulse-registry.js";
import { clearDataVersionCache } from "./data-version.js";

const TEST_PREFIX = `test-consumer-${Date.now()}`;

async function cleanup() {
  // 2098-* — deliberately NOT scheduler.test.ts's 2099-* namespace: the two
  // files run in parallel vitest workers against the same database, and a
  // cleanup that deletes the other file's live windows makes claimWindow's
  // "exactly one winner" assertions flake.
  await pool.query(`DELETE FROM refresh_window WHERE window_key LIKE '2098-%'`);
  await pool.query(`DELETE FROM refresh_window WHERE window_key LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM board_generation WHERE data_version LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM materialization_job WHERE data_version LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM materialization_snapshot WHERE data_version LIKE $1`, [
    `${TEST_PREFIX}%`,
  ]);
}

beforeAll(async () => {
  const { ensureMaterializationSchema } = await import("./schema.js");
  await ensureMaterializationSchema();
});

afterEach(async () => {
  await cleanup();
  clearDataVersionCache();
});

afterAll(async () => {
  await cleanup();
});

// ── 1. Catalog contents ───────────────────────────────────────────────────────

describe("consumer catalog", () => {
  it("contains every board (bare slug) and every registry pulse (pulse:<id>)", () => {
    const slugs = allConsumers().map((c) => c.slug);
    for (const boardSlug of Object.keys(BOARD_CATALOG)) {
      expect(slugs).toContain(boardSlug);
    }
    for (const def of PULSES) {
      expect(slugs).toContain(`pulse:${def.id}`);
    }
    // No slug appears twice — the two namespaces cannot collide.
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it("gives pulses the registry's own cadence: live hourly, the rest daily", () => {
    expect(consumerBySlug("pulse:live")?.cadence).toBe("hourly");
    for (const def of PULSES.filter((d) => d.id !== "live")) {
      expect(consumerBySlug(`pulse:${def.id}`)?.cadence).toBe("daily");
    }
  });

  it("keeps board consumers exactly as BOARD_CATALOG declares them", () => {
    const sales = consumerBySlug("sales-hourly");
    expect(sales?.kind).toBe("board");
    expect(sales?.cadence).toBe("hourly");
    expect(sales?.endpoints).toEqual(BOARD_CATALOG["sales-hourly"]);
  });

  it("deduplicates a pulse's endpoints across its cards", () => {
    // Sales · Live: both cards declare hourly/today?nowHour=16 and targets —
    // the union must count each once.
    const live = PULSES.find((d) => d.id === "live")!;
    const totalDeclared = live.cards.reduce((n, c) => n + c.source.length, 0);
    const consumer = consumerBySlug("pulse:live")!;
    expect(consumer.endpoints.length).toBeLessThan(totalDeclared);
    const keys = consumer.endpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("serializes pulse endpoint keys into the SAME v3 namespace the boards use", () => {
    const keys = consumerBySlug("pulse:live")!.endpoints.map((ep) =>
      buildCanonicalKey(ep.path, ep.query),
    );
    expect(keys).toContain("v3:hourly/today?nowHour=16");
    expect(keys).toContain("v3:targets");
    // The board already materializes hourly/today?nowHour=16 — where a pulse
    // and its board ask the same question, one snapshot serves both.
    const boardKeys = (BOARD_CATALOG["sales-hourly"] ?? []).map((ep) =>
      buildCanonicalKey(ep.path, ep.query),
    );
    expect(boardKeys).toContain("v3:hourly/today?nowHour=16");
  });

  it("buildSortedQuery sorts params and matches the canonical key grammar", () => {
    expect(buildSortedQuery({})).toBe("");
    expect(buildSortedQuery({ nowHour: 16 })).toBe("nowHour=16");
    expect(buildSortedQuery({ grain: "store", days: 2 })).toBe("days=2&grain=store");
  });

  it("pulseConsumerSlug round-trips through consumerBySlug", () => {
    for (const def of PULSES) {
      expect(consumerBySlug(pulseConsumerSlug(def.id))?.kind).toBe("pulse");
    }
  });
});

// ── 2. runDueWindows drives pulse consumers like boards ──────────────────────

describe("runDueWindows — pulse consumers", () => {
  it("claims a window and begins a 'building' generation for a pulse, with the pulse's own keys as requiredKeys", async () => {
    const dataVersion = `${TEST_PREFIX}-pulse-v1`;
    // IST 14:00 — past the daily 06:00 gate AND inside the hourly 10:00-21:00
    // compute range, so both cadences of pulse take the real refresh path.
    // 2098, not 2099 — see cleanup() for why.
    const now = new Date("2098-09-09T14:00:00+05:30");

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("runDueWindows must only enqueue jobs, not fetch content");
    }) as typeof fetch;

    try {
      const results = await runDueWindows({ now, trigger: "manual" });

      for (const def of PULSES) {
        const slug = pulseConsumerSlug(def.id);
        const cadence = consumerBySlug(slug)!.cadence;
        const windowKey = windowKeyFor(cadence, now);

        const mine = results.find(
          (r) => r.boardSlug === slug && r.cadence === cadence && r.windowKey === windowKey,
        );
        expect(mine, `no runDueWindows result for ${slug}`).toBeDefined();
        expect(mine).toMatchObject({ due: true, claimed: true, outcome: "building" });

        const win = await getRefreshWindow(slug, cadence, windowKey);
        expect(win?.claimedBy).toContain("manual");

        const generation = await getGeneration(slug, dataVersion, windowKey);
        expect(generation?.status).toBe("building");
        const expectedKeys = consumerBySlug(slug)!.endpoints.map((ep) =>
          buildCanonicalKey(ep.path, ep.query),
        );
        expect([...(generation?.requiredKeys ?? [])].sort()).toEqual([...expectedKeys].sort());
      }

      // And the pulse's required jobs actually got enqueued at this version.
      const liveKeys = consumerBySlug("pulse:live")!.endpoints.map((ep) =>
        buildCanonicalKey(ep.path, ep.query),
      );
      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM materialization_job
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [dataVersion, liveKeys],
      );
      expect(Number(rows[0]!.count)).toBeGreaterThan(0);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
