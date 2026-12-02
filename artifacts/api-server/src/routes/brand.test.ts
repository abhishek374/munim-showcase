import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { createBrandRouter } from "./brand.js";
import { controlPlaneOrigin, resetBrandCache } from "../lib/brand-profile.js";

const FIXTURE = path.resolve(import.meta.dirname, "../../test-fixtures/brand-shopify");

function app() {
  const a = express();
  a.use("/api", createBrandRouter());
  return a;
}

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
  delete process.env["CONTROL_PLANE_URL"];
  delete process.env["MUNIM_D2C_URL"];
  resetBrandCache();
});

describe("GET /api/brand", () => {
  it("returns null in legacy mode", async () => {
    delete process.env["MUNIM_BRAND_DIR"];
    resetBrandCache();
    const res = await request(app()).get("/api/brand");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ brand: null });
  });

  it("returns the loaded brand", async () => {
    process.env["MUNIM_BRAND_DIR"] = FIXTURE;
    resetBrandCache();
    const res = await request(app()).get("/api/brand");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      brand: {
        brandId: "t_acme",
        displayName: "Acme Gifts",
        shortName: "Acme",
        description: "an online gifting brand selling through Shopify",
        logoUrl: "https://cdn.example.com/acme-logo.png",
        storeCount: 1,
        source: "shopify",
      },
      controlPlaneUrl: null,
    });
  });

  it("names the control plane's origin for a brand user (CONTROL_PLANE_URL, else MUNIM_D2C_URL)", async () => {
    process.env["MUNIM_BRAND_DIR"] = FIXTURE;
    resetBrandCache();
    process.env["MUNIM_D2C_URL"] = "https://munim-d2c-web-dev.fly.dev/app";
    let res = await request(app()).get("/api/brand");
    expect(res.body.controlPlaneUrl).toBe("https://munim-d2c-web-dev.fly.dev");
    process.env["CONTROL_PLANE_URL"] = "https://munim-d2c-web-prod.fly.dev/";
    res = await request(app()).get("/api/brand");
    expect(res.body.controlPlaneUrl).toBe("https://munim-d2c-web-prod.fly.dev");
  });

  it("never names it for legacy or the demo (no brand)", async () => {
    delete process.env["MUNIM_BRAND_DIR"];
    resetBrandCache();
    process.env["CONTROL_PLANE_URL"] = "https://munim-d2c-web-prod.fly.dev";
    const res = await request(app()).get("/api/brand");
    expect(res.body).toEqual({ brand: null });
  });
});

describe("controlPlaneOrigin", () => {
  it("takes only http(s) URLs and returns their origin", () => {
    expect(controlPlaneOrigin({ CONTROL_PLANE_URL: "javascript:alert(1)" })).toBeNull();
    expect(controlPlaneOrigin({ CONTROL_PLANE_URL: "not a url", MUNIM_D2C_URL: "https://d2c.example/app" })).toBe("https://d2c.example");
    expect(controlPlaneOrigin({})).toBeNull();
  });
});
