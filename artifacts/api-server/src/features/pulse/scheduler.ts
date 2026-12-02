/**
 * Pulse report scheduler.
 *
 * On boot, reads all enabled, channel-linked pulse_subscription rows and
 * registers a node-cron job for each. Each fired job runs the full dispatch
 * pipeline: idempotency → freshness gate → suppression → render → send → log
 *
 * Delivery invariants (per the pulse-delivery refactor PRD):
 *   - Only active, channel-linked subscriptions are dispatched. Legacy rows
 *     with channel_id = NULL never send.
 *   - Two pulses due in the same minute for one channel arrive sequenced:
 *     anchor pulse first (lowest registry priorityOrder), 5–15 s spacing.
 *   - Sends are jittered ±90 s (clamped to ≥0 delay from the cron fire).
 *   - Group sends require cached group metadata — no inline participant
 *     fetches (a leading cause of rate-limit bans).
 *   - Stale data logs skipped_stale and notifies the channel owner.
 *   - Idempotency: a durable dispatch claim (status = "sending") is INSERTed
 *     before the send, protected by a partial unique index on
 *     (subscription_id, scheduled_for) over sending/sent/unknown rows. A
 *     restart or concurrent runner that tries the same slot hits the unique
 *     violation and skips. Claims stuck in "sending" after a crash are marked
 *     "unknown" on boot and never retried automatically (the send outcome is
 *     uncertain — resending risks a duplicate message).
 *
 * Hot-reload: call reloadSubscription(id) after any CRUD operation so the
 * affected cron job is cancelled and re-registered without a server restart.
 */

import { runAsClient } from "../../lib/brand-context.js";
import { schedule, type ScheduledTask } from "node-cron";
import { deliverySchedulerEnabled } from "../../lib/delivery-gate.js";
import { eq, and, gte, lt, count, asc, inArray } from "drizzle-orm";
import {
  db,
  pulse,
  pulseCard,
  pulseRecipient,
  pulseSubscription,
  pulseDeliveryLog,
  channel,
  type Pulse,
  type PulseSubscription,
  type Channel,
} from "@workspace/db";
import { renderReportCard, renderAnswerCard, renderWaVariant, buildCaption } from "./report-renderer.js";
import { answerCardBuildable, resolveAnswerTable } from "./answer-card.js";
import { registryCardSendable, resolveSources, buildCardModel } from "./card-models.js";
import { renderPulseCard, captionForRegistryCard, PULSES, type CardSource } from "./pulse-registry.js";
import { sendGateFor, type SendGate } from "./send-gates.js";
import {
  withCurrentDataVersion,
  fetchDataVersion,
  getLatestCompleteGeneration,
  consumerBySlug,
  pulseConsumerSlug,
} from "../materializations/index.js";
import { registryForReportType, registryIdForReportType } from "./report-meta.js";
import { timeToCron } from "./suggestions.js";
import * as whatsapp from "../whatsapp/index.js";
import { logger } from "../../lib/logger.js";
import crypto from "crypto";

// ── Cutover feature flag ──────────────────────────────────────────────────────
// When on, the scheduler is keyed on pulses: a pulse's cards are rendered and
// composed into ONE combined WhatsApp message per recipient channel, claimed
// once per pulse per slot. When off (default), the legacy per-subscription
// path runs unchanged. Flipping this back is a pure flag flip — no restore or
// migration needed, because the old (subscription_id, scheduled_for) claim
// index and per-subscription rows are left intact.
export function isPulseKeyedDispatchEnabled(): boolean {
  return process.env["PULSE_KEYED_DISPATCH"] === "true";
}

// ── Config ────────────────────────────────────────────────────────────────────

/** Jitter window: ±90 seconds in ms (PRD) */
const JITTER_MS = 90 * 1000;

/** Spacing between sequenced sends to the same channel: 5–15 s (PRD) */
const SEQUENCE_SPACING_MIN_MS = 5 * 1000;
const SEQUENCE_SPACING_MAX_MS = 15 * 1000;

/** How long a same-minute batch collects before dispatching */
const BATCH_COLLECT_MS = parseInt(process.env["PULSE_BATCH_COLLECT_MS"] ?? "2000");

/** Maximum R2 trading alerts per store per day */
const R2_DAILY_CAP = 2;

/** Earliest hour (in subscription TZ) that R2 alerts may fire */
const R2_NO_SEND_BEFORE_HOUR = 12;

/** Stale-data retry interval (ms) */
const STALE_RETRY_MS = 5 * 60 * 1000;

/** Max stale retries per dispatch */
const STALE_MAX_RETRIES = 3;

// ── In-memory job registry ────────────────────────────────────────────────────

/** Map from subscription id → active ScheduledTask (per-subscription path) */
const jobs = new Map<string, ScheduledTask>();

/** Map from pulse id → active ScheduledTask (pulse-keyed path) */
const pulseJobs = new Map<string, ScheduledTask>();

// ── Idempotency helpers ───────────────────────────────────────────────────────

/**
 * Compute the "scheduled_for" timestamp for a cron job that just fired.
 * We use the current time floored to the nearest minute to make the key
 * stable across the jitter window — restart-safe idempotency keys off
 * payload_hash + this value.
 */
function scheduledForFromNow(): Date {
  const d = new Date();
  d.setSeconds(0, 0);
  return d;
}

