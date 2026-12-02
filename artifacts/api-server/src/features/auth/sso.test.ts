/**
 * GET /api/auth/sso — sign-in from d2c. A valid token starts a session and redirects to "/";
 * a bad signature, an expired or over-long token, a reused nonce, another board's audience
 * and another brand are refused with a plain page linking back to d2c; with
 * MUNIM_SSO_SECRET unset the route is a 404. No database: the nonce and user store is an
 * in-memory stand-in for sso-store.ts.
 */
import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkSsoToken, resetSsoLimitForTests, ssoHandler, type SsoPayload, type SsoStore } from "./sso.js";

// Shared test vector: the SAME payload, secret and token are in d2c's
// apps/api/src/features/munim/munim.test.ts, which signs this payload to exactly this
// token. If either side changes how a token is built or read, one of the two tests fails.
const VECTOR_SECRET = "shared-vector-secret";
const VECTOR_PAYLOAD: SsoPayload = {
  v: 1,
  iss: "munim-d2c",
  aud: "https://munim-pilot.example",
  sub: "u_vector",
  email: "owner@example.com",
  name: "Owner",
  org_id: "o_vector",
  brand_id: "t_pilot",
  role: "viewer",
  store_scope: null,
  iat: 1790000000,
  exp: 1790000060,
  nonce: "n_vector_0001",
};
const VECTOR_TOKEN =
  "eyJ2IjoxLCJpc3MiOiJtdW5pbS1kMmMiLCJhdWQiOiJodHRwczovL211bmltLWdvb2RndWRpLmV4YW1wbGUiLCJzdWIiOiJ1X3ZlY3RvciIsImVtYWlsIjoib3duZXJAZXhhbXBsZS5jb20iLCJuYW1lIjoiT3duZXIiLCJvcmdfaWQiOiJvX3ZlY3RvciIsImJyYW5kX2lkIjoidF9nb29kZ3VkaSIsInJvbGUiOiJ2aWV3ZXIiLCJzdG9yZV9zY29wZSI6bnVsbCwiaWF0IjoxNzkwMDAwMDAwLCJleHAiOjE3OTAwMDAwNjAsIm5vbmNlIjoibl92ZWN0b3JfMDAwMSJ9.J3Ay_dqQYfuIrUigwM4ZGnmoHJeRRuFdthLRLRhCy_g";

const SECRET = "munim-sso-test-secret";
const AUD = "https://munim-pilot.example";
const BRAND = "t_pilot";
const NOW = 1_790_000_010_000; // ms, 10 s after the vector's iat

