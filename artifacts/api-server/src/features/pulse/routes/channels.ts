/**
 * Channel API — CRUD for admin-registered delivery targets.
 *
 * Registered channels are the ONLY delivery targets anywhere in the product.
 * The one place raw WhatsApp groups are exposed is GET /available-groups,
 * a search-first endpoint used by the register-a-channel picker.
 *
 * Registered behind requireAuth in routes/index.ts.
 */
import { brandClientId } from "../../../lib/brand-context.js";
import { Router } from "express";
import { eq, desc, sql, and, or, isNotNull, inArray } from "drizzle-orm";
import {
  db,
  channel,
  pulseSubscription,
  pulseDeliveryLog,
} from "@workspace/db";
import { logger } from "../../../lib/logger.js";
import * as whatsapp from "../../whatsapp/index.js";
import { FUNCTION_TAGS, isFunctionTag, refreshMemberCount } from "../channels.js";

const router = Router();

// ── GET /api/channels — registered channels with subscription counts + last delivered ──
// Visibility: a channel is listed for a user when they own it OR it has been
// marked 'team' (shared). This is the per-user WhatsApp product default
// stated in the design write-up — new channels are private-by-default.
router.get("/", async (req, res) => {
  const userId = req.session.userId!;
  try {
    const channels = await db
      .select()
      .from(channel)
      // Brand isolation: this brand's channels only.
      .where(and(eq(channel.clientId, brandClientId()), or(eq(channel.ownerUserId, userId), eq(channel.visibility, "team"))))
      .orderBy(desc(channel.registeredAt));

    if (channels.length === 0) {
      res.json([]);
      return;
    }

    const channelIds = channels.map((c) => c.id);

    // Active subscription count per channel
    const subCounts = await db
      .select({
        channelId: pulseSubscription.channelId,
        active: sql<number>`count(*) filter (where ${pulseSubscription.enabled} = true)`,
        total: sql<number>`count(*)`,
      })
      .from(pulseSubscription)
      .where(inArray(pulseSubscription.channelId, channelIds))
      .groupBy(pulseSubscription.channelId);

    const activeCountMap = new Map(subCounts.map((r) => [r.channelId, Number(r.active)]));
    const totalCountMap = new Map(subCounts.map((r) => [r.channelId, Number(r.total)]));

    // Last delivered timestamp per channel (via subscription join)
    const lastDelivered = await db
      .select({
        channelId: pulseSubscription.channelId,
        lastSent: sql<string | null>`max(${pulseDeliveryLog.sentAt})`,
      })
      .from(pulseDeliveryLog)
      .innerJoin(
        pulseSubscription,
        eq(pulseDeliveryLog.subscriptionId, pulseSubscription.id),
      )
      .where(
        and(
          isNotNull(pulseSubscription.channelId),
          eq(pulseDeliveryLog.status, "sent"),
        ),
      )
      .groupBy(pulseSubscription.channelId);

    const lastDeliveredMap = new Map(
      lastDelivered.map((r) => [r.channelId, r.lastSent]),
    );

    const annotated = channels.map((c) => ({
      ...c,
      activeSubscriptions: activeCountMap.get(c.id) ?? 0,
      totalSubscriptions: totalCountMap.get(c.id) ?? 0,
      lastDelivered: lastDeliveredMap.get(c.id) ?? null,
    }));

    res.json(annotated);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to list channels");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/channels/available-groups ────────────────────────────────────────
// The ONLY place raw WhatsApp groups are exposed — the CALLING user's own
// chat list (their own linked number), never anyone else's. Search-first:
// pass ?q=<term> to filter by name (case-insensitive). Already-registered
// groups are flagged.
router.get("/available-groups", async (req, res) => {
  const userId = req.session.userId!;
  const q = ((req.query["q"] as string) ?? "").trim().toLowerCase();

  if ((await whatsapp.getStatus(userId)).status !== "connected") {
    res.status(503).json({ error: "WhatsApp is not connected" });
    return;
  }

  try {
    const [groups, registered] = await Promise.all([
      whatsapp.getGroups(userId),
      db.select({ waJid: channel.waJid }).from(channel).where(eq(channel.clientId, brandClientId())),
    ]);
    const registeredJids = new Set(registered.map((r) => r.waJid));

    let filtered = groups;
    if (q) {
      filtered = groups.filter((g) => g.name.toLowerCase().includes(q));
    }

    const result = filtered
      .map((g) => ({
        jid: g.jid,
        name: g.name,
        participantCount: g.participantCount,
        registered: registeredJids.has(g.jid),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to list available groups");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/channels — register a new channel ───────────────────────────────
// Always owned by the CALLING user — a channel is registered from a specific
// person's own WhatsApp chat list (available-groups above), so it can only
// ever be delivered over THEIR connection. Private by default (see the
// visibility default rationale on the schema); pass visibility:"team" to
// share it with every teammate from the start.
router.post("/", async (req, res) => {
  const userId = req.session.userId!;
  const { waJid, displayName, functionTag, owner, visibility } = req.body as {
    waJid?: string;
    displayName?: string;
    functionTag?: string;
    owner?: string;
    visibility?: string;
  };

  if (!waJid || !displayName || !functionTag) {
    res.status(400).json({ error: "waJid, displayName, and functionTag are required" });
    return;
  }
  if (!isFunctionTag(functionTag)) {
    res.status(400).json({ error: `functionTag must be one of: ${FUNCTION_TAGS.join(", ")}` });
    return;
  }
  if (visibility !== undefined && visibility !== "private" && visibility !== "team") {
    res.status(400).json({ error: "visibility must be 'private' or 'team'" });
    return;
  }

  // Prevent duplicate registration of the same JID. Worded on the JID's own
  // shape, not the caller's intent — a phone number posted here (the "Add a
  // phone number" flow) is not a group, and telling someone their own number
  // is "already registered as a channel... this GROUP" reads as a bug report
  // about the wrong feature.
  const dupe = await db
    .select({ id: channel.id, clientId: channel.clientId })
    .from(channel)
    .where(eq(channel.waJid, waJid))
    .limit(1);
  if (dupe.length > 0) {
    const noun = waJid.endsWith("@g.us") ? "group" : "number";
    // A JID is one channel across the whole database; another brand's channel
    // is named by nothing here (no id, no brand).
    const ours = dupe[0]!.clientId === brandClientId();
    res.status(409).json({ error: `This ${noun} is already registered as a channel`, ...(ours ? { channelId: dupe[0]!.id } : {}) });
    return;
  }

  // Best-effort member count from live group metadata
  let memberCount: number | null = null;
  if (waJid.endsWith("@g.us") && (await whatsapp.getStatus(userId)).status === "connected") {
    try {
      const groups = await whatsapp.getGroups(userId);
      memberCount = groups.find((g) => g.jid === waJid)?.participantCount ?? null;
    } catch {
      // non-fatal
    }
  }

  try {
    const [created] = await db
      .insert(channel)
      .values({
        clientId: brandClientId(),
        waJid,
        displayName: displayName.trim(),
        functionTag,
        owner: owner?.trim() || "admin",
        ownerUserId: userId,
        visibility: visibility ?? "private",
        memberCount,
      })
      .returning();

    logger.info({ id: created.id, waJid, ownerUserId: userId }, "Channel registered");
    res.status(201).json(created);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to register channel");
    res.status(500).json({ error: message });
  }
});

// ── PATCH /api/channels/:id — edit name / tag / owner / active / visibility ───
// Only the owning user may edit their channel — a 'team'-visible channel is
// shared for VIEWING and SENDING pulses to, not for teammates to rename or
// deregister on the owner's behalf.
router.patch("/:id", async (req, res) => {
  const userId = req.session.userId!;
  const { id } = req.params as { id: string };
  const { displayName, functionTag, owner, active, isAdminNotificationChannel, visibility } = req.body as {
    displayName?: string;
    functionTag?: string;
    owner?: string;
    active?: boolean;
    isAdminNotificationChannel?: boolean;
    visibility?: string;
  };

  if (functionTag !== undefined && !isFunctionTag(functionTag)) {
    res.status(400).json({ error: `functionTag must be one of: ${FUNCTION_TAGS.join(", ")}` });
    return;
  }
  if (visibility !== undefined && visibility !== "private" && visibility !== "team") {
    res.status(400).json({ error: "visibility must be 'private' or 'team'" });
    return;
  }

  const [existing] = await db.select({ ownerUserId: channel.ownerUserId }).from(channel).where(and(eq(channel.id, id), eq(channel.clientId, brandClientId()))).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Channel not found" });
    return;
  }
  if (existing.ownerUserId !== userId) {
    res.status(403).json({ error: "Only this channel's owner can edit it" });
    return;
  }

  const updates: Partial<typeof channel.$inferInsert> = {};
  if (displayName !== undefined) updates.displayName = displayName.trim();
  if (functionTag !== undefined) updates.functionTag = functionTag;
  if (owner !== undefined) updates.owner = owner.trim();
  if (active !== undefined) updates.active = active;
  if (isAdminNotificationChannel !== undefined) updates.isAdminNotificationChannel = isAdminNotificationChannel;
  if (visibility !== undefined) updates.visibility = visibility;

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No editable fields provided" });
    return;
  }

  try {
    // Only one channel is ever the admin-notification target — clear every
    // other one first so this stays a single-select, not additive.
    if (isAdminNotificationChannel === true) {
      await db
        .update(channel)
        .set({ isAdminNotificationChannel: false })
        // One admin-notification channel PER BRAND.
        .where(and(eq(channel.isAdminNotificationChannel, true), eq(channel.clientId, brandClientId()), sql`${channel.id} != ${id}`));
    }

    const [updated] = await db
      .update(channel)
      .set(updates)
      .where(and(eq(channel.id, id), eq(channel.clientId, brandClientId())))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to update channel");
    res.status(500).json({ error: message });
  }
});

// ── DELETE /api/channels/:id — deregister ─────────────────────────────────────
// Only the owning user may deregister. Warns (409) when active subscriptions
// exist unless ?force=true is passed.
router.delete("/:id", async (req, res) => {
  const userId = req.session.userId!;
  const { id } = req.params as { id: string };
  const force = (req.query["force"] as string) === "true";

  try {
    const [existing] = await db.select({ ownerUserId: channel.ownerUserId }).from(channel).where(and(eq(channel.id, id), eq(channel.clientId, brandClientId()))).limit(1);
    if (!existing) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    if (existing.ownerUserId !== userId) {
      res.status(403).json({ error: "Only this channel's owner can remove it" });
      return;
    }

    const [subCount] = await db
      .select({ n: sql<number>`count(*)` })
      .from(pulseSubscription)
      .where(
        and(eq(pulseSubscription.channelId, id), eq(pulseSubscription.enabled, true)),
      );
    const activeSubs = Number(subCount?.n ?? 0);

    if (activeSubs > 0 && !force) {
      res.status(409).json({
        error: `This channel has ${activeSubs} active subscription${activeSubs !== 1 ? "s" : ""}. Deregistering will stop those deliveries. Pass force=true to confirm.`,
        activeSubscriptions: activeSubs,
      });
      return;
    }

    // Disable and unlink any subscriptions pointing at this channel, then
    // delete the channel. Rows are preserved (audit history) but become
    // legacy rows the scheduler never dispatches.
    await db
      .update(pulseSubscription)
      .set({ enabled: false, channelId: null, updatedAt: new Date() })
      .where(eq(pulseSubscription.channelId, id));

    const [deleted] = await db
      .delete(channel)
      .where(and(eq(channel.id, id), eq(channel.clientId, brandClientId())))
      .returning({ id: channel.id });

    if (!deleted) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }

    logger.info({ id, force, activeSubs }, "Channel deregistered");
    res.json({ ok: true, id, disabledSubscriptions: activeSubs });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to deregister channel");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/channels/:id/refresh-members — recache member count ─────────────
router.post("/:id/refresh-members", async (req, res) => {
  const { id } = req.params as { id: string };
  try {
    const [ch] = await db.select().from(channel).where(and(eq(channel.id, id), eq(channel.clientId, brandClientId()))).limit(1);
    if (!ch) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    const memberCount = await refreshMemberCount(ch);
    res.json({ id, memberCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id }, "Failed to refresh channel members");
    res.status(500).json({ error: message });
  }
});

export default router;