async function isAlreadySent(subscriptionId: string, scheduledFor: Date): Promise<boolean> {
  // Cheap pre-render short-circuit: look for any sent entry in the ±5-minute
  // window (guards against jitter causing the same fire to appear twice).
  // The authoritative guard is the dispatch claim below.
  const windowMs = 5 * 60 * 1000;
  const lo = new Date(scheduledFor.getTime() - windowMs);
  const hi = new Date(scheduledFor.getTime() + windowMs);

  const rows = await db
    .select({ id: pulseDeliveryLog.id })
    .from(pulseDeliveryLog)
    .where(
      and(
        eq(pulseDeliveryLog.subscriptionId, subscriptionId),
        eq(pulseDeliveryLog.status, "sent"),
        gte(pulseDeliveryLog.scheduledFor, lo),
        lt(pulseDeliveryLog.scheduledFor, hi),
      ),
    )
    .limit(1);

  return rows.length > 0;
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

/**
 * Durable dispatch claim. INSERTs a "sending" row for (subscription, slot);
 * the partial unique index delivery_claim_unique guarantees at most one
 * sending/sent/unknown row per slot — across restarts and concurrent runners.
 *
 * Returns the claim row id, or null when the slot is already claimed (someone
 * else sent, is sending, or sent with an uncertain outcome).
 */
export async function claimDispatch(
  subscriptionId: string,
  scheduledFor: Date,
  payloadHash?: string,
): Promise<string | null> {
  try {
    const [row] = await db
      .insert(pulseDeliveryLog)
      .values({ subscriptionId, scheduledFor, status: "sending", payloadHash })
      .returning({ id: pulseDeliveryLog.id });
    return row?.id ?? null;
  } catch (err) {
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

/**
 * Pulse-keyed durable dispatch claim. INSERTs one "sending" row for
 * (pulse, slot); the partial unique index delivery_claim_pulse_unique
 * guarantees at most one sending/sent/unknown row per pulse per slot — across
 * restarts and concurrent runners. This is the guard that stops a combined
 * pulse message reaching a real WhatsApp group twice.
 *
 * subscription_id is deliberately left NULL: that is what places the row
 * under the pulse-keyed claim index instead of the legacy per-subscription
 * one (backfilled history carries both ids and stays under the old index).
 * Delivery targets are always resolved from the pulse's recipient channels.
 *
 * Returns the claim row id, or null when the slot is already claimed.
 */
export async function claimPulseDispatch(
  pulseId: string,
  scheduledFor: Date,
  payloadHash?: string,
): Promise<string | null> {
  try {
    const [row] = await db
      .insert(pulseDeliveryLog)
      .values({ pulseId, scheduledFor, status: "sending", payloadHash })
      .returning({ id: pulseDeliveryLog.id });
    return row?.id ?? null;
  } catch (err) {
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

/**
 * Crash recovery: rows stuck in "sending" mean the process died between the
 * claim and the outcome write — the send may or may not have reached
 * WhatsApp. Mark them "unknown" (kept inside the unique index so the slot
 * stays claimed and is never auto-retried; resending risks a duplicate).
 * Runs once on scheduler boot. Exported for tests.
 */
export async function recoverStaleClaims(): Promise<number> {
  const rows = await db
    .update(pulseDeliveryLog)
    .set({
      status: "unknown",
      reason: "Server restarted mid-send — outcome uncertain, not retried",
    })
    .where(eq(pulseDeliveryLog.status, "sending"))
    .returning({ id: pulseDeliveryLog.id });
  if (rows.length > 0) {
    logger.warn({ count: rows.length }, "Recovered stale dispatch claims as 'unknown'");
  }
  return rows.length;
}

// ── Suppression helpers (R2 trading alerts) ───────────────────────────────────

function currentHourInTz(tz: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "numeric",
      hour12: false,
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === "hour")?.value;
    return h ? parseInt(h) : new Date().getHours();
  } catch {
    return new Date().getHours();
  }
}

async function r2TodaySentCount(scope: string): Promise<number> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today.getTime() + 86_400_000);

  // Count sent deliveries across all R2 subscriptions for the same scope today
  const rows = await db
    .select({ n: count() })
    .from(pulseDeliveryLog)
    .innerJoin(
      pulseSubscription,
      eq(pulseDeliveryLog.subscriptionId, pulseSubscription.id),
    )
    .where(
      and(
        eq(pulseSubscription.reportType, "R2_TRADING_ALERT"),
        eq(pulseSubscription.scope, scope),
        eq(pulseDeliveryLog.status, "sent"),
        gte(pulseDeliveryLog.scheduledFor, today),
        lt(pulseDeliveryLog.scheduledFor, tomorrow),
      ),
    );

  return Number(rows[0]?.n ?? 0);
}

// ── Freshness gate ────────────────────────────────────────────────────────────

/**
 * Returns true when the subscription's data is fresh enough to send.
 *
 * For a registry pulse (one with a "pulse:<id>" consumer in the scheduled
 * catalog), fresh means the refresh scheduler has a COMPLETE generation of
 * that pulse's endpoint set at the CURRENT dataVersion — the same definition
 * of "ready" the boards use. A WhatsApp send must never go out on a stale or
 * partially-built version: the skipped_stale log + retry watcher below exist
 * precisely so a late data sync delays the message instead of corrupting it.
 *
 * Legacy report types with no registry consumer keep the historical
 * always-fresh behavior. Errors fail open (send proceeds): an unreachable
 * data service already fails the render loudly, and this gate must not add a
 * new way for sends to die silently.
 */
async function isGenerationFresh(
  registryId: string,
  log: { warn: (obj: object, msg: string) => void } = logger,
): Promise<boolean> {
  const consumer = consumerBySlug(pulseConsumerSlug(registryId));
  if (!consumer) return true;
  try {
    const [{ dataVersion }, generation] = await Promise.all([
      fetchDataVersion(),
      getLatestCompleteGeneration(consumer.slug),
    ]);
    return generation?.dataVersion === dataVersion;
  } catch (err) {
    log.warn(
      { err, consumer: consumer.slug },
      "Freshness gate could not verify generation — failing open",
    );
    return true;
  }
}

async function isDataFresh(sub: PulseSubscription): Promise<boolean> {
  return isGenerationFresh(registryIdForReportType(sub.reportType) ?? sub.reportType);
}

// ── Channel-owner notification ────────────────────────────────────────────────

/**
 * Notify the channel owner about a stale skip. Best-effort: owners registered
 * as a phone number get a direct WhatsApp text; named owners are logged only.
 */
async function notifyChannelOwner(sub: PulseSubscription, message: string): Promise<void> {
  if (!sub.channelId) return;
  try {
    const [ch] = await db.select().from(channel).where(and(eq(channel.id, sub.channelId), eq(channel.clientId, sub.clientId))).limit(1);
    if (!ch) return;
    const digits = ch.owner.replace(/\D/g, "");
    if (digits.length >= 10 && ch.ownerUserId) {
      // Sent over the channel owner's OWN connection to their OWN phone
      // number on file — a person messaging themselves, same as before.
      await whatsapp.sendText(ch.ownerUserId, whatsapp.toJid(ch.owner), message);
      logger.info({ channelId: ch.id }, "Channel owner notified");
    } else {
      logger.warn(
        { channelId: ch.id, owner: ch.owner },
        "Channel owner has no phone number on file — stale notice logged only",
      );
    }
  } catch (err) {
    logger.error({ err, subscriptionId: sub.id }, "Failed to notify channel owner");
  }
}

// ── Render helpers ────────────────────────────────────────────────────────────

/**
 * Resolve the registry id and storeId for a dispatch so the renderer can
 * look up the pulse's metric list and vizType from the registry.
 *
 * `registryId` is derived from the reportType code via report-meta; when no
 * mapping exists (e.g. a newly-added code not yet in the map) we fall back to
 * the raw code — the renderer will throw with a clear message in that case.
 */
function mapToRenderParams(reportType: string, scope: string): {
  registryId: string;
  storeId?: string;
} {
  const storeId = scope.startsWith("store:") ? scope.slice(6) : undefined;
  const registryId = registryIdForReportType(reportType) ?? reportType;
  return { registryId, storeId };
}

// ── Core dispatch pipeline ────────────────────────────────────────────────────

interface DispatchOptions {
  /**
   * When true, skip idempotency + suppression checks (SEND NOW command).
   * The channel authorization gate is NEVER bypassable — registered, active
   * channels are the only delivery targets on every send path.
   */
  bypassSuppression?: boolean;
  /** Jitter already applied upstream — don't add more delay */
  noJitter?: boolean;
}

/**
 * Channel authorization — the non-bypassable delivery-target gate. A
 * subscription may only send when it is linked to a registered channel that
 * is still active. Legacy rows (channel_id NULL) and rows whose channel was
 * deactivated or force-deregistered are never valid targets, on any path.
 */
export async function verifyChannelAuthorization(
  sub: PulseSubscription,
): Promise<{ ok: true; ownerUserId: string } | { ok: false; reason: string }> {
  if (!sub.channelId) {
    return { ok: false, reason: "not linked to a registered channel" };
  }
  const [ch] = await db
    .select({ active: channel.active, ownerUserId: channel.ownerUserId, clientId: channel.clientId })
    .from(channel)
    .where(eq(channel.id, sub.channelId))
    .limit(1);
  if (!ch) return { ok: false, reason: "linked channel no longer exists" };
  // Brand isolation, never bypassable: a brand's report goes only to that
  // brand's own channels.
  if (ch.clientId !== sub.clientId) return { ok: false, reason: "linked channel belongs to another brand" };
  if (!ch.active) return { ok: false, reason: "linked channel is deactivated" };
  if (!ch.ownerUserId) return { ok: false, reason: "linked channel has no owning user" };
  return { ok: true, ownerUserId: ch.ownerUserId };
}

/** Re-read the lifecycle switch at the send boundary. A cron callback can
 * have captured an enabled row just before a pulse delete disables its backing
 * subscription, so the original object is not authoritative by the time a
 * render completes. */
async function subscriptionCanStillDispatch(subscriptionId: string): Promise<boolean> {
  const [current] = await db
    .select({
      enabled: pulseSubscription.enabled,
      pausedUntil: pulseSubscription.pausedUntil,
    })
    .from(pulseSubscription)
    .where(eq(pulseSubscription.id, subscriptionId))
    .limit(1);
  return Boolean(current?.enabled && (!current.pausedUntil || new Date() >= current.pausedUntil));
}

/**
 * Multi-brand: a subscription is sent as the brand its client_id names — its
 * numbers, its capabilities, its snapshot keys. Every dispatch path (cron,
 * batch, stale retry, SEND NOW) comes through here. A subscription whose brand
 * is not on this deployment is never sent (and never sent as another brand).
 */
export async function dispatchSubscription(
  sub: PulseSubscription,
  scheduledFor: Date,
  opts: DispatchOptions = {},
): Promise<void> {
  return runAsClient(
    sub.clientId,
    () => dispatchSubscriptionAsBrand(sub, scheduledFor, opts),
    () => {
      logger.warn({ subscriptionId: sub.id, clientId: sub.clientId }, "Subscription's brand is not on this deployment — not sent");
    },
  );
}

async function dispatchSubscriptionAsBrand(
  sub: PulseSubscription,
  scheduledFor: Date,
  opts: DispatchOptions = {},
): Promise<void> {
  const log = logger.child({ subscriptionId: sub.id, targetJid: sub.targetJid });

  // 0) Channel authorization gate — NEVER bypassable, on any dispatch path
  //    (scheduled, stale retry, SEND NOW). Deactivation/deregistration
  //    between scheduling and firing must win. Also resolves the OWNER whose
  //    WhatsApp connection this dispatch must send over.
  let ownerUserId: string;
  try {
    const auth = await verifyChannelAuthorization(sub);
    if (!auth.ok) {
      log.info({ channelId: sub.channelId }, `Channel authorization failed: ${auth.reason} — skipping dispatch`);
      return;
    }
    ownerUserId = auth.ownerUserId;
  } catch (err) {
    log.error({ err }, "Failed to verify channel state — skipping dispatch");
    return;
  }

  // 1) Idempotency check (subscription × scheduled slot)
  if (!opts.bypassSuppression) {
    const sent = await isAlreadySent(sub.id, scheduledFor);
    if (sent) {
      log.info("Idempotency: already sent — skipping");
      return;
    }
  }

  // 2) Freshness gate — log skipped_stale and notify the channel owner
  if (!(await isDataFresh(sub))) {
    await db.insert(pulseDeliveryLog).values({
      subscriptionId: sub.id,
      scheduledFor,
      status: "skipped_stale",
      reason: "Data sync not yet received",
    });
    log.warn("Data stale — logged skipped_stale, watcher will retry");

    await notifyChannelOwner(
      sub,
      `⚠️ ${sub.reportType} for ${sub.scope} was skipped — data hasn't synced yet. It will retry automatically.`,
    );

    // Register one-off retry watcher
    scheduleStaleRetry(sub, scheduledFor, STALE_MAX_RETRIES);
    return;
  }

  // 3) Suppression check (R2 trading alerts only)
  if (sub.reportType === "R2_TRADING_ALERT" && !opts.bypassSuppression) {
    const currentHour = currentHourInTz(sub.timezone);
    if (currentHour < R2_NO_SEND_BEFORE_HOUR) {
      await db.insert(pulseDeliveryLog).values({
        subscriptionId: sub.id,
        scheduledFor,
        status: "skipped_suppressed",
        reason: `Before ${R2_NO_SEND_BEFORE_HOUR}:00 in ${sub.timezone}`,
      });
      log.info("R2 suppressed: before 12:00");
      return;
    }

    const todayCount = await r2TodaySentCount(sub.scope);
    if (todayCount >= R2_DAILY_CAP) {
      await db.insert(pulseDeliveryLog).values({
        subscriptionId: sub.id,
        scheduledFor,
        status: "skipped_suppressed",
        reason: `R2 daily cap (${R2_DAILY_CAP}) reached for scope ${sub.scope}`,
      });
      log.info({ todayCount }, "R2 suppressed: daily cap reached");
      return;
    }
  }

  // 4) Check paused
  if (!sub.enabled) {
    log.info("Subscription disabled — skipping dispatch");
    return;
  }
  if (sub.pausedUntil && new Date() < sub.pausedUntil) {
    log.info({ pausedUntil: sub.pausedUntil }, "Subscription paused — skipping dispatch");
    return;
  }

  // 5) Cached-metadata gate for group sends — never fetch participants inline
  if (whatsapp.isGroupJid(sub.targetJid) && !(await whatsapp.hasCachedGroupMetadata(ownerUserId, sub.targetJid))) {
    await db.insert(pulseDeliveryLog).values({
      subscriptionId: sub.id,
      scheduledFor,
      status: "skipped_no_metadata",
      reason: "Group metadata not cached — send deferred to avoid inline fetch",
    });
    log.warn("Group metadata not cached — skipping send");
    return;
  }

  // 6) Durable dispatch claim — claim the slot BEFORE expensive data loading
  //    and rendering. Concurrent scheduler instances can all reach this point,
  //    but only the winner is allowed to compute the report. The payload hash
  //    is filled in when the claim is resolved after rendering.
  //
  //    Manual SEND NOW deliberately remains claim-free: it must not consume
  //    the scheduled slot for the same minute.
  let claimId: string | null = null;
  try {
    if (!(await subscriptionCanStillDispatch(sub.id))) {
      log.info("Subscription was disabled or paused before claim — skipping dispatch");
      return;
    }
  } catch (err) {
    log.error({ err }, "Failed to re-check subscription state — skipping dispatch");
    return;
  }
  if (!opts.bypassSuppression) {
    try {
      claimId = await claimDispatch(sub.id, scheduledFor);
    } catch (err) {
      log.error({ err }, "Dispatch claim failed — skipping render and send");
      return;
    }
    if (!claimId) {
      log.info("Idempotency: slot already claimed — skipping render and send");
      return;
    }
  }

  // 7) Render
  let imageBuffer: Buffer;
  let renderMs: number;
  let payloadHash: string;
  let caption: string;

  const { registryId, storeId } = mapToRenderParams(sub.reportType, sub.scope);
  const registrySpec = registryForReportType(sub.reportType);

  const t0 = Date.now();
  try {
    const output = await withCurrentDataVersion(async () => {
      const image = await renderReportCard(registryId, storeId);
      const metricFingerprint = JSON.stringify(
        registrySpec?.metrics.map((m) => `${m.table}.${m.metricName}`) ?? [],
      );
      const hash = crypto
        .createHash("sha256")
        .update(image)
        .update(metricFingerprint)
        .digest("hex")
        .slice(0, 16);
      const text = await buildCaption(registryId, storeId);
      return { image, hash, text };
    });
    imageBuffer = output.image;
    payloadHash = output.hash;
    caption = output.text;
    renderMs = Date.now() - t0;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.error({ err }, "Render failed");
    if (claimId) {
      // "failed" leaves the partial claim index, so a later retry may safely
      // claim this slot. No bytes reached WhatsApp.
      await db
        .update(pulseDeliveryLog)
        .set({ status: "failed", reason })
        .where(eq(pulseDeliveryLog.id, claimId));
    } else {
      await db.insert(pulseDeliveryLog).values({
        subscriptionId: sub.id,
        scheduledFor,
        status: "failed",
        reason,
      });
    }
    return;
  }

  // 8) Send
  let messageId: string | undefined;
  let status = "failed";
  let reason: string | undefined;

  try {
    if (!(await subscriptionCanStillDispatch(sub.id))) {
      reason = "Subscription was disabled or paused before send";
      log.info("Subscription was disabled or paused during render — skipping send");
    } else {
      messageId = await whatsapp.sendImage(ownerUserId, sub.targetJid, imageBuffer, caption);
      status = "sent";
      log.info({ messageId, renderMs }, "Dispatch sent");
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
    log.error({ err }, "Send failed");
  }

  // 9) Resolve the claim ("failed" leaves the unique index so a retry within
  //    the slot can claim again; "sent" keeps it claimed forever).
  const outcome = {
    sentAt: status === "sent" ? new Date() : undefined,
    status,
    reason,
    messageId,
    renderMs,
    payloadHash,
  };
  if (claimId) {
    await db.update(pulseDeliveryLog).set(outcome).where(eq(pulseDeliveryLog.id, claimId));
  } else {
    // Manual SEND NOW path (no claim). If a scheduled send already holds this
    // slot in the claim index, log the outcome without a second claim row.
    try {
      await db.insert(pulseDeliveryLog).values({
        subscriptionId: sub.id,
        scheduledFor,
        ...outcome,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        log.warn("Manual send outcome not logged — slot already claimed by a scheduled send");
      } else {
        throw err;
      }
    }
  }
}

// ── Pulse-keyed dispatch pipeline (flagged) ───────────────────────────────────

/**
 * Dispatch one pulse for one slot: render every card, compose them into ONE
 * image, and send that single message to each recipient channel. A single
 * durable claim per pulse per slot guards against duplicate sends across a
 * restart or a concurrent runner (see claimPulseDispatch).
 *
 * Delivery-target rule: recipients are resolved from pulse_recipient →
 * channel, never from a client-supplied JID. Only active channels receive.
 * A pulse with no active recipients renders nothing and sends nothing.
 */
export interface DispatchPulseOptions {
  /**
   * Manual "send test now". Sends a paused pulse and does not claim the slot,
   * so a test cannot consume the scheduled send for that minute. Everything
   * else — channel authorization, active-recipient resolution, rendering — is
   * identical, which is the whole point of a test.
   */
  manual?: boolean;
}

/**
 * Multi-brand: a pulse is rendered and sent as the brand its client_id names
 * (cron, test send). Its recipients are its own channels; the numbers on every
 * card are that brand's alone. A pulse whose brand is not on this deployment is
 * never sent — and a manual test send of one says so.
 */
export async function dispatchPulse(
  p: Pulse,
  scheduledFor: Date,
  opts: DispatchPulseOptions = {},
): Promise<void> {
  return runAsClient(
    p.clientId,
    () => dispatchPulseAsBrand(p, scheduledFor, opts),
    () => {
      logger.warn({ pulseId: p.id, clientId: p.clientId }, "Pulse's brand is not on this deployment — not sent");
      if (opts.manual) throw new Error("This pulse's brand is not available on this deployment.");
    },
  );
}

async function dispatchPulseAsBrand(
  p: Pulse,
  scheduledFor: Date,
  opts: DispatchPulseOptions = {},
): Promise<void> {
  const log = logger.child({ pulseId: p.id, pulseName: p.name, manual: opts.manual === true });

  // A test send deliberately ignores the schedule switch: the point is to see
  // what arrives BEFORE turning it on.
  if (!p.enabled && !opts.manual) {
    log.info("Pulse disabled — skipping dispatch");
    return;
  }

  // The caller may have captured a pulse before deletion. The row itself is
  // the durable lifecycle authority; never turn that stale object into a send.
  const [currentPulse] = await db
    .select({ enabled: pulse.enabled })
    .from(pulse)
    .where(eq(pulse.id, p.id))
    .limit(1);
  if (!currentPulse || (!opts.manual && !currentPulse.enabled)) {
    log.info("Pulse was deleted or disabled before dispatch — skipping");
    return;
  }

  // 1) Resolve cards (ordered) and their backing subscription — the card list
  //    is what a pulse "delivers together".
  const cards = await db
    .select()
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, p.id))
    .orderBy(asc(pulseCard.order));

  const reportCards = cards.filter(
    (c) =>
      c.reportType ||
      (c.kind === "answer" && answerCardBuildable(c.cardSpec)) ||
      // Registry cards: reportType null, renderer + sources on the spec.
      registryCardSendable(c.cardSpec),
  );
  if (reportCards.length === 0) {
    log.info("Pulse has no renderable report cards — skipping");
    return;
  }

  // No subscription is required to dispatch. claimPulseDispatch inserts only
  // pulseId — pulse-keyed claim rows leave subscription_id NULL by design — so
  // the old "claim FK needs a subscription id" guard here was blocking every
  // composer-built pulse for no reason.
  //
  // Backing subscriptions, where a migrated pulse has them, still carry two
  // things the pulse path must honor:
  //  - scope (e.g. "network" or "store:S01") so each card renders correctly
  //  - the enabled/pause lifecycle — disabling a report through the existing
  //    subscription controls MUST keep suppressing it under the cutover flag.
  const subIds = reportCards.map((c) => c.subscriptionId).filter((v): v is string => !!v);
  const subRows = subIds.length
    ? await db.select().from(pulseSubscription).where(inArray(pulseSubscription.id, subIds))
    : [];
  const subById = new Map(subRows.map((s) => [s.id, s]));

  const now = new Date();
  const liveCards = reportCards.filter((c) => {
    if (!c.subscriptionId) return true; // no lifecycle to honor
    const sub = subById.get(c.subscriptionId);
    if (!sub) return false; // backing row deleted — never deliver
    if (!sub.enabled) return false;
    if (sub.pausedUntil && now < sub.pausedUntil) return false;
    return true;
  });
  if (liveCards.length < reportCards.length) {
    log.info(
      { total: reportCards.length, live: liveCards.length },
      "Some cards suppressed — backing subscription disabled, paused, or deleted",
    );
  }
  if (liveCards.length === 0) {
    log.info("All cards suppressed by subscription lifecycle — skipping dispatch");
    return;
  }

  // 2) Resolve recipient channels (active only) — the delivery targets. Each
  //    is sent over its OWN owner's WhatsApp connection (see ownerUserId
  //    below) — a pulse can fan out to channels owned by different people.
  const recips = await db
    .select({
      waJid: channel.waJid,
      active: channel.active,
      displayName: channel.displayName,
      ownerUserId: channel.ownerUserId,
    })
    .from(pulseRecipient)
    .innerJoin(channel, eq(pulseRecipient.channelId, channel.id))
    // Brand isolation, never bypassable: a recipient channel of another brand
    // is not a recipient of this pulse.
    .where(and(eq(pulseRecipient.pulseId, p.id), eq(channel.clientId, p.clientId)));

  const targets = recips.filter((r) => r.active && r.ownerUserId);
  if (targets.length === 0) {
    log.info("Pulse has no active recipient channels — skipping");
    return;
  }

  // 3) Freshness gate — for a registry pulse ("registry:<id>" sourceRef),
  //    require a COMPLETE generation of its endpoint set at the CURRENT
  //    dataVersion before composing a WhatsApp message from it. Skips
  //    WITHOUT claiming the slot, so a manual resend or a later trigger can
  //    still deliver once the generation lands. (A window-driven automatic
  //    retry is the pulses-as-generations follow-up, not this gate.)
  const registryId = p.sourceRef?.startsWith("registry:") ? p.sourceRef.slice("registry:".length) : null;
  if (registryId && !(await isGenerationFresh(registryId, log))) {
    log.warn({ registryId }, "Pulse generation not fresh at current dataVersion — skipping slot unclaimed");
    return;
  }

  // 3b) Send gate (send-gates.ts): a registry card whose renderer declares
  //     one decides whether this fire sends at all — Web Live Watch's "did
  //     anything material move since the last send", the actions pulse's
  //     "is there anything new, changed or recovered since the last send".
  //     Skips WITHOUT claiming the slot, same shape as the freshness gate
  //     above, so a suppressed fire never burns a slot a later, genuinely-
  //     changed one could use. Manual test sends bypass this — the point of
  //     a test is to see the CURRENT read regardless of whether it moved.
  let gated: { gate: SendGate; model: unknown; presentation: unknown } | null = null;
  if (!opts.manual) {
    const gatedCard = liveCards.find((c) => !c.reportType && registryCardSendable(c.cardSpec) && sendGateFor((c.cardSpec as { renderer: string }).renderer));
    if (gatedCard) {
      const spec = gatedCard.cardSpec as { renderer: string; source: CardSource[]; presentation?: unknown };
      const gate = sendGateFor(spec.renderer)!;
      try {
        const sources = await resolveSources(spec.source);
        const model = buildCardModel(spec.renderer, sources);
        if (!(await gate.shouldSend({ pulseId: p.id, model, presentation: spec.presentation }))) {
          log.info({ renderer: spec.renderer }, "Send gate: nothing to send since the last send — skipping slot unclaimed");
          return;
        }
        gated = { gate, model, presentation: spec.presentation }; // reused below so a successful send can record it
      } catch (err) {
        // Fail open — same rule as the freshness gate: an unreachable data
        // service must not gain a NEW way for sends to silently stop.
        log.warn({ err }, "Send gate could not evaluate — failing open");
      }
    }
  }

  // 4) Claim the pulse slot before expensive data loading and rendering. A
  //    concurrent runner that loses this claim performs no duplicate compute.
  //    Manual test sends remain claim-free so they cannot consume a real slot.
  let claimId: string | null = null;
  if (!opts.manual) {
    try {
      claimId = await claimPulseDispatch(p.id, scheduledFor);
    } catch (err) {
      log.error({ err }, "Pulse dispatch claim failed — skipping render and send");
      return;
    }
    if (!claimId) {
      log.info("Idempotency: pulse slot already claimed — skipping render and send");
      return;
    }
  }

  // 5) Render each card. Cards ship as SEPARATE WhatsApp messages, one image
  //    + caption per card (Abhishek, 30-Aug) — a 4-card pulse squeezed into
  //    one composed strip was unreadable on a phone.
  let images: Buffer[];
  let cardCaptions: string[];
  let renderMs: number;
  let payloadHash: string;
  const t0 = Date.now();
  try {
    const output = await withCurrentDataVersion(async () => {
      const rendered: Buffer[] = [];
      const captions: string[] = [];
      for (const card of liveCards) {
        // Board-origin WA adaptation (§4D, phase 4): once the owner has
        // picked the phone-fit layout, dispatch must send THAT, not the
        // as-built digest render — the preview and the real send share this
        // exact check (routes/pulses.ts's wa-preview) so they can't drift.
        const waVariant =
          p.waLayout === "wa"
            ? (card.cardSpec as { waVariant?: { spec: Parameters<typeof renderWaVariant>[0] } } | null)?.waVariant
            : undefined;
        if (waVariant) {
          rendered.push(renderWaVariant(waVariant.spec));
          captions.push(waVariant.spec.title);
          continue;
        }
        if (!card.reportType && registryCardSendable(card.cardSpec)) {
          // Registry card — one model, three surfaces. buildCardModel is the
          // SAME function the digest scheduler and the editor's model endpoint
          // call, and renderPulseCard is the PNG half of the pair the React
          // digest mirrors — so what WhatsApp sends cannot drift from either.
          const spec = card.cardSpec as { renderer: string; source: CardSource[]; presentation?: unknown };
          const sources = await resolveSources(spec.source);
          const model = buildCardModel(spec.renderer, sources);
          rendered.push(renderPulseCard(spec.renderer, model, spec.presentation ?? undefined));
          // Registry cards whose real deliverable is the message text (Web
          // Flow's two pulses) get their dedicated caption; every other
          // registry card keeps the existing card.title caption unchanged.
          captions.push(captionForRegistryCard(spec.renderer, model, spec.presentation) ?? card.title);
          continue;
        }
        if (!card.reportType) {
          // kind:"answer" — render from the card's own recipe (fresh re-run,
          // snapshot fallback). resolveAnswerTable only returns null for a
          // spec answerCardBuildable already rejected, so treat that as the
          // same explicit failure a missing view model is.
          const resolved = await resolveAnswerTable(card.cardSpec, card.title, card.createdAt);
          if (!resolved) {
            throw new Error(`Answer card ${card.id} has no renderable data — report not rendered`);
          }
          // First card of the send anchors red, the rest ink — the same rule
          // DigestCardShell applies, so the phone and the digest match. The
          // saved view choice (chart↔table toggle, persisted on the spec)
          // decides the rendering — WhatsApp sends what was last selected.
          const savedViz = (card.cardSpec as { answer?: { preferredViz?: unknown } } | null)?.answer
            ?.preferredViz;
          rendered.push(
            renderAnswerCard(
              resolved,
              rendered.length === 0 ? "red" : "ink",
              savedViz === "chart" ? "chart" : "table",
            ),
          );
          captions.push(
            [resolved.title, resolved.narrative ?? resolved.note].filter(Boolean).join("\n"),
          );
          continue;
        }
        const scope =
          (card.subscriptionId && subById.get(card.subscriptionId)?.scope) || "network";
        const { registryId, storeId } = mapToRenderParams(card.reportType, scope);
        rendered.push(await renderReportCard(registryId, storeId));
        captions.push(await buildCaption(registryId, storeId));
      }
      const hasher = crypto.createHash("sha256");
      for (const buf of rendered) hasher.update(buf);
      hasher.update(
        liveCards
          .map((c) => c.reportType ?? (c.cardSpec as { renderer?: string } | null)?.renderer ?? "answer")
          .join(","),
      );
      return {
        images: rendered,
        captions: captions.map((t) => t.slice(0, 1024)),
        hash: hasher.digest("hex").slice(0, 16),
      };
    });
    images = output.images;
    cardCaptions = output.captions;
    renderMs = Date.now() - t0;
    payloadHash = output.hash;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.error({ err }, "Pulse render failed");
    // A render failure happened before any send attempt. Resolve the early
    // claim as failed so it leaves the partial unique index and is retryable.
    if (claimId) {
      await db
        .update(pulseDeliveryLog)
        .set({ status: "failed", reason })
        .where(eq(pulseDeliveryLog.id, claimId));
    } else {
      await db.insert(pulseDeliveryLog).values({
        pulseId: p.id,
        scheduledFor,
        status: "failed",
        reason,
      });
    }
    return;
  }

  // 6) Send the cards to each recipient channel, one message per card. The claim
  //    covers the whole pulse-slot, so a mid-loop crash never re-sends to a
  //    recipient already delivered — the whole slot stays claimed as "unknown".
  // A deletion can land while the cards are rendering, so make one final
  // durable-state check before any bytes reach WhatsApp.
  const [pulseAtSend] = await db
    .select({ enabled: pulse.enabled })
    .from(pulse)
    .where(eq(pulse.id, p.id))
    .limit(1);
  if (!pulseAtSend || (!opts.manual && !pulseAtSend.enabled)) {
    const reason = "Pulse was deleted or disabled during render";
    log.info(`${reason} — skipping send`);
    if (claimId) {
      await db
        .update(pulseDeliveryLog)
        .set({ status: "failed", reason })
        .where(eq(pulseDeliveryLog.id, claimId));
    }
    return;
  }

  //
  //    Outcome semantics (duplicate-safety over retryability):
  //    - every recipient delivered            → "sent"    (slot closed)
  //    - some delivered, some failed/skipped  → "unknown" (slot closed — a
  //      retry would re-send to recipients that already got the message; an
  //      attempted send that threw may ALSO have reached WhatsApp)
  //    - a send threw before ANY delivery     → "unknown" (same uncertainty:
  //      a thrown send is not proof of non-delivery)
  //    - nothing was ever attempted (all recipients skipped pre-send)
  //                                           → "failed"  (slot reopens — no
  //      bytes went to the transport, retrying is safe)
  let reason: string | undefined;
  let lastMessageId: string | undefined;
  let sentCount = 0;
  let attemptedCount = 0;
  for (const target of targets) {
    const ownerUserId = target.ownerUserId!; // filtered above
    if (whatsapp.isGroupJid(target.waJid) && !(await whatsapp.hasCachedGroupMetadata(ownerUserId, target.waJid))) {
      log.warn({ waJid: target.waJid }, "Group metadata not cached — skipping this recipient");
      continue;
    }
    attemptedCount++;
    try {
      // One message per card, in card order, short gap so WhatsApp keeps the
      // sequence. A recipient counts as sent only when EVERY card landed —
      // a partial delivery keeps the slot's "unknown" semantics.
      for (let i = 0; i < images.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 400));
        lastMessageId = await whatsapp.sendImage(ownerUserId, target.waJid, images[i]!, cardCaptions[i] ?? "");
      }
      sentCount++;
      log.info({ waJid: target.waJid, renderMs, cards: images.length }, "Pulse cards sent");
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
      log.error({ err, waJid: target.waJid }, "Pulse send to recipient failed");
    }
  }

  let status: string;
  if (attemptedCount === 0) {
    // No send was attempted at all — safe to reopen the slot for retry.
    status = "failed";
    reason = "No recipient was attempted (group metadata not cached)";
  } else if (sentCount === attemptedCount && attemptedCount === targets.length) {
    status = "sent";
  } else {
    // At least one send was attempted and the outcome set is mixed or
    // uncertain. The slot must stay closed: "unknown" is inside the claim
    // index, so no replay can re-deliver to recipients who already got it.
    status = "unknown";
    reason =
      `Partial/uncertain delivery: ${sentCount}/${targets.length} recipients confirmed` +
      (reason ? ` — last error: ${reason}` : "") +
      " — not retried automatically";
  }

  // 7) Resolve the claim. A manual test never claimed one, so it records the
  //    attempt as its own log row instead — a test send still has to be
  //    auditable in the delivery log, it just must not hold the slot.
  if (claimId) {
    await db
      .update(pulseDeliveryLog)
      .set({
        sentAt: status === "sent" ? new Date() : undefined,
        status,
        reason,
        messageId: lastMessageId,
        renderMs,
        payloadHash,
      })
      .where(eq(pulseDeliveryLog.id, claimId));
  } else {
    // Audit row for a manual test. Use the real send moment (ms precision) as
    // the slot key so repeated tests in the same minute never collide with the
    // pulse-keyed claim index — and never let a failed log INSERT masquerade
    // as a failed send: by this point the message already went to WhatsApp.
    try {
      await db.insert(pulseDeliveryLog).values({
        pulseId: p.id,
        scheduledFor: new Date(),
        sentAt: status === "sent" ? new Date() : null,
        status,
        reason: reason ? `Test send — ${reason}` : "Test send",
        messageId: lastMessageId,
        renderMs,
        payloadHash,
      });
    } catch (err) {
      log.error({ err }, "Test send delivered but audit log insert failed");
    }
    if (status !== "sent") {
      // Manual tests must surface delivery failures to the operator instead
      // of returning ok with nothing arriving in the group.
      throw new Error(reason ?? "Test send failed");
    }
  }

  // lastSentAt describes the schedule, so a test does not touch it.
  if (status === "sent" && !opts.manual) {
    await db.update(pulse).set({ lastSentAt: new Date() }).where(eq(pulse.id, p.id));
    // Only a confirmed, non-manual "sent" moves a gate's baseline — see
    // send-gates.ts / material-change-gate.ts for why a skip or a test send
    // must never overwrite it.
    if (gated) {
      try {
        await gated.gate.onSent({ pulseId: p.id, model: gated.model, presentation: gated.presentation });
      } catch (err) {
        log.warn({ err }, "Send gate could not record the send — the next fire may repeat it");
      }
    }
  }
}

