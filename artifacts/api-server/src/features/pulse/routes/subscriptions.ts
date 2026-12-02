import { Router } from "express";
import { brandClientId } from "../../../lib/brand-context.js";
import { eq, desc, and, inArray, or, getTableColumns } from "drizzle-orm";
import {
  db,
  pulseSubscription,
  pulseDeliveryLog,
  channel,
  pulse,
  type Channel,
  type PulseSubscription,
} from "@workspace/db";
import { logger } from "../../../lib/logger.js";
import * as whatsapp from "../../whatsapp/index.js";
import { renderReportCard, buildCaption } from "../report-renderer.js";
import { reloadSubscription } from "../scheduler.js";
import {
  cadenceForReportType,
  metricTablesForReportType,
  registryForReportType,
  registryIdForReportType,
} from "../report-meta.js";
import {
  rankChannels,
  suggestTimes,
  timeToCron,
  cronToTime,
} from "../suggestions.js";
import crypto from "crypto";

const router = Router();

// These routes are already protected by requireAuth in routes/index.ts —
// no second token layer for a single-admin setup.

// ── Cron validation ────────────────────────────────────────────────────────────
// 5-field cron validator (min hour dom mon dow) with range and step checks.
interface CronFieldDef { min: number; max: number }
const CRON_FIELDS: CronFieldDef[] = [
  { min: 0, max: 59 },  // minute
  { min: 0, max: 23 },  // hour
  { min: 1, max: 31 },  // dom
  { min: 1, max: 12 },  // month
  { min: 0, max: 7  },  // dow (0 and 7 = Sunday)
];

function validateCronField(val: string, { min, max }: CronFieldDef): boolean {
  if (val === "*") return true;
  // */n step — must be >= 1
  if (/^\*\/(\d+)$/.test(val)) {
    const step = parseInt(val.slice(2));
    return step >= 1;
  }
  // Comma-separated list of numbers or ranges
  return val.split(",").every((part) => {
    if (/^\d+$/.test(part)) {
      const n = parseInt(part);
      return n >= min && n <= max;
    }
    if (/^\d+-\d+$/.test(part)) {
      const [lo, hi] = part.split("-").map(Number);
      return lo >= min && hi <= max && lo <= hi;
    }
    return false;
  });
}

function isValidCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((p, i) => validateCronField(p, CRON_FIELDS[i]!));
}

// ── Human-readable cron ────────────────────────────────────────────────────────
function cronToHuman(cron: string, tz: string): string {
  const [min, hour, , , dow] = cron.trim().split(/\s+/);
  try {
    const h = parseInt(hour);
    const m = parseInt(min);
    const timeStr = `${h}:${String(m).padStart(2, "0")}`;
    const tzAbbr = tz === "Asia/Kolkata" ? "IST" : tz;
    if (dow === "*") return `Daily at ${timeStr} ${tzAbbr}`;
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const dayNums = dow.split(",").map((d) => parseInt(d));
    const dayNames = dayNums.map((d) => days[d] ?? d).join("/");
    return `${dayNames} at ${timeStr} ${tzAbbr}`;
  } catch {
    return cron;
  }
}

// ── Send report helper ─────────────────────────────────────────────────────────
// `senderUserId` is the recipient channel's OWNER — the send always goes out
// over the owner's own linked WhatsApp connection, never a shared one.
async function sendSubscriptionReport(
  subscriptionId: string,
  reportType: string,
  scope: string,
  targetJid: string,
  senderUserId: string,
): Promise<void> {
  const now = new Date();
  let status: string = "failed";
  let messageId: string | undefined;
  let renderMs: number | undefined;
  let payloadHash: string | undefined;
  let reason: string | undefined;

  try {
    // Registry-driven render params: the renderer reads the pulse's metric
    // list and vizType from its registry entry — no layout switching on the
    // reportType code here.
    const registryId = registryIdForReportType(reportType) ?? reportType;
    const storeId = scope.startsWith("store:") ? scope.slice(6) : undefined;

    const t0 = Date.now();
    const imageBuffer = await renderReportCard(registryId, storeId);
    renderMs = Date.now() - t0;

    // payload_hash covers the image AND the metric list so a registry config
    // edit always yields a new hash (cache-busting on config changes).
    const metricFingerprint = JSON.stringify(
      registryForReportType(reportType)?.metrics.map((m) => `${m.table}.${m.metricName}`) ?? [],
    );
    payloadHash = crypto
      .createHash("sha256")
      .update(imageBuffer)
      .update(metricFingerprint)
      .digest("hex")
      .slice(0, 16);

    const caption = await buildCaption(registryId, storeId);
    const captionWithNote = `Here's what this will look like every morning ↑\n\n${caption}`;

    messageId = await whatsapp.sendImage(senderUserId, targetJid, imageBuffer, captionWithNote);
    status = "sent";
    logger.info({ subscriptionId, messageId }, "Sample report sent for new subscription");
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
    logger.error({ subscriptionId, err }, "Failed to send sample report");
  }

  // Log the attempt
  await db.insert(pulseDeliveryLog).values({
    subscriptionId,
    scheduledFor: now,
    sentAt: status === "sent" ? now : undefined,
    status,
    reason,
    messageId,
    renderMs,
    payloadHash,
  });
}

