/**
 * Durable pulse deletes — a deleted pulse must not come back on restart.
 *
 * The bug: every catalogue recreator decides what to create by asking whether
 * a pulse exists right now, so a successful delete is indistinguishable from
 * "never seeded" and the pulse returns on the next boot. Two recreators run
 * at startup and each identifies a pulse differently, so each needs its own
 * proof:
 *
 *   seedExamplePulses           matches on pulse.name
 *   migrateSubscriptionsToPulses matches on an unclaimed pulse_subscription,
 *                               which is what deleting a pulse produces
 *
 * Each test deletes through the real store and then runs the real seeder — the
 * "restart" — against the real database. Nothing here asserts on the tombstone
 * table directly: the observable claim is that the pulse stays gone.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  db,
  pulse,
  pulseCard,
  pulseSubscription,
  pulseRetirement,
  digestCard,
  type Pulse,
} from "@workspace/db";

import { ensurePulseRetirementSchema } from "../../lib/ensure-schema.js";
import {
  createPulse,
  deletePulse,
  migrateSubscriptionsToPulses,
  removeCard,
} from "./pulse-store.js";
import { loadRetirement, retirePulse } from "./pulse-retirement.js";
import { seedExamplePulses } from "./seed-example-pulses.js";
import { seedPulses } from "./seed-pulses.js";
import { PULSES } from "./pulse-registry.js";
import { refreshDigestCard } from "../digest/digest-scheduler.js";

// Names owned by this suite.
const EXAMPLE_NAME = "Morning Network Pulse";
const OWN_NAME = "Retirement Suite · Composer Pulse";

const SUB_REPORT_TYPE = "R1_MORNING";
const SUB_SCOPE = "retirement-suite-scope";
const REGISTRY_CLIENT = "retirement-suite-registry-client";

async function byName(name: string): Promise<Pulse | undefined> {
  const [row] = await db.select().from(pulse).where(eq(pulse.name, name)).limit(1);
  return row;
}

/**
 * Remove everything this suite could have created, including tombstones, so a
 * re-run starts from the same place and a failure can't poison the next one.
 */
async function cleanup(): Promise<void> {
  const names = [EXAMPLE_NAME, OWN_NAME];
  const rows = await db.select({ id: pulse.id }).from(pulse).where(inArray(pulse.name, names));
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    await db.delete(pulseCard).where(inArray(pulseCard.pulseId, ids));
    await db.delete(pulse).where(inArray(pulse.id, ids));
  }

  // Subscription-migration fixtures (and any pulse the migration built from
  // them) are keyed by the suite's private scope. They live under a private
  // client id, so this can never reach another suite's rows.
  const subs = await db
    .select({ id: pulseSubscription.id })
    .from(pulseSubscription)
    .where(eq(pulseSubscription.scope, SUB_SCOPE));
  const subIds = subs.map((s) => s.id);
  if (subIds.length) {
    const cards = await db
      .select({ pulseId: pulseCard.pulseId })
      .from(pulseCard)
      .where(inArray(pulseCard.subscriptionId, subIds));
    await db.delete(pulseCard).where(inArray(pulseCard.subscriptionId, subIds));
    const owner = [...new Set(cards.map((c) => c.pulseId))];
    if (owner.length) await db.delete(pulse).where(inArray(pulse.id, owner));
    await db.delete(pulseSubscription).where(inArray(pulseSubscription.id, subIds));
    await db
      .delete(pulseRetirement)
      .where(and(eq(pulseRetirement.keyKind, "subscription"), inArray(pulseRetirement.key, subIds)));
  }

  await db
    .delete(pulseRetirement)
    .where(and(eq(pulseRetirement.keyKind, "name"), inArray(pulseRetirement.key, names)));
  await db
    .delete(pulseRetirement)
    .where(eq(pulseRetirement.retiredBy, "retirement-suite"));

  // Everything under the migration tests' private client: pulses the migration
  // built, and their tombstones.
  const mine = await db
    .select({ id: pulse.id })
    .from(pulse)
    .where(eq(pulse.clientId, "retirement-suite-client"));
  const mineIds = mine.map((r) => r.id);
  if (mineIds.length) {
    await db.delete(pulseCard).where(inArray(pulseCard.pulseId, mineIds));
    await db.delete(pulse).where(inArray(pulse.id, mineIds));
  }
  await db
    .delete(pulseRetirement)
    .where(eq(pulseRetirement.clientId, "retirement-suite-client"));

  const registryRows = await db
    .select({ id: pulse.id })
    .from(pulse)
    .where(eq(pulse.clientId, REGISTRY_CLIENT));
  if (registryRows.length) {
    await db.delete(pulse).where(inArray(pulse.id, registryRows.map((row) => row.id)));
  }
  await db.delete(pulseRetirement).where(eq(pulseRetirement.clientId, REGISTRY_CLIENT));
}