/**
 * Send a pulse immediately, on demand.
 *
 * Mirrors sendNow for subscriptions. Used by the composer's "Send test now" so
 * a pulse can be checked against a real WhatsApp group before its schedule is
 * turned on. Sends a paused pulse and does not claim the slot — see
 * dispatchPulse.
 */
export async function sendPulseNow(id: string): Promise<void> {
  const [p] = await db.select().from(pulse).where(eq(pulse.id, id)).limit(1);
  if (!p) throw new Error(`Pulse ${id} not found`);
  // A pulse can fan out to recipient channels owned by DIFFERENT users, so
  // there is no single "WhatsApp disconnected" precondition to check up
  // front any more — dispatchPulse's per-recipient send already surfaces
  // "WhatsApp is not connected" as that recipient's failure reason, and (for
  // a manual test) re-throws it so the operator sees it.
  await dispatchPulse(p, scheduledForFromNow(), { manual: true });
}

// ── Stale-data retry watcher ──────────────────────────────────────────────────

function scheduleStaleRetry(
  sub: PulseSubscription,
  scheduledFor: Date,
  retriesLeft: number,
): void {
  if (retriesLeft <= 0) {
    logger.warn({ subscriptionId: sub.id }, "Stale retries exhausted");
    return;
  }

  setTimeout(async () => {
    if (!(await isDataFresh(sub))) {
      logger.info({ subscriptionId: sub.id, retriesLeft }, "Still stale — retrying later");
      scheduleStaleRetry(sub, scheduledFor, retriesLeft - 1);
      return;
    }

    logger.info({ subscriptionId: sub.id }, "Data now fresh — retrying dispatch");
    // Re-fetch the latest subscription state before retrying
    try {
      const [fresh] = await db
        .select()
        .from(pulseSubscription)
        .where(eq(pulseSubscription.id, sub.id))
        .limit(1);

      if (fresh) {
        await dispatchSubscription(fresh, scheduledFor, { bypassSuppression: false });
      }
    } catch (err) {
      logger.error({ err, subscriptionId: sub.id }, "Stale retry dispatch failed");
    }
  }, STALE_RETRY_MS);
}