function sign(p: SsoPayload, secret = SECRET): string {
  const body = Buffer.from(JSON.stringify(p)).toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

let n = 0;
function payload(over: Partial<SsoPayload> = {}): SsoPayload {
  n += 1;
  return { ...VECTOR_PAYLOAD, sub: "u_1", email: "Owner@Brand.in", role: "admin", nonce: `nonce_${n}_abcdef`, ...over };
}

function memoryStore() {
  const nonces = new Set<string>();
  const users = new Map<string, string>();
  const brands = new Map<string, string>();
  const roles = new Map<string, string>();
  const store: SsoStore = {
    async consumeNonce(nonce) {
      if (nonces.has(nonce)) return false;
      nonces.add(nonce);
      return true;
    },
    async upsertUserByEmail(email) {
      if (!users.has(email)) users.set(email, `user-${users.size + 1}`);
      return users.get(email)!;
    },
    async assignBrand(userId, brandId) {
      const had = brands.get(userId);
      if (had && had !== brandId) return false;
      brands.set(userId, brandId);
      return true;
    },
    async setBrandRole(userId, role) {
      roles.set(userId, role);
    },
  };
  return { store, nonces, users, brands, roles };
}

/** The app as mounted (/api/auth/sso), with a stand-in express-session. */
function app(store: SsoStore) {
  const sessions: Record<string, unknown>[] = [];
  const a = express();
  a.use((req, _res, next) => {
    const s: Record<string, unknown> = {
      regenerate: (cb: (err?: unknown) => void) => {
        s["regenerated"] = true;
        cb();
      },
      save: (cb: (err?: unknown) => void) => {
        s["saved"] = true;
        cb();
      },
    };
    sessions.push(s);
    (req as any).session = s;
    next();
  });
  a.get("/api/auth/sso", ssoHandler({ store, now: () => NOW }));
  return { app: a, sessions };
}

const ENV = ["MUNIM_SSO_SECRET", "MUNIM_BRAND_ID", "MUNIM_PUBLIC_URL", "MUNIM_D2C_URL"] as const;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env["MUNIM_SSO_SECRET"] = SECRET;
  process.env["MUNIM_BRAND_ID"] = BRAND;
  process.env["MUNIM_PUBLIC_URL"] = AUD;
  process.env["MUNIM_D2C_URL"] = "https://d2c.example/app";
  resetSsoLimitForTests();
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("shared test vector", () => {
  it("verifies the token d2c's test signs, to exactly the same payload", () => {
    const r = checkSsoToken(VECTOR_TOKEN, { secret: VECTOR_SECRET, audience: AUD, brandId: BRAND, nowMs: NOW });
    expect(r).toEqual({ ok: true, payload: VECTOR_PAYLOAD });
    expect(sign(VECTOR_PAYLOAD, VECTOR_SECRET)).toBe(VECTOR_TOKEN);
    expect(checkSsoToken(VECTOR_TOKEN, { secret: "wrong", audience: AUD, brandId: BRAND, nowMs: NOW })).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("GET /api/auth/sso", () => {
  it("a valid token upserts the user by email, starts a session and redirects to /", async () => {
    const m = memoryStore();
    const { app: a, sessions } = app(m.store);
    const res = await request(a).get("/api/auth/sso").query({ token: sign(payload()) });
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    expect(m.users.get("owner@brand.in")).toBe("user-1");
    expect(sessions.at(-1)).toMatchObject({ userId: "user-1", regenerated: true, saved: true });

    // The same person again (new link) is the same Munim user.
    await request(a).get("/api/auth/sso").query({ token: sign(payload({ email: "owner@brand.in" })) });
    expect(m.users.size).toBe(1);
    expect(sessions.at(-1)).toMatchObject({ userId: "user-1" });
  });

  it("stores the d2c role for the user's brand on every sign-in — admin, then viewer (two-tier admin)", async () => {
    const m = memoryStore();
    const { app: a } = app(m.store);
    await request(a).get("/api/auth/sso").query({ token: sign(payload({ role: "admin" })) });
    expect(m.roles.get("user-1")).toBe("admin");
    // Lowered in d2c: the next sign-in lowers it here too.
    await request(a).get("/api/auth/sso").query({ token: sign(payload({ role: "viewer" })) });
    expect(m.roles.get("user-1")).toBe("viewer");
  });

  it("a reused nonce is refused", async () => {
    const m = memoryStore();
    const { app: a, sessions } = app(m.store);
    const token = sign(payload());
    expect((await request(a).get("/api/auth/sso").query({ token })).status).toBe(302);
    const again = await request(a).get("/api/auth/sso").query({ token });
    expect(again.status).toBe(401);
    expect(again.text).toContain("already been used");
    expect(sessions.at(-1)!["userId"]).toBeUndefined();
  });

  const refused: [string, () => string, string][] = [
    ["a bad signature", () => sign(payload(), "not-the-secret"), "not valid"],
    ["a tampered payload", () => {
      const [, mac] = sign(payload()).split(".");
      return `${Buffer.from(JSON.stringify(payload({ email: "attacker@x.in" }))).toString("base64url")}.${mac}`;
    }, "not valid"],
    ["an expired token", () => sign(payload({ iat: NOW / 1000 - 130, exp: NOW / 1000 - 10 })), "expired"],
    ["a token living longer than 120 s", () => sign(payload({ iat: NOW / 1000, exp: NOW / 1000 + 121 })), "not valid"],
    ["a token from the future", () => sign(payload({ iat: NOW / 1000 + 60, exp: NOW / 1000 + 120 })), "expired"],
    ["another brand", () => sign(payload({ brand_id: "t_other" })), "different brand"],
    ["another board's audience", () => sign(payload({ aud: "https://another-board.example" })), "different board"],
    ["another issuer", () => sign(payload({ iss: "someone" as "munim-d2c" })), "not valid"],
    ["garbage", () => "not-a-token", "not valid"],
  ];
  for (const [what, token, says] of refused) {
    it(`refuses ${what} with a plain page linking back to d2c`, async () => {
      const m = memoryStore();
      const { app: a, sessions } = app(m.store);
      const res = await request(a).get("/api/auth/sso").query({ token: token() });
      expect(res.status).toBe(401);
      expect(res.headers["content-type"]).toMatch(/html/);
      expect(res.text).toContain(says);
      expect(res.text).toContain('href="https://d2c.example/app"');
      expect(m.users.size).toBe(0);
      expect(sessions.at(-1)!["userId"]).toBeUndefined();
    });
  }

  it("is a 404 when MUNIM_SSO_SECRET is unset, whatever the token", async () => {
    delete process.env["MUNIM_SSO_SECRET"];
    const m = memoryStore();
    const res = await request(app(m.store).app).get("/api/auth/sso").query({ token: sign(payload()) });
    expect(res.status).toBe(404);
    expect(m.users.size).toBe(0);
    expect(m.nonces.size).toBe(0);
  });

  it("refuses everything when the instance has no brand configured", async () => {
    delete process.env["MUNIM_BRAND_ID"];
    const m = memoryStore();
    const res = await request(app(m.store).app).get("/api/auth/sso").query({ token: sign(payload()) });
    expect(res.status).toBe(503);
    expect(m.users.size).toBe(0);
  });

  it("checks the audience against the request's own origin when MUNIM_PUBLIC_URL is unset", async () => {
    delete process.env["MUNIM_PUBLIC_URL"];
    const m = memoryStore();
    const { app: a } = app(m.store);
    const res = await request(a).get("/api/auth/sso").set("Host", "board.test").query({ token: sign(payload({ aud: "http://board.test" })) });
    expect(res.status).toBe(302);
    const wrong = await request(a).get("/api/auth/sso").set("Host", "board.test").query({ token: sign(payload()) });
    expect(wrong.status).toBe(401);
  });
});

describe("multi-brand (MUNIM_BRANDS_ROOT)", () => {
  let root: string;
  let prevRoot: string | undefined;
  beforeEach(async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    root = mkdtempSync(path.join(tmpdir(), "munim-sso-brands-"));
    for (const id of ["t_pilot", "t_other"]) {
      mkdirSync(path.join(root, id));
      writeFileSync(path.join(root, id, "brand.json"), JSON.stringify({ brand_id: id, display_name: id, stores: [] }));
    }
    prevRoot = process.env["MUNIM_BRANDS_ROOT"];
    process.env["MUNIM_BRANDS_ROOT"] = root;
    delete process.env["MUNIM_BRAND_ID"];
    const { resetBrandListing } = await import("../../lib/brand-context.js");
    resetBrandListing();
  });
  afterEach(async () => {
    if (prevRoot === undefined) delete process.env["MUNIM_BRANDS_ROOT"];
    else process.env["MUNIM_BRANDS_ROOT"] = prevRoot;
    const { resetBrandListing } = await import("../../lib/brand-context.js");
    resetBrandListing();
  });

  it("binds the user to the token's brand when the deployment holds it", async () => {
    const m = memoryStore();
    const { app: a, sessions } = app(m.store);
    const res = await request(a).get("/api/auth/sso").query({ token: sign(payload({ brand_id: "t_other" })) });
    expect(res.status).toBe(302);
    expect(m.brands.get("user-1")).toBe("t_other");
    expect(sessions.at(-1)).toMatchObject({ userId: "user-1" });
  });

  it("refuses a brand this deployment does not hold, and the demo", async () => {
    const m = memoryStore();
    const { app: a } = app(m.store);
    for (const brand_id of ["t_unknown", "demo"]) {
      const res = await request(a).get("/api/auth/sso").query({ token: sign(payload({ brand_id })) });
      expect(res.status).toBe(401);
      expect(res.text).toContain("different brand");
    }
    expect(m.users.size).toBe(0);
  });

  it("an email already bound to another brand is refused, not moved", async () => {
    const m = memoryStore();
    const { app: a, sessions } = app(m.store);
    await request(a).get("/api/auth/sso").query({ token: sign(payload({ brand_id: "t_pilot" })) });
    const res = await request(a).get("/api/auth/sso").query({ token: sign(payload({ brand_id: "t_other" })) });
    expect(res.status).toBe(403);
    expect(res.text).toContain("another brand");
    expect(m.brands.get("user-1")).toBe("t_pilot");
    expect(sessions.at(-1)?.["userId"]).toBeUndefined();
  });
});

describe("brand binding (shared users table)", () => {
  it("binds the user to this board's brand", async () => {
    const m = memoryStore();
    const { app: a } = app(m.store);
    const res = await request(a).get("/api/auth/sso").query({ token: sign(payload()) });
    expect(res.status).toBe(302);
    expect(m.brands.get("user-1")).toBe(BRAND);
  });

  it("refuses an email that already belongs to another brand, and starts no session", async () => {
    const m = memoryStore();
    m.users.set("owner@brand.in", "user-9");
    m.brands.set("user-9", "t_other");
    const { app: a, sessions } = app(m.store);
    const res = await request(a).get("/api/auth/sso").query({ token: sign(payload()) });
    expect(res.status).toBe(403);
    expect(res.text).toContain("another brand");
    expect(m.brands.get("user-9")).toBe("t_other");
    expect(sessions.at(-1)?.["userId"]).toBeUndefined();
  });
});
