import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createL0ReadRouter, type L0ReadDeps } from "./l0-read.js";

function setup(over: Partial<L0ReadDeps> = {}) {
  const calls: Array<{ brandId: string; query: string }> = [];
  const deps: L0ReadDeps = {
    token: () => "tok",
    brandId: () => "t_acme",
    fetchL0: async (brandId, query) => {
      calls.push({ brandId, query });
      return { status: 200, body: { brand: brandId } };
    },
    ...over,
  };
  const app = express();
  app.use("/api", createL0ReadRouter(deps));
  return { app, calls };
}

const bearer = "Bearer tok";

describe("GET /api/internal/l0", () => {
  it("is closed unless the token and the brand are both set", async () => {
    expect((await request(setup({ token: () => undefined }).app).get("/api/internal/l0").set("authorization", bearer)).status).toBe(404);
    expect((await request(setup({ brandId: () => undefined }).app).get("/api/internal/l0").set("authorization", bearer)).status).toBe(404);
  });

  it("refuses a missing or wrong token and reads nothing", async () => {
    const { app, calls } = setup();
    expect((await request(app).get("/api/internal/l0")).status).toBe(401);
    expect((await request(app).get("/api/internal/l0").set("authorization", "Bearer nope")).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("reads the configured brand, whatever the request names", async () => {
    const { app, calls } = setup();
    const res = await request(app).get("/api/internal/l0?brandId=t_other&asOf=2026-10-24&days=14").set("authorization", bearer);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ brand: "t_acme" });
    expect(calls).toEqual([{ brandId: "t_acme", query: "?asOf=2026-10-24&days=14" }]);
  });

  it("refuses a malformed date or day count", async () => {
    const { app, calls } = setup();
    expect((await request(app).get("/api/internal/l0?asOf=yesterday").set("authorization", bearer)).status).toBe(400);
    expect((await request(app).get("/api/internal/l0?days=9999").set("authorization", bearer)).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