// ── Jitter + sequencing ───────────────────────────────────────────────────────

/**
 * Returns a signed jitter value in [-JITTER_MS, +JITTER_MS] (±90 s).
 * The batch dispatcher clamps negative values to 0, giving an effective
 * dispatch window of [0, 90 s] after the scheduled fire time.
 */
function jitterMs(): number {
  return Math.round((Math.random() * 2 - 1) * JITTER_MS);
}

/** Random spacing between sequenced sends to the same channel: 5–15 s. */
function sequenceSpacingMs(): number {
  return (
    SEQUENCE_SPACING_MIN_MS +
    Math.round(Math.random() * (SEQUENCE_SPACING_MAX_MS - SEQUENCE_SPACING_MIN_MS))
  );
}

/**
 * Anchor priority for sequencing — lower fires first. The network anchor
 * pulse (R1 morning brief, registry priorityOrder 1) always leads; unknown
 * report types sort last.
 */
export function anchorPriority(reportType: string): number {
  return registryForReportType(reportType)?.priorityOrder ?? 99;
}

/**
 * Same-minute batching per channel. When several cron jobs fire in the same
 * minute for the same target JID, they are collected for BATCH_COLLECT_MS,
 * sorted anchor-first, then dispatched with one shared jitter and 5–15 s
 * spacing between messages so a channel never receives a burst.
 */
