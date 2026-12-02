/**
 * Multi-brand tenant isolation through the REAL routes and a REAL Postgres.
 *
 * One API (MUNIM_BRANDS_ROOT) holding two brands, A and B, one user each.
 * Each user creates their own pulse, channel, subscription, board, digest
 * card, dictionary row and insight; then every list and by-id route on pulse,
 * channel, pulse_subscription, digest_*, metric_dictionary_entry, board and
 * action_insight is called as the OTHER brand's user and must never return,
 * change or send to the first brand's rows. Send paths must refuse another
 * brand's channel.
 *
 * Needs the app schema in a LOCAL Postgres (127.0.0.1:5444) — never Neon.
 * Skipped unless DATABASE_URL points there.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const RUN = Date.now().toString(36);
const A = `t_ra${RUN}`;
const B = `t_rb${RUN}`;

const root = mkdtempSync(path.join(tmpdir(), "munim-routes-"));
for (const id of [A, B]) {
  mkdirSync(path.join(root, id, "v3"), { recursive: true });
  writeFileSync(path.join(root, id, "brand.json"), JSON.stringify({ version: 1, brand_id: id, display_name: id.toUpperCase(), stores: [{ id: "web", name: "Online store", type: "online" }] }));
}

const env = { ...process.env };
process.env["MUNIM_BRANDS_ROOT"] = root;
delete process.env["MUNIM_BRAND_DIR"];
process.env["DELIVERY_SCHEDULER"] = "off";
process.env["ADMIN_EMAILS"] = `a-${RUN}@iso.test,b-${RUN}@iso.test`;

type Who = "a" | "b";
const users: Record<Who, string> = { a: "", b: "" };
const made: Record<Who, { pulse: string; channel: string; sub: string; board: string; boardSlug: string; card: string; dict: string; insightBoard: string }> = {
  a: {} as never,
  b: {} as never,
};
let app: express.Express;

describe.skipIf(!LOCAL)("multi-brand isolation through every route (local Postgres)", () => {
  beforeAll(async () => {
    const schema = await import("./ensure-schema.js");
    await schema.ensureSsoSchema();
    for (const f of [schema.ensureDeliverySchema, schema.ensureBoardSchema, schema.ensureBoardOwnershipSchema, schema.ensurePulseEntitySchema, schema.ensureDigestSchema, schema.ensureMetricDictionarySchema, schema.ensureRcaSchema]) {
      await f().catch(() => {});
    }
    const { resetBrandCache } = await import("./brand-profile.js");
    resetBrandCache();
    const { pool } = await import("@workspace/db");
    for (const [who, brand] of [["a", A], ["b", B]] as const) {
      const { rows } = await pool.query(
        `INSERT INTO users (email, password_hash, brand_id) VALUES ($1, 'x', $2) RETURNING id`,
        [`${who}-${RUN}@iso.test`, brand],
      );
      users[who] = rows[0].id;
    }

    const { default: router } = await import("../routes/index.js");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.header("x-test-user") as Who | undefined;
      (req as unknown as { session: Record<string, unknown> }).session = {
        userId: who ? users[who] : undefined,
        save: (cb: (e?: unknown) => void) => cb(),
      };
      next();
    });
    app.use("/api", router);

    // Each brand's own rows, created through its own user's requests.
    const { runWithBrand } = await import("./brand-context.js");
    const { syncHolisticItems } = await import("../features/actions/insight-ledger.js");
    const { seedMetricDictionary } = await import("../features/ask/index.js");
    for (const [who, brand] of [["a", A], ["b", B]] as const) {
      const as = (r: request.Test) => r.set("x-test-user", who);
      const pulse = await as(request(app).post("/api/pulses").send({ name: `iso-${RUN}-${who}-pulse` }));
      expect(pulse.status, JSON.stringify(pulse.body)).toBeLessThan(300);
      const channel = await as(
        request(app).post("/api/channels").send({ waJid: `iso${RUN}${who}@g.us`, displayName: `iso-${RUN}-${who}-channel`, functionTag: "ops", visibility: "team" }),
      );
      expect(channel.status, JSON.stringify(channel.body)).toBeLessThan(300);
      const sub = await as(
        request(app).post("/api/whatsapp/subscriptions").send({ reportType: "R1_MORNING", channelId: channel.body.id, scope: "network", scheduleCron: "30 7 * * *" }),
      );
      expect(sub.status, JSON.stringify(sub.body)).toBeLessThan(300);
      const board = await as(request(app).post("/api/boards").send({ title: `iso-${RUN}-${who}-board`, visibility: "public" }));
      expect(board.status, JSON.stringify(board.body)).toBeLessThan(300);
      const { rows: cardRows } = await pool.query(
        `INSERT INTO digest_card (pulse_id, run_at, business_date, title, value)
         VALUES ($1, now(), to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')::date, $2, '₹1') RETURNING id`,
        [pulse.body.id, `iso-${RUN}-${who}-digest`],
      );
      await as(request(app).post(`/api/pulses/${pulse.body.id}/subscribe`));
      await runWithBrand(brand, async () => {
        await seedMetricDictionary();
        await syncHolisticItems(
          { slug: "network-pulse", title: "Sales", tile: "network-pulse:x" },
          [{ patternKey: `iso-${RUN}`, severity: "needs_look", impactInr: 1, title: `iso-${RUN}-${who}-insight`, body: "b", action: "a", contextLine: "c", why: "w", drivers: [] }],
          { dataVersion: `v-${who}`, ms: 1 },
        );
      });
      const { rows: dictRows } = await pool.query(
        `SELECT id FROM metric_dictionary_entry WHERE client_id = $1 ORDER BY metric_table, metric_name LIMIT 1`,
        [brand],
      );
      made[who] = {
        pulse: pulse.body.id,
        channel: channel.body.id,
        sub: sub.body.id ?? sub.body.subscription?.id,
        board: board.body.id,
        boardSlug: board.body.slug,
        card: cardRows[0].id,
        dict: dictRows[0].id,
        insightBoard: "network-pulse",
      };
    }
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM digest_card WHERE title LIKE $1`, [`iso-${RUN}-%`]);
    await pool.query(`DELETE FROM digest_subscription WHERE user_id = ANY($1::uuid[])`, [Object.values(users)]);
    await pool.query(`DELETE FROM pulse_subscription WHERE client_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM pulse WHERE client_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM channel WHERE client_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM board WHERE client_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM metric_dictionary_entry WHERE client_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM action_insight WHERE ledger_key LIKE ANY($1)`, [[`brand:${A}:%`, `brand:${B}:%`]]);
    await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`%-${RUN}@iso.test`]);
    process.env = env;
  });

  const as = (who: Who, r: request.Test) => r.set("x-test-user", who);
  const other = (who: Who): Who => (who === "a" ? "b" : "a");
  const names = (body: unknown): string => JSON.stringify(body);

  for (const who of ["a", "b"] as const) {
    const them = other(who);
    describe(`as brand ${who.toUpperCase()}`, () => {
      it("lists only its own pulses; another brand's pulse is not found by id", async () => {
        const list = await as(who, request(app).get("/api/pulses"));
        expect(names(list.body)).toContain(`iso-${RUN}-${who}-pulse`);
        expect(names(list.body)).not.toContain(`iso-${RUN}-${them}-pulse`);
        const theirs = made[them].pulse;
        expect((await as(who, request(app).get(`/api/pulses/${theirs}`))).status).toBe(404);
        expect((await as(who, request(app).patch(`/api/pulses/${theirs}`).send({ name: "hijack" }))).status).toBe(404);
        expect((await as(who, request(app).delete(`/api/pulses/${theirs}`))).status).toBe(404);
        expect((await as(who, request(app).post(`/api/pulses/${theirs}/subscribe`))).status).toBe(404);
        expect((await as(who, request(app).post(`/api/pulses/${theirs}/test-send`))).status).toBe(404);
      });

      it("the digest catalogue, board and log hold only its own pulses and cards", async () => {
        const cat = await as(who, request(app).get("/api/pulses/subscriptions"));
        expect(names(cat.body)).not.toContain(`iso-${RUN}-${them}-pulse`);
        const digest = await as(who, request(app).get("/api/digest"));
        expect(names(digest.body)).toContain(`iso-${RUN}-${who}-digest`);
        expect(names(digest.body)).not.toContain(`iso-${RUN}-${them}`);
        const log = await as(who, request(app).get("/api/digest/archive?days=2"));
        expect(names(log.body)).not.toContain(`iso-${RUN}-${them}`);
        expect((await as(who, request(app).post(`/api/digest/cards/${made[them].card}/disposition`).send({ state: "read" }))).status).toBe(404);
        expect((await as(who, request(app).post(`/api/digest/cards/${made[them].card}/resolve`))).status).toBe(404);
      });

      it("lists, edits and deletes only its own channels", async () => {
        const list = await as(who, request(app).get("/api/channels"));
        expect(names(list.body)).toContain(`iso-${RUN}-${who}-channel`);
        expect(names(list.body)).not.toContain(`iso-${RUN}-${them}-channel`);
        const theirs = made[them].channel;
        expect((await as(who, request(app).patch(`/api/channels/${theirs}`).send({ displayName: "hijack" }))).status).toBe(404);
        expect((await as(who, request(app).delete(`/api/channels/${theirs}`))).status).toBe(404);
        // re-registering their group neither succeeds nor names their channel
        const dupe = await as(who, request(app).post("/api/channels").send({ waJid: `iso${RUN}${them}@g.us`, displayName: "x", functionTag: "ops" }));
        expect(dupe.status).toBe(409);
        expect(dupe.body.channelId).toBeUndefined();
      });

      it("lists and edits only its own subscriptions, and never subscribes another brand's channel", async () => {
        for (const route of ["/api/whatsapp/subscriptions", "/api/whatsapp/subscriptions/matrix", "/api/whatsapp/subscriptions/suggestions?reportType=R1_MORNING", "/api/whatsapp/subscriptions/for-pulse?reportType=R1_MORNING", "/api/whatsapp/subscriptions/delivery-log"]) {
          const r = await as(who, request(app).get(route));
          expect(r.status, route).toBeLessThan(500);
          expect(names(r.body), route).not.toContain(made[them].channel);
          expect(names(r.body), route).not.toContain(String(made[them].sub));
          expect(names(r.body), route).not.toContain(`iso-${RUN}-${them}-channel`);
        }
        const theirs = made[them].sub;
        await as(who, request(app).patch(`/api/whatsapp/subscriptions/${theirs}`).send({ enabled: false }));
        await as(who, request(app).delete(`/api/whatsapp/subscriptions/${theirs}`));
        const { pool } = await import("@workspace/db");
        const { rows } = await pool.query(`SELECT enabled FROM pulse_subscription WHERE id = $1`, [theirs]);
        expect(rows[0]?.enabled).toBe(true); // untouched
        const sub = await as(who, request(app).post("/api/whatsapp/subscriptions").send({ reportType: "R1_MORNING", channelId: made[them].channel, scope: "network", scheduleCron: "30 7 * * *" }));
        expect(sub.status).toBe(400);
        const act = await as(who, request(app).post("/api/whatsapp/subscriptions/activate").send({ reportType: "R1_MORNING", channelIds: [made[them].channel], time: "07:30", days: "*" }));
        expect(act.status).toBe(400);
      });

      it("never sets another brand's channel as a recipient", async () => {
        const r = await as(who, request(app).put(`/api/pulses/${made[who].pulse}/recipients`).send({ channelIds: [made[them].channel] }));
        expect(r.status).toBeGreaterThanOrEqual(400);
      });

      it("lists and opens only its own boards", async () => {
        const list = await as(who, request(app).get("/api/boards"));
        expect(names(list.body)).toContain(`iso-${RUN}-${who}-board`);
        expect(names(list.body)).not.toContain(`iso-${RUN}-${them}-board`);
        expect((await as(who, request(app).get(`/api/boards/${made[them].board}`))).status).toBe(404);
        expect((await as(who, request(app).get(`/api/boards/${made[them].boardSlug}`))).status).toBe(404);
        expect((await as(who, request(app).patch(`/api/boards/${made[them].board}`).send({ title: "hijack" }))).status).toBe(404);
      });

      it("reads and edits only its own metric dictionary", async () => {
        const dict = await as(who, request(app).get("/api/semantic-layer/dictionary"));
        expect(dict.status).toBe(200);
        expect(names(dict.body)).not.toContain(made[them].dict);
        expect(names(dict.body)).toContain(made[who].dict);
        expect((await as(who, request(app).patch(`/api/semantic-layer/dictionary/${made[them].dict}`).send({ label: "hijack" }))).status).toBe(404);
        expect((await as(who, request(app).get(`/api/semantic-layer/dictionary/${made[them].dict}/history`))).status).toBe(404);
      });

      it("reads only its own insight-ledger rows", async () => {
        const r = await as(who, request(app).get(`/api/actions/insights?board=${made[who].insightBoard}`));
        expect(r.status).toBe(200);
        expect(names(r.body)).toContain(`iso-${RUN}-${who}-insight`);
        expect(names(r.body)).not.toContain(`iso-${RUN}-${them}-insight`);
      });
    });
  }

  it("the rows themselves carry each brand's own client_id — never 'default'", async () => {
    const { pool } = await import("@workspace/db");
    for (const t of ["pulse", "channel", "pulse_subscription", "board", "metric_dictionary_entry"]) {
      const { rows } = await pool.query(`SELECT DISTINCT client_id FROM ${t} WHERE client_id = ANY($1)`, [[A, B]]);
      expect(rows.map((r: { client_id: string }) => r.client_id).sort(), t).toEqual([A, B].sort());
    }
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pulse WHERE name LIKE $1 AND client_id = 'default'`, [`iso-${RUN}-%`]);
    expect(rows[0].n).toBe(0);
  });
});
