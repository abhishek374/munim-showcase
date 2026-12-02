/**
 * Contract: pulse delivery editing tracks PULSE_KEYED_DISPATCH.
 *
 * The flag decides who owns delivery truth, so it is exactly the boundary for
 * whether delivery config may be edited.
 *
 * Flag OFF — delivery runs off pulse_subscription (scheduler.ts is keyed on it)
 * and a migrated pulse can group several subscriptions while its cards
 * reference only the group head. A partial write-through of
 * cadence/recipients/enabled — or a delete that only disables card-referenced
 * subscriptions — would change SOME scheduler rows and silently leave the rest
 * delivering. Everything is refused with 409:
 *
 *  - PATCH /pulses/:id rejects delivery fields (rename still works);
 *  - PUT /pulses/:id/recipients rejects;
 *  - DELETE /pulses/:id requires an explicit confirmation for
 *    subscription-backed pulses, then disables every subscription in the
 *    migration group before deleting;
 *  - DELETE /pulses/:id/cards/:cardId rejects subscription-backed cards.
 *
 * Flag ON — startPulseKeyed() replaces the per-subscription path entirely, the
 * cron comes from pulse.sendTime/days and the audience from pulse_recipient.
 * Delivery config is pulse-owned, so the same edits are accepted.
 *
 * Invariant in BOTH states:
 *  - composer-created pulses (no backing subscriptions) delete freely;
 *  - PulseView.schedulable reports whether any card is subscription-backed;
 *  - an unknown or malformed channel id is a 400, never a 500 and never a
 *    silent drop — a pulse must not quietly deliver to fewer people than asked.
 *
 * These tests pin that contract so a partial-write path can't be reintroduced
 * by accident — including the migration-group case where a pulse is backed by
 * MORE subscriptions than its cards reference. Uses throwaway rows and cleans
 * up after itself.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse, pulseCard, pulseSubscription, channel } from "@workspace/db";
import { createPulse, addCard, getPulse } from "./pulse-store.js";
import pulsesRouter from "./routes/pulses.js";

const TEST_JID = "test-schedulable-111@g.us";
const TEST_JID_2 = "test-schedulable-222@g.us";
const createdPulseIds: string[] = [];

/**
 * Most cases below assert the refusals, which only hold while dispatch is
 * per-subscription. Pin the flag off rather than inheriting whatever the
 * ambient environment sets, so the suite gives the same answer on a dev box
 * (flag on) and in CI. The flag-on behaviour is covered by its own block,
 * which opts back in explicitly.
 */
let savedFlag: string | undefined;

beforeEach(() => {
  savedFlag = process.env["PULSE_KEYED_DISPATCH"];
  process.env["PULSE_KEYED_DISPATCH"] = "false";
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env["PULSE_KEYED_DISPATCH"];
  else process.env["PULSE_KEYED_DISPATCH"] = savedFlag;
});

function makeApp(sessionUserId = "test") {
  const app = express();
  app.use(express.json());
  // The router's ownership gate reads req.session.userId; these suites act
  // as the pulse's creator (createdBy: "test") unless a test overrides it.
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: sessionUserId };
    next();
  });
  app.use("/pulses", pulsesRouter);
  return app;
}

async function cleanup() {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
  await db
    .delete(pulseSubscription)
    .where(inArray(pulseSubscription.targetJid, [TEST_JID, TEST_JID_2]));
}

afterEach(cleanup);

async function insertBackingSubscription(enabled: boolean, targetJid: string = TEST_JID) {
  const [sub] = await db
    .insert(pulseSubscription)
    .values({
      reportType: "R1_MORNING",
      targetJid,
      scope: "network",
      scheduleCron: "30 9 * * *",
      sendTime: "09:30",
      days: "*",
      enabled,
      createdBy: "test",
    })
    .returning();
  return sub!;
}