interface PendingBatch {
  timer: NodeJS.Timeout;
  scheduledFor: Date;
  subs: PulseSubscription[];
}

const pendingBatches = new Map<string, PendingBatch>();

function enqueueForDispatch(sub: PulseSubscription, scheduledFor: Date): void {
  const slotKey = `${sub.targetJid}:${scheduledFor.getTime()}`;
  const existing = pendingBatches.get(slotKey);

  if (existing) {
    // Same channel + same minute — join the batch (dedupe by subscription id)
    if (!existing.subs.some((s) => s.id === sub.id)) existing.subs.push(sub);
    return;
  }

  const batch: PendingBatch = {
    scheduledFor,
    subs: [sub],
    timer: setTimeout(() => {
      pendingBatches.delete(slotKey);
      runBatch(batch).catch((err) => {
        logger.error({ err, slotKey }, "Batch dispatch failed");
      });
    }, BATCH_COLLECT_MS),
  };
  pendingBatches.set(slotKey, batch);
}

async function runBatch(batch: PendingBatch): Promise<void> {
  // Anchor-first ordering
  const ordered = [...batch.subs].sort(
    (a, b) => anchorPriority(a.reportType) - anchorPriority(b.reportType),
  );

  // One shared jitter for the whole channel slot (clamped ≥ 0)
  const delayMs = Math.max(0, jitterMs());
  logger.info(
    { count: ordered.length, delayMs, targetJid: ordered[0]?.targetJid },
    "Dispatching channel batch after jitter",
  );
  if (delayMs > 0) {
    await new Promise<void>((r) => setTimeout(r, delayMs));
  }

  for (let i = 0; i < ordered.length; i++) {
    const sub = ordered[i]!;

    // Re-fetch subscription state — PAUSE/STOP may have landed during the
    // jitter window, and job cancellation only stops *future* cron ticks.
    let fresh: PulseSubscription | undefined;
    try {
      const rows = await db
        .select()
        .from(pulseSubscription)
        .where(eq(pulseSubscription.id, sub.id))
        .limit(1);
      fresh = rows[0];
    } catch (err) {
      logger.error({ err, subscriptionId: sub.id }, "Failed to re-fetch subscription — skipping");
      continue;
    }

    if (!fresh) {
      logger.info({ subscriptionId: sub.id }, "Subscription deleted during jitter — skipping");
      continue;
    }
    if (!fresh.enabled) {
      logger.info({ subscriptionId: sub.id }, "Subscription disabled during jitter — skipping");
      continue;
    }
    if (fresh.pausedUntil && new Date() < fresh.pausedUntil) {
      logger.info({ subscriptionId: sub.id }, "Subscription paused during jitter — skipping");
      continue;
    }

    await dispatchSubscription(fresh, batch.scheduledFor);

    // 5–15 s spacing before the next message to the same channel
    if (i < ordered.length - 1) {
      await new Promise<void>((r) => setTimeout(r, sequenceSpacingMs()));
    }
  }
}

