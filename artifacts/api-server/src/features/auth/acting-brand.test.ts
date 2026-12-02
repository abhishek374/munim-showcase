/**
 * Two-tier admin — a super admin acting in another brand (5-Oct-2026).
 *
 * GET /api/auth/brands and POST /api/auth/acting-brand are super-admin only;
 * requireAuth then runs the session's requests as the acting brand, and only
 * while the account is still a super admin and the brand is still held — a
 * stale choice is dropped, never honoured. The admin lookup, the brand list
 * and the user's own brand are stand-ins; no database.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const admin = vi.hoisted(() => ({ isSuperAdminUserId: vi.fn(async (_id?: string) => false) }));
vi.mock("../../lib/admin.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isSuperAdminUserId: admin.isSuperAdminUserId,
}));
vi.mock("../../lib/brand-context.js", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const held = ["demo", "acme", "globex"];
  return { ...real, knownBrandIds: () => held, isKnownBrand: (id: string) => held.includes(id) };
});
vi.mock("../../lib/brand-profile.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBrandById: (id: string) => (id === "demo" ? null : { brand: { display_name: id === "acme" ? "Acme Gifts" : "Globex" } }),
}));
const userBrand = vi.hoisted(() => ({ own: "acme" as string | null }));
vi.mock("./user-brand.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveUserBrand: vi.fn(async () => userBrand.own),
}));

const { default: authRouter } = await import("./routes.js");
const { requireAuth } = await import("./middleware.js");
const { currentBrandId } = await import("../../lib/brand-context.js");

const SUPER = "11111111-1111-4111-8111-111111111111";

/** The auth routes plus one protected probe that reports the brand a request ran as. */
function app(session: Record<string, unknown>) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(session, { save: (cb: (e?: unknown) => void) => cb() });
    (req as unknown as { session: Record<string, unknown> }).session = session;
    next();
  });
  a.use("/api/auth", authRouter);
  a.get("/api/probe", requireAuth, (_req, res) => {
    res.json({ brand: currentBrandId() });
  });
  return a;
}

beforeEach(() => {
  admin.isSuperAdminUserId.mockReset();
  admin.isSuperAdminUserId.mockImplementation(async (id?: string) => id === SUPER);
  userBrand.own = "acme";
});

describe("GET /api/auth/brands", () => {
  it("lists every held brand, demo first, by display name — for a super admin", async () => {
    const res = await request(app({ userId: SUPER })).get("/api/auth/brands");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      brands: [
        { id: "demo", name: "Demo" },
        { id: "acme", name: "Acme Gifts" },
        { id: "globex", name: "Globex" },
      ],
      actingBrandId: null,
      // The account's own brand, so the switcher names it on "Your own" instead of repeating it.
      ownBrandId: "acme",
    });
  });

  it("is refused to anyone else, brand admins included", async () => {
    const res = await request(app({ userId: "22222222-2222-4222-8222-222222222222" })).get("/api/auth/brands");
    expect(res.status).toBe(403);
  });
});

describe("POST /api/auth/acting-brand, then requireAuth", () => {
  it("a super admin switches to another brand; later requests run as it; null switches back", async () => {
    const session: Record<string, unknown> = { userId: SUPER };
    const a = app(session);
    expect((await request(a).get("/api/probe")).body.brand).toBe("acme"); // their own

    const set = await request(a).post("/api/auth/acting-brand").send({ brandId: "globex" });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ actingBrandId: "globex" });
    expect(session["actingBrandId"]).toBe("globex");
    expect((await request(a).get("/api/probe")).body.brand).toBe("globex");

    await request(a).post("/api/auth/acting-brand").send({ brandId: null });
    expect(session["actingBrandId"]).toBeUndefined();
    expect((await request(a).get("/api/probe")).body.brand).toBe("acme");
  });

  it("a super admin with no brand of their own can act in the demo or a brand", async () => {
    userBrand.own = null;
    const session: Record<string, unknown> = { userId: SUPER, actingBrandId: "demo" };
    expect((await request(app(session)).get("/api/probe")).body.brand).toBe("demo");
  });

  it("refuses a brand the deployment does not hold, and anyone who is not a super admin", async () => {
    expect((await request(app({ userId: SUPER })).post("/api/auth/acting-brand").send({ brandId: "initech" })).status).toBe(400);
    const other: Record<string, unknown> = { userId: "22222222-2222-4222-8222-222222222222" };
    expect((await request(app(other)).post("/api/auth/acting-brand").send({ brandId: "globex" })).status).toBe(403);
    expect(other["actingBrandId"]).toBeUndefined();
  });

  it("a stale choice is dropped, never honoured: no longer a super admin → back to their own brand", async () => {
    const session: Record<string, unknown> = { userId: SUPER, actingBrandId: "globex" };
    admin.isSuperAdminUserId.mockImplementation(async () => false);
    expect((await request(app(session)).get("/api/probe")).body.brand).toBe("acme");
    expect(session["actingBrandId"]).toBeUndefined();
  });

  it("a stale choice of a brand no longer held is dropped too", async () => {
    const session: Record<string, unknown> = { userId: SUPER, actingBrandId: "initech" };
    expect((await request(app(session)).get("/api/probe")).body.brand).toBe("acme");
    expect(session["actingBrandId"]).toBeUndefined();
  });
});
