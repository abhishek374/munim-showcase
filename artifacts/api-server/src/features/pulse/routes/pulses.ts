/**
 * Pulses API — the v2 entity.
 *
 * GET    /api/pulses            — register
 * POST   /api/pulses            — create
 * GET    /api/pulses/:id
 * PATCH  /api/pulses/:id        — rename always; delivery fields when editable
 * DELETE /api/pulses/:id        — confirmed live-delivery delete stops its full subscription group
 * POST   /api/pulses/:id/cards
 * DELETE /api/pulses/:id/cards/:cardId — 409 when subscription-backed and not editable
 * PUT    /api/pulses/:id/recipients — 409 when not editable
 * POST   /api/pulses/:id/refresh  — re-run the digest refresh now (bounded wait, else 202)
 * GET    /api/pulses/meta/card-types
 *
 * DELIVERY EDITING TRACKS PULSE_KEYED_DISPATCH, because the flag decides who
 * owns delivery truth.
 *
 * Flag off: start() registers one cron per pulse_subscription, taking the
 * schedule from subscription.scheduleCron and the audience from
 * subscription→channel. A migrated pulse can group several subscriptions while
 * its cards record only the group head, so any edit would change some rows and
 * leave the rest delivering the old config — a half-applied edit reaching a
 * real WhatsApp group. Refused with 409.
 *
 * Flag on: start() calls startPulseKeyed() and returns, so the per-subscription
 * path never registers. The cron comes from pulse.sendTime/days and the targets
 * from pulse_recipient; backing subscriptions survive only to supply each
 * card's scope and enabled/paused lifecycle. Delivery config is pulse-owned, so
 * editing it is both safe and the only way to change what ships.
 *
 * Responses carry `deliveryEditable` so the UI renders real controls or
 * read-only status without duplicating this rule. Note it is independent of
 * `schedulable`: a composer-created pulse is editable but has no backing
 * subscription, so the claim FK has nothing to point at and it never sends.
 *
 * Every accepted mutation still calls reconcileScheduler so the pulse-keyed
 * job set converges without a server restart (no-op when the flag is off).
 */
import { brandClientId } from "../../../lib/brand-context.js";
import { markAcceptedOnSuccess } from "../../ask/llm-usage-ledger.js";
import { Router } from "express";
import type { Request, Response } from "express";
import {
  addCard,
  setCardViz,
  setCardHiddenSections,
  setCardTitle,
  reorderCards,
  availableCardTypes,
  cardsLiveAvailable,
  createPulse,
  createPulseWithCards,
  deletePulse,
  DeleteConfirmationRequiredError,
  deliveryEditsAllowed,
  DeliveryContractError,
  getPulse,
  isCadence,
  isRefreshMode,
  isSourceKind,
  listPulses,
  removeCard,
  replaceCard,
  CardReplaceError,
  setRecipients,
  UnknownChannelError,
  updatePulse,
} from "../pulse-store.js";
import { reloadPulse, reloadSubscription, sendPulseNow } from "../scheduler.js";
import { answerCardBuildable, resolveAnswerTable } from "../answer-card.js";
import { cleanAnswerCardTitle } from "../answer-card-meta.js";
import { and, eq } from "drizzle-orm";
import { db, channel, liveRequest, pulse, pulseCard, users } from "@workspace/db";
import { canAdminBrand } from "../../../lib/admin.js";
import { reloadDigestJob, triggerDigestNow } from "../../digest/digest-scheduler.js";
import { subscribe as subscribeDigest, latestDigestRunAt } from "../../digest/digest-store.js";
import { cardForRef } from "../tile-cards.js";
import * as whatsapp from "../../whatsapp/index.js";
import { resolveCardDraft, adaptForWhatsApp, type CardContext, type ReferenceImage } from "../wa-adapt.js";
import { registryCardSendable, resolveSources, buildCardModel } from "../card-models.js";
import { renderPulseCard, type CardSource } from "../pulse-registry.js";
import { renderWaVariant, renderReportCard, renderAnswerCard, type WaVariantSpec } from "../report-renderer.js";
import { registryIdForReportType } from "../report-meta.js";
import { logger } from "../../../lib/logger.js";

const router = Router();

/**
 * Reconcile the live scheduler job after a pulse mutation. reloadPulse is a
 * no-op unless the pulse-keyed cutover flag is on; under the flag it re-derives
 * schedulability (enabled pulse, enabled backing subscription, recipients) so
 * every mutation converges the job set without a server restart. Fire-and-log:
 * the HTTP response should not block on cron bookkeeping.
 */
function reconcileScheduler(pulseId: string): void {
  reloadPulse(pulseId).catch((err) => {
    logger.error({ err, pulseId }, "Failed to reconcile pulse scheduler job");
  });
  // The digest refresh job is a separate registration from WhatsApp dispatch
  // (see digest-scheduler.ts) but follows the same lifecycle: any pulse
  // mutation reconciles it. No-op for pulses that can't feed a digest.
  reloadDigestJob(pulseId).catch((err) => {
    logger.error({ err, pulseId }, "Failed to reconcile digest refresh job");
  });
}

/** A delete must not return while its now-invalid cron jobs are still
 * registered. Other mutations can remain fire-and-log, but deletion has no
 * useful follow-up work and must make the stopped state observable at once. */
async function reconcileDeletedPulse(
  pulseId: string,
  subscriptionIds: string[],
): Promise<void> {
  const results = await Promise.allSettled([
    reloadPulse(pulseId),
    reloadDigestJob(pulseId),
    ...subscriptionIds.map((subscriptionId) => reloadSubscription(subscriptionId)),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      logger.error({ err: result.reason, pulseId }, "Failed to cancel a deleted pulse scheduler job");
    }
  }
}