// ── Job registration ──────────────────────────────────────────────────────────

function registerJob(sub: PulseSubscription): void {
  // Cancel existing job for this subscription if present
  cancelJob(sub.id);

  if (!sub.enabled) {
    logger.debug({ subscriptionId: sub.id }, "Subscription disabled — not scheduling");
    return;
  }
  // DELIVERY_SCHEDULER=off (dev shares prod's database): never schedule a send here.
  if (!deliverySchedulerEnabled()) return;
  if (!sub.channelId) {
    logger.debug(
      { subscriptionId: sub.id },
      "Subscription has no registered channel — not scheduling",
    );
    return;
  }

  const subscriptionId = sub.id; // capture only the ID, not the full row

  try {
    const task = schedule(
      sub.scheduleCron,
      async () => {
        const scheduledFor = scheduledForFromNow();

        // Fetch the current row so the batch works with fresh state
        let freshSub: PulseSubscription | undefined;
        try {
          const rows = await db
            .select()
            .from(pulseSubscription)
            .where(eq(pulseSubscription.id, subscriptionId))
            .limit(1);
          freshSub = rows[0];
        } catch (err) {
          logger.error({ err, subscriptionId }, "Failed to fetch subscription on cron fire");
          return;
        }
        if (!freshSub || !freshSub.enabled || !freshSub.channelId) return;

        enqueueForDispatch(freshSub, scheduledFor);
      },
      {
        timezone: sub.timezone,
      },
    );

    jobs.set(sub.id, task);
    logger.info(
      { subscriptionId: sub.id, cron: sub.scheduleCron, tz: sub.timezone },
      "Cron job registered",
    );
  } catch (err) {
    logger.error({ err, subscriptionId: sub.id }, "Failed to register cron job");
  }
}

