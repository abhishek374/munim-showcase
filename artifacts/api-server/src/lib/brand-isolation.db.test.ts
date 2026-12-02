/**
 * Brand isolation on the SHARED database (dev and prod share one Postgres):
 * a brand deployment (MUNIM_BRAND_DIR) and the demo deployment, run in turn
 * against the same tables, never see each other's rows or run each other's
 * jobs.
 *
 * Needs a real Postgres with the app schema: the LOCAL one only
 * (127.0.0.1:5444), never Neon. Skipped unless DATABASE_URL points there.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const BRAND = `t_iso${Date.now().toString(36)}`;
const RUN = Date.now().toString(36);

const root = mkdtempSync(path.join(tmpdir(), "munim-iso-"));
const brandDir = path.join(root, BRAND);
mkdirSync(path.join(brandDir, "v3"), { recursive: true });
writeFileSync(
  path.join(brandDir, "brand.json"),
  JSON.stringify({ version: 1, brand_id: BRAND, display_name: "Iso Brand", stores: [{ id: "web", name: "Online store", type: "online" }] }),
);

const saved = process.env["MUNIM_BRAND_DIR"];
async function as<T>(who: "brand" | "demo", fn: () => Promise<T>): Promise<T> {
  const { resetBrandCache } = await import("./brand-profile.js");
  if (who === "brand") process.env["MUNIM_BRAND_DIR"] = brandDir;
  else delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
  return fn();
}

describe.skipIf(!LOCAL)("brand isolation on the shared database", () => {
  beforeAll(async () => {
    const { ensureBoardSchema, ensurePulseEntitySchema, ensureTargetSchema, ensureSsoSchema } = await import("./ensure-schema.js");
    await ensureSsoSchema();
    await ensureBoardSchema().catch(() => {});
    await ensureTargetSchema().catch(() => {});
    await ensurePulseEntitySchema().catch(() => {});
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env["MUNIM_BRAND_DIR"];
    else process.env["MUNIM_BRAND_DIR"] = saved;
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM pulse WHERE name LIKE $1`, [`iso-${RUN}-%`]);
    await pool.query(`DELETE FROM board WHERE client_id = $1`, [BRAND]);
    await pool.query(`DELETE FROM target WHERE client_id = $1`, [BRAND]);
    await pool.query(`DELETE FROM action_insight WHERE ledger_key LIKE $1`, [`%iso-${RUN}%`]);
    await pool.query(`DELETE FROM materialization_job WHERE canonical_key LIKE $1`, [`%iso-${RUN}%`]);
  });

  it("a brand writes its own client_id; the demo never lists the brand's pulses, boards or targets, nor the brand the demo's", async () => {
    const { createPulse, listPulses, getPulse } = await import("../features/pulse/pulse-store.js");
    const { seedBuiltinBoards, listBoards } = await import("../features/boards/board-store.js");
    const { setTarget, loadTargets, getAllTargets } = await import("../features/analytics/data/targets.js");

    const brandPulse = await as("brand", () => createPulse({ name: `iso-${RUN}-brand`, createdBy: "test" }));
    const demoPulse = await as("demo", () => createPulse({ name: `iso-${RUN}-demo`, createdBy: "test" }));
    expect(brandPulse && demoPulse).toBeTruthy();

    const { pool } = await import("@workspace/db");
    const { rows } = await pool.query(`SELECT name, client_id FROM pulse WHERE name LIKE $1 ORDER BY name`, [`iso-${RUN}-%`]);
    expect(rows).toEqual([
      { name: `iso-${RUN}-brand`, client_id: BRAND },
      { name: `iso-${RUN}-demo`, client_id: "default" },
    ]);

    const brandNames = (await as("brand", () => listPulses())).map((p) => p.name);
    const demoNames = (await as("demo", () => listPulses())).map((p) => p.name);
    expect(brandNames).toContain(`iso-${RUN}-brand`);
    expect(brandNames).not.toContain(`iso-${RUN}-demo`);
    expect(brandNames.every((n) => !n.startsWith("iso-") || n === `iso-${RUN}-brand`)).toBe(true);
    expect(demoNames).toContain(`iso-${RUN}-demo`);
    expect(demoNames).not.toContain(`iso-${RUN}-brand`);
    // by id, too
    expect(await as("demo", () => getPulse(brandPulse!.id))).toBeUndefined();
    expect(await as("brand", () => getPulse(demoPulse!.id))).toBeUndefined();

    await as("brand", () => seedBuiltinBoards());
    const brandBoards = await as("brand", () => listBoards({}));
    const { rows: brandRows } = await pool.query(`SELECT count(*)::int AS n FROM board WHERE client_id = $1`, [BRAND]);
    expect(brandRows[0].n).toBe(brandBoards.boards.length);
    const demoBoards = await as("demo", () => listBoards({}));
    const brandIds = new Set(brandBoards.boards.map((b) => b.id));
    expect(demoBoards.boards.some((b) => brandIds.has(b.id))).toBe(false);

    await as("brand", async () => {
      await setTarget({ metric: "revenue", entityId: "web", period: "2026-10", value: 123 });
      await loadTargets();
    });
    expect((await as("brand", async () => (await loadTargets(), getAllTargets()))).map((t) => t.storeId)).toEqual(["web"]);
    expect((await as("demo", async () => (await loadTargets(), getAllTargets()))).some((t) => t.value === 123 && t.storeId === "web")).toBe(false);
  });

  it("insight-ledger rows are namespaced, and each deployment reads only its own", async () => {
    const { syncHolisticItems, listInsightsForBoards } = await import("../features/actions/insight-ledger.js");
    const item = (title: string) => ({
      patternKey: `iso-${RUN}`, severity: "needs_look" as const, impactInr: 1000, title, body: "b", action: "a", contextLine: "c", why: "w", drivers: [],
    });
    const board = { slug: `iso-${RUN}-board`, title: "Iso", tile: "iso:tile" };
    await as("brand", () => syncHolisticItems(board, [item("BRAND FINDING")], { dataVersion: "v-brand", ms: 1 }));
    await as("demo", () => syncHolisticItems(board, [item("DEMO FINDING")], { dataVersion: "v-demo", ms: 1 }));
    const b = await as("brand", () => listInsightsForBoards([board.slug]));
    const d = await as("demo", () => listInsightsForBoards([board.slug]));
    expect(b.map((r) => r.title)).toEqual(["BRAND FINDING"]);
    expect(b[0]!.ledgerKey.startsWith(`brand:${BRAND}:`)).toBe(true);
    expect(d.map((r) => r.title)).toEqual(["DEMO FINDING"]);
    expect(d[0]!.ledgerKey.startsWith("brand:")).toBe(false);
  });

  it("a worker claims only its own deployment's jobs, and fails a job stamped for another brand", async () => {
    const { enqueueJob, claimNextJob } = await import("../features/materializations/store.js");
    const { jobBelongsHere } = await import("../features/materializations/worker.js");
    const { pool } = await import("@workspace/db");
    // Park every other queued job so this test only sees its own two.
    const { rows: parked } = await pool.query(
      `UPDATE materialization_job SET available_at = available_at + interval '100 years' WHERE status = 'queued' RETURNING id`,
    );
    try {
      await as("brand", () => enqueueJob({ kind: "noop", canonicalKey: `brand:${BRAND}:v3:iso-${RUN}`, dataVersion: "v1", descriptor: {} }));
      await as("demo", () => enqueueJob({ kind: "noop", canonicalKey: `digest-card:iso-${RUN}`, dataVersion: "v1", descriptor: {} }));
      const demoClaim = await as("demo", () => claimNextJob({ workerId: "demo-worker" }));
      const brandClaim = await as("brand", () => claimNextJob({ workerId: "brand-worker" }));
      expect(demoClaim?.canonicalKey).toBe(`digest-card:iso-${RUN}`);
      expect(brandClaim?.canonicalKey).toBe(`brand:${BRAND}:v3:iso-${RUN}`);
      expect((demoClaim!.descriptor as { brandId?: string }).brandId).toBe("demo");
      expect((brandClaim!.descriptor as { brandId?: string }).brandId).toBe(BRAND);
      // nothing else left for either
      expect(await as("demo", () => claimNextJob({ workerId: "demo-worker" }))).toBeNull();
      expect(await as("brand", () => claimNextJob({ workerId: "brand-worker" }))).toBeNull();
      // a key in our namespace but stamped for another brand is refused
      expect(await as("brand", async () => jobBelongsHere({ canonicalKey: `brand:${BRAND}:v3:x`, descriptor: { brandId: "t_other" } }))).toBe(false);
      expect(await as("demo", async () => jobBelongsHere({ canonicalKey: `brand:${BRAND}:v3:x`, descriptor: {} }))).toBe(false);
      expect(await as("demo", async () => jobBelongsHere({ canonicalKey: "digest-card:x", descriptor: { brandId: BRAND } }))).toBe(false);
    } finally {
      await pool.query(`UPDATE materialization_job SET available_at = available_at - interval '100 years' WHERE id = ANY($1::uuid[])`, [
        parked.map((r: { id: string }) => r.id),
      ]);
    }
  });

  it("a user is admitted only by their own brand's deployment", async () => {
    const { requireAuth } = await import("../features/auth/middleware.js");
    const { pool } = await import("@workspace/db");
    const mk = async (email: string, brandId: string | null, def: string | null) =>
      (
        await pool.query(
          `INSERT INTO users (email, password_hash, brand_id, default_brand_id) VALUES ($1, 'x', $2, $3)
           ON CONFLICT (email) DO UPDATE SET brand_id = EXCLUDED.brand_id, default_brand_id = EXCLUDED.default_brand_id RETURNING id`,
          [email, brandId, def],
        )
      ).rows[0].id as string;
    const owner = await mk(`iso-${RUN}-owner@test.local`, BRAND, null);
    const founder = await mk(`iso-${RUN}-founder@test.local`, null, BRAND);
    const demoUser = await mk(`iso-${RUN}-demo@test.local`, null, null);
    const status = (userId: string) =>
      new Promise<number>((resolve) => {
        const res = { status: (s: number) => ({ json: () => resolve(s) }) } as never;
        requireAuth({ session: { userId } } as never, res, () => resolve(200));
      });
    expect(await as("brand", () => status(owner))).toBe(200);
    expect(await as("brand", () => status(founder))).toBe(200); // default brand
    expect(await as("brand", () => status(demoUser))).toBe(403); // no brand: refused, never shown the brand
    expect(await as("demo", () => status(demoUser))).toBe(200);
    expect(await as("demo", () => status(owner))).toBe(403);
    await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`iso-${RUN}-%`]);
  });
});
