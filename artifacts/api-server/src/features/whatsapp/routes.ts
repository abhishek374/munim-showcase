import { Router, type Request, type Response } from "express";
import { brandClientId } from "../../lib/brand-context.js";
import { eq, and } from "drizzle-orm";
import { db, pulseSubscription, channel } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import * as whatsapp from "./index.js";
import { getStorePulseData } from "../pulse/report-builder.js";
import { renderReportCard, buildCaption } from "../pulse/report-renderer.js";
import { METRICS_REGISTRY } from "../ask/semantic-layer/metrics-registry.js";
import { registryIdForReportType } from "../pulse/report-meta.js";
import { pulseSenderName } from "../pulse/brand.js";

const router = Router();

// All routes in this file are already protected by requireAuth in
// routes/index.ts, so req.session.userId is always set here. Every WhatsApp
// operation below acts on THAT user's own connection — status, QR/pairing,
// their own groups — never a shared/global one. Sending a report to a
// registered channel is the one exception that intentionally crosses users:
// the send always goes out over the CHANNEL's owner's connection (see
// send-report below), because only that person's linked number is actually a
// member of the destination group/chat.

// ── GET /api/whatsapp/status ──────────────────────────────────────────────────
router.get("/status", async (req, res) => {
  const userId = req.session.userId!;
  const s = await whatsapp.getStatus(userId);
  const hasCredentials = await whatsapp.hasStoredCredentials(userId);
  res.json({
    status: s.status,
    ...(s.qr ? { qr: s.qr } : {}),
    ...(s.qrReceivedAt ? { qrReceivedAt: s.qrReceivedAt } : {}),
    ...(s.connectedNumber ? { connectedNumber: s.connectedNumber } : {}),
    ...(s.pairingCode ? { pairingCode: s.pairingCode } : {}),
    ...(s.pairingCodeExpiresAt ? { pairingCodeExpiresAt: s.pairingCodeExpiresAt } : {}),
    reconnectAttempts: s.reconnectAttempts,
    ...(s.lastDisconnectReason ? { lastDisconnectReason: s.lastDisconnectReason } : {}),
    hasStoredCredentials: hasCredentials,
    qrExpired: s.qrExpired,
  });
});

// ── POST /api/whatsapp/reset-pairing ─────────────────────────────────────────
// Clears stored auth credentials and forces a fresh QR / pairing flow — for
// the CALLING user's own connection only.
router.post("/reset-pairing", async (req, res) => {
  const userId = req.session.userId!;
  try {
    await whatsapp.resetPairing(userId);
    logger.info({ userId }, "WhatsApp pairing reset by user");
    res.json({ ok: true, message: "Auth cleared — a new QR will appear shortly" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, userId }, "Failed to reset WhatsApp pairing");
    res.status(500).json({ error: message });
  }
});

// ── Cron → human helper (shared with subscriptions route) ────────────────────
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