function cancelJob(subscriptionId: string): void {
  const existing = jobs.get(subscriptionId);
  if (existing) {
    existing.stop();
    jobs.delete(subscriptionId);
    logger.info({ subscriptionId }, "Cron job cancelled");
  }
}

// ── Pulse-keyed job registration (flagged path) ───────────────────────────────

/**
 * Derive the cron expression for a pulse from cadence + send_time + days.
 * timeToCron covers the daily/weekly shape (HH:MM + a dow list, same as
 * channel-linked subscriptions); the cadence variants that can't be expressed
 * as a plain dow list are handled here:
 *  - weekly with days="*" would silently fire daily — default it to Monday,
 *    matching the composer's weekly default;
 *  - every-3-days maps to a day-of-month step of 3 (an approximation: the
 *    gap shortens at month rollover, but it never fires more than once a day);
 *  - on-change has no change-detection trigger yet, so it deliberately fires
 *    daily at sendTime as a stand-in rather than never firing.
 */
function pulseCron(p: Pulse): string {
  if (p.cadence === "weekly" && (p.days === "*" || !p.days)) {
    return timeToCron(p.sendTime, "1");
  }
  if (p.cadence === "every-3-days") {
    const [hh, mm] = p.sendTime.split(":").map((n) => parseInt(n, 10));
    return `${mm ?? 0} ${hh ?? 7} */3 * *`;
  }
  return timeToCron(p.sendTime, p.days);
}

function registerPulseJob(p: Pulse): void {
  cancelPulseJob(p.id);

  if (!p.enabled) {
    logger.debug({ pulseId: p.id }, "Pulse disabled — not scheduling");
    return;
  }
  // DELIVERY_SCHEDULER=off (dev shares prod's database): never schedule a send here.
  if (!deliverySchedulerEnabled()) return;

  const pulseId = p.id; // capture only the id, not the full row
  const cron = pulseCron(p);

  try {
    const task = schedule(
      cron,
      async () => {
        const scheduledFor = scheduledForFromNow();
        // Re-fetch current pulse state so a pause/disable landed since boot wins.
        let fresh: Pulse | undefined;
        try {
          const rows = await db.select().from(pulse).where(eq(pulse.id, pulseId)).limit(1);
          fresh = rows[0];
        } catch (err) {
          logger.error({ err, pulseId }, "Failed to fetch pulse on cron fire");
          return;
        }
        if (!fresh || !fresh.enabled) return;
        await dispatchPulse(fresh, scheduledFor).catch((err) => {
          logger.error({ err, pulseId }, "Pulse dispatch failed");
        });
      },
      { timezone: p.timezone },
    );
    pulseJobs.set(p.id, task);
    logger.info({ pulseId: p.id, cron, tz: p.timezone }, "Pulse cron job registered");
  } catch (err) {
    logger.error({ err, pulseId: p.id }, "Failed to register pulse cron job");
  }
}

function cancelPulseJob(pulseId: string): void {
  const existing = pulseJobs.get(pulseId);
  if (existing) {
    existing.stop();
    pulseJobs.delete(pulseId);
    logger.info({ pulseId }, "Pulse cron job cancelled");
  }
}

/**
 * Schedulability rule for the pulse-keyed path — shared by boot and hot-reload
 * so the live job set always converges to the same answer:
 *  - the pulse is enabled
 *  - it has at least one renderable report card
 *  - if any card IS subscription-backed, at least one of those subscriptions is
 *    enabled. Disabling a report through the existing subscription controls
 *    must still unschedule a migrated pulse it was the last live card of.
 *    Pause is deliberately NOT checked here: paused jobs stay registered and
 *    dispatch skips them, matching the legacy path, so a pause expiring needs
 *    no re-registration.
 *  - at least one recipient channel row exists (active-ness is re-checked at
 *    dispatch)
 *
 * A backing subscription is NOT required. It used to be, on the stated grounds
 * that "the claim FK needs a subscription id" — but claimPulseDispatch inserts
 * only pulseId, and pulse-keyed claim rows leave subscription_id NULL by
 * design. The requirement was vestigial, and it meant a pulse built entirely in
 * the composer — cards added, recipients chosen, schedule set — could never
 * send, while the UI could only say "add a built-in report card" to someone who
 * had just added three of them.
 */
