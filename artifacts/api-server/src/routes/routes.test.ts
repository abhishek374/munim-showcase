/**
 * Route registration tests — every data route stays behind requireAuth and
 * URL paths remain unchanged.
 */
import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import router from "./index.js";

function makeApp(session: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).session = { ...session, save: (cb: (err?: unknown) => void) => cb() };
    next();
  });
  app.use("/api", router);
  return app;
}

const PROTECTED_PATHS = [
  "/api/targets",
  "/api/pulse-config",
  "/api/whatsapp/status",
  "/api/whatsapp/subscriptions",
  "/api/whatsapp/subscriptions/matrix",
  "/api/channels",
  "/api/channels/available-groups",
  "/api/targets",
  "/api/boards",
  "/api/cards",
  // The in-memory /api/metric-requests stub was removed in 1316bf7b; the real
  // queue lives under the semantic-layer mount.
  "/api/semantic-layer/metric-requests",
  "/api/semantic-layer",
  "/api/capabilities",
];

describe("auth protection", () => {
  it("returns 401 for every protected path without a session", async () => {
    const app = makeApp({});
    for (const path of PROTECTED_PATHS) {
      const res = await request(app).get(path);
      expect(res.status, `${path} should be auth-protected`).toBe(401);
    }
  });

  it("keeps /healthz public", async () => {
    const res = await request(makeApp({})).get("/api/healthz");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("lets an authenticated session through to in-memory routes", async () => {
    const app = makeApp({ userId: "test-user" });
    expect((await request(app).get("/api/boards")).status).toBe(200);
    expect((await request(app).get("/api/cards")).status).toBe(200);
    expect((await request(app).get("/api/pulse-config")).status).toBe(200);
    expect((await request(app).get("/api/whatsapp/status")).status).toBe(200);
  });

  it("answers /api/capabilities with null when no brand folder is configured (legacy)", async () => {
    const res = await request(makeApp({ userId: "test-user" })).get("/api/capabilities");
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });
});