// ── GET /api/whatsapp/groups ──────────────────────────────────────────────────
// Returns all groups the CALLER's own sender number currently participates
// in, annotated with their current subscription if any.
// Response: [{ jid, name, participantCount, subscriptionId?, reportType?, scheduleHuman?, enabled? }]
router.get("/groups", async (req, res) => {
  const userId = req.session.userId!;
  const { status } = await whatsapp.getStatus(userId);
  if (status !== "connected") {
    res.status(503).json({
      error: `WhatsApp is not connected (current status: ${status})`,
    });
    return;
  }

  try {
    const groups = await whatsapp.getGroups(userId);
    logger.info({ userId, count: groups.length }, "Fetched WhatsApp groups");

    // Join with subscriptions (best-effort — don't fail if DB is unavailable)
    let subs: Array<{ id: string; targetJid: string; reportType: string; scheduleCron: string; timezone: string; enabled: boolean }> = [];
    try {
      subs = await db
        .select({
          id: pulseSubscription.id,
          targetJid: pulseSubscription.targetJid,
          reportType: pulseSubscription.reportType,
          scheduleCron: pulseSubscription.scheduleCron,
          timezone: pulseSubscription.timezone,
          enabled: pulseSubscription.enabled,
        })
        .from(pulseSubscription)
        .where(eq(pulseSubscription.clientId, brandClientId()));
    } catch (dbErr) {
      logger.warn({ dbErr }, "Could not fetch subscriptions for group annotation");
    }

    const subMap = new Map(subs.map((s) => [s.targetJid, s]));

    const annotated = groups.map((g) => {
      const sub = subMap.get(g.jid);
      return {
        ...g,
        ...(sub
          ? {
              subscriptionId: sub.id,
              reportType: sub.reportType,
              scheduleHuman: cronToHuman(sub.scheduleCron, sub.timezone),
              enabled: sub.enabled,
            }
          : {}),
      };
    });

    res.json(annotated);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, userId }, "Failed to fetch WhatsApp groups");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/render-report ──────────────────────────────────────────
// Returns a PNG image of the report card — useful for browser preview.
// Query params: ?type=<registryId | reportType code>  (e.g. R1, R5, or
// R1_MORNING, R6_DROP_PERFORMANCE) with optional &storeId=s1. Legacy aliases
// 'founder' and 'manager' are still accepted (map to R1). Pulse cards store
// the reportType code, not the bare registry id, so this accepts either —
// same registryIdForReportType(type) ?? type fallback subscriptions.ts uses.
// No WhatsApp connection required; uses the same render cache as send-report.
router.get("/render-report", async (req, res) => {
  const { type, storeId } = req.query as { type?: string; storeId?: string };

  if (!type) {
    res.status(400).json({ error: "type is required (a registry id like R1, a reportType code like R1_MORNING, or legacy founder/manager)" });
    return;
  }

  if (type === "manager" && !storeId) {
    res.status(400).json({ error: "storeId is required for manager reports" });
    return;
  }

  const registryId = registryIdForReportType(type) ?? type;

  try {
    const buf = await renderReportCard(registryId, storeId);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, type, storeId }, "Failed to render report card");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/send-report ────────────────────────────────────────────
// Registered channels are the only delivery targets. The recipient is either
// `channelId` (preferred) or `to` (JID / phone number) — but `to` must resolve
// to a registered, active channel's JID; arbitrary raw targets are rejected.
// If both are omitted, falls back to WHATSAPP_SENDER_ID, which must itself be
// registered as an active channel (the founder test channel covers this).
// Sends as an image message with a plain-text caption (≤ 1024 chars).
//
// The send always goes out over the CHANNEL's OWNER's connection (channel.
// ownerUserId), not necessarily the calling user's — only the owner's linked
// number is actually a member of that group/chat. A channel with no owner
// (should not happen after the per-user migration backfill) cannot send.
//
// `reportType` is a registry id (R1…R7) — the renderer composes the card from
// that entry's metric list and vizType, so every registry pulse is sendable
// here with no route-level allowlist. Legacy aliases 'founder' and 'manager'
// remain accepted as compatibility shims (both map to R1; 'manager' requires
// a storeId, matching the old behavior).
router.post("/send-report", async (req, res) => {
  const { reportType, storeId, to, channelId } = req.body as {
    reportType?: string;
    storeId?: string;
    to?: string;
    channelId?: string;
  };

  const isLegacyAlias = reportType === "founder" || reportType === "manager";
  if (!reportType || (!isLegacyAlias && !METRICS_REGISTRY[reportType])) {
    res.status(400).json({
      success: false,
      error: `reportType must be a registry pulse id (${Object.keys(METRICS_REGISTRY).join(", ")}) or legacy 'founder'/'manager'`,
    });
    return;
  }

  if (reportType === "manager" && !storeId) {
    res.status(400).json({ success: false, error: "storeId required for manager report" });
    return;
  }

  // Validate storeId early (catch unknown IDs before render) — applies to the
  // legacy manager alias and any registry pulse sent with store scope.
  if (storeId) {
    const store = await getStorePulseData(storeId);
    if (!store) {
      res.status(400).json({ success: false, error: `Unknown storeId or data unavailable: ${storeId}` });
      return;
    }
  }

  // Resolve the recipient to a registered, active channel — the only valid
  // delivery targets anywhere in the product — and the user whose connection
  // it sends through.
  let jid: string;
  let senderUserId: string;
  try {
    if (channelId) {
      // Brand isolation: only this brand's channels are delivery targets here.
      const [ch] = await db.select().from(channel).where(and(eq(channel.id, channelId), eq(channel.clientId, brandClientId()))).limit(1);
      if (!ch) {
        res.status(400).json({ success: false, error: `Unknown channel id: ${channelId}` });
        return;
      }
      if (!ch.active) {
        res.status(400).json({ success: false, error: `Channel "${ch.displayName}" is deactivated` });
        return;
      }
      if (!ch.ownerUserId) {
        res.status(409).json({ success: false, error: `Channel "${ch.displayName}" has no owning user — cannot send` });
        return;
      }
      jid = ch.waJid;
      senderUserId = ch.ownerUserId;
    } else {
      // Legacy `to` / env-fallback path: normalise to a JID, then require a
      // registered active channel with exactly that JID.
      let requestedJid: string;
      if (to) {
        requestedJid =
          to.endsWith("@g.us") || to.endsWith("@s.whatsapp.net") ? to : whatsapp.toJid(to);
      } else {
        const fallbackNumber =
          process.env["WHATSAPP_SENDER_ID"] ?? process.env["WHATSAPP_FOUNDER_NUMBER"];
        if (!fallbackNumber) {
          res.status(503).json({
            success: false,
            error: "No recipient specified and WHATSAPP_SENDER_ID is not configured on the server",
          });
          return;
        }
        requestedJid = whatsapp.toJid(fallbackNumber);
      }

      const [ch] = await db
        .select()
        .from(channel)
        .where(and(eq(channel.waJid, requestedJid), eq(channel.clientId, brandClientId())))
        .limit(1);
      if (!ch || !ch.active) {
        res.status(400).json({
          success: false,
          error:
            "Recipient is not a registered active channel — register it on the Channels page first",
        });
        return;
      }
      if (!ch.ownerUserId) {
        res.status(409).json({ success: false, error: `Channel "${ch.displayName}" has no owning user — cannot send` });
        return;
      }
      jid = ch.waJid;
      senderUserId = ch.ownerUserId;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Failed to resolve send-report recipient channel");
    res.status(500).json({ success: false, error: message });
    return;
  }

  const { status } = await whatsapp.getStatus(senderUserId);
  if (status !== "connected") {
    res.status(503).json({
      success: false,
      error: `WhatsApp is not connected for this channel's owner (current status: ${status})`,
    });
    return;
  }

  const isGroup = whatsapp.isGroupJid(jid);
  logger.info({ to: jid, senderUserId, reportType, storeId, isGroup }, "Sending WhatsApp image report");

  try {
    // Render card (cached) and build caption
    const imageBuffer = await renderReportCard(reportType, storeId);
    const caption = await buildCaption(reportType, storeId);

    const messageId = await whatsapp.sendImage(senderUserId, jid, imageBuffer, caption);
    logger.info({ to: jid, senderUserId, reportType, storeId, isGroup, messageId }, "WhatsApp image report sent");
    res.json({ success: true, messageId, to: jid });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ to: jid, senderUserId, reportType, err }, "Failed to send WhatsApp image report");
    res.status(500).json({ success: false, error: message });
  }
});

// ── POST /api/whatsapp/request-pairing-code ───────────────────────────────────
// Body: { phone: "910000000001" }  (digits only, with country code)
// Returns: { code: "ABCD-1234", expiresAt: "<ISO>" }
// Links the CALLING user's own connection to this phone number.
//
// This triggers the correct Baileys v7 pairing-code flow:
//   1. Stores the phone number so connect() can pick it up.
//   2. Ensures a fresh WhatsApp connection is running.
//   3. Inside connect(), requestPairingCode() is called AFTER waitForSocketOpen()
//      (the only safe point — 'connecting' fires before the handshake completes).
//   4. After the code is issued WhatsApp closes the WS — the server reconnects
//      automatically and keeps retrying until the phone confirms (up to 90 s).
//   5. Returns the code to the caller as soon as it is available (polls up to 20 s).
router.post("/request-pairing-code", async (req, res) => {
  const userId = req.session.userId!;
  const { phone } = req.body as { phone?: string };
  if (!phone) {
    res.status(400).json({ error: "phone is required" });
    return;
  }

  try {
    const code = await whatsapp.startPairingFlow(userId, phone);
    const statusNow = await whatsapp.getStatus(userId);
    res.json({ code, expiresAt: statusNow.pairingCodeExpiresAt });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, userId }, "Failed to start pairing flow");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/start-qr ───────────────────────────────────────────────
// Switches the CALLING user's own connection to QR mode: abandons any
// in-flight pairing-code attempt (the two modes never run simultaneously) and
// restarts the connection so Baileys emits QR refs. Poll GET /qr or GET
// /status for the QR image.
router.post("/start-qr", async (req, res) => {
  const userId = req.session.userId!;
  try {
    await whatsapp.startQrFlow(userId);
    logger.info({ userId }, "QR linking flow started by user");
    res.json({ ok: true, message: "QR flow started — the QR code will appear shortly" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, userId }, "Failed to start QR flow");
    res.status(500).json({ error: message });
  }
});

// ── GET /api/whatsapp/qr ──────────────────────────────────────────────────────
// Returns the CALLING user's current QR as a data URL (rotates as Baileys
// refreshes refs, ~every 20 s). 404 while no QR is available (connected,
// pairing mode, or still connecting).
router.get("/qr", async (req, res) => {
  const userId = req.session.userId!;
  const s = await whatsapp.getStatus(userId);
  if (!s.qr) {
    res.status(404).json({ error: `No QR available (current status: ${s.status})` });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ qr: s.qr, qrReceivedAt: s.qrReceivedAt });
});

// ── POST /api/whatsapp/send-test-message ─────────────────────────────────────
// Sends a short test text from the CALLING user's own connection to
// WHATSAPP_TEST_RECIPIENT to confirm the link works end-to-end after a
// successful scan.
router.post("/send-test-message", async (req, res) => {
  const userId = req.session.userId!;
  // Optional overrides for manual one-off tests (e.g. proving an
  // actions-across-boards alert reads well as plain WhatsApp text before any
  // real send pipeline exists for it — see
  // .agents/specs/actions-whatsapp-alerts-plan-2026-09-05.md §3.2). Absent
  // either, this is byte-identical to the original device-link smoke test.
  const { to: toOverride, text: textOverride } = req.body as { to?: string; text?: string };
  const recipient = toOverride ?? process.env["WHATSAPP_TEST_RECIPIENT"];
  if (!recipient) {
    res.status(503).json({ error: "WHATSAPP_TEST_RECIPIENT is not configured on the server" });
    return;
  }
  const { status } = await whatsapp.getStatus(userId);
  if (status !== "connected") {
    res.status(503).json({ error: `WhatsApp is not connected (current status: ${status})` });
    return;
  }
  try {
    const jid = recipient.includes("@") ? recipient : whatsapp.toJid(recipient);
    const messageId = await whatsapp.sendText(
      userId,
      jid,
      textOverride ??
        `✅ ${pulseSenderName()} Pulse test message — device linked successfully (${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST).`,
    );
    logger.info({ userId, messageId }, "Test message sent to WHATSAPP_TEST_RECIPIENT");
    res.json({ ok: true, messageId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, userId }, "Failed to send test message");
    res.status(500).json({ error: message });
  }
});

// ── POST /api/whatsapp/test-alert ─────────────────────────────────────────────
// Fires a clearly-labelled TEST alert through both the email and webhook
// channels so admins can verify the pipeline is wired up before a real outage.
// Not user-scoped — this tests the shared ops alerting pipeline, not any one
// user's connection.
router.post("/test-alert", async (_req, res) => {
  try {
    const result = await whatsapp.fireTestAlert();
    const anyConfigured = result.email.configured || result.webhook.configured;
    const anyOk = result.email.ok || result.webhook.ok;
    const status = !anyConfigured ? 207 : anyOk ? 200 : 502;
    res.status(status).json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "Unexpected error in test-alert handler");
    res.status(500).json({ error: message });
  }
});

export default router;