async function isPulseSchedulable(p: Pulse): Promise<boolean> {
  if (!p.enabled) return false;

  const cards = await db
    .select({
      subscriptionId: pulseCard.subscriptionId,
      reportType: pulseCard.reportType,
      kind: pulseCard.kind,
      cardSpec: pulseCard.cardSpec,
    })
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, p.id));

  // Report cards render from the registry; answer cards render from their
  // own saved recipe (answer-card.ts) — both count as renderable.
  if (!cards.some((c) => c.reportType || (c.kind === "answer" && answerCardBuildable(c.cardSpec))))
    return false;

  const subIds = cards.map((c) => c.subscriptionId).filter((v): v is string => !!v);
  if (subIds.length > 0) {
    const subs = await db
      .select({ enabled: pulseSubscription.enabled })
      .from(pulseSubscription)
      .where(inArray(pulseSubscription.id, subIds));
    if (!subs.some((s) => s.enabled)) return false;
  }

  const recips = await db
    .select({ id: pulseRecipient.id })
    .from(pulseRecipient)
    .where(eq(pulseRecipient.pulseId, p.id))
    .limit(1);
  return recips.length > 0;
}

/**
 * Hot-reload a single pulse's cron job (pulse-keyed path). Cancel, then
 * re-register only if the pulse is still schedulable — mirrors
 * reloadSubscription so pulse CRUD and lifecycle changes take effect without
 * a restart, in both directions (add AND remove).
 */
export async function reloadPulse(id: string): Promise<void> {
  cancelPulseJob(id);
  if (!isPulseKeyedDispatchEnabled()) return;
  try {
    const [p] = await db.select().from(pulse).where(eq(pulse.id, id)).limit(1);
    if (!p) {
      logger.info({ pulseId: id }, "Pulse not found — job removed");
      return;
    }
    if (!(await isPulseSchedulable(p))) {
      logger.info({ pulseId: id }, "Pulse not schedulable — job removed");
      return;
    }
    registerPulseJob(p);
  } catch (err) {
    logger.error({ err, pulseId: id }, "Failed to reload pulse");
  }
}

/**
 * Reconcile the pulse jobs affected by a subscription change: every pulse
 * with a card backed by this subscription gets a reload. Used by
 * reloadSubscription under the cutover flag, so the existing subscription
 * lifecycle endpoints (pause/enable/deactivate) keep controlling delivery.
 */
async function reloadPulsesForSubscription(subscriptionId: string): Promise<void> {
  const cards = await db
    .select({ pulseId: pulseCard.pulseId })
    .from(pulseCard)
    .where(eq(pulseCard.subscriptionId, subscriptionId));
  const pulseIds = [...new Set(cards.map((c) => c.pulseId))];
  for (const pid of pulseIds) {
    await reloadPulse(pid);
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Start the scheduler. Under the pulse-keyed cutover flag, register one cron
 * job per enabled pulse (each dispatches its cards as ONE combined message).
 * Otherwise run the legacy per-subscription path unchanged. Call once on boot
 * after the DB is ready.
 */
export async function start(): Promise<void> {
  // DELIVERY_SCHEDULER=off: this server shares prod's database (dev), so it
  // registers no scheduled send at all — and leaves prod's in-flight claims
  // alone. registerJob / registerPulseJob refuse too, so a hot reload after a
  // pulse edit cannot register one either.
  if (!deliverySchedulerEnabled()) {
    logger.info("Pulse scheduler disabled (DELIVERY_SCHEDULER=off) — no scheduled sends on this server");
    return;
  }
  logger.info("Scheduler starting…");

  // Crash recovery: resolve claims left in "sending" by a previous process.
  // Covers both per-subscription and pulse-keyed claims (same status column).
  try {
    await recoverStaleClaims();
  } catch (err) {
    logger.error({ err }, "Stale-claim recovery failed — continuing");
  }

  if (isPulseKeyedDispatchEnabled()) {
    await startPulseKeyed();
    return;
  }

  let rows: PulseSubscription[];
  try {
    rows = await db.select().from(pulseSubscription).where(eq(pulseSubscription.enabled, true));
  } catch (err) {
    logger.error({ err }, "Failed to load subscriptions for scheduler — will retry in 30s");
    setTimeout(() => start(), 30_000);
    return;
  }

  const channelLinked = rows.filter((r) => r.channelId);
  for (const sub of channelLinked) {
    registerJob(sub);
  }

  logger.info(
    { count: channelLinked.length, legacySkipped: rows.length - channelLinked.length },
    "Scheduler started (per-subscription path)",
  );
}

/**
 * Pulse-keyed boot: one cron job per schedulable pulse. Uses the SAME
 * isPulseSchedulable rule as reloadPulse, so a restart and a hot-reload
 * always converge on the same job set.
 */
async function startPulseKeyed(): Promise<void> {
  let rows: Pulse[];
  try {
    rows = await db.select().from(pulse).where(eq(pulse.enabled, true));
  } catch (err) {
    logger.error({ err }, "Failed to load pulses for scheduler — will retry in 30s");
    setTimeout(() => start(), 30_000);
    return;
  }

  let scheduled = 0;
  for (const p of rows) {
    if (!(await isPulseSchedulable(p))) continue;
    registerPulseJob(p);
    scheduled++;
  }

  logger.info(
    { scheduled, enabled: rows.length },
    "Scheduler started (pulse-keyed path)",
  );
}

/**
 * Hot-reload a single subscription: cancel and re-register its cron job.
 * Call from the subscriptions CRUD endpoints after any create/update/delete.
 */
export async function reloadSubscription(id: string): Promise<void> {
  cancelJob(id);

  try {
    // Under the cutover flag, subscription lifecycle changes (pause / enable /
    // deactivate / delete) must reconcile the PULSE jobs their cards back —
    // the pulse-keyed scheduler is the live dispatcher, and the subscription
    // endpoints remain the supported delivery controls during cutover.
    if (isPulseKeyedDispatchEnabled()) {
      await reloadPulsesForSubscription(id);
      return;
    }

    const [sub] = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.id, id))
      .limit(1);

    if (!sub) {
      logger.info({ subscriptionId: id }, "Subscription not found — job removed");
      return;
    }

    registerJob(sub);
  } catch (err) {
    logger.error({ err, subscriptionId: id }, "Failed to reload subscription");
  }
}

/**
 * Trigger an immediate dispatch for a subscription, bypassing jitter and suppression.
 * Used by the SEND NOW in-group command.
 */
export async function sendNow(id: string): Promise<void> {
  const [sub] = await db
    .select()
    .from(pulseSubscription)
    .where(eq(pulseSubscription.id, id))
    .limit(1);

  if (!sub) throw new Error(`Subscription ${id} not found`);

  // Channel authorization is never bypassable — surface a clear error so the
  // caller (e.g. the in-group SEND NOW reply) can report why nothing sent.
  const auth = await verifyChannelAuthorization(sub);
  if (!auth.ok) {
    throw new Error(
      `Cannot send: subscription is ${auth.reason}. Register the group as a channel and re-activate the pulse.`,
    );
  }

  const scheduledFor = scheduledForFromNow();
  await dispatchSubscription(sub, scheduledFor, { bypassSuppression: true, noJitter: true });
}

// ── Test-only exports ─────────────────────────────────────────────────────────
export const _testables = {
  jitterMs,
  sequenceSpacingMs,
  JITTER_MS,
  SEQUENCE_SPACING_MIN_MS,
  SEQUENCE_SPACING_MAX_MS,
  /** True when a live cron job is registered for this pulse (pulse-keyed path). */
  hasPulseJob: (pulseId: string) => pulseJobs.has(pulseId),
  /** True when a live cron job is registered for this subscription (legacy path). */
  hasSubscriptionJob: (subscriptionId: string) => jobs.has(subscriptionId),
  isPulseSchedulable,
};