describe("pulse schedulable flag", () => {
  it("a freshly composer-created pulse is not schedulable", async () => {
    const created = await createPulse({ name: "Composer Test Pulse", createdBy: "test" });
    expect(created).toBeDefined();
    createdPulseIds.push(created!.id);
    expect(created!.schedulable).toBe(false);
    expect(created!.enabled).toBe(false); // never starts delivering
  });

  it("stays non-schedulable after adding a composer card (no subscription)", async () => {
    const created = await createPulse({ name: "Composer Test Pulse 2", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const withCard = await addCard(created!.id, { title: "Morning Brief", reportType: "R1_MORNING" });
    expect(withCard!.cards).toHaveLength(1);
    expect(withCard!.cards[0]!.subscriptionId).toBeNull();
    expect(withCard!.schedulable).toBe(false);
  });

  it("becomes schedulable once a card is backed by an ENABLED subscription", async () => {
    const created = await createPulse({ name: "Backed Test Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const sub = await insertBackingSubscription(true);
    await db.insert(pulseCard).values({
      pulseId: created!.id,
      kind: "report",
      title: "Morning Brief",
      reportType: "R1_MORNING",
      subscriptionId: sub.id,
      order: 0,
    });
    const view = await getPulse(created!.id);
    expect(view!.schedulable).toBe(true);
    expect(view!.blockers).not.toContain("Add at least one report card");
  });

  /**
   * This case previously asserted `schedulable: true` for a DISABLED backing
   * subscription, because the flag was computed as "any card carries a
   * subscription id" without checking whether that subscription was live.
   * Neither scheduler would ever dispatch it: the legacy path selects
   * `where(enabled = true)`, and the pulse-keyed path requires at least one
   * enabled backing. So the pulse was reported as schedulable while being
   * incapable of sending — the exact class of lie the status work exists to
   * prevent. Pinned the other way round now.
   */
  it("a disabled backing subscription is NOT schedulable, and says why", async () => {
    const created = await createPulse({ name: "Disabled Backing Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const sub = await insertBackingSubscription(false);
    await db.insert(pulseCard).values({
      pulseId: created!.id,
      kind: "report",
      title: "Morning Brief",
      reportType: "R1_MORNING",
      subscriptionId: sub.id,
      order: 0,
    });

    const view = await getPulse(created!.id);
    expect(view!.schedulable).toBe(false);
    expect(view!.blockers).toContain("Its backing report is disabled in subscriptions");
  });
});

describe("delivery editing is deferred (409)", () => {
  it("PATCH rejects each delivery field but still allows rename", async () => {
    const created = await createPulse({ name: "Patch Test Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const app = makeApp();

    for (const body of [
      { enabled: true },
      { cadence: "weekly" },
      { sendTime: "10:00" },
      { days: "1,3,5" },
      { name: "Renamed", enabled: true }, // mixed: still rejected, nothing applied
    ]) {
      const res = await request(app).patch(`/pulses/${created!.id}`).send(body);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("re-key");
    }

    // Nothing leaked through, including from the mixed request.
    const after = await getPulse(created!.id);
    expect(after!.name).toBe("Patch Test Pulse");
    expect(after!.enabled).toBe(false);

    const renamed = await request(app)
      .patch(`/pulses/${created!.id}`)
      .send({ name: "Renamed Pulse" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe("Renamed Pulse");
  });

  it("PATCH delivery-field rejection never touches a backing subscription", async () => {
    const created = await createPulse({ name: "Backed Patch Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const sub = await insertBackingSubscription(true);
    await db.insert(pulseCard).values({
      pulseId: created!.id,
      kind: "report",
      title: "Morning Brief",
      reportType: "R1_MORNING",
      subscriptionId: sub.id,
      order: 0,
    });

    const res = await request(makeApp())
      .patch(`/pulses/${created!.id}`)
      .send({ enabled: false, sendTime: "23:45" });
    expect(res.status).toBe(409);

    const [after] = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.id, sub.id));
    expect(after!.enabled).toBe(true);
    expect(after!.sendTime).toBe("09:30");
    expect(after!.scheduleCron).toBe("30 9 * * *");
  });

  it("PUT recipients is rejected and leaves pulse_recipient untouched", async () => {
    const created = await createPulse({ name: "Recipients Test Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);

    const res = await request(makeApp())
      .put(`/pulses/${created!.id}/recipients`)
      .send({ channelIds: ["some-channel-id"] });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("re-key");

    const after = await getPulse(created!.id);
    expect(after!.recipients).toHaveLength(0);
  });
});

describe("pulse deletion and card removal", () => {
  it("a composer-created pulse (no backing subscriptions) deletes freely", async () => {
    const created = await createPulse({ name: "Free Delete Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    await addCard(created!.id, { title: "Morning Brief", reportType: "R1_MORNING" });

    const res = await request(makeApp()).delete(`/pulses/${created!.id}`);
    expect(res.status).toBe(200);
    createdPulseIds.pop(); // already deleted
    expect(await getPulse(created!.id)).toBeUndefined();
  });

  it("a composer-created card (no subscription) removes freely", async () => {
    const created = await createPulse({ name: "Free Card Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const withCard = await addCard(created!.id, { title: "Morning Brief", reportType: "R1_MORNING" });
    const cardId = withCard!.cards[0]!.id;

    const res = await request(makeApp()).delete(`/pulses/${created!.id}/cards/${cardId}`);
    expect(res.status).toBe(200);
    expect(res.body.cards).toHaveLength(0);
  });

  it("requires confirmation, then stops every migrated subscription before deleting", async () => {
    // The migration-group case: two live subscriptions in the group, only the
    // head recorded on the card. A card-scoped disable would silently leave
    // subTwo enabled and delivering.
    const created = await createPulse({ name: "Group Delete Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const subHead = await insertBackingSubscription(true, TEST_JID);
    const subTwo = await insertBackingSubscription(true, TEST_JID_2);
    await db.insert(pulseCard).values({
      pulseId: created!.id,
      kind: "report",
      title: "Morning Brief",
      reportType: "R1_MORNING",
      subscriptionId: subHead.id, // group head only, like migration
      order: 0,
    });

    const unconfirmed = await request(makeApp()).delete(`/pulses/${created!.id}`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.error).toMatch(/confirm/i);

    // A close or accidental click cannot change the schedule.
    expect(await getPulse(created!.id)).toBeDefined();
    const beforeConfirmation = await db
      .select({ id: pulseSubscription.id, enabled: pulseSubscription.enabled })
      .from(pulseSubscription)
      .where(inArray(pulseSubscription.id, [subHead.id, subTwo.id]));
    expect(beforeConfirmation).toHaveLength(2);
    expect(beforeConfirmation.every((s) => s.enabled)).toBe(true);

    const confirmed = await request(makeApp())
      .delete(`/pulses/${created!.id}`)
      .send({ confirmScheduleDelete: true });
    expect(confirmed.status).toBe(200);
    createdPulseIds.pop(); // already deleted
    expect(await getPulse(created!.id)).toBeUndefined();

    const after = await db
      .select({ id: pulseSubscription.id, enabled: pulseSubscription.enabled })
      .from(pulseSubscription)
      .where(inArray(pulseSubscription.id, [subHead.id, subTwo.id]));
    expect(after).toHaveLength(2);
    expect(after.every((s) => !s.enabled)).toBe(true);
  });

  it("refuses to remove a subscription-backed card — the subscription keeps its pulse reference", async () => {
    const created = await createPulse({ name: "Backed Card Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const sub = await insertBackingSubscription(true);
    const [card] = await db
      .insert(pulseCard)
      .values({
        pulseId: created!.id,
        kind: "report",
        title: "Morning Brief",
        reportType: "R1_MORNING",
        subscriptionId: sub.id,
        order: 0,
      })
      .returning();

    const res = await request(makeApp()).delete(`/pulses/${created!.id}/cards/${card!.id}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("re-key");

    // Card still present, subscription still enabled and referenced.
    const view = await getPulse(created!.id);
    expect(view!.cards).toHaveLength(1);
    expect(view!.cards[0]!.subscriptionId).toBe(sub.id);
    const [after] = await db
      .select({ enabled: pulseSubscription.enabled })
      .from(pulseSubscription)
      .where(eq(pulseSubscription.id, sub.id));
    expect(after!.enabled).toBe(true);
  });
});

/**
 * Flag ON — the pulse-keyed path owns delivery, so the edit refusals above lift.
 *
 * This is the point of tying the guard to the flag rather than deleting it:
 * turning the flag off is still a true rollback to the protected behaviour.
 */
describe("delivery editing under PULSE_KEYED_DISPATCH", () => {
  beforeEach(() => {
    process.env["PULSE_KEYED_DISPATCH"] = "true";
  });

  /**
   * The reason the vestigial guard came out. A pulse assembled entirely in the
   * composer — report cards added, a recipient chosen — could never send under
   * the pulse-keyed path, because dispatch bailed on "no subscription-backed
   * card". That check claimed the claim FK needed a subscription id, but
   * claimPulseDispatch inserts only pulseId. Meanwhile the UI could only tell
   * the user to "add a built-in report card" after they had added three.
   */
  it("a composer-built pulse with cards and a recipient is schedulable", async () => {
    const created = await createPulse({ name: "Composer Built Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    await addCard(created!.id, { title: "Morning Brief", reportType: "R1_MORNING" });

    const [ch] = await db.select({ id: channel.id }).from(channel).limit(1);
    if (!ch) return; // no channels registered in this environment

    const res = await request(makeApp())
      .put(`/pulses/${created!.id}/recipients`)
      .send({ channelIds: [ch.id] });
    expect(res.status).toBe(200);

    const view = await getPulse(created!.id);
    // No backing subscription anywhere — and that is now fine.
    expect(view!.cards.every((c) => c.subscriptionId === null)).toBe(true);
    expect(view!.schedulable).toBe(true);
    // Only thing left is the user's own decision to start it.
    expect(view!.blockers).toEqual(["Turn the schedule on"]);
  });

  /**
   * "Create a pulse from this" on a tile used to land on the register with an
   * empty pulse named after the raw ref — `network-pulse:last-7-days digest`.
   */
  it("seeds a pulse from a tile ref: real name, report card attached", async () => {
    const res = await request(makeApp())
      .post("/pulses")
      .send({
        name: "New pulse",
        sourceKind: "tile",
        sourceRef: "network-pulse:last-7-days",
        seed: true,
      });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);

    expect(res.body.name).toBe("Last 7 days");
    expect(res.body.cards).toHaveLength(1);
    expect(res.body.cards[0].reportType).toBe("R4_WEEKLY");
    // Only the audience is left to choose.
    expect(res.body.blockers).toEqual(["Choose at least one recipient"]);
  });

  it("an unmapped ref still gets a readable name, and no wrong card", async () => {
    const res = await request(makeApp())
      .post("/pulses")
      .send({ name: "New pulse", sourceKind: "tile", sourceRef: "unknown-board:mystery", seed: true });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);

    // Never the raw ref, and never a report that does not render this tile.
    expect(res.body.name).not.toContain(":");
    expect(res.body.cards).toHaveLength(0);
    expect(res.body.blockers).toContain("Add at least one report card");
  });

  it("an explicit New pulse is NOT seeded", async () => {
    const res = await request(makeApp())
      .post("/pulses")
      .send({ name: "New pulse", sourceKind: "question" });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);
    expect(res.body.name).toBe("New pulse");
    expect(res.body.cards).toHaveLength(0);
  });

  it("test-send refuses when there is nothing to send, rather than no-opping", async () => {
    const created = await createPulse({ name: "Untestable Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    const app = makeApp();

    // No recipients yet.
    const noRecipients = await request(app).post(`/pulses/${created!.id}/test-send`);
    expect(noRecipients.status).toBe(400);
    expect(noRecipients.body.error).toMatch(/recipient/i);

    const [ch] = await db.select({ id: channel.id }).from(channel).limit(1);
    if (!ch) return;
    await request(app).put(`/pulses/${created!.id}/recipients`).send({ channelIds: [ch.id] });

    // Recipient now present, but still no renderable card.
    const noCards = await request(app).post(`/pulses/${created!.id}/test-send`);
    expect(noCards.status).toBe(400);
    expect(noCards.body.error).toMatch(/card/i);
  });

  it("reports deliveryEditable and accepts a schedule edit", async () => {
    const created = await createPulse({ name: "Editable Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);
    expect(created!.deliveryEditable).toBe(true);

    const res = await request(makeApp())
      .patch(`/pulses/${created!.id}`)
      .send({ sendTime: "06:15", cadence: "weekly" });
    expect(res.status).toBe(200);

    const after = await getPulse(created!.id);
    expect(after!.sendTime).toBe("06:15");
    expect(after!.cadence).toBe("weekly");
  });

  it("still validates the schedule format", async () => {
    const created = await createPulse({ name: "Bad Time Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);

    const res = await request(makeApp())
      .patch(`/pulses/${created!.id}`)
      .send({ sendTime: "25:99" });
    expect(res.status).toBe(400);
  });

  it("rejects an unknown channel with 400 rather than 500 or a silent drop", async () => {
    const created = await createPulse({ name: "Unknown Channel Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);

    // Malformed id — must not reach Postgres as a bad uuid cast.
    const malformed = await request(makeApp())
      .put(`/pulses/${created!.id}/recipients`)
      .send({ channelIds: ["some-channel-id"] });
    expect(malformed.status).toBe(400);

    // Well-formed but nonexistent — must not be silently dropped, or the pulse
    // would deliver to fewer people than the caller believes.
    const missing = await request(makeApp())
      .put(`/pulses/${created!.id}/recipients`)
      .send({ channelIds: ["00000000-0000-4000-8000-000000000000"] });
    expect(missing.status).toBe(400);

    const after = await getPulse(created!.id);
    expect(after!.recipients).toHaveLength(0);
  });

  it("sets recipients from pulse_recipient — the table the scheduler reads", async () => {
    const created = await createPulse({ name: "Recipient Write Pulse", createdBy: "test" });
    createdPulseIds.push(created!.id);

    const [ch] = await db.select({ id: channel.id }).from(channel).limit(1);
    if (!ch) return; // no channels registered in this environment

    const res = await request(makeApp())
      .put(`/pulses/${created!.id}/recipients`)
      .send({ channelIds: [ch.id] });
    expect(res.status).toBe(200);

    const after = await getPulse(created!.id);
    expect(after!.recipients.map((r) => r.channelId)).toEqual([ch.id]);
  });
});

describe("pulse ownership gate", () => {
  it("a non-owner cannot rename, edit delivery, or delete someone else's pulse", async () => {
    const created = await createPulse({ name: "Owned Pulse", createdBy: "someone-else" });
    createdPulseIds.push(created!.id);

    const stranger = makeApp("test"); // session user ≠ createdBy, no admin env
    expect((await request(stranger).patch(`/pulses/${created!.id}`).send({ name: "Taken over" })).status).toBe(403);
    expect((await request(stranger).delete(`/pulses/${created!.id}`)).status).toBe(403);
    expect(
      (await request(stranger).post(`/pulses/${created!.id}/cards`).send({ title: "X", reportType: "R1_MORNING" }))
        .status,
    ).toBe(403);

    const untouched = await getPulse(created!.id);
    expect(untouched!.name).toBe("Owned Pulse");
    expect(untouched!.cards).toHaveLength(0);
  });

  it("seed-owned pulses (admin/system/example) stay editable by everyone", async () => {
    const created = await createPulse({ name: "Seeded Pulse", createdBy: "system" });
    createdPulseIds.push(created!.id);

    const res = await request(makeApp("test")).patch(`/pulses/${created!.id}`).send({ name: "Renamed Seed" });
    expect(res.status).toBe(200);
    expect((await getPulse(created!.id))!.name).toBe("Renamed Seed");
  });
});
