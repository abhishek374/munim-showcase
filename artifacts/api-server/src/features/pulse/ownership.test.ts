/**
 * Contract: ownership hardening (HANDOFF-pulse-create-step.md §4C, phase 5).
 * A pulse always has exactly one owner — an owner cannot plain-unsubscribe
 * and leave it ownerless; transfer is the only way out.
 */
import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse, users, digestSubscription } from "@workspace/db";
import { createPulseWithCards } from "./pulse-store.js";
import pulsesRouter from "./routes/pulses.js";
import digestSubscriptionsRouter from "./routes/digest-subscriptions.js";

const createdPulseIds: string[] = [];
const TEST_EMAIL_PREFIX = "ownership-test-";

function makeApp(sessionUserId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: sessionUserId };
    next();
  });
  app.use("/pulses", pulsesRouter);
  app.use("/pulses", digestSubscriptionsRouter);
  return app;
}

async function makeUser(tag: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({ email: `${TEST_EMAIL_PREFIX}${tag}-${Date.now()}@example.test`, passwordHash: "x" })
    .returning({ id: users.id });
  return row!.id;
}

afterEach(async () => {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
});

/** Each test creates its own throwaway users and deletes them explicitly at
 *  the end — there's no shared "all test users" marker to sweep by, so an
 *  afterEach here would either do nothing or (if written carelessly, as a
 *  first draft of this file did) risk matching every row in a shared table. */
async function cleanupUsers(ids: string[]) {
  if (ids.length) await db.delete(users).where(inArray(users.id, ids));
}

describe("DELETE /pulses/:id/subscribe — owner can't unsubscribe", () => {
  it("409s when the caller is the pulse's owner", async () => {
    const ownerId = await makeUser("owner-a");
    const created = await createPulseWithCards({
      name: "Ownership test — owner unsubscribe",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(ownerId);
    const res = await request(app).delete(`/pulses/${created!.id}/subscribe`);
    expect(res.status).toBe(409);
    await cleanupUsers([ownerId]);
  });

  it("succeeds for a non-owner subscriber", async () => {
    const ownerId = await makeUser("owner-b");
    const otherId = await makeUser("other-b");
    const created = await createPulseWithCards({
      name: "Ownership test — non-owner unsubscribe",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(otherId);
    await request(app).post(`/pulses/${created!.id}/subscribe`);
    const res = await request(app).delete(`/pulses/${created!.id}/subscribe`);
    expect(res.status).toBe(200);
    await cleanupUsers([ownerId, otherId]);
  });
});

describe("POST /pulses/:id/transfer", () => {
  it("moves createdBy and auto-subscribes the new owner", async () => {
    const ownerId = await makeUser("owner-c");
    const newOwnerId = await makeUser("new-owner-c");
    const created = await createPulseWithCards({
      name: "Ownership test — transfer",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(ownerId);

    const res = await request(app).post(`/pulses/${created!.id}/transfer`).send({ toUserId: newOwnerId });
    expect(res.status).toBe(200);
    // PulseView.createdBy is resolved to an email for display — check the
    // raw column for the actual ownership move.
    const [row] = await db.select({ createdBy: pulse.createdBy }).from(pulse).where(eq(pulse.id, created!.id));
    expect(row!.createdBy).toBe(newOwnerId);

    const [sub] = await db
      .select()
      .from(digestSubscription)
      .where(eq(digestSubscription.pulseId, created!.id));
    expect(sub).toBeTruthy();
    expect(sub!.userId).toBe(newOwnerId);

    await cleanupUsers([ownerId, newOwnerId]);
  });

  it("lets the old owner unsubscribe once they no longer own it", async () => {
    const ownerId = await makeUser("owner-d");
    const newOwnerId = await makeUser("new-owner-d");
    const created = await createPulseWithCards({
      name: "Ownership test — old owner can leave",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(ownerId);
    await request(app).post(`/pulses/${created!.id}/transfer`).send({ toUserId: newOwnerId });

    const res = await request(app).delete(`/pulses/${created!.id}/subscribe`);
    expect(res.status).toBe(200);
    await cleanupUsers([ownerId, newOwnerId]);
  });

  it("403s for a non-owner, non-admin caller", async () => {
    const ownerId = await makeUser("owner-e");
    const strangerId = await makeUser("stranger-e");
    const newOwnerId = await makeUser("new-owner-e");
    const created = await createPulseWithCards({
      name: "Ownership test — stranger can't transfer",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(strangerId);
    const res = await request(app).post(`/pulses/${created!.id}/transfer`).send({ toUserId: newOwnerId });
    expect(res.status).toBe(403);
    await cleanupUsers([ownerId, strangerId, newOwnerId]);
  });

  it("400s for an unknown target user", async () => {
    const ownerId = await makeUser("owner-f");
    const created = await createPulseWithCards({
      name: "Ownership test — unknown target",
      sourceKind: "answer",
      cards: [],
      createdBy: ownerId,
    });
    createdPulseIds.push(created!.id);
    const app = makeApp(ownerId);
    const res = await request(app)
      .post(`/pulses/${created!.id}/transfer`)
      .send({ toUserId: "00000000-0000-0000-0000-000000000000" });
    expect(res.status).toBe(400);
    await cleanupUsers([ownerId]);
  });
});