// The suite provisions its own table, the same way boards.test.ts and
// channels.test.ts do — vitest never runs app.ts's startup schema guards.
beforeAll(ensurePulseRetirementSchema);
beforeEach(cleanup);
afterAll(cleanup);

// ── seedExamplePulses ────────────────────────────────────────────────────────

describe("example pulses", () => {
  it("does NOT recreate a deleted example on the next boot", async () => {
    await seedExamplePulses();
    const seeded = await byName(EXAMPLE_NAME);
    expect(seeded).toBeDefined();

    await deletePulse(seeded!.id);
    await seedExamplePulses();
    expect(await byName(EXAMPLE_NAME)).toBeUndefined();
  });
});

describe("registry pulses", () => {
  it("does NOT recreate a deleted catalogue pulse on the next boot", async () => {
    const def = PULSES[0]!;
    await seedPulses(REGISTRY_CLIENT);
    const [seeded] = await db
      .select()
      .from(pulse)
      .where(and(eq(pulse.clientId, REGISTRY_CLIENT), eq(pulse.sourceRef, `registry:${def.id}`)))
      .limit(1);
    expect(seeded).toBeDefined();

    await deletePulse(seeded!.id);
    await seedPulses(REGISTRY_CLIENT);

    const [returned] = await db
      .select({ id: pulse.id })
      .from(pulse)
      .where(and(eq(pulse.clientId, REGISTRY_CLIENT), eq(pulse.sourceRef, `registry:${def.id}`)))
      .limit(1);
    expect(returned).toBeUndefined();
  });
});

describe("stale digest work", () => {
  it("treats work queued before deletion as a no-op", async () => {
    const created = await createPulse({ name: OWN_NAME, createdBy: "retirement-suite" });
    const [card] = await db
      .insert(pulseCard)
      .values({
        pulseId: created!.id,
        kind: "report",
        title: "Morning brief",
        reportType: SUB_REPORT_TYPE,
      })
      .returning({ id: pulseCard.id });

    await deletePulse(created!.id);
    await expect(
      refreshDigestCard({
        pulseId: created!.id,
        cardId: card!.id,
        title: "Morning brief",
        reportType: SUB_REPORT_TYPE,
      }),
    ).resolves.toBe(false);

    const rows = await db
      .select({ id: digestCard.id })
      .from(digestCard)
      .where(eq(digestCard.cardId, card!.id));
    expect(rows).toHaveLength(0);
  });
});

// ── migrateSubscriptionsToPulses — the recreator a name tombstone misses ─────

describe("subscription migration", () => {
  /**
   * These run under their own client id.
   *
   * migrateSubscriptionsToPulses sweeps every unclaimed pulse_subscription for
   * one client and is fail-soft over the whole loop, so against the shared
   * "default" client it would both wrap other suites' in-flight fixtures
   * (pinning them behind a pulse_card FK their cleanup then trips over) and
   * abort before reaching this suite's rows whenever a concurrent delete threw.
   * A private client makes the sweep see exactly these rows and nothing else.
   */
  const MIGRATION_CLIENT = "retirement-suite-client";

  async function makeSubscription(): Promise<string> {
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        clientId: MIGRATION_CLIENT,
        reportType: SUB_REPORT_TYPE,
        // target_jid is NOT NULL; nothing dispatches in this suite, so a
        // clearly-fake JID is safer than borrowing a real channel's.
        targetJid: "retirement-suite@g.us",
        scheduleCron: "30 7 * * *",
        scope: SUB_SCOPE,
        sendTime: "07:30",
        days: "*",
        enabled: true,
        createdBy: "retirement-suite",
      })
      .returning({ id: pulseSubscription.id });
    return sub!.id;
  }

  /** The pulse the migration built for this suite's subscription, if any. */
  async function migratedPulse(subId: string): Promise<Pulse | undefined> {
    const [card] = await db
      .select({ pulseId: pulseCard.pulseId })
      .from(pulseCard)
      .where(eq(pulseCard.subscriptionId, subId))
      .limit(1);
    if (!card) return undefined;
    const [row] = await db.select().from(pulse).where(eq(pulse.id, card.pulseId)).limit(1);
    return row;
  }

  it("wraps an unclaimed subscription (the migration still works)", async () => {
    const subId = await makeSubscription();
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    expect(await migratedPulse(subId)).toBeDefined();
  });

  it("does NOT re-wrap the subscription of a deleted pulse", async () => {
    const subId = await makeSubscription();
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    const wrapped = await migratedPulse(subId);
    expect(wrapped).toBeDefined();

    // Deleting cascades the card, which is exactly what unclaims the
    // subscription and made the migration rebuild it on the next boot.
    await deletePulse(wrapped!.id, { confirmScheduleDelete: true });
    expect(await migratedPulse(subId)).toBeUndefined();

    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    expect(await migratedPulse(subId)).toBeUndefined();
  });

  it("does NOT re-wrap a subscription whose CARD was removed", async () => {
    // Removing a subscription-backed card leaves the same unclaimed
    // subscription a deleted pulse does, so without a tombstone the migration
    // builds a second pulse around the card the user just removed.
    const subId = await makeSubscription();
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    const wrapped = await migratedPulse(subId);
    expect(wrapped).toBeDefined();

    const [card] = await db
      .select({ id: pulseCard.id })
      .from(pulseCard)
      .where(eq(pulseCard.subscriptionId, subId))
      .limit(1);

    await removeCard(wrapped!.id, card!.id);
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);

    expect(await migratedPulse(subId)).toBeUndefined();
    // The pulse the card was removed from must survive — only the card went.
    const [still] = await db.select().from(pulse).where(eq(pulse.id, wrapped!.id)).limit(1);
    expect(still).toBeDefined();
  });

  it("keys on the subscription, so a rename before delete cannot defeat it", async () => {
    // A name-only tombstone would record the renamed name and let the
    // migration recreate the pulse under its REPORT_NAMES-derived name.
    const subId = await makeSubscription();
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    const wrapped = await migratedPulse(subId);

    await db
      .update(pulse)
      .set({ name: "Renamed Before Delete" })
      .where(eq(pulse.id, wrapped!.id));

    await deletePulse(wrapped!.id, { confirmScheduleDelete: true });
    await migrateSubscriptionsToPulses(MIGRATION_CLIENT);
    expect(await migratedPulse(subId)).toBeUndefined();
  });
});

