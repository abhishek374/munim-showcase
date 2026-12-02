/**
 * Durable pulse deletes.
 *
 * THE BUG THIS EXISTS FOR: deleting a pulse removes its row, and every
 * boot-time catalogue seeder decides whether to create a pulse by asking
 * whether it exists right now. A deliberate delete is therefore
 * indistinguishable from "never seeded", so the next server start puts the
 * pulse back, potentially resuming a delivery the owner deliberately stopped.
 *
 * A tombstone is what separates the two cases. `retirePulse` records one at
 * delete time; every recreator calls `loadRetirement` first and skips what the
 * owner has retired.
 *
 * Three key kinds, because the recreators do not agree on what identifies a
 * pulse:
 *
 *   name          seedExamplePulses
 *   source_ref    seedPulses (`registry:<id>`) — survives a registry rename
 *   subscription  migrateSubscriptionsToPulses, which keys on "is this
 *                 pulse_subscription claimed by a pulse_card?". Deleting a
 *                 pulse cascades its cards and unclaims the subscription, so
 *                 the migration re-wraps it into a new pulse under a name
 *                 derived from REPORT_NAMES. A name-only tombstone will not
 *                 stop it — this is the recreator that is easiest to miss.
 *
 * Retirement is not a soft delete. The pulse row is still hard-deleted, so no
 * read path, scheduler query, or digest builder needs a new filter and none can
 * forget one. The tombstone only ever answers "should a seeder recreate this?".
 *
 * Reversible: creating a pulse by the same name clears its name tombstone (see
 * createPulse), and `unretire` backs one out explicitly.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, eq, inArray } from "drizzle-orm";
import { db, pulse, pulseCard, pulseRetirement } from "@workspace/db";
import { logger } from "../../lib/logger.js";



/** registry_card: one built-in card the owner removed from a built-in pulse,
 *  keyed `<pulse source_ref>#<registryCardId>` (24-Nov-2026: a removed card
 *  came back on the next restart, because seedPulses inserts any declared card
 *  that is missing). */
export type RetirementKeyKind = "name" | "source_ref" | "subscription" | "registry_card";

export interface RetirementKey {
  kind: RetirementKeyKind;
  key: string;
}

/**
 * The retired keys for a client, as three sets — one lookup per boot rather
 * than one query per candidate pulse.
 */
export interface Retirement {
  names: Set<string>;
  sourceRefs: Set<string>;
  subscriptions: Set<string>;
  /** `<source_ref>#<registryCardId>` — see registryCardKey. */
  registryCards: Set<string>;
}

/** The registry_card key for one built-in card of one built-in pulse. */
export function registryCardKey(sourceRef: string, registryCardId: string): string {
  return `${sourceRef}#${registryCardId}`;
}

const EMPTY: Retirement = {
  names: new Set(),
  sourceRefs: new Set(),
  subscriptions: new Set(),
  registryCards: new Set(),
};

/**
 * Read the tombstones.
 *
 * Never throws. A seeder that cannot read retirement must not crash boot, but
 * it must also not silently recreate everything the owner deleted — so on a
 * read failure the caller gets empty sets AND a logged error. That is the
 * honest failure mode: the pre-fix behaviour, loudly, rather than a boot that
 * dies with the catalogue half-seeded.
 */
export async function loadRetirement(clientId = brandClientId()): Promise<Retirement> {
  try {
    const rows = await db
      .select({ keyKind: pulseRetirement.keyKind, key: pulseRetirement.key })
      .from(pulseRetirement)
      .where(eq(pulseRetirement.clientId, clientId));

    const out: Retirement = {
      names: new Set(),
      sourceRefs: new Set(),
      subscriptions: new Set(),
      registryCards: new Set(),
    };
    for (const r of rows) {
      if (r.keyKind === "name") out.names.add(r.key);
      else if (r.keyKind === "source_ref") out.sourceRefs.add(r.key);
      else if (r.keyKind === "subscription") out.subscriptions.add(r.key);
      else if (r.keyKind === "registry_card") out.registryCards.add(r.key);
    }
    return out;
  } catch (err) {
    logger.error({ err }, "Failed to read pulse retirements — seeders may recreate deleted pulses");
    return EMPTY;
  }
}

/**
 * Every key that would let a recreator rebuild this pulse.
 *
 * Read BEFORE the delete — the cards are about to cascade away with the row,
 * and their subscription ids are the migration's key.
 */
export async function retirementKeysFor(pulseId: string): Promise<RetirementKey[]> {
  const [row] = await db.select().from(pulse).where(eq(pulse.id, pulseId)).limit(1);
  if (!row) return [];

  const keys: RetirementKey[] = [{ kind: "name", key: row.name }];
  if (row.sourceRef) keys.push({ kind: "source_ref", key: row.sourceRef });

  const cards = await db
    .select({ subscriptionId: pulseCard.subscriptionId })
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, pulseId));
  for (const c of cards) {
    if (c.subscriptionId) keys.push({ kind: "subscription", key: c.subscriptionId });
  }
  return keys;
}

