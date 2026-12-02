/**
 * A board sign-in survives a restart of the API.
 *
 * Signs in through the real d2c route (GET /api/auth/sso, real nonce and user
 * store) on one app, then throws that app away and boots a second one from
 * fresh modules: new pools, new session store, empty in-process caches, as a
 * Fly stop/start or `fly secrets set` release does. The cookie from the first
 * app must still pass requireAuth on the second, as the same user and brand.
 * With a different SESSION_SECRET it must not (why that secret is a Fly
 * secret and never made at boot).
 *
 * Needs the app schema in a LOCAL Postgres (127.0.0.1:5444) — never Neon.
 * Skipped unless DATABASE_URL points there.
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const RUN = Date.now().toString(36);
const BRAND = `t_sr${RUN}`;
const EMAIL = `owner-${RUN}@restart.test`;
const SESSION_SECRET = `session-secret-${RUN}-stable-across-boots`;
const SSO_SECRET = `sso-secret-${RUN}`;
const AUD = "http://board.restart.test";

const root = mkdtempSync(path.join(tmpdir(), "munim-restart-"));
mkdirSync(path.join(root, BRAND, "v3"), { recursive: true });
writeFileSync(
  path.join(root, BRAND, "brand.json"),
  JSON.stringify({ version: 1, brand_id: BRAND, display_name: "Restart Brand", stores: [{ id: "web", name: "Online store", type: "online" }] }),
);

const env = { ...process.env };
process.env["MUNIM_BRANDS_ROOT"] = root;
delete process.env["MUNIM_BRAND_DIR"];
process.env["MUNIM_SSO_SECRET"] = SSO_SECRET;
process.env["MUNIM_PUBLIC_URL"] = AUD;

type Pool = { end(): Promise<void>; query(q: string, p?: unknown[]): Promise<{ rows: any[] }> };
const pools: Pool[] = [];

/** One process's worth of app: every module loaded fresh, as after a restart. */
async function boot(secret = SESSION_SECRET): Promise<Express> {
  vi.resetModules();
  const db = await import("@workspace/db");
  pools.push(db.pool as unknown as Pool, db.criticalPool as unknown as Pool);
  const { sessionMiddleware } = await import("./session.js");
  const { requireAuth } = await import("../features/auth/index.js");
  const { ssoHandler } = await import("../features/auth/sso.js");
  const { currentBrandId } = await import("./brand-context.js");
  const app = express();
  app.use(cookieParser(secret));
  app.use(sessionMiddleware({ pool: db.criticalPool, secret, secure: false, prune: false }));
  app.get("/api/auth/sso", ssoHandler());
  app.get("/api/whoami", requireAuth, (req, res) => {
    res.json({ userId: req.session.userId, brand: currentBrandId() });
  });
  return app;
}

function ssoToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      v: 1, iss: "munim-d2c", aud: AUD, sub: `u_${RUN}`, email: EMAIL, org_id: `o_${RUN}`,
      brand_id: BRAND, role: "admin", store_scope: null, iat: now, exp: now + 60, nonce: `restart_${RUN}_nonce`,
    }),
  ).toString("base64url");
  return `${body}.${createHmac("sha256", SSO_SECRET).update(body).digest("base64url")}`;
}

describe.skipIf(!LOCAL)("a board sign-in survives an API restart (local Postgres)", () => {
  let cookie = "";
  let userId = "";

  beforeAll(async () => {
    const { ensureSsoSchema } = await import("./ensure-schema.js");
    await ensureSsoSchema();
  }, 60_000);

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    pools.push(pool as unknown as Pool);
    if (userId) await pool.query(`DELETE FROM user_sessions WHERE sess LIKE $1`, [`%${userId}%`]);
    await pool.query(`DELETE FROM users WHERE email = $1`, [EMAIL]);
    await Promise.all([...new Set(pools)].map((p) => p.end().catch(() => {})));
    process.env = env;
  });

  it("signs in through d2c on the first boot", async () => {
    const first = await boot();
    const res = await request(first).get("/api/auth/sso").query({ token: ssoToken() });
    expect(res.status, res.text).toBe(302);
    cookie = String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    expect(cookie).toMatch(/^connect\.sid=s%3A/);

    const me = await request(first).get("/api/whoami").set("Cookie", cookie);
    expect(me.status, me.text).toBe(200);
    expect(me.body.brand).toBe(BRAND);
    userId = me.body.userId;
  }, 60_000);

  it("the same cookie authenticates on a freshly booted app", async () => {
    expect(cookie).not.toBe("");
    const second = await boot();
    const me = await request(second).get("/api/whoami").set("Cookie", cookie);
    expect(me.status, me.text).toBe(200);
    expect(me.body).toEqual({ userId, brand: BRAND });
  }, 60_000);

  it("a different SESSION_SECRET signs everyone out (keep the Fly secret stable)", async () => {
    const rotated = await boot(`${SESSION_SECRET}-rotated`);
    const me = await request(rotated).get("/api/whoami").set("Cookie", cookie);
    expect(me.status).toBe(401);
  }, 60_000);
});
