import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createHealthRouter } from "./health.js";
import type { BootDiagnostics } from "../lib/boot-state.js";

const READY: BootDiagnostics = { phase: "complete", ready: true, uptimeSec: 12, bootMs: 900 };
const BOOTING: BootDiagnostics = { phase: "in-progress", ready: false, uptimeSec: 1, bootMs: 800 };

function makeApp(checkReadiness: () => Promise<unknown>, boot: BootDiagnostics = READY) {
  const app = express();
  app.use("/api", createHealthRouter(checkReadiness, () => boot));
  return app;
}

describe("health readiness", () => {
  it("reports ready only after the database probe succeeds", async () => {
    const checkReadiness = vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] });
    const res = await request(makeApp(checkReadiness)).get("/api/healthz");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
    expect(checkReadiness).toHaveBeenCalledTimes(1);
  });

  it("reports 503 when the database cannot accept connections", async () => {
    const checkReadiness = vi.fn().mockRejectedValue(new Error("Connection terminated unexpectedly"));
    const res = await request(makeApp(checkReadiness)).get("/api/healthz");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "unavailable" });
  });

  it("withholds readiness while bootstrap is still contending for the pool", async () => {
    // THE REGRESSION THIS GUARDS. A reachable database is not the same as a
    // ready process: the seed group and schedulers are still holding pool
    // connections, which is what made the first "New conversation" click fail.
    const checkReadiness = vi.fn().mockResolvedValue({ rows: [] });
    const res = await request(makeApp(checkReadiness, BOOTING)).get("/api/healthz");

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: "starting", phase: "in-progress" });
  });

  it("does not spend a pool connection while bootstrap is still running", async () => {
    // Probing the database on every startup poll would compete for exactly the
    // connections the boot chain is short of.
    const checkReadiness = vi.fn().mockResolvedValue({ rows: [] });
    await request(makeApp(checkReadiness, BOOTING)).get("/api/healthz");

    expect(checkReadiness).not.toHaveBeenCalled();
  });

  it("serves once a failed bootstrap releases the gate", async () => {
    const checkReadiness = vi.fn().mockResolvedValue({ rows: [] });
    const failed: BootDiagnostics = { phase: "failed", ready: true, uptimeSec: 30, bootMs: 4000 };
    const res = await request(makeApp(checkReadiness, failed)).get("/api/healthz");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});