/** Fire-and-forget first refresh so a just-created pulse's card shows up in
 *  the digest immediately instead of at its next cron fire. Never awaited in
 *  a request handler — the builder includes a narration round trip. */
function refreshDigestSoon(pulseId: string): void {
  triggerDigestNow(pulseId).then(
    (produced) => {
      // false is triggerDigestNow's silent path — no digest-capable card, or
      // every card's build came back empty. The create already told the user
      // "it's in your digest", so a no-op here must at least be loggable.
      if (!produced) logger.warn({ pulseId }, "First digest refresh produced no card");
    },
    (err) => {
      logger.error({ err, pulseId }, "First digest refresh failed");
    },
  );
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
/** ~4MB of raw image = ~5.6MB base64. */
const IMAGE_B64_MAX = 5_600_000;

/** Position + siblings + current layout for one card — attached to every
 *  adapt/redraw call BY DEFAULT (30-Aug), so "card 2" and "the current hero"
 *  resolve without the owner pasting anything. */
function cardContextFor(
  rows: { id: string; title: string; order: number; cardSpec: unknown }[],
  cardId: string,
): CardContext | undefined {
  const ordered = [...rows].sort((a, b) => a.order - b.order);
  const idx = ordered.findIndex((r) => r.id === cardId);
  if (idx < 0) return undefined;
  return {
    position: idx + 1,
    total: ordered.length,
    siblings: ordered.map((r) => r.title),
    currentSpec: waVariantOf(ordered[idx]!.cardSpec)?.spec ?? null,
  };
}

function parseReferenceImage(v: unknown): ReferenceImage | null {
  if (!v || typeof v !== "object") return null;
  const { mimeType, data } = v as { mimeType?: unknown; data?: unknown };
  if (typeof mimeType !== "string" || !IMAGE_MIME.has(mimeType)) return null;
  if (typeof data !== "string" || data.length === 0 || data.length > IMAGE_B64_MAX) return null;
  return { mimeType, data };
}

/** Pulses created by the seeders or before ownership tracking existed. They
 *  belong to the product, not a person, so they stay editable by everyone
 *  until a real role system exists. */
const SEED_OWNERS = new Set(["admin", "system", "example"]);

const OWNER_ONLY =
  "Only this pulse's owner can change it. Subscribe to follow it, or create your own pulse from the same source.";

/** The base name if unused, else the first "<base> N" (N ≥ 2) no pulse holds. */
async function freeDraftName(base: string): Promise<string> {
  const taken = new Set((await listPulses()).map((p) => p.name.trim().toLowerCase()));
  if (!taken.has(base.trim().toLowerCase())) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${Date.now()}`;
}

function isPulseNameConflict(err: unknown): boolean {
  const error = err as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  const code = error?.code ?? error?.cause?.code;
  const constraint = error?.constraint ?? error?.cause?.constraint;
  return code === "23505" && constraint === "pulse_client_name_unique";
}

/**
 * Ownership gate for every pulse mutation: the creator edits their own pulse;
 * a super admin, or the admin of the brand this request runs as, edits any
 * (two-tier admin, lib/admin.ts canAdminBrand — pulses are per brand).
 */
async function canEditPulse(req: Request, pulseId: string): Promise<boolean> {
  const [row] = await db
    .select({ createdBy: pulse.createdBy })
    .from(pulse)
    .where(eq(pulse.id, pulseId))
    .limit(1);
  if (!row) return true; // missing pulse → the route's own 404 answers
  if (SEED_OWNERS.has(row.createdBy)) return true;
  const userId = req.session?.userId;
  if (!userId) return false;
  if (row.createdBy === userId) return true;
  try {
    return await canAdminBrand(userId);
  } catch {
    // A malformed/non-UUID session userId (a test fixture, a stale or
    // tampered session) must fail closed — not editable — never bubble up
    // as a 500 from what is otherwise a clean 403 gate.
    return false;
  }
}

const DELIVERY_EDIT_DEFERRED =
  "Delivery editing (schedule, cadence, recipients, enable/pause) is not available yet: " +
  "delivery still runs per-subscription and a pulse can group several subscriptions, so a " +
  "partial edit could silently misdeliver. This lands with the pulse↔scheduler re-key.";

// Literal path first so "meta" is never parsed as an :id.
router.get("/meta/card-types", (_req: Request, res: Response) => {
  res.json(availableCardTypes());
});

/** Prefill for the create-step draft when arriving from a board/tile — was
 *  server-internal, exposed for the draft flow (HANDOFF-pulse-create-step.md
 *  §4A). */
router.get("/meta/card-for-ref", (req: Request, res: Response) => {
  const ref = typeof req.query.ref === "string" ? req.query.ref : null;
  const kind = typeof req.query.kind === "string" ? req.query.kind : "tile";
  res.json(cardForRef(ref, kind));
});

/** Whether a draft's current cards would qualify for Live refresh, before
 *  the pulse exists to ask PulseView.liveAvailable about (§4B). Body-based
 *  because a draft's cards (answer cardSpecs) can be large query strings. */
router.post("/meta/live-available", (req: Request, res: Response) => {
  const b = req.body as { cards?: unknown };
  if (!Array.isArray(b.cards)) {
    return res.status(400).json({ error: "cards[] is required" });
  }
  return res.json({ liveAvailable: cardsLiveAvailable(b.cards) });
});

router.get("/", async (_req: Request, res: Response) => {
  try {
    return res.json(await listPulses());
  } catch (err) {
    return res.status(500).json({ error: `Failed to list pulses: ${String(err)}` });
  }
});

router.post("/", async (req: Request, res: Response) => {
  const b = req.body as Record<string, unknown>;
  // Accepting Ask's draft_pulse creates the draft pulse here (Decision 2);
  // the answer's askId marks ask_llm_run.proposal_accepted.
  markAcceptedOnSuccess(res, b.askId);
  if (typeof b.name !== "string" || !b.name.trim()) {
    return res.status(400).json({ error: "name is required" });
  }
  if (b.sourceKind !== undefined && !isSourceKind(b.sourceKind)) {
    return res.status(400).json({ error: "invalid sourceKind" });
  }
  if (b.cadence !== undefined && !isCadence(b.cadence)) {
    return res.status(400).json({ error: "invalid cadence" });
  }
  if (b.refreshMode !== undefined && !isRefreshMode(b.refreshMode)) {
    return res.status(400).json({ error: "invalid refreshMode" });
  }
  const sourceKind = isSourceKind(b.sourceKind) ? b.sourceKind : undefined;
  const sourceRef = typeof b.sourceRef === "string" ? b.sourceRef : null;

  // The create-step draft flow: cards[] present means "create this pulse
  // with exactly these cards, atomically" (HANDOFF-pulse-create-step.md
  // §4A, rule 01) — mutually exclusive with the legacy seed:true path below.
  let draftCards: { title: string; kind?: string; reportType?: string | null; cardSpec?: unknown }[] | null = null;
  if (b.cards !== undefined) {
    if (!Array.isArray(b.cards)) {
      return res.status(400).json({ error: "cards must be an array" });
    }
    draftCards = [];
    for (const raw of b.cards) {
      const c = raw as Record<string, unknown>;
      if (typeof c.title !== "string" || !c.title.trim()) {
        return res.status(400).json({ error: "each card requires a title" });
      }
      draftCards.push({
        title: c.title.trim(),
        kind: typeof c.kind === "string" ? c.kind : undefined,
        reportType: typeof c.reportType === "string" ? c.reportType : null,
        cardSpec: c.cardSpec,
      });
    }
  }

  // A pulse created from a board tile arrives carrying that tile's report,
  // named after it. `seed: true` opts in — an explicit "New pulse" click still
  // gets an empty one. Skipped entirely when cards[] already says what to
  // attach.
  const seedFromRef = !draftCards && b.seed === true && Boolean(sourceRef);
  // The tile ships what the reader had on screen — collapsed sections today —
  // so the card opens the way the table did when they clicked it.
  const presentation =
    b.presentation && typeof b.presentation === "object"
      ? (b.presentation as Record<string, unknown>)
      : null;
  const seeded = seedFromRef ? cardForRef(sourceRef, sourceKind ?? "tile", presentation) : null;
  const rawName = seeded ? seeded.pulseName : b.name.trim();
  // A pulse NAME must be a name, not Munim narrating — "Choose to edit it if
  // they want to, and then approve on their site." arrived as one (30-Aug,
  // refine flow). Gate it like a card title, falling back to the first
  // card's question; a name that already reads as a name passes untouched.
  const firstQuestion = draftCards
    ?.map((c) => (c.cardSpec as { question?: unknown } | null)?.question)
    .find((q): q is string => typeof q === "string");
  const cleanedName = cleanAnswerCardTitle(rawName, firstQuestion ?? null) ?? rawName;
  // A DRAFT takes the next free name ("New pulse", "New pulse 2", …): every
  // "New pulse" click creates a server draft (row 249), and the second click
  // must not fail on the unique name the first one still holds (Abhishek,
  // 3-Sep). Active creates keep the 409 — a real name clash is the user's call.
  const pulseName = b.status === "draft" ? await freeDraftName(cleanedName) : cleanedName;

  try {
    const created = draftCards
      ? await createPulseWithCards({
          name: pulseName,
          sourceKind,
          sourceRef,
          sourceLabel: typeof b.sourceLabel === "string" ? b.sourceLabel : undefined,
          originThreadId: typeof b.originThreadId === "string" ? b.originThreadId : null,
          refreshMode: isRefreshMode(b.refreshMode) ? b.refreshMode : undefined,
          status: b.status === "draft" ? "draft" : "active",
          cards: draftCards,
          createdBy: req.session?.userId ?? "admin",
          // An Ask draft's send time ("every morning at 9" → 09:00); the
          // legacy create below already took one.
          sendTime: typeof b.sendTime === "string" && TIME_RE.test(b.sendTime) ? b.sendTime : undefined,
        })
      : await createPulse({
          name: pulseName,
          sourceKind,
          sourceRef,
          sourceLabel: typeof b.sourceLabel === "string" ? b.sourceLabel : undefined,
          cadence: isCadence(b.cadence) ? b.cadence : undefined,
          sendTime: typeof b.sendTime === "string" && TIME_RE.test(b.sendTime) ? b.sendTime : undefined,
          createdBy: req.session?.userId ?? "admin",
        });
    if (!created) return res.status(500).json({ error: "Failed to create pulse" });

    // No matching built-in leaves the pulse empty rather than attaching the
    // wrong report — the composer then asks for a card.
    // A tile that renders itself seeds a card with no reportType — the spec
    // IS the card. Kind 'tile' keeps it distinguishable from an ask-origin
    // answer card, whose cardSpec has a different shape entirely.
    if (seeded?.reportType || seeded?.cardSpec) {
      await addCard(created.id, {
        title: seeded.cardTitle,
        reportType: seeded.reportType,
        kind: seeded.cardSpec ? "tile" : undefined,
        cardSpec: seeded.cardSpec ?? undefined,
      });
    }

    // A pulse is the raw tracked thing; the digest subscription and the
    // WhatsApp schedule are two independent actions on top. Creating a pulse
    // subscribes its creator by default — you made it, you're following it.
    // (WhatsApp delivery stays opt-in via recipients.) Non-fatal: the pulse
    // exists either way, the digest follow is a nicety.
    // DRAFTS defer all of that to POST /:id/publish — a draft composes in the
    // config without joining any digest (30-Aug).
    if (created.status !== "draft") {
      if (req.session?.userId) {
        try {
          await subscribeDigest(req.session.userId, created.id);
        } catch (err) {
          logger.warn({ err, pulseId: created.id }, "Auto-subscribe failed — pulse created without digest subscription");
        }
      }
      reconcileScheduler(created.id);
      refreshDigestSoon(created.id);
    }
    return res.status(201).json((await getPulse(created.id)) ?? created);
  } catch (err) {
    if (isPulseNameConflict(err)) {
      return res.status(409).json({
        error: `A pulse named “${pulseName}” already exists. Choose a different name.`,
      });
    }
    return res.status(500).json({ error: `Failed to create pulse: ${String(err)}` });
  }
});

/**
 * Publish a DRAFT pulse — "Create pulse" in the composer lands here for
 * drafts. Flips status to active, subscribes the creator, registers the
 * digest cron and fires the first refresh: everything the non-draft create
 * used to do, deferred to the moment the user commits (30-Aug flow).
 * Idempotent on an already-active pulse. Refuses an EMPTY draft — publishing
 * it would put a forever-waiting group on the digest.
 */
router.post("/:id/publish", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  if (p.status !== "draft") return res.json(p);
  if (p.cards.length === 0) {
    return res.status(400).json({ error: "Add at least one card before creating the pulse." });
  }
  await db.update(pulse).set({ status: "active", updatedAt: new Date() }).where(eq(pulse.id, id));
  if (req.session?.userId) {
    try {
      await subscribeDigest(req.session.userId, id);
    } catch (err) {
      logger.warn({ err, pulseId: id }, "Publish: auto-subscribe failed");
    }
  }
  reconcileScheduler(id);
  refreshDigestSoon(id);
  return res.json(await getPulse(id));
});

router.get("/:id", async (req: Request, res: Response) => {
  const p = await getPulse(String(req.params.id));
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  return res.json(p);
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as Record<string, unknown>;
  const wantsDeliveryEdit =
    b.cadence !== undefined ||
    b.sendTime !== undefined ||
    b.days !== undefined ||
    b.enabled !== undefined;

  // Rejected only while dispatch is per-subscription — see deliveryEditsAllowed().
  if (wantsDeliveryEdit && !deliveryEditsAllowed()) {
    return res.status(409).json({ error: DELIVERY_EDIT_DEFERRED });
  }
  if (b.cadence !== undefined && !isCadence(b.cadence)) {
    return res.status(400).json({ error: "invalid cadence" });
  }
  if (b.sendTime !== undefined && (typeof b.sendTime !== "string" || !TIME_RE.test(b.sendTime))) {
    return res.status(400).json({ error: "sendTime must be HH:MM" });
  }
  if (b.refreshMode !== undefined && !isRefreshMode(b.refreshMode)) {
    return res.status(400).json({ error: "invalid refreshMode" });
  }

  try {
    const updated = await updatePulse(id, {
      name: typeof b.name === "string" && b.name.trim() ? b.name.trim() : undefined,
      cadence: isCadence(b.cadence) ? b.cadence : undefined,
      sendTime: typeof b.sendTime === "string" ? b.sendTime : undefined,
      days: typeof b.days === "string" ? b.days : undefined,
      enabled: typeof b.enabled === "boolean" ? b.enabled : undefined,
      refreshMode: isRefreshMode(b.refreshMode) ? b.refreshMode : undefined,
    });
    // Setting refreshMode to 'live' resolves any pending live-request (rule
    // 04's "flips a pending pulse to live") — this IS the resolution, no
    // separate approve endpoint.
    if (b.refreshMode === "live") {
      await db
        .update(liveRequest)
        .set({ status: "resolved", resolvedAt: new Date() })
        .where(and(eq(liveRequest.pulseId, id), eq(liveRequest.status, "pending")));
    }
    reconcileScheduler(id);
    return res.json(updated);
  } catch (err) {
    if (err instanceof DeliveryContractError) {
      return res.status(409).json({ error: `${err.message} ${DELIVERY_EDIT_DEFERRED}` });
    }
    return res.status(500).json({ error: `Failed to update pulse: ${String(err)}` });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  try {
    const b = (req.body ?? {}) as { confirmScheduleDelete?: unknown };
    const retiredSubscriptionIds = await deletePulse(id, {
      deletedBy: req.session?.userId ?? null,
      confirmScheduleDelete: b.confirmScheduleDelete === true,
    });
    // With the legacy scheduler active, disabling a row in Postgres alone
    // leaves its in-memory cron alive. Wait until the pulse, digest, and every
    // reconstructed group member have all been reconciled before confirming
    // that deletion succeeded.
    await reconcileDeletedPulse(id, retiredSubscriptionIds);
    return res.json({ ok: true });
  } catch (err) {
    if (err instanceof DeleteConfirmationRequiredError) {
      return res.status(409).json({ error: err.message });
    }
    if (err instanceof DeliveryContractError) {
      return res.status(409).json({ error: `${err.message} ${DELIVERY_EDIT_DEFERRED}` });
    }
    return res.status(500).json({ error: `Failed to delete pulse: ${String(err)}` });
  }
});

/**
 * Transfer ownership — the only way out for an owner who wants off a pulse
 * (rule 02: never plain-unsubscribe into an ownerless pulse; see the 409 in
 * routes/digest-subscriptions.ts). Owner or admin only, same gate as every
 * other mutation. The old owner is deliberately left subscribed — they can
 * unsubscribe themselves now that someone else owns it.
 */
router.post("/:id/transfer", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as { toUserId?: unknown };
  if (typeof b.toUserId !== "string" || !b.toUserId.trim()) {
    return res.status(400).json({ error: "toUserId is required" });
  }
  const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, b.toUserId));
  if (!target) return res.status(400).json({ error: "Unknown user" });

  try {
    await db.update(pulse).set({ createdBy: b.toUserId }).where(eq(pulse.id, id));
    try {
      await subscribeDigest(b.toUserId, id);
    } catch (err) {
      // Non-fatal, same rule as auto-subscribe-on-create — ownership moved
      // either way, the digest follow is a nicety.
      logger.warn({ err, pulseId: id, toUserId: b.toUserId }, "Transfer succeeded but couldn't auto-subscribe the new owner");
    }
    reconcileScheduler(id);
    return res.json(await getPulse(id));
  } catch (err) {
    return res.status(500).json({ error: `Failed to transfer ownership: ${String(err)}` });
  }
});

/**
 * Ask the workspace owner to make this pulse's data source live (rule 04).
 * Idempotent — a pulse can have at most one PENDING request at a time
 * (partial unique index), so a second click just returns the existing one
 * rather than erroring. The notification is best-effort: if no channel is
 * designated as the admin-notification target, or the WhatsApp send fails
 * for any reason, the request row still exists — never block the ask on
 * the notification (same non-fatal pattern as auto-subscribe).
 */
router.post("/:id/request-live", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  const requestedBy = req.session?.userId ?? "admin";

  const [existing] = await db
    .select()
    .from(liveRequest)
    .where(and(eq(liveRequest.pulseId, id), eq(liveRequest.status, "pending")));
  const row =
    existing ??
    (
      await db
        .insert(liveRequest)
        .values({ pulseId: id, requestedBy })
        .onConflictDoNothing()
        .returning()
    )[0] ??
    // Lost the insert race to a concurrent request — read back what won.
    (
      await db
        .select()
        .from(liveRequest)
        .where(and(eq(liveRequest.pulseId, id), eq(liveRequest.status, "pending")))
    )[0];

  if (!existing) {
    const [notifyChannel] = await db
      .select()
      .from(channel)
      // One admin-notification channel per brand: a brand's live-request goes to its own.
      .where(and(eq(channel.isAdminNotificationChannel, true), eq(channel.clientId, brandClientId())));
    if (notifyChannel?.ownerUserId) {
      try {
        await whatsapp.sendText(
          notifyChannel.ownerUserId,
          notifyChannel.waJid,
          `Live-request: "${p.name}" wants to refresh live. Review it in Munim, then set its refresh mode to Live to resolve.`,
        );
      } catch (err) {
        logger.warn({ err, pulseId: id }, "Live-request notification failed to send — request still recorded");
      }
    } else {
      logger.warn(
        { pulseId: id },
        "Live-request notification failed to send — no admin-notification channel designated (or it has no owner)",
      );
    }
  }

  return res.json({ status: row?.status ?? "pending" });
});

router.post("/:id/cards", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as Record<string, unknown>;
  // A pulse proposal approved from Ask carries its answer's askId (proposal_accepted).
  markAcceptedOnSuccess(res, b.askId);
  if (typeof b.title !== "string" || !b.title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  try {
    const card = await addCard(id, {
      title: b.title.trim(),
      reportType: typeof b.reportType === "string" ? b.reportType : null,
      kind: typeof b.kind === "string" ? b.kind : undefined,
      cardSpec: b.cardSpec,
    });
    reconcileScheduler(id);
    // The Ask flow creates the pulse first and attaches the card second, so
    // this is the moment it becomes digest-capable — refresh right away.
    refreshDigestSoon(id);
    return res.status(201).json(card);
  } catch (err) {
    return res.status(500).json({ error: `Failed to add card: ${String(err)}` });
  }
});

/**
 * Replace a card's content in place — Ask Munim's "refine this card" lands
 * here. Same row, same id: digest_card keys on card_id, so the card's history
 * stays continuous. Registry and delivery-wired cards 409 with the reason.
 */
/**
 * Persist the chart↔table view for an answer card — the digest's toggle
 * writes here so the choice survives refreshes and decides the WhatsApp
 * rendering. Owner-gated like every other card write; a non-owner's toggle
 * stays a local view preference in their browser.
 */
router.put("/:id/cards/:cardId/viz", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const cardId = String(req.params.cardId);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  const viz = (req.body as Record<string, unknown> | undefined)?.viz;
  if (viz !== "chart" && viz !== "table") {
    return res.status(400).json({ error: 'viz must be "chart" or "table"' });
  }
  const ok = await setCardViz(id, cardId, viz);
  if (!ok) return res.status(404).json({ error: "No such answer card on this pulse" });
  return res.json({ ok: true, viz });
});

/**
 * Which sections of a TEMPLATE card this copy hides — the composer's section
 * toggles write here. Only renderers that honor presentation.hideSections
 * change; everything else keeps drawing exactly as before.
 */
router.put("/:id/cards/:cardId/sections", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const cardId = String(req.params.cardId);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  const raw = (req.body as Record<string, unknown> | undefined)?.hideSections;
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== "string")) {
    return res.status(400).json({ error: "hideSections must be an array of section ids" });
  }
  const outcome = await setCardHiddenSections(id, cardId, raw as string[]);
  if (outcome === "not_found") return res.status(404).json({ error: "Card not found on this pulse" });
  if (outcome === "registry") {
    return res.status(409).json({
      error:
        "This is a built-in card — the registry reseeds it on every restart, so the change would not survive. Add your own copy of the card to this pulse and hide sections there.",
    });
  }
  return res.json({ ok: true, hideSections: raw });
});

/** Reorder the pulse's cards — the sequence must name every card once. */
router.put("/:id/cards/order", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  const raw = (req.body as Record<string, unknown> | undefined)?.cardIds;
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== "string")) {
    return res.status(400).json({ error: "cardIds must be an array of card ids" });
  }
  if (!(await reorderCards(id, raw as string[]))) {
    return res.status(409).json({
      error: "That order doesn't match the pulse's current cards — reload and try again.",
    });
  }
  return res.json(await getPulse(id));
});

/** Rename one card copy. Seeded built-ins 409 — the boot reseed would wipe it. */
router.put("/:id/cards/:cardId/title", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const cardId = String(req.params.cardId);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  const title = (req.body as Record<string, unknown> | undefined)?.title;
  if (typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  const outcome = await setCardTitle(id, cardId, title.trim().slice(0, 80));
  if (outcome === "not_found") return res.status(404).json({ error: "Card not found on this pulse" });
  if (outcome === "registry") {
    return res.status(409).json({
      error: "This is a built-in card — rename your own copy; the registry reseeds built-ins on restart.",
    });
  }
  // The digest header carries the card title — refresh so today's row says
  // the new name rather than waiting for the next cron fire.
  refreshDigestSoon(id);
  return res.json(await getPulse(id));
});

router.patch("/:id/cards/:cardId", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const cardId = String(req.params.cardId);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as Record<string, unknown>;
  // A pulse card edit approved from the dock carries its answer's askId
  // (ask_llm_run.proposal_accepted) — as adding a card does.
  markAcceptedOnSuccess(res, b.askId);
  if (typeof b.title !== "string" || !b.title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  try {
    const view = await replaceCard(id, cardId, {
      title: b.title.trim(),
      reportType: typeof b.reportType === "string" ? b.reportType : null,
      kind: typeof b.kind === "string" ? b.kind : undefined,
      cardSpec: b.cardSpec,
    });
    if (!view) return res.status(404).json({ error: "Card not found on this pulse" });
    reconcileScheduler(id);
    // The card's content changed; its digest row should say so today, not at
    // the next cron fire — same rule as adding a card.
    refreshDigestSoon(id);
    return res.json(view);
  } catch (err) {
    if (err instanceof CardReplaceError) {
      return res.status(409).json({ error: err.message });
    }
    return res.status(500).json({ error: `Failed to replace card: ${String(err)}` });
  }
});

router.delete("/:id/cards/:cardId", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });
  try {
    const result = await removeCard(id, String(req.params.cardId));
    reconcileScheduler(id);
    return res.json(result);
  } catch (err) {
    if (err instanceof DeliveryContractError) {
      return res.status(409).json({ error: `${err.message} ${DELIVERY_EDIT_DEFERRED}` });
    }
    return res.status(500).json({ error: `Failed to remove card: ${String(err)}` });
  }
});

// ── Board-origin WA adaptation (phase 4, HANDOFF §4D) ────────────────────────
// Ask-origin pulses never reach these — rule 12, they're WA-ready already.
// The frontend gates on origin; these routes don't re-derive it, since an
// owner adapting their own board-origin pulse is a legitimate action
// regardless of how the UI decided to show the control.

interface WaVariantStored {
  spec: WaVariantSpec;
  changes: string[];
  edits: string[];
}

/** Extracts the stored waVariant from a card's cardSpec, if any — cardSpec
 *  is reused for this (jsonb, already nullable) rather than a new column,
 *  including for report cards whose cardSpec is otherwise unused. */
function waVariantOf(cardSpec: unknown): WaVariantStored | null {
  const s = cardSpec as { waVariant?: WaVariantStored } | null | undefined;
  return s?.waVariant ?? null;
}

async function adaptOneCard(
  card: { id: string; kind: string; title: string; reportType: string | null; cardSpec: unknown; createdAt: Date | null },
  instruction?: string,
  referenceImage?: ReferenceImage,
  context?: CardContext,
): Promise<{ cardId: string; ok: boolean; error?: string }> {
  const draft = await resolveCardDraft(card);
  if (!draft) {
    return { cardId: card.id, ok: false, error: `"${card.title}" isn't buildable right now — can't adapt it yet.` };
  }
  const existing = waVariantOf(card.cardSpec);
  const priorEdits = existing?.edits ?? [];
  const { spec, changeText } = await adaptForWhatsApp(draft, priorEdits, instruction, referenceImage, context);
  const nextVariant: WaVariantStored = {
    spec,
    changes: [...(existing?.changes ?? []), changeText],
    edits: instruction ? [...priorEdits, instruction] : priorEdits,
  };
  const baseSpec = (card.cardSpec ?? {}) as Record<string, unknown>;
  await db
    .update(pulseCard)
    .set({ cardSpec: { ...baseSpec, waVariant: nextVariant } })
    .where(eq(pulseCard.id, card.id));
  return { cardId: card.id, ok: true };
}

/** First pass: generate the phone-fit variant for every card in the pulse. */
router.post("/:id/wa-adapt", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, id));
  const results = await Promise.all(rows.map((r) => adaptOneCard(r, undefined, undefined, cardContextFor(rows, r.id))));
  const failures = results.filter((r) => !r.ok);
  if (failures.length === rows.length && rows.length > 0) {
    return res.status(422).json({ error: "None of this pulse's cards could be adapted yet.", results });
  }
  return res.json({ pulse: await getPulse(id), results });
});

/**
 * Redraw with a single new instruction, honouring every prior accepted edit
 * (rule 09/10 — one field, no conversation, no version list). The compare
 * pane shows one shared edit history across the whole pulse (matching the
 * prototype), so by default this applies to every card; pass `cardId` to
 * target just one.
 */
router.post("/:id/wa-redraw", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as { cardId?: unknown; instruction?: unknown; referenceImage?: unknown };
  if (typeof b.instruction !== "string" || !b.instruction.trim()) {
    return res.status(400).json({ error: "instruction is required" });
  }
  const instruction = b.instruction.trim();
  // Optional reference screenshot — grouping/emphasis guidance only; the
  // adapt prompt forbids copying numbers from it and the sanitizer + rows
  // guarantee keep every data point regardless.
  const referenceImage = parseReferenceImage(b.referenceImage);
  if (b.referenceImage !== undefined && !referenceImage) {
    return res.status(400).json({ error: "referenceImage must be a PNG/JPEG/WebP under ~4MB (mimeType + base64 data)" });
  }

  if (b.cardId !== undefined) {
    if (typeof b.cardId !== "string") return res.status(400).json({ error: "cardId must be a string" });
    const [card] = await db.select().from(pulseCard).where(eq(pulseCard.id, b.cardId));
    if (!card || card.pulseId !== id) return res.status(404).json({ error: "Card not found on this pulse" });
    const all = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, id));
    const result = await adaptOneCard(card, instruction, referenceImage ?? undefined, cardContextFor(all, card.id));
    if (!result.ok) return res.status(422).json({ error: result.error });
    return res.json(await getPulse(id));
  }

  const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, id));
  const results = await Promise.all(
    rows.map((r) => adaptOneCard(r, instruction, referenceImage ?? undefined, cardContextFor(rows, r.id))),
  );
  if (results.filter((r) => !r.ok).length === rows.length && rows.length > 0) {
    return res.status(422).json({ error: "None of this pulse's cards could be redrawn.", results });
  }
  return res.json(await getPulse(id));
});

/**
 * Flip which layout WhatsApp sends, and/or restore cards' waVariant
 * verbatim. The variant is normally written by wa-adapt/wa-redraw, but
 * Undo (rules 08/10) needs to put an EXACT prior snapshot back rather than
 * regenerate — the client keeps a stack of `{ waLayout, cardVariants }`
 * snapshots taken before each change and re-PUTs the previous one. No
 * server-side history table needed.
 */
router.put("/:id/wa-state", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  const b = req.body as { waLayout?: unknown; cardVariants?: unknown };
  if (b.waLayout !== undefined && b.waLayout !== "digest" && b.waLayout !== "wa") {
    return res.status(400).json({ error: "waLayout must be 'digest' or 'wa'" });
  }
  if (b.cardVariants !== undefined && (typeof b.cardVariants !== "object" || b.cardVariants === null)) {
    return res.status(400).json({ error: "cardVariants must be an object keyed by cardId" });
  }

  if (b.waLayout !== undefined) {
    await db.update(pulse).set({ waLayout: b.waLayout }).where(eq(pulse.id, id));
  }
  if (b.cardVariants) {
    const variants = b.cardVariants as Record<string, WaVariantStored | null>;
    const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [cardId, variant] of Object.entries(variants)) {
      const card = byId.get(cardId);
      if (!card) continue; // ignore an id that isn't on this pulse
      const baseSpec = (card.cardSpec ?? {}) as Record<string, unknown>;
      await db
        .update(pulseCard)
        .set({ cardSpec: variant ? { ...baseSpec, waVariant: variant } : { ...baseSpec, waVariant: undefined } })
        .where(eq(pulseCard.id, cardId));
    }
  }
  reconcileScheduler(id);
  return res.json(await getPulse(id));
});

/** PNG of what WhatsApp will actually send for one card, respecting
 *  pulse.wa_layout — so this preview and the real send can never drift
 *  (same rule as CardPreviewImage's existing /render-report contract). */
router.get("/:id/wa-preview", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const cardId = String(req.query.card ?? "");
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  const card = p.cards.find((c) => c.id === cardId);
  if (!card) return res.status(404).json({ error: "Card not found on this pulse" });

  try {
    if (p.waLayout === "wa") {
      const variant = waVariantOf(card.cardSpec);
      if (!variant) return res.status(409).json({ error: "This card hasn't been adapted for WhatsApp yet — run wa-adapt first." });
      const png = renderWaVariant(variant.spec);
      res.setHeader("Content-Type", "image/png");
      return res.send(png);
    }
    // waLayout === 'digest' — render exactly what the SEND renders: full
    // resolved table, regenerated note, digest-red chrome, saved view. This
    // route used to pass a reduced shape (rows only, note null), which is
    // exactly how the preview and the real WhatsApp image drifted apart
    // (colors + summary text, 30-Aug).
    if (card.kind === "answer") {
      const resolved = await resolveAnswerTable(card.cardSpec, card.title, null);
      if (!resolved) return res.status(409).json({ error: "This card isn't buildable right now." });
      const savedViz = (card.cardSpec as { answer?: { preferredViz?: unknown } } | null)?.answer
        ?.preferredViz;
      const png = renderAnswerCard(resolved, "red", savedViz === "chart" ? "chart" : "table");
      res.setHeader("Content-Type", "image/png");
      return res.send(png);
    }
    // Registry card (the composer's live chips, kind:"tile") — the same
    // buildCardModel + renderPulseCard pair the SEND uses, so the preview
    // cannot drift from delivery. This branch was missing (30-Aug): the send
    // rendered these cards fine while the preview 409'd "no renderable
    // report type".
    if (!card.reportType && registryCardSendable(card.cardSpec)) {
      const spec = card.cardSpec as { renderer: string; source: CardSource[]; presentation?: unknown };
      const sources = await resolveSources(spec.source);
      const model = buildCardModel(spec.renderer, sources);
      const png = renderPulseCard(spec.renderer, model, spec.presentation ?? undefined);
      res.setHeader("Content-Type", "image/png");
      return res.send(png);
    }
    const registryId = card.reportType ? registryIdForReportType(card.reportType) : null;
    if (!registryId) return res.status(409).json({ error: "This card has no renderable report type." });
    const png = await renderReportCard(registryId);
    res.setHeader("Content-Type", "image/png");
    return res.send(png);
  } catch (err) {
    return res.status(502).json({ error: `Couldn't render the preview: ${err instanceof Error ? err.message : String(err)}` });
  }
});

