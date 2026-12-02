/**
 * Two-tier admin (lib/admin.ts): who is a super admin (env parsing plus the
 * always-list), who is a brand's admin, and canAdminBrand — the check every
 * brand-scoped admin action uses. The database is a fake; no connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const accounts = vi.hoisted(() => new Map<string, { email: string; brandId: string | null; brandRole: string | null }>());
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  let wanted: string | null = null;
  const chain = {
    from: () => chain,
    where: (cond: unknown) => {
      // eq(users.id, <id>): render it and read the bound id.
      const { params } = new PgDialect().sqlToQuery(cond as never);
      wanted = (params as unknown[]).find((p): p is string => typeof p === "string" && accounts.has(p)) ?? null;
      return chain;
    },
    limit: async () => (wanted && accounts.has(wanted) ? [accounts.get(wanted)] : []),
  };
  return { ...schema, criticalDb: { select: () => chain } };
});

import {
  ALWAYS_SUPER_ADMIN_EMAILS,
  _resetAdminCacheForTests,
  adminEmails,
  canAdminBrand,
  isAdminEmail,
  isBrandAdminAccount,
  isSuperAdminEmail,
} from "./admin.js";

const saved = { ADMIN_EMAILS: process.env["ADMIN_EMAILS"], PULSE_ADMIN_EMAILS: process.env["PULSE_ADMIN_EMAILS"] };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("super admins", () => {
  it("falls back to the built-in founder accounts when nothing is configured", () => {
    delete process.env["ADMIN_EMAILS"];
    delete process.env["PULSE_ADMIN_EMAILS"];
    expect(adminEmails()).toContain("founder@example.com");
    expect(adminEmails()).toContain("admin@munim.app");
    expect(adminEmails()).toContain("abhishek_test@munim.app");
    expect(isAdminEmail("Founder@example.com")).toBe(true);
    expect(isAdminEmail("stranger@example.com")).toBe(false);
  });

  it("founder@example.com and admin@munim.app are ALWAYS super admins, whatever the env says", () => {
    expect([...ALWAYS_SUPER_ADMIN_EMAILS]).toEqual(["founder@example.com", "admin@munim.app"]);
    process.env["ADMIN_EMAILS"] = "ops@example.com";
    expect(isSuperAdminEmail("founder@example.com")).toBe(true);
    expect(isSuperAdminEmail("admin@munim.app")).toBe(true);
    delete process.env["ADMIN_EMAILS"];
    process.env["PULSE_ADMIN_EMAILS"] = "pulse@example.com"; // what took admin away on dev, 5-Oct
    expect(isSuperAdminEmail("admin@munim.app")).toBe(true);
  });

  it("ADMIN_EMAILS replaces the rest of the built-in list (case-insensitive, trimmed)", () => {
    process.env["ADMIN_EMAILS"] = " Ops@Example.com , lead@example.com ";
    expect(adminEmails()).toEqual(["founder@example.com", "admin@munim.app", "ops@example.com", "lead@example.com"]);
    expect(isAdminEmail("ops@example.com")).toBe(true);
    expect(isAdminEmail("abhishek_test@munim.app")).toBe(false);
  });

  it("PULSE_ADMIN_EMAILS is honoured when ADMIN_EMAILS is unset", () => {
    delete process.env["ADMIN_EMAILS"];
    process.env["PULSE_ADMIN_EMAILS"] = "pulse@example.com";
    expect(adminEmails()).toEqual(["founder@example.com", "admin@munim.app", "pulse@example.com"]);
  });

  it("null/undefined emails are never admins", () => {
    expect(isAdminEmail(null)).toBe(false);
    expect(isAdminEmail(undefined)).toBe(false);
  });
});

describe("brand admins", () => {
  const brandAdmin = { email: "owner@acme.com", brandId: "acme", brandRole: "admin" };

  it("a d2c admin administers their own brand only — never another brand, never the demo", () => {
    expect(isBrandAdminAccount(brandAdmin, "acme")).toBe(true);
    expect(isBrandAdminAccount(brandAdmin, "globex")).toBe(false);
    expect(isBrandAdminAccount(brandAdmin, "demo")).toBe(false);
  });

  it("a d2c viewer, or an account with no brand, is never a brand admin", () => {
    expect(isBrandAdminAccount({ ...brandAdmin, brandRole: "viewer" }, "acme")).toBe(false);
    expect(isBrandAdminAccount({ ...brandAdmin, brandRole: null }, "acme")).toBe(false);
    expect(isBrandAdminAccount({ ...brandAdmin, brandId: null }, "acme")).toBe(false);
  });

  it("a brand admin is never a super admin", () => {
    expect(isSuperAdminEmail(brandAdmin.email)).toBe(false);
  });
});

describe("canAdminBrand — the check for brand-scoped admin actions", () => {
  const SUPER = "11111111-1111-4111-8111-111111111111";
  const ACME_ADMIN = "22222222-2222-4222-8222-222222222222";
  const ACME_VIEWER = "33333333-3333-4333-8333-333333333333";
  beforeEach(() => {
    delete process.env["ADMIN_EMAILS"];
    delete process.env["PULSE_ADMIN_EMAILS"];
    _resetAdminCacheForTests();
    accounts.clear();
    accounts.set(SUPER, { email: "admin@munim.app", brandId: null, brandRole: null });
    accounts.set(ACME_ADMIN, { email: "owner@acme.com", brandId: "acme", brandRole: "admin" });
    accounts.set(ACME_VIEWER, { email: "viewer@acme.com", brandId: "acme", brandRole: "viewer" });
  });

  it("a super admin can, in any brand and the demo", async () => {
    expect(await canAdminBrand(SUPER, "acme")).toBe(true);
    expect(await canAdminBrand(SUPER, "globex")).toBe(true);
    expect(await canAdminBrand(SUPER, "demo")).toBe(true);
  });

  it("a brand admin can in their brand, and not in another", async () => {
    expect(await canAdminBrand(ACME_ADMIN, "acme")).toBe(true);
    expect(await canAdminBrand(ACME_ADMIN, "globex")).toBe(false);
    expect(await canAdminBrand(ACME_ADMIN, "demo")).toBe(false);
  });

  it("a viewer, an unknown user and no user cannot", async () => {
    expect(await canAdminBrand(ACME_VIEWER, "acme")).toBe(false);
    expect(await canAdminBrand("44444444-4444-4444-8444-444444444444", "acme")).toBe(false);
    expect(await canAdminBrand(undefined, "acme")).toBe(false);
  });
});