/**
 * Record the tombstones for a pulse about to be deleted.
 *
 * Call inside the same request as the delete and BEFORE it, so a crash between
 * the two leaves a tombstone with no pulse (harmless — the seeder skips a pulse
 * that is already absent) rather than a pulse with no tombstone (the bug).
 */
export async function retirePulse(
  pulseId: string,
  opts: { retiredBy?: string | null; clientId?: string } = {},
): Promise<RetirementKey[]> {
  const keys = await retirementKeysFor(pulseId);
  if (!keys.length) return [];

  const [row] = await db
    .select({ name: pulse.name, clientId: pulse.clientId })
    .from(pulse)
    .where(eq(pulse.id, pulseId))
    .limit(1);
  // The pulse's OWN client, not a constant: the seeders read retirement scoped
  // to the client they are seeding, so a tombstone filed under the wrong one
  // would be invisible to the very code it exists to stop.
  const clientId = opts.clientId ?? row?.clientId ?? brandClientId();

  await db
    .insert(pulseRetirement)
    .values(
      keys.map((k) => ({
        clientId,
        keyKind: k.kind,
        key: k.key,
        pulseName: row?.name ?? null,
        retiredBy: opts.retiredBy ?? null,
      })),
    )
    // Deleting, recreating, and deleting again is a normal thing to do. Keep
    // the first retirement rather than failing the second delete.
    .onConflictDoNothing();

  logger.info(
    { pulseId, pulseName: row?.name, keys: keys.map((k) => `${k.kind}:${k.key}`) },
    "Pulse retired — seeders will not recreate it",
  );
  return keys;
}

/**
 * Back a retirement out, so the seeders may create the pulse again.
 *
 * Called with `["name"]` when a pulse is created under a retired name: the
 * owner asking for that name back is a clearer signal than the old delete.
 * Source-ref and subscription tombstones are deliberately NOT cleared by a
 * create — a new pulse that happens to share a name is not the migrated
 * subscription the owner threw away, and clearing those would resurrect it.
 */
export async function unretire(
  keys: RetirementKey[],
  clientId = brandClientId(),
): Promise<void> {
  if (!keys.length) return;
  for (const kind of ["name", "source_ref", "subscription"] as const) {
    const forKind = keys.filter((k) => k.kind === kind).map((k) => k.key);
    if (!forKind.length) continue;
    await db
      .delete(pulseRetirement)
      .where(
        and(
          eq(pulseRetirement.clientId, clientId),
          eq(pulseRetirement.keyKind, kind),
          inArray(pulseRetirement.key, forKind),
        ),
      );
  }
}

/**
 * Retire a single subscription key, without retiring a pulse.
 *
 * For removing a subscription-backed CARD: the card's subscription becomes
 * unclaimed, which is the exact condition migrateSubscriptionsToPulses treats
 * as "needs wrapping", so without this the next boot builds a new pulse around
 * the card the user just removed. The pulse the card came from is untouched,
 * so its name must NOT be retired.
 */
export async function retireSubscriptionKey(
  subscriptionId: string,
  opts: { retiredBy?: string | null; clientId?: string | undefined } = {},
): Promise<void> {
  try {
    await db
      .insert(pulseRetirement)
      .values({
        clientId: opts.clientId ?? brandClientId(),
        keyKind: "subscription",
        key: subscriptionId,
        retiredBy: opts.retiredBy ?? null,
      })
      .onConflictDoNothing();
  } catch (err) {
    logger.error({ err, subscriptionId }, "Failed to retire subscription key");
  }
}

/**
 * Retire one built-in card of a built-in pulse, so seedPulses does not put it
 * back on the next boot. The pulse itself stays. Never throws: the card is
 * removed either way, and a failed tombstone is logged loudly.
 */
export async function retireRegistryCard(
  sourceRef: string,
  registryCardId: string,
  opts: { retiredBy?: string | null; clientId?: string | undefined; pulseName?: string | null } = {},
): Promise<void> {
  try {
    await db
      .insert(pulseRetirement)
      .values({
        clientId: opts.clientId ?? brandClientId(),
        keyKind: "registry_card",
        key: registryCardKey(sourceRef, registryCardId),
        pulseName: opts.pulseName ?? null,
        retiredBy: opts.retiredBy ?? null,
      })
      .onConflictDoNothing();
  } catch (err) {
    logger.error({ err, sourceRef, registryCardId }, "Failed to retire built-in card — it will return on the next boot");
  }
}

/** Clear a name tombstone. Safe when none exists. */
export async function unretireName(name: string, clientId = brandClientId()): Promise<void> {
  try {
    await unretire([{ kind: "name", key: name }], clientId);
  } catch (err) {
    // A create must not fail because the tombstone cleanup did.
    logger.error({ err, name }, "Failed to clear pulse name retirement");
  }
}

/** Everything currently retired, newest first — the audit/repair view. */
export async function listRetirements(clientId = brandClientId()) {
  return db
    .select()
    .from(pulseRetirement)
    .where(eq(pulseRetirement.clientId, clientId));
}
