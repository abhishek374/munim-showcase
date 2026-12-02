/**
 * Contract: live-request flow (HANDOFF-pulse-create-step.md §4C, phase 6).
 * A non-owner viewing a locked "Live" refresh option can ask the workspace
 * owner to flip it; the owner resolves the request simply by setting
 * refreshMode: "live" — there is no separate approve endpoint.
 */
import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse, channel, liveRequest } from "@workspace/db";
import { createPulseWithCards } from "./pulse-store.js";
import pulsesRouter from "./routes/pulses.js";

const createdPulseIds: string[] = [];
const createdChannelIds: string[] = [];

function makeApp(sessionUserId = "test-user") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: sessionUserId };
    next();
  });
  app.use("/pulses", pulsesRouter);
  return app;
}

afterEach(async () => {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
  if (createdChannelIds.length) {
    await db.delete(channel).where(inArray(channel.id, createdChannelIds));
    createdChannelIds.length = 0;
  }
});

async function makePulse(name: string) {
  const created = await createPulseWithCards({
    name,
    sourceKind: "answer",
    cards: [],
    createdBy: "admin",
  });
  createdPulseIds.push(created!.id);
  return created!;
}

describe("POST /pulses/:id/request-live", () => {
  it("creates a pending request when none exists", async () => {
    const p = await makePulse("Live-request test — first request");
    const app = makeApp();
    const res = await request(app).post(`/pulses/${p.id}/request-live`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("pending");

    const [row] = await db.select().from(liveRequest).where(eq(liveRequest.pulseId, p.id));
    expect(row!.status).toBe("pending");
  });

  it("is idempotent — a second request while one is pending does not duplicate", async () => {
    const p = await makePulse("Live-request test — idempotent");
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/request-live`);
    const res = await request(app).post(`/pulses/${p.id}/request-live`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("pending");

    const rows = await db.select().from(liveRequest).where(eq(liveRequest.pulseId, p.id));
    expect(rows.length).toBe(1);
  });

  it("404s for an unknown pulse", async () => {
    const app = makeApp();
    const res = await request(app).post(`/pulses/00000000-0000-0000-0000-000000000000/request-live`);
    expect(res.status).toBe(404);
  });

  it("does not fail the request when no admin-notification channel is designated", async () => {
    // No channel is marked isAdminNotificationChannel here — the route must
    // still record the request and return 200, just skip the WhatsApp DM.
    const p = await makePulse("Live-request test — no notify channel");
    const app = makeApp();
    const res = await request(app).post(`/pulses/${p.id}/request-live`);
    expect(res.status).toBe(200);
  });

  it("surfaces liveRequestStatus: 'pending' on the hydrated pulse view", async () => {
    const p = await makePulse("Live-request test — surfaced on view");
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/request-live`);

    const res = await request(app).get(`/pulses/${p.id}`);
    expect(res.status).toBe(200);
    expect(res.body.liveRequestStatus).toBe("pending");
  });
});

describe("PATCH /pulses/:id — refreshMode resolves a pending live-request", () => {
  it("resolves the pending request when refreshMode is set to 'live'", async () => {
    const p = await makePulse("Live-request test — resolved via refreshMode");
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/request-live`);

    const patchRes = await request(app).patch(`/pulses/${p.id}`).send({ refreshMode: "live" });
    expect(patchRes.status).toBe(200);

    const [row] = await db.select().from(liveRequest).where(eq(liveRequest.pulseId, p.id));
    expect(row!.status).toBe("resolved");
    expect(row!.resolvedAt).toBeTruthy();

    const getRes = await request(app).get(`/pulses/${p.id}`);
    expect(getRes.body.liveRequestStatus).toBeUndefined();
  });

  it("leaves a pending request open when refreshMode is set to 'daily'", async () => {
    const p = await makePulse("Live-request test — daily leaves request open");
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/request-live`);

    const patchRes = await request(app).patch(`/pulses/${p.id}`).send({ refreshMode: "daily" });
    expect(patchRes.status).toBe(200);

    const [row] = await db.select().from(liveRequest).where(eq(liveRequest.pulseId, p.id));
    expect(row!.status).toBe("pending");
  });

  it("400s on an invalid refreshMode", async () => {
    const p = await makePulse("Live-request test — invalid refreshMode");
    const app = makeApp();
    const res = await request(app).patch(`/pulses/${p.id}`).send({ refreshMode: "weekly" });
    expect(res.status).toBe(400);
  });
});