/**
 * Send this pulse right now, once.
 *
 * Explicitly NOT gated on the pulse being enabled — the point is to see what
 * arrives before committing to a schedule. It does not claim the slot, so
 * testing never cancels the next real delivery. Requires recipients and a
 * renderable card, because otherwise there is nothing to send and a silent
 * no-op would read as a failed test.
 */
router.post("/:id/test-send", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  // A test send puts a real message in the pulse's real groups — owner-gated
  // like every other action that touches delivery.
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  if (p.recipients.length === 0) {
    return res.status(400).json({ error: "Add a recipient before sending a test." });
  }
  // Same three-way predicate as the scheduler's dispatch filter: R-typed
  // report cards, buildable answer cards, and registry cards (reportType
  // null, renderer + sources on the spec) are all sendable as-is.
  if (
    !p.cards.some(
      (c) => c.reportType || (c.kind === "answer" && answerCardBuildable(c.cardSpec)) || registryCardSendable(c.cardSpec),
    )
  ) {
    return res.status(400).json({ error: "Add a report card before sending a test." });
  }

  try {
    await sendPulseNow(id);
    return res.json({
      ok: true,
      recipients: p.recipients.map((r) => r.displayName),
    });
  } catch (err) {
    logger.error({ err, pulseId: id }, "Test send failed");
    return res.status(502).json({
      error: `Couldn't send the test: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
});

/**
 * How long the refresh route waits for triggerDigestNow before answering
 * 202. triggerDigestNow itself bounds each card at 45s, so this is the
 * request-level ceiling: comfortably under a proxy's default 60s.
 */
const REFRESH_WAIT_MS = 55_000;

/**
 * POST /api/pulses/:id/refresh — re-run this pulse's digest refresh NOW.
 *
 * The same path a just-created pulse takes (refreshDigestSoon → triggerDigestNow)
 * and the same one the digest board's "Refresh now" fans out over every
 * subscribed pulse (POST /api/digest/refresh) — one refresh implementation,
 * addressable per pulse. Every digest-capable card is rebuilt at the current
 * data version and its digest_card row rewritten; the card-model endpoint
 * the Pulse Config preview reads is NOT cached, so the client refetches it
 * after this returns.
 *
 * Bounded: waits up to REFRESH_WAIT_MS for the rebuild, then answers 202
 * with pending:true while the work continues server-side. Not owner-gated —
 * like /api/digest/refresh, this recomputes shared cards from shared data
 * and changes no pulse configuration.
 *
 * Response: { ok, pending, refreshed, refreshedAt } where refreshed is
 * triggerDigestNow's verdict (at least one card rebuilt) and refreshedAt is
 * the newest digest_card.run_at for the pulse (null until one exists).
 */
router.post("/:id/refresh", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const p = await getPulse(id);
  if (!p) return res.status(404).json({ error: "Pulse not found" });
  if (p.status === "draft") {
    return res.status(409).json({ error: "A draft has no digest to refresh yet — create the pulse first." });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), REFRESH_WAIT_MS);
  });
  try {
    const outcome = await Promise.race([triggerDigestNow(id), timeout]);
    if (outcome === "timeout") {
      logger.warn({ pulseId: id }, "On-demand digest refresh still running past the wait ceiling — answering 202");
      return res.status(202).json({ ok: true, pending: true, refreshed: false, refreshedAt: null });
    }
    const refreshedAt = await latestDigestRunAt(id);
    return res.json({
      ok: true,
      pending: false,
      refreshed: outcome,
      refreshedAt: refreshedAt ? refreshedAt.toISOString() : null,
    });
  } catch (err) {
    logger.error({ err, pulseId: id }, "On-demand digest refresh failed");
    return res.status(502).json({
      error: `Couldn't refresh this pulse: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
});

router.put("/:id/recipients", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!(await getPulse(id))) return res.status(404).json({ error: "Pulse not found" });
  if (!(await canEditPulse(req, id))) return res.status(403).json({ error: OWNER_ONLY });

  // With dispatch per-subscription the scheduler resolves targets from
  // subscription→channel, so writing pulse_recipient would show an audience
  // that isn't the delivered one. Under the pulse-keyed path the scheduler
  // reads pulse_recipient itself, so this write IS the audience.
  if (!deliveryEditsAllowed()) {
    return res.status(409).json({ error: DELIVERY_EDIT_DEFERRED });
  }

  const b = req.body as { channelIds?: unknown };
  if (!Array.isArray(b.channelIds)) {
    return res.status(400).json({ error: "channelIds[] is required" });
  }
  const ids = b.channelIds.filter((x): x is string => typeof x === "string");

  try {
    const updated = await setRecipients(id, ids);
    reconcileScheduler(id); // recipient count changes schedulability
    return res.json(updated);
  } catch (err) {
    if (err instanceof UnknownChannelError) {
      return res.status(400).json({ error: err.message, channelIds: err.channelIds });
    }
    if (err instanceof DeliveryContractError) {
      return res.status(409).json({ error: `${err.message} ${DELIVERY_EDIT_DEFERRED}` });
    }
    return res.status(500).json({ error: `Failed to set recipients: ${String(err)}` });
  }
});

export default router;
