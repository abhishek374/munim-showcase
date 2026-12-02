/**
 * Brand isolation through the REAL routes on the SHARED database: the same
 * API code run as a brand deployment (dev: MUNIM_BRAND_DIR) and as the demo
 * (prod), in turn, against one Postgres. The brand deployment must never list,
 * open, subscribe to, rebuild or overwrite the demo's digest, channels,
 * subscriptions or dictionary — and the reverse.
 *
 * LOCAL Postgres only (127.0.0.1:5444), never Neon; skipped otherwise.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const RUN = Date.now().toString(36);
const BRAND = `t_rt${RUN}`;
const root = mkdtempSync(path.join(tmpdir(), "munim-iso-routes-"));
const brandDir = path.join(root, BRAND);
mkdirSync(path.join(brandDir, "v3"), { recursive: true });
writeFileSync(path.join(brandDir, "brand.json"), JSON.stringify({ version: 1, brand_id: BRAND, display_name: "RT", stores: [{ id: "web", name: "Online store", type: "online" }] }));

const saved = { ...process.env };
process.env["DELIVERY_SCHEDULER"] = "off";
process.env["ADMIN_API_TOKEN"] = "iso-admin";

type Who = "brand" | "demo";
const ids: Record<string, string> = {};
let app: express.Express;

async function deploy(who: Who) {
  const { resetBrandCache } = await import("./brand-profile.js");
  if (who === "brand") process.env["MUNIM_BRAND_DIR"] = brandDir;
  else delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
}
/** A request as `who`'s user against `who`'s deployment. */
async function call(who: Who, r: (a: request.SuperTest<request.Test>) => request.Test) {
  await deploy(who);
  return r(request(app) as never).set("x-test-user", who);
}

