/**
 * Publish the registry's pulses into the database.
 *
 * Running this is what makes a designed pulse a real one: it appears in the
 * Pulse Digest and on the Pulses config screen, carries its schedule, and its
 * cards carry the renderer key a scheduler needs. Nothing else has to be
 * clicked.
 *
 * Idempotent, and matched on `card_spec.registryPulseId` rather than on name,
 * so renaming a pulse in the registry updates the existing row instead of
 * creating a second one alongside it. Safe to run on every boot.
 *
 * Two things it deliberately does NOT do:
 *
 *  - It does not enable delivery. `enabled` is false on first insert, matching
 *    the guidelines' "created paused" rule: a pulse never sends until its owner
 *    turns it on. Re-running never re-disables one that has been enabled — the
 *    owner's decision outranks the registry's default.
 *  - It does not add recipients. Recipients are always chosen explicitly; the
 *    registry says a pulse is WhatsApp-capable, not who it goes to.
 */

import { brandClientId } from "../../lib/brand-context.js";
import { and, eq } from "drizzle-orm";
import { db, pulse, pulseCard } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { loadRetirement, registryCardKey, type Retirement } from "./pulse-retirement.js";
import { cardSpecFor, type PulseDef } from "./pulse-registry.js";
import { visiblePulses } from "./pulse-visibility.js";

export interface SeedResult {
  created: string[];
  updated: string[];
  skipped: string[];
}

function registryCardIdOf(cardSpec: unknown): string | null {
  if (!cardSpec || typeof cardSpec !== "object") return null;
  const id = (cardSpec as { registryCardId?: unknown }).registryCardId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

async function seedOne(def: PulseDef, clientId: string, retired?: Retirement): Promise<"created" | "updated"> {
  const existing = await db
    .select({ id: pulse.id })
    .from(pulse)
    .where(and(eq(pulse.clientId, clientId), eq(pulse.sourceRef, `registry:${def.id}`)))
    .limit(1);

  const shared = {
    name: def.name,
    sourceKind: "builtin" as const,
    sourceRef: `registry:${def.id}`,
    sourceLabel: "Built in",
    sourceBoardSlug: def.boardSlug,
    // Live refreshes its digest card every run; the daily ones once a day.
    refreshMode: def.cadence === "hourly" ? "live" : "daily",
    cadence: def.cadence,
    sendTime: def.sendTime,
    days: "*",
    timezone: def.timezone,
    updatedAt: new Date(),
  };

  let pulseId: string;
  let outcome: "created" | "updated";

  if (existing[0]) {
    pulseId = existing[0].id;
    // `enabled` is intentionally absent — see the note at the top of the file.
    await db.update(pulse).set(shared).where(eq(pulse.id, pulseId));
    outcome = "updated";
  } else {
    const [row] = await db
      .insert(pulse)
      .values({ ...shared, clientId, enabled: false, createdBy: "system" })
      .returning({ id: pulse.id });
    pulseId = row.id;
    outcome = "created";
  }

  // Digest records reference card IDs. Updating a declared registry card in
  // place preserves the day's stored model across an ordinary server restart;
  // only genuinely removed registry cards are deleted.
  const existingCards = await db
    .select({ id: pulseCard.id, cardSpec: pulseCard.cardSpec })
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, pulseId));
  const byRegistryCardId = new Map(
    existingCards.flatMap((card) => {
      const registryCardId = registryCardIdOf(card.cardSpec);
      return registryCardId ? [[registryCardId, card.id] as const] : [];
    }),
  );
  const declaredCardIds = new Set(def.cards.map((card) => card.id));

  for (const card of def.cards) {
    // A built-in card the owner removed stays removed (registry_card tombstone).
    if (retired?.registryCards.has(registryCardKey(shared.sourceRef, card.id))) continue;
    const values = {
        pulseId,
        kind: "report",
        title: card.title,
        // report_type stays NULL on purpose. It names a built-in R-report, and
        // these cards are not one — they carry their own spec. Putting a
        // renderer id here would make them look like the very rows the audit
        // is meant to catch (report_type set, card_spec null).
        reportType: null,
        cardSpec: cardSpecFor(def, card),
        order: card.order,
    };
    const existingCardId = byRegistryCardId.get(card.id);
    if (existingCardId) {
      await db.update(pulseCard).set(values).where(eq(pulseCard.id, existingCardId));
    } else {
      await db.insert(pulseCard).values(values);
    }
  }

  for (const existingCard of existingCards) {
    const registryCardId = registryCardIdOf(existingCard.cardSpec);
    if (registryCardId && !declaredCardIds.has(registryCardId)) {
      await db.delete(pulseCard).where(eq(pulseCard.id, existingCard.id));
    }
  }

  return outcome;
}

export async function seedPulses(clientId = brandClientId()): Promise<SeedResult> {
  const result: SeedResult = { created: [], updated: [], skipped: [] };

  // A retired pulse is absent, and absent is exactly what the sourceRef lookup
  // in seedOne treats as "create it". Skip the ones the owner deleted, keyed on
  // sourceRef so a registry rename doesn't sneak a retired pulse back in under
  // a new name. See pulse-retirement.ts.
  const retired = await loadRetirement(clientId);

  // The registry as this brand sees it (pulse-visibility.ts): a card whose
  // tile the brand's data cannot feed is not published, and a pulse left
  // with no card is not created. Exactly PULSES in legacy mode.
  for (const def of visiblePulses()) {
    if (retired.sourceRefs.has(`registry:${def.id}`)) {
      result.skipped.push(def.name);
      continue;
    }
    try {
      const outcome = await seedOne(def, clientId, retired);
      result[outcome].push(def.name);
    } catch (error) {
      // One bad definition must not stop the others from publishing.
      logger.error({ err: error, pulse: def.id }, "pulse seed failed");
    }
  }

  logger.info(
    {
      created: result.created.length,
      updated: result.updated.length,
      skipped: result.skipped.length,
    },
    "pulse registry seeded",
  );
  return result;
}
