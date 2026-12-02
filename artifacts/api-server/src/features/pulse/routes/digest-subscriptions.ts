/**
 * Digest subscriptions API — a DIFFERENT question from ../routes/subscriptions.ts
 * (which is the channel-based WhatsApp delivery subscription). This is
 * self-serve, per-user, no admin approval: GET the catalogue with each
 * pulse's subscribed state, POST/DELETE to subscribe/unsubscribe, and the
 * first-run "suggested set" auto-subscribe.
 *
 * GET    /api/pulses/subscriptions
 * POST   /api/pulses/:id/subscribe
 * DELETE /api/pulses/:id/subscribe
 * POST   /api/pulses/subscriptions/suggested
 */
import { brandClientId } from "../../../lib/brand-context.js";
import { getPulse } from "../pulse-store.js";
import { isUuid } from "../../boards/board-store.js";
import { Router } from "express";
import type { Request, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { db, pulse, pulseCard, pulseRecipient, channel, board } from "@workspace/db";
import {
  getSubscribedPulseIds,
  subscribe,
  unsubscribe,
  hasAnySubscription,
} from "../../digest/digest-store.js";
import { isDigestCapable } from "../../digest/digest-scheduler.js";
import { logger } from "../../../lib/logger.js";

const router: Router = Router();

const BOARD_SECTION_TO_FUNCTION: Record<string, string> = {
  trading: "Sales",
  marketing: "Marketing",
  product: "Marketing",
  inventory: "Operations",
  finance: "Finance",
  people: "People",
};

/** "Hourly · 10:00–21:00" / "Weekly · Mon 08:00" / "Daily · 21:20" — derived,
 *  never stored (README §2.1: display strings are derived from cadence). */
function cadenceLabel(cadence: string, sendTime: string, days: string): string {
  const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  if (cadence === "hourly") return `Hourly · 10:00–21:00`;
  if (cadence === "weekly") {
    const dow = days !== "*" ? Number(days.split(",")[0]) : 1;
    return `Weekly · ${dowNames[dow] ?? "Mon"} ${sendTime}`;
  }
  if (cadence === "monthly") return `Monthly · 1st ${sendTime}`;
  return `Daily · ${sendTime}`;
}

/**
 * Which pulses the first-run flow offers to follow.
 *
 * By SOURCE, not by a name list. The old list named the eight D_* catalogue
 * pulses — retired with the digest rebuild, so the list matched nothing and
 * first-run auto-subscribe silently subscribed a new user to zero pulses. A
 * name list also breaks on every rename; "registry:" is the property actually
 * meant: the designed, seeded set, whatever it currently contains.
 */
const suggestedPulse = (sourceRef: string | null): boolean =>
  (sourceRef ?? "").startsWith("registry:");

async function catalogueFor(userId: string) {
  const rows = await db
    .select({
      id: pulse.id,
      name: pulse.name,
      cadence: pulse.cadence,
      sendTime: pulse.sendTime,
      days: pulse.days,
      sourceKind: pulse.sourceKind,
      status: pulse.status,
      sourceRef: pulse.sourceRef,
      sourceLabel: pulse.sourceLabel,
      sourceBoardSlug: pulse.sourceBoardSlug,
      section: board.section,
      digestReportType: pulseCard.reportType,
      cardKind: pulseCard.kind,
      cardSpec: pulseCard.cardSpec,
    })
    .from(pulse)
    // Brand isolation: this brand's pulses only, and the source board of the
    // same brand (slugs repeat across brands).
    .leftJoin(board, and(eq(board.slug, pulse.sourceBoardSlug), eq(board.clientId, pulse.clientId)))
    .leftJoin(pulseCard, eq(pulseCard.pulseId, pulse.id))
    .where(eq(pulse.clientId, brandClientId()));
  // No pulse.enabled filter: enabled is the WhatsApp DELIVERY switch
  // (createPulse defaults it false until a schedule is set) and must not hide
  // a freshly created pulse from the digest catalogue — the digest's own
  // on/off lever is the per-user subscription.

  // Seeded D_* pulses plus user-created R-typed ones (Ask/board/tile), deduped
  // to one entry per pulse — a multi-card pulse is still one digest feed.
  const seen = new Set<string>();
  const digestOnly = rows.filter((r) => {
    if (
      seen.has(r.id) ||
      // Drafts are being composed — not subscribable until published.
      r.status === "draft" ||
      !isDigestCapable(r.sourceKind, r.digestReportType, { kind: r.cardKind, cardSpec: r.cardSpec })
    )
      return false;
    seen.add(r.id);
    return true;
  });
  const pulseIds = digestOnly.map((r) => r.id);

  const recipients = pulseIds.length
    ? await db
        .select({ pulseId: pulseRecipient.pulseId, displayName: channel.displayName })
        .from(pulseRecipient)
        .innerJoin(channel, eq(pulseRecipient.channelId, channel.id))
        .where(and(inArray(pulseRecipient.pulseId, pulseIds), eq(channel.clientId, brandClientId())))
    : [];
  const recipientsByPulse = new Map<string, string[]>();
  for (const r of recipients) {
    const list = recipientsByPulse.get(r.pulseId) ?? [];
    list.push(r.displayName);
    recipientsByPulse.set(r.pulseId, list);
  }

  const subscribed = new Set(await getSubscribedPulseIds(userId));

  return digestOnly.map((r) => ({
    id: r.id,
    name: r.name,
    functionLabel: BOARD_SECTION_TO_FUNCTION[r.section ?? "trading"] ?? "Sales",
    cadenceLabel: cadenceLabel(r.cadence, r.sendTime, r.days),
    sourceBoardSlug: r.sourceBoardSlug,
    // "Ask Munim" / "Board · Network Pulse" — the catalogue card's description
    // fallback for user-created pulses the frontend has no copy for.
    sourceLabel: r.sourceLabel,
    sendsTo: recipientsByPulse.get(r.id) ?? [],
    subscribed: subscribed.has(r.id),
    suggested: suggestedPulse(r.sourceRef),
  }));
}

router.get("/subscriptions", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  try {
    res.json({ pulses: await catalogueFor(userId) });
  } catch (err) {
    logger.error({ err, userId }, "GET /pulses/subscriptions failed");
    res.status(500).json({ error: "Failed to load pulse catalogue" });
  }
});