describe.skipIf(!LOCAL)("brand isolation through the routes (shared database)", () => {
  beforeAll(async () => {
    const schema = await import("./ensure-schema.js");
    await schema.ensureSsoSchema();
    const { pool } = await import("@workspace/db");
    for (const [who, brand] of [["brand", BRAND], ["demo", null]] as const) {
      const { rows } = await pool.query(`INSERT INTO users (email, password_hash, brand_id) VALUES ($1, 'x', $2) RETURNING id`, [`${who}-${RUN}@rt.test`, brand]);
      ids[`user_${who}`] = rows[0].id;
    }
    const { default: router } = await import("../routes/index.js");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.header("x-test-user") as Who | undefined;
      (req as unknown as { session: Record<string, unknown> }).session = { userId: who ? ids[`user_${who}`] : undefined, save: (cb: (e?: unknown) => void) => cb() };
      next();
    });
    app.use("/api", router);

    // The demo's rows, written through the demo deployment: a digest-capable
    // pulse with a built card, a channel, a subscription, its dictionary.
    for (const who of ["demo", "brand"] as const) {
      const pulse = await call(who, (a) => a.post("/api/pulses").send({ name: `rt-${RUN}-${who}-pulse` }));
      expect(pulse.status, JSON.stringify(pulse.body)).toBeLessThan(300);
      ids[`pulse_${who}`] = pulse.body.id;
      const channel = await call(who, (a) => a.post("/api/channels").send({ waJid: `rt${RUN}${who}@g.us`, displayName: `rt-${RUN}-${who}-channel`, functionTag: "ops", visibility: "team" }));
      expect(channel.status, JSON.stringify(channel.body)).toBeLessThan(300);
      ids[`channel_${who}`] = channel.body.id;
      const sub = await call(who, (a) => a.post("/api/whatsapp/subscriptions").send({ reportType: "R1_MORNING", channelId: channel.body.id, scope: "network", scheduleCron: "30 7 * * *" }));
      expect(sub.status, JSON.stringify(sub.body)).toBeLessThan(300);
      ids[`sub_${who}`] = sub.body.id;
      // a report card makes the pulse digest-capable
      await pool.query(`INSERT INTO pulse_card (pulse_id, kind, title, report_type, "order") VALUES ($1, 'report', 'Morning', 'R1_MORNING', 0)`, [pulse.body.id]);
      const { rows } = await pool.query(
        `INSERT INTO digest_card (pulse_id, run_at, business_date, title, value)
         VALUES ($1, now(), current_date, $2, $3) RETURNING id`,
        [pulse.body.id, `rt-${RUN}-${who}-digest`, who === "demo" ? "DEMO-FIGURE" : "BRAND-FIGURE"],
      );
      ids[`card_${who}`] = rows[0].id;
      await deploy(who);
      const { seedMetricDictionary } = await import("../features/ask/index.js");
      await seedMetricDictionary();
      const { rows: d } = await pool.query(`SELECT id FROM metric_dictionary_entry WHERE client_id = $1 LIMIT 1`, [who === "demo" ? "default" : BRAND]);
      ids[`dict_${who}`] = d[0].id;
    }
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM digest_card WHERE pulse_id = ANY($1::uuid[])`, [[ids["pulse_demo"], ids["pulse_brand"]]]);
    await pool.query(`DELETE FROM digest_subscription WHERE user_id = ANY($1::uuid[])`, [[ids["user_demo"], ids["user_brand"]]]);
    await pool.query(`DELETE FROM pulse_subscription WHERE id = ANY($1::uuid[])`, [[ids["sub_demo"], ids["sub_brand"]]]);
    await pool.query(`DELETE FROM pulse WHERE id = ANY($1::uuid[])`, [[ids["pulse_demo"], ids["pulse_brand"]]]);
    await pool.query(`DELETE FROM channel WHERE id = ANY($1::uuid[])`, [[ids["channel_demo"], ids["channel_brand"]]]);
    await pool.query(`DELETE FROM metric_dictionary_entry WHERE client_id = $1`, [BRAND]);
    await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`%-${RUN}@rt.test`]);
    process.env = saved;
  });

  it("F1: the digest catalogue never lists the other deployment's pulses, and subscribe 404s them", async () => {
    for (const [who, them] of [["brand", "demo"], ["demo", "brand"]] as const) {
      const cat = await call(who, (a) => a.get("/api/pulses/subscriptions"));
      expect(cat.status).toBe(200);
      expect(JSON.stringify(cat.body)).not.toContain(`rt-${RUN}-${them}-pulse`);
      expect((await call(who, (a) => a.post(`/api/pulses/${ids[`pulse_${them}`]}/subscribe`))).status).toBe(404);
      expect((await call(who, (a) => a.delete(`/api/pulses/${ids[`pulse_${them}`]}/subscribe`))).status).toBe(404);
    }
  });

  it("F1: a brand user's refresh never rebuilds — or overwrites — the demo's digest card", async () => {
    const { pool } = await import("@workspace/db");
    // Even a stale subscription row pointing at the demo's pulse is ignored.
    await pool.query(`INSERT INTO digest_subscription (user_id, pulse_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [ids["user_brand"], ids["pulse_demo"]]);
    const refresh = await call("brand", (a) => a.post("/api/digest/refresh"));
    expect(refresh.status).toBe(200);
    // Only its own pulse (creating a pulse subscribes its creator) — not the demo's.
    expect(refresh.body.total).toBe(1);
    await deploy("brand");
    const { getSubscribedPulseIds } = await import("../features/digest/index.js");
    expect(await getSubscribedPulseIds(ids["user_brand"]!)).toEqual([ids["pulse_brand"]]);
    await deploy("brand");
    const { triggerDigestNow } = await import("../features/digest/index.js");
    // Not even attempted: no data is read for the demo's card on a brand deployment.
    const realFetch = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      reads += 1;
      return realFetch(...args);
    }) as typeof fetch;
    try {
      expect(await triggerDigestNow(ids["pulse_demo"]!)).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(reads).toBe(0);
    const { rows } = await pool.query(`SELECT value FROM digest_card WHERE id = $1`, [ids["card_demo"]]);
    expect(rows[0].value).toBe("DEMO-FIGURE");
    const board = await call("brand", (a) => a.get("/api/digest"));
    expect(JSON.stringify(board.body)).not.toContain("DEMO-FIGURE");
    expect((await call("brand", (a) => a.post(`/api/digest/cards/${ids["card_demo"]}/disposition`).send({ state: "read" }))).status).toBe(404);
  });

  it("F2: channels, duplicate checks and subscription lists are scoped", async () => {
    for (const [who, them] of [["brand", "demo"], ["demo", "brand"]] as const) {
      const ch = await call(who, (a) => a.get("/api/channels"));
      expect(JSON.stringify(ch.body)).toContain(`rt-${RUN}-${who}-channel`);
      expect(JSON.stringify(ch.body)).not.toContain(`rt-${RUN}-${them}-channel`);
      const dupe = await call(who, (a) => a.post("/api/channels").send({ waJid: `rt${RUN}${them}@g.us`, displayName: "x", functionTag: "ops" }));
      expect(dupe.status).toBe(409);
      expect(dupe.body.channelId).toBeUndefined();
      expect((await call(who, (a) => a.patch(`/api/channels/${ids[`channel_${them}`]}`).send({ displayName: "hijack" }))).status).toBe(404);
      for (const route of ["/api/whatsapp/subscriptions", "/api/whatsapp/subscriptions/matrix", "/api/whatsapp/subscriptions/suggestions?reportType=R1_MORNING"]) {
        const r = await call(who, (a) => a.get(route));
        expect(JSON.stringify(r.body), route).not.toContain(ids[`sub_${them}`]!);
        expect(JSON.stringify(r.body), route).not.toContain(ids[`channel_${them}`]!);
      }
    }
  });

  it("F2: the metric dictionary is per deployment, and edits by id 404 the other's rows", async () => {
    for (const [who, them] of [["brand", "demo"], ["demo", "brand"]] as const) {
      const dict = await call(who, (a) => a.get("/api/semantic-layer/dictionary"));
      expect(JSON.stringify(dict.body)).toContain(ids[`dict_${who}`]!);
      expect(JSON.stringify(dict.body)).not.toContain(ids[`dict_${them}`]!);
      expect((await call(who, (a) => a.patch(`/api/semantic-layer/dictionary/${ids[`dict_${them}`]}`).send({ label: "hijack" }))).status).toBe(404);
    }
  });

  it("F4: /api/auth/users needs a session and lists only this deployment's users", async () => {
    await deploy("brand");
    expect((await request(app).get("/api/auth/users")).status).toBe(401);
    const b = await call("brand", (a) => a.get("/api/auth/users"));
    expect(b.status).toBe(200);
    const emails = (b.body as { email: string }[]).map((u) => u.email);
    expect(emails).toContain(`brand-${RUN}@rt.test`);
    expect(emails).not.toContain(`demo-${RUN}@rt.test`);
    const d = await call("demo", (a) => a.get("/api/auth/users"));
    expect((d.body as { email: string }[]).map((u) => u.email)).not.toContain(`brand-${RUN}@rt.test`);
  });

  it("F4: the admin user-brand endpoint takes only this deployment's brand, the demo or null", async () => {
    const post = (who: Who, defaultBrandId: unknown) =>
      call(who, (a) => a.post("/api/auth/admin/user-brand").set("X-Admin-Token", "iso-admin").send({ email: `demo-${RUN}@rt.test`, defaultBrandId }));
    expect((await post("brand", "t_nonexistent")).status).toBe(400);
    expect((await post("brand", "default")).status).toBe(400);
    expect((await post("demo", BRAND)).status).toBe(400); // the demo deployment does not serve the brand
    const ok = await post("brand", BRAND);
    expect(ok.status).toBe(200);
    expect(ok.body.belongsTo).toBe(BRAND);
    const back = await post("brand", "demo");
    expect(back.status).toBe(200);
    expect(back.body.belongsTo).toBe("demo");
    await deploy("brand");
    expect((await request(app).post("/api/auth/admin/user-brand").send({ email: "x", defaultBrandId: null })).status).toBe(401);
  });

  it("F4: a job that is not this deployment's is released untouched — never failed, never computed", async () => {
    const { pool } = await import("@workspace/db");
    const { releaseJob } = await import("../features/materializations/store.js");
    const { rows } = await pool.query(
      `INSERT INTO materialization_job (kind, canonical_key, data_version, descriptor, priority, status, attempts, lease_owner, lease_expires_at, started_at)
       VALUES ('v3-endpoint', $1, 'v1', '{"brandId":"demo"}', 5, 'running', 1, 'other-worker', now() + interval '1 minute', now()) RETURNING id`,
      [`v3:rt-${RUN}`],
    );
    const released = await releaseJob({ id: rows[0].id, leaseOwner: "other-worker", attempts: 1 } as never);
    expect(released).toBe(true);
    const { rows: after } = await pool.query(`SELECT status, attempts, last_error, lease_owner FROM materialization_job WHERE id = $1`, [rows[0].id]);
    expect(after[0]).toEqual({ status: "queued", attempts: 0, last_error: null, lease_owner: null });
    await pool.query(`DELETE FROM materialization_job WHERE id = $1`, [rows[0].id]);
  });
});