// ── Reversibility ────────────────────────────────────────────────────────────

describe("un-retiring", () => {
  it("clears the name tombstone when the user creates that name again", async () => {
    const original = await createPulse({ name: OWN_NAME, createdBy: "retirement-suite" });
    await deletePulse(original!.id);

    // The owner asking for the name back outranks the earlier delete.
    const made = await createPulse({ name: OWN_NAME, createdBy: "retirement-suite" });
    expect(made).toBeDefined();

    const retired = await loadRetirement();
    expect(retired.names.has(OWN_NAME)).toBe(false);

    await db.delete(pulse).where(eq(pulse.id, made!.id));
  });
});

// ── Tombstone mechanics ──────────────────────────────────────────────────────

describe("retirement keys", () => {
  it("records name, source ref, and every card subscription", async () => {
    const [row] = await db
      .insert(pulse)
      .values({
        name: OWN_NAME,
        sourceKind: "builtin",
        sourceRef: "registry:retirement-suite",
        createdBy: "retirement-suite",
      })
      .returning();

    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: SUB_REPORT_TYPE,
        targetJid: "retirement-suite@g.us",
        scheduleCron: "30 7 * * *",
        scope: SUB_SCOPE,
        sendTime: "07:30",
        days: "*",
        enabled: false,
        createdBy: "retirement-suite",
      })
      .returning({ id: pulseSubscription.id });

    await db.insert(pulseCard).values({
      pulseId: row!.id,
      kind: "report",
      title: "Card",
      reportType: SUB_REPORT_TYPE,
      subscriptionId: sub!.id,
    });

    const keys = await retirePulse(row!.id, { retiredBy: "retirement-suite" });
    expect(keys).toEqual(
      expect.arrayContaining([
        { kind: "name", key: OWN_NAME },
        { kind: "source_ref", key: "registry:retirement-suite" },
        { kind: "subscription", key: sub!.id },
      ]),
    );

    const retired = await loadRetirement();
    expect(retired.names.has(OWN_NAME)).toBe(true);
    expect(retired.sourceRefs.has("registry:retirement-suite")).toBe(true);
    expect(retired.subscriptions.has(sub!.id)).toBe(true);

    await db.delete(pulseCard).where(eq(pulseCard.pulseId, row!.id));
    await db.delete(pulse).where(eq(pulse.id, row!.id));
    await db
      .delete(pulseRetirement)
      .where(eq(pulseRetirement.key, "registry:retirement-suite"));
  });

  it("survives delete → recreate → delete without failing the second delete", async () => {
    // The unique index makes a naive second insert throw; the delete path must
    // stay idempotent or the user sees a 500 on an ordinary re-delete.
    const original = await createPulse({ name: OWN_NAME, createdBy: "retirement-suite" });
    await deletePulse(original!.id);

    const again = await createPulse({ name: OWN_NAME, createdBy: "retirement-suite" });
    await expect(deletePulse(again!.id)).resolves.toEqual([]);
    expect(await byName(OWN_NAME)).toBeUndefined();
  });
});