router.post("/subscriptions/suggested", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  try {
    if (await hasAnySubscription(userId)) {
      res.json({ ok: true, alreadySubscribed: true });
      return;
    }
    const catalogue = await catalogueFor(userId);
    const toSubscribe = catalogue.filter((p) => p.suggested);
    for (const p of toSubscribe) await subscribe(userId, p.id);
    res.json({ ok: true, subscribed: toSubscribe.length });
  } catch (err) {
    logger.error({ err, userId }, "POST /pulses/subscriptions/suggested failed");
    res.status(500).json({ error: "Failed to auto-subscribe" });
  }
});

router.post("/:id/subscribe", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = String(req.params.id);
  try {
    // The brand-filtered lookup: another brand's pulse is "not found".
    const row = isUuid(id) ? await getPulse(id) : undefined;
    if (!row) {
      res.status(404).json({ error: "Pulse not found" });
      return;
    }
    await subscribe(userId, id!);
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, userId, pulseId: id }, "POST /pulses/:id/subscribe failed");
    res.status(500).json({ error: "Failed to subscribe" });
  }
});

/**
 * Unsubscribing is a VIEW preference, owners included. This used to 409 the
 * owner ("Transfer ownership first — a pulse always has an owner"), reading
 * rule 02 as if the subscription carried ownership — it doesn't: ownership
 * is `createdBy`, untouched here, and the ownership invariant is enforced
 * where it can actually break (transfer and delete). The guard's only real
 * effect was that "Remove from digest" failed on your own pulses (30-Aug).
 */
router.delete("/:id/subscribe", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = String(req.params.id);
  try {
    // The brand-filtered lookup: another brand's pulse is "not found".
    const row = isUuid(id) ? await getPulse(id) : undefined;
    if (!row) {
      res.status(404).json({ error: "Pulse not found" });
      return;
    }
    await unsubscribe(userId, id!);
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, userId, pulseId: id }, "DELETE /pulses/:id/subscribe failed");
    res.status(500).json({ error: "Failed to unsubscribe" });
  }
});

export default router;