// ── GET /api/whatsapp/subscriptions ──────────────────────────────────────────
router.get("/", async (req, res) => {
  const userId = req.session.userId!;
  try {
    const rows = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.clientId, brandClientId()))
      .orderBy(desc(pulseSubscription.createdAt));

    // Annotate with group name from the VIEWING user's own group cache
    // (best-effort — the channel-display-name fallback below covers rows
    // belonging to a different user's connection).
    let groups: whatsapp.GroupInfo[] = [];
    try {
      if ((await whatsapp.getStatus(userId)).status === "connected") {
        groups = await whatsapp.getGroups(userId);
      }
    } catch {
      // Non-fatal — proceed without group name annotation
    }
    const groupMap = new Map(groups.map((g) => [g.jid, g.name]));

    // Annotate with channel display name (best-effort)
    let channels: Channel[] = [];
    try {
      channels = await db.select().from(channel).where(eq(channel.clientId, brandClientId()));
    } catch {
      // Non-fatal
    }
    const channelMap = new Map(channels.map((c) => [c.id, c]));

    const annotated = rows.map((row) => {
      const ch = row.channelId ? channelMap.get(row.channelId) : undefined;
      return {
        ...row,
        groupName: ch?.displayName ?? groupMap.get(row.targetJid) ?? row.targetJid,
        channelName: ch?.displayName ?? null,
        functionTag: ch?.functionTag ?? null,
        scheduleHuman: cronToHuman(row.scheduleCron, row.timezone),
      };
    });

    res.json(annotated);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to fetch subscriptions");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/subscriptions/matrix ────────────────────────────────────
// The pulse × channel matrix. Registered before /:id/* dynamic routes.
router.get("/matrix", async (_req, res) => {
  try {
    const [subs, channels] = await Promise.all([
      db.select().from(pulseSubscription).where(and(eq(pulseSubscription.enabled, true), eq(pulseSubscription.clientId, brandClientId()))),
      db.select().from(channel).where(eq(channel.clientId, brandClientId())),
    ]);
    const channelMap = new Map(channels.map((c) => [c.id, c]));

    const linked = subs
      .filter((s) => s.channelId && channelMap.has(s.channelId))
      .map((s) => {
        const ch = channelMap.get(s.channelId!)!;
        return {
          subscriptionId: s.id,
          reportType: s.reportType,
          channelId: ch.id,
          channelName: ch.displayName,
          functionTag: ch.functionTag,
          owner: ch.owner,
          scope: s.scope,
          scheduleHuman: cronToHuman(s.scheduleCron, s.timezone),
          sendTime: s.sendTime,
          days: s.days,
          paused: !!(s.pausedUntil && new Date(s.pausedUntil) > new Date()),
        };
      });

    res.json({ cells: linked, channels });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to build subscription matrix");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/subscriptions/suggestions ───────────────────────────────
// Deterministic channel + time suggestions for a pulse.
// Query: ?reportType=R1_MORNING
router.get("/suggestions", async (req, res) => {
  const reportType = (req.query["reportType"] as string) ?? "";
  if (!reportType) {
    res.status(400).json({ error: "reportType query param is required" });
    return;
  }

  try {
    const [channels, subscriptions] = await Promise.all([
      db.select().from(channel).where(and(eq(channel.active, true), eq(channel.clientId, brandClientId()))),
      db.select().from(pulseSubscription).where(eq(pulseSubscription.clientId, brandClientId())),
    ]);

    const cadence = cadenceForReportType(reportType);
    const metricTables = metricTablesForReportType(reportType);

    const ranked = rankChannels({
      reportType,
      cadence,
      metricTables,
      channels,
      subscriptions,
    });

    const channelMap = new Map(channels.map((c) => [c.id, c]));
    const channelSuggestions = ranked.map((r) => {
      const ch = channelMap.get(r.channelId)!;
      return {
        channelId: r.channelId,
        displayName: ch.displayName,
        functionTag: ch.functionTag,
        waJid: ch.waJid,
        memberCount: ch.memberCount,
        suggested: r.suggested,
        reason: r.reason,
      };
    });

    const time = suggestTimes({ cadence, subscriptions });

    res.json({
      reportType,
      cadence,
      channels: channelSuggestions,
      time: {
        primary: time.primary,
        alternates: time.alternates,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to compute suggestions");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/subscriptions/activate ─────────────────────────────────
// Create or reactivate subscriptions for a pulse across the given channels, and
// fire a sample send into each. Body:
//   { reportType, channelIds: string[], time: "HH:MM", days: "*"|"1,5",
//     scope?, timezone? }
router.post("/activate", async (req, res) => {
  const {
    reportType,
    channelIds,
    time,
    days = "*",
    scope = "network",
    timezone = "Asia/Kolkata",
    createdBy = "admin",
  } = req.body as {
    reportType?: string;
    channelIds?: string[];
    time?: string;
    days?: string;
    scope?: string;
    timezone?: string;
    createdBy?: string;
  };

  if (!reportType) {
    res.status(400).json({ error: "reportType is required" });
    return;
  }
  if (!Array.isArray(channelIds) || channelIds.length === 0) {
    res.status(400).json({ error: "channelIds must be a non-empty array" });
    return;
  }
  if (!time || !/^\d{1,2}:\d{2}$/.test(time)) {
    res.status(400).json({ error: "time must be in HH:MM format" });
    return;
  }

  const scheduleCron = timeToCron(time, days);
  if (!isValidCron(scheduleCron)) {
    res.status(400).json({ error: `Computed cron "${scheduleCron}" is invalid` });
    return;
  }

  try {
    // Resolve the requested channels
    const channels = await db
      .select()
      .from(channel)
      // Brand isolation: another brand's channel is an unknown channel here.
      .where(and(inArray(channel.id, channelIds), eq(channel.clientId, brandClientId())));
    const channelMap = new Map(channels.map((c) => [c.id, c]));

    const missing = channelIds.filter((id) => !channelMap.has(id));
    if (missing.length > 0) {
      res.status(400).json({ error: `Unknown channel id(s): ${missing.join(", ")}` });
      return;
    }

    // Registered-active-channel invariant: a deactivated channel is not a
    // valid delivery target — activation must not resurrect it.
    const inactive = channels.filter((c) => !c.active);
    if (inactive.length > 0) {
      res.status(400).json({
        error: `Channel(s) deactivated: ${inactive.map((c) => c.displayName).join(", ")} — reactivate the channel before subscribing pulses to it`,
      });
      return;
    }

    const created: PulseSubscription[] = [];

    for (const channelId of channelIds) {
      const ch = channelMap.get(channelId)!;
      // Upsert on (reportType, channelId, scope)
      const [existing] = await db
        .select()
        .from(pulseSubscription)
        .where(
          and(
            eq(pulseSubscription.reportType, reportType),
            eq(pulseSubscription.channelId, channelId),
            eq(pulseSubscription.scope, scope),
            eq(pulseSubscription.clientId, brandClientId()),
          ),
        )
        .limit(1);

      let sub: PulseSubscription;
      if (existing) {
        // Reactivate + refresh schedule
        const [updated] = await db
          .update(pulseSubscription)
          .set({
            enabled: true,
            pausedUntil: null,
            scheduleCron,
            sendTime: time,
            days,
            timezone,
            targetJid: ch.waJid,
            updatedAt: new Date(),
          })
          .where(eq(pulseSubscription.id, existing.id))
          .returning();
        sub = updated!;
      } else {
        const [inserted] = await db
          .insert(pulseSubscription)
          .values({
            clientId: brandClientId(),
            reportType,
            channelId,
            targetJid: ch.waJid,
            scope,
            scheduleCron,
            sendTime: time,
            days,
            timezone,
            createdBy,
          })
          .returning();
        sub = inserted!;
      }

      created.push(sub);

      // Hot-reload the cron job
      reloadSubscription(sub.id).catch((err) => {
        logger.error({ err, subscriptionId: sub.id }, "Scheduler reload failed after activate");
      });

      // Fire a sample send (non-blocking) — over the channel OWNER's own
      // connection, since only their linked number is a member of this group.
      if (ch.ownerUserId && (await whatsapp.getStatus(ch.ownerUserId)).status === "connected") {
        sendSubscriptionReport(sub.id, reportType, scope, ch.waJid, ch.ownerUserId).catch((err) => {
          logger.error({ err, subscriptionId: sub.id }, "Background sample send failed");
        });
      }
    }

    logger.info({ reportType, count: created.length }, "Pulse activated to channels");
    res.status(201).json({
      ok: true,
      subscriptions: created.map((s) => ({
        ...s,
        scheduleHuman: cronToHuman(s.scheduleCron, s.timezone),
      })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to activate pulse");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/subscriptions/deactivate ───────────────────────────────
// Mark all of a pulse's subscriptions inactive without deleting them.
// Body: { reportType }
router.post("/deactivate", async (req, res) => {
  const { reportType } = req.body as { reportType?: string };
  if (!reportType) {
    res.status(400).json({ error: "reportType is required" });
    return;
  }

  try {
    const rows = await db
      .update(pulseSubscription)
      .set({ enabled: false, updatedAt: new Date() })
      .where(and(eq(pulseSubscription.reportType, reportType), eq(pulseSubscription.clientId, brandClientId())))
      .returning({ id: pulseSubscription.id });

    // Cancel each cron job
    for (const r of rows) {
      reloadSubscription(r.id).catch((err) => {
        logger.error({ err, id: r.id }, "Scheduler reload failed after deactivate");
      });
    }

    logger.info({ reportType, count: rows.length }, "Pulse deactivated (subscriptions preserved)");
    res.json({ ok: true, deactivated: rows.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to deactivate pulse");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/subscriptions/for-pulse ─────────────────────────────────
// Active channel-linked subscriptions for a single pulse (delivery status).
// Query: ?reportType=R1_MORNING
router.get("/for-pulse", async (req, res) => {
  const reportType = (req.query["reportType"] as string) ?? "";
  if (!reportType) {
    res.status(400).json({ error: "reportType query param is required" });
    return;
  }
  try {
    const rows = await db
      .select()
      .from(pulseSubscription)
      .where(
        and(
          eq(pulseSubscription.reportType, reportType),
          eq(pulseSubscription.enabled, true),
          eq(pulseSubscription.clientId, brandClientId()),
        ),
      );
    const channelLinked = rows.filter((r) => r.channelId);
    res.json(
      channelLinked.map((r) => ({
        id: r.id,
        channelId: r.channelId,
        scope: r.scope,
        sendTime: r.sendTime ?? cronToTime(r.scheduleCron).time,
        days: r.days ?? cronToTime(r.scheduleCron).days,
        scheduleHuman: cronToHuman(r.scheduleCron, r.timezone),
      })),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to fetch pulse subscriptions");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/subscriptions/delivery-log ──────────────────────────────
// Global delivery log — last N entries across all subscriptions.
// Must be registered before /:id/delivery-log to avoid "delivery-log" being
// matched as the :id param.
router.get("/delivery-log", async (req, res) => {
  const limit = Math.min(parseInt((req.query["limit"] as string) ?? "50"), 100);

  try {
    // Joined rather than returning bare log rows: the Delivery Log screen shows
    // Pulse / Channel / Sender per dispatch, and resolving those client-side
    // would be N+1 fetches. Left joins so a dispatch whose subscription or
    // channel was later deleted still appears — losing audit rows would be
    // worse than showing an unnamed one.
    const rows = await db
      .select({
        id: pulseDeliveryLog.id,
        subscriptionId: pulseDeliveryLog.subscriptionId,
        scheduledFor: pulseDeliveryLog.scheduledFor,
        sentAt: pulseDeliveryLog.sentAt,
        status: pulseDeliveryLog.status,
        reason: pulseDeliveryLog.reason,
        renderMs: pulseDeliveryLog.renderMs,
        reportType: pulseSubscription.reportType,
        scope: pulseSubscription.scope,
        channelName: channel.displayName,
        channelJid: channel.waJid,
      })
      .from(pulseDeliveryLog)
      .leftJoin(pulseSubscription, eq(pulseDeliveryLog.subscriptionId, pulseSubscription.id))
      .leftJoin(channel, eq(pulseSubscription.channelId, channel.id))
      .leftJoin(pulse, eq(pulseDeliveryLog.pulseId, pulse.id))
      // Brand isolation: this brand's dispatches only (by subscription or pulse).
      .where(or(eq(pulseSubscription.clientId, brandClientId()), eq(pulse.clientId, brandClientId())))
      .orderBy(desc(pulseDeliveryLog.scheduledFor))
      .limit(limit);

    res.json(rows);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to fetch global delivery log");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/subscriptions ─────────────────────────────────────────
// Registered channels are the only valid delivery targets: a subscription can
// only be created against an active channel, and the target JID is resolved
// server-side from that channel. Client-supplied targetJid is rejected unless
// it exactly matches the channel's JID (backwards-compatible no-op).
router.post("/", async (req, res) => {
  const {
    reportType,
    targetJid,
    channelId,
    scope,
    scheduleCron,
    timezone = "Asia/Kolkata",
    createdBy = "admin",
  } = req.body as {
    reportType?: string;
    targetJid?: string;
    channelId?: string;
    scope?: string;
    scheduleCron?: string;
    timezone?: string;
    createdBy?: string;
  };

  if (!reportType) {
    res.status(400).json({ error: "reportType is required" });
    return;
  }
  if (!channelId) {
    res.status(400).json({
      error: "channelId is required — register the group as a channel first (POST /api/channels)",
    });
    return;
  }
  if (!scope) {
    res.status(400).json({ error: "scope is required" });
    return;
  }
  if (!scheduleCron) {
    res.status(400).json({ error: "scheduleCron is required" });
    return;
  }

  if (!isValidCron(scheduleCron)) {
    res.status(400).json({
      error: `Invalid cron expression: "${scheduleCron}". Expected 5 space-separated fields (min hour dom mon dow).`,
    });
    return;
  }

  try {
    // Resolve the channel — the single source of truth for the target JID.
    const [ch] = await db.select().from(channel).where(and(eq(channel.id, channelId), eq(channel.clientId, brandClientId()))).limit(1);
    if (!ch) {
      res.status(400).json({ error: `Unknown channel id: ${channelId}` });
      return;
    }
    if (!ch.active) {
      res.status(400).json({ error: `Channel "${ch.displayName}" is deactivated` });
      return;
    }
    if (targetJid !== undefined && targetJid !== ch.waJid) {
      res.status(400).json({
        error: "targetJid does not match the channel's registered JID — omit it; the channel determines the delivery target",
      });
      return;
    }
    const resolvedJid = ch.waJid;

    const { time, days } = cronToTime(scheduleCron);
    const [created] = await db
      .insert(pulseSubscription)
      .values({
        clientId: brandClientId(),
        reportType,
        targetJid: resolvedJid,
        channelId: ch.id,
        scope,
        scheduleCron,
        sendTime: time,
        days,
        timezone,
        createdBy,
      })
      .returning();

    logger.info({ id: created.id, targetJid: resolvedJid, reportType }, "Subscription created");

    // Hot-reload: register the cron job for the new subscription (non-blocking)
    reloadSubscription(created.id).catch((err) => {
      logger.error({ err, subscriptionId: created.id }, "Scheduler reload failed after create");
    });

    // Enqueue sample send (non-blocking — don't fail the response if this fails)
    if (ch.ownerUserId && (await whatsapp.getStatus(ch.ownerUserId)).status === "connected") {
      sendSubscriptionReport(created.id, reportType, scope, resolvedJid, ch.ownerUserId).catch((err) => {
        logger.error({ err, subscriptionId: created.id }, "Background sample send failed");
      });
    }

    res.status(201).json({
      ...created,
      scheduleHuman: cronToHuman(created.scheduleCron, created.timezone),
    });
  } catch (err) {
    if ((err as { code?: string; cause?: { code?: string } })?.code === "23505"
      || (err as { cause?: { code?: string } })?.cause?.code === "23505") {
      res.status(409).json({ error: "A subscription for this pulse × channel × scope already exists" });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to create subscription");
    res.status(500).json({ error: message });
  }
});

// ── PATCH /api/whatsapp/subscriptions/:id ────────────────────────────────────
router.patch("/:id", async (req, res) => {
  const { id } = req.params as { id: string };
  const {
    enabled,
    pausedUntil,
    scheduleCron,
    scope,
  } = req.body as {
    enabled?: boolean;
    pausedUntil?: string | null;
    scheduleCron?: string;
    scope?: string;
  };

  if (scheduleCron !== undefined && !isValidCron(scheduleCron)) {
    res.status(400).json({
      error: `Invalid cron expression: "${scheduleCron}".`,
    });
    return;
  }

  // Build update payload — only include fields that were explicitly provided.
  // For pausedUntil, null must persist as SQL NULL (not be omitted), so we
  // build a record<string, unknown> and apply it directly.
  type UpdatePayload = {
    updatedAt: Date;
    enabled?: boolean;
    pausedUntil?: Date | null;
    scheduleCron?: string;
    sendTime?: string;
    days?: string;
    scope?: string;
    reportType?: string;
  };
  const updates: UpdatePayload = { updatedAt: new Date() };
  if (enabled !== undefined) updates.enabled = enabled;
  if ("pausedUntil" in req.body) {
    // Explicitly included in body — persist null as SQL NULL
    updates.pausedUntil = pausedUntil ? new Date(pausedUntil) : null;
  }
  if (scheduleCron !== undefined) {
    updates.scheduleCron = scheduleCron;
    const { time, days } = cronToTime(scheduleCron);
    updates.sendTime = time;
    updates.days = days;
  }
  if (scope !== undefined) updates.scope = scope;

  const { reportType } = req.body as { reportType?: string };
  if (reportType !== undefined) updates.reportType = reportType;

  try {
    const [updated] = await db
      .update(pulseSubscription)
      .set(updates)
      .where(and(eq(pulseSubscription.id, id), eq(pulseSubscription.clientId, brandClientId())))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "Subscription not found" });
      return;
    }

    // Hot-reload: update cron job to reflect new schedule/enabled state
    reloadSubscription(id).catch((err) => {
      logger.error({ err, id }, "Scheduler reload failed after patch");
    });

    res.json({
      ...updated,
      scheduleHuman: cronToHuman(updated.scheduleCron, updated.timezone),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to update subscription");
    res.status(500).json({ error: message });
  }
});

// ── DELETE /api/whatsapp/subscriptions/:id ───────────────────────────────────
// Soft-delete: sets enabled = false
router.delete("/:id", async (req, res) => {
  const { id } = req.params as { id: string };

  try {
    const [updated] = await db
      .update(pulseSubscription)
      .set({ enabled: false, updatedAt: new Date() })
      .where(and(eq(pulseSubscription.id, id), eq(pulseSubscription.clientId, brandClientId())))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "Subscription not found" });
      return;
    }

    // Hot-reload: cancel the cron job for the deleted subscription
    reloadSubscription(id).catch((err) => {
      logger.error({ err, id }, "Scheduler reload failed after delete");
    });

    res.json({ ok: true, id });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to disable subscription");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/subscriptions/:id/delivery-log ─────────────────────────
router.get("/:id/delivery-log", async (req, res) => {
  const { id } = req.params as { id: string };
  const limit = Math.min(parseInt((req.query["limit"] as string) ?? "5"), 50);

  try {
    const rows = await db
      .select(getTableColumns(pulseDeliveryLog))
      .from(pulseDeliveryLog)
      .innerJoin(pulseSubscription, eq(pulseDeliveryLog.subscriptionId, pulseSubscription.id))
      .where(and(eq(pulseDeliveryLog.subscriptionId, id), eq(pulseSubscription.clientId, brandClientId())))
      .orderBy(desc(pulseDeliveryLog.scheduledFor))
      .limit(limit);

    res.json(rows);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to fetch delivery log");
    res.status(500).json({ error: message });
  }
});

export default router;
