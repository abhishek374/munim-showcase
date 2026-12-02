/**
 * WhatsApp feature — inbound group message handling.
 *
 * Routes group commands (PAUSE/RESUME/STOP/STATUS/SETUP/SEND NOW) and
 * BI questions (quoted replies or @-mentions of the bot) to the ask engine.
 */
import { runWithBrand } from "../../lib/brand-context.js";
import { brandForGroup, NOT_LINKED_REPLY, shouldSendNotLinked } from "./brand-routing.js";
import {
  areJidsSameUser,
  type WASocket,
  type GroupMetadata,
} from "@whiskeysockets/baileys";
import type NodeCache from "node-cache";
import { eq, desc } from "drizzle-orm";
import { db, pulseSubscription, pulseDeliveryLog } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { checkWhatsappRecipient } from "../../lib/delivery-gate.js";
import { dispatchSubscription, sendNow, reloadSubscription } from "../pulse/scheduler.js";
import { askQuestion } from "../ask/ask-service.js";
import { SETUP_LINK } from "./state.js";
import { pulseSenderName } from "../pulse/brand.js";

// Debounce tracker: prevent duplicate welcome messages per group jid
const welcomeSentJids = new Set<string>();

export async function sendWelcome(socket: WASocket, jid: string) {
  if (welcomeSentJids.has(jid)) return;
  if (!checkWhatsappRecipient(jid, "baileys:welcome")) return;
  welcomeSentJids.add(jid);
  const text =
    `${pulseSenderName()} Pulse connected. This group isn't receiving anything yet — an admin can set it up at ${SETUP_LINK}, or reply SETUP.`;
  try {
    await socket.sendMessage(jid, { text });
    logger.info({ jid }, "Welcome message sent to new group");
  } catch (err) {
    logger.error({ err, jid }, "Failed to send welcome message");
    welcomeSentJids.delete(jid); // allow retry
  }
}

/**
 * Check whether a group participant is an admin.
 */
function isGroupAdmin(groupMeta: GroupMetadata | undefined, participantJid: string): boolean {
  if (!groupMeta) return false;
  return groupMeta.participants.some(
    (p) =>
      areJidsSameUser(p.id, participantJid) &&
      (p.admin === "admin" || p.admin === "superadmin"),
  );
}

/**
 * Handle an incoming group message: route commands or BI questions.
 *
 * Multi-brand: the whole message — commands and questions — is handled as the
 * group's brand (brand-routing.ts: its registered channel's client_id, else the
 * brand of the user whose connection received it). A group this deployment
 * holds no brand for gets no data: one "not linked" reply a day, and only when
 * the bot is addressed.
 */
export async function handleInboundGroupMessage(
  socket: WASocket,
  msg: any, // WAMessage
  groupCache: NodeCache,
  connectionOwnerUserId?: string,
): Promise<void> {
  const jid = msg.key?.remoteJid as string;
  let brandId: string | null;
  try {
    brandId = await brandForGroup(jid, connectionOwnerUserId);
  } catch (err) {
    logger.error({ err, jid }, "Could not resolve the group's brand — message not handled");
    return;
  }
  if (!brandId) {
    const botJid = socket.user?.id ?? "";
    const mentioned: string[] = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
    if (mentioned.some((j) => areJidsSameUser(j, botJid)) && shouldSendNotLinked(`group:${jid}`)) {
      if (!checkWhatsappRecipient(jid, "baileys:reply")) return;
      await socket.sendMessage(jid, { text: NOT_LINKED_REPLY }).catch((err: unknown) => logger.error({ err, jid }, "Failed to send reply"));
    }
    logger.info({ jid }, "Group message from a group with no brand on this deployment — not answered");
    return;
  }
  return runWithBrand(brandId, () => handleInboundGroupMessageAsBrand(socket, msg, groupCache));
}

async function handleInboundGroupMessageAsBrand(
  socket: WASocket,
  msg: any, // WAMessage
  groupCache: NodeCache,
): Promise<void> {
  const jid = msg.key?.remoteJid as string;
  const fromJid = msg.key?.participant as string ?? msg.key?.remoteJid as string;
  const botJid = socket.user?.id ?? "";

  // Extract text
  const text =
    msg.message?.conversation ??
    msg.message?.extendedTextMessage?.text ??
    msg.message?.imageMessage?.caption ??
    "";

  if (!text) return;

  const trimmed = text.trim();
  const upper = trimmed.toUpperCase();

  // ── Admin check helper ──────────────────────────────────────────────────────
  const groupMeta = groupCache.get<GroupMetadata>(jid);
  const senderIsAdmin = isGroupAdmin(groupMeta, fromJid);

  // ── Helper to send a quoted reply ──────────────────────────────────────────
  async function reply(replyText: string, quotedMsg?: any) {
    if (!checkWhatsappRecipient(jid, "baileys:reply")) return;
    try {
      await socket.sendMessage(jid, {
        text: replyText,
        ...(quotedMsg ? { quoted: quotedMsg } : {}),
      });
    } catch (err) {
      logger.error({ err, jid }, "Failed to send reply");
    }
  }

  // ── Fetch ALL subscriptions for this group ──────────────────────────────────
  // Commands operate on every subscription in the group, not just one, so
  // PAUSE/STOP/RESUME apply to all active reports simultaneously.
  let subs: Array<typeof pulseSubscription.$inferSelect> = [];
  try {
    subs = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.targetJid, jid));
  } catch {
    // Non-fatal — fall through with empty list; command handlers check below
  }

  // ── PAUSE command: PAUSE [duration] ────────────────────────────────────────
  if (/^PAUSE(\s+\d+[DHM])?$/.test(upper)) {
    if (!senderIsAdmin) {
      await reply("Only group admins can pause reports.", msg);
      return;
    }
    if (subs.length === 0) {
      await reply("No active subscriptions for this group.", msg);
      return;
    }

    // Parse duration (default 7d)
    const durationMatch = upper.match(/PAUSE\s+(\d+)([DHM])/);
    let pauseMs = 7 * 24 * 60 * 60 * 1000; // default 7d
    if (durationMatch) {
      const n = parseInt(durationMatch[1]!);
      const unit = durationMatch[2];
      if (unit === "D") pauseMs = n * 24 * 60 * 60 * 1000;
      else if (unit === "H") pauseMs = n * 60 * 60 * 1000;
      else if (unit === "M") pauseMs = n * 60 * 1000;
    }

    const pausedUntil = new Date(Date.now() + pauseMs);
    for (const sub of subs) {
      await db
        .update(pulseSubscription)
        .set({ pausedUntil, updatedAt: new Date() })
        .where(eq(pulseSubscription.id, sub.id));
      // Cancel the active cron job so the paused state is immediately effective
      await reloadSubscription(sub.id);
    }

    const count = subs.length;
    await reply(
      `${count} report${count !== 1 ? "s" : ""} paused until ${pausedUntil.toLocaleString("en-IN")}. Reply RESUME to restart early.`,
      msg,
    );
    return;
  }

  // ── RESUME command ──────────────────────────────────────────────────────────
  if (upper === "RESUME") {
    if (!senderIsAdmin) {
      await reply("Only group admins can resume reports.", msg);
      return;
    }
    if (subs.length === 0) {
      await reply("No subscriptions found for this group.", msg);
      return;
    }

    for (const sub of subs) {
      await db
        .update(pulseSubscription)
        .set({ pausedUntil: null, enabled: true, updatedAt: new Date() })
        .where(eq(pulseSubscription.id, sub.id));
      // Re-register cron job with cleared pause state
      await reloadSubscription(sub.id);
    }

    const count = subs.length;
    await reply(`${count} report${count !== 1 ? "s" : ""} resumed. ✅`, msg);
    return;
  }

  // ── STOP command ────────────────────────────────────────────────────────────
  if (upper === "STOP") {
    if (!senderIsAdmin) {
      await reply("Only group admins can stop reports.", msg);
      return;
    }
    if (subs.length === 0) {
      await reply("No subscriptions found for this group.", msg);
      return;
    }

    for (const sub of subs) {
      await db
        .update(pulseSubscription)
        .set({ enabled: false, updatedAt: new Date() })
        .where(eq(pulseSubscription.id, sub.id));
      // Cancel the cron job immediately — do not wait until next tick
      await reloadSubscription(sub.id);
    }

    const count = subs.length;
    await reply(
      `${count} report${count !== 1 ? "s" : ""} stopped for this group. Add a new subscription from the dashboard to restart.`,
      msg,
    );
    return;
  }

  // ── STATUS command ──────────────────────────────────────────────────────────
  if (upper === "STATUS") {
    if (subs.length === 0) {
      await reply("No active subscriptions configured for this group.\n\nReply SETUP to get started.", msg);
      return;
    }

    const statusLines: string[] = [`📋 *Subscription Status* (${subs.length} report${subs.length !== 1 ? "s" : ""})`];

    for (const sub of subs) {
      statusLines.push(``, `*${sub.reportType}* · ${sub.scope}`);
      statusLines.push(`Schedule: ${sub.scheduleCron} (${sub.timezone})`);
      statusLines.push(`Enabled: ${sub.enabled ? "✅ Yes" : "❌ No"}`);
      if (sub.pausedUntil) {
        statusLines.push(`Paused until: ${sub.pausedUntil.toLocaleString("en-IN")}`);
      }

      // Last 3 delivery log entries per subscription
      try {
        const logs = await db
          .select()
          .from(pulseDeliveryLog)
          .where(eq(pulseDeliveryLog.subscriptionId, sub.id))
          .orderBy(desc(pulseDeliveryLog.scheduledFor))
          .limit(3);

        if (logs.length > 0) {
          statusLines.push(`Last deliveries:`);
          for (const entry of logs) {
            const d = entry.scheduledFor.toLocaleDateString("en-IN", { dateStyle: "short" });
            const t = entry.scheduledFor.toLocaleTimeString("en-IN", { timeStyle: "short" });
            statusLines.push(`  • ${d} ${t} — ${entry.status}${entry.reason ? ` (${entry.reason})` : ""}`);
          }
        } else {
          statusLines.push(`No deliveries yet.`);
        }
      } catch {
        // Non-fatal
      }
    }

    await reply(statusLines.join("\n"), msg);
    return;
  }

  // ── SETUP command ───────────────────────────────────────────────────────────
  if (upper === "SETUP") {
    await reply(`Set up or manage reports for this group at:\n${SETUP_LINK}`, msg);
    return;
  }

  // ── SEND NOW command ────────────────────────────────────────────────────────
  if (upper === "SEND NOW") {
    if (!senderIsAdmin) {
      await reply("Only group admins can trigger an immediate send.", msg);
      return;
    }
    if (subs.length === 0) {
      await reply("No active subscriptions configured for this group.", msg);
      return;
    }

    await reply(`Sending ${subs.length} report${subs.length !== 1 ? "s" : ""} now… ⏳`, msg);
    const errors: string[] = [];
    for (const sub of subs) {
      try {
        await sendNow(sub.id);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        errors.push(`${sub.reportType}: ${reason}`);
        logger.error({ err, subscriptionId: sub.id }, "SEND NOW failed");
      }
    }
    if (errors.length > 0) {
      await reply(`Some reports failed to send:\n${errors.join("\n")}`, msg);
    }
    return;
  }

  // ── BI question routing ─────────────────────────────────────────────────────
  // Only route if: the message is a quoted reply to one of our messages, OR
  // the message @-mentions the bot JID.

  const isQuotedReply = !!(
    msg.message?.extendedTextMessage?.contextInfo?.quotedMessage &&
    msg.message?.extendedTextMessage?.contextInfo?.participant
  );

  const quotedMsgId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId as string | undefined;
  const mentionedJids: string[] = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
  const botIsMentioned = mentionedJids.some((j) => areJidsSameUser(j, botJid));

  // Check if the quoted message is one of our own
  let isQuotedOurMessage = false;
  if (quotedMsgId) {
    try {
      const rows = await db
        .select({ id: pulseDeliveryLog.id })
        .from(pulseDeliveryLog)
        .where(eq(pulseDeliveryLog.messageId, quotedMsgId))
        .limit(1);
      isQuotedOurMessage = rows.length > 0;
    } catch {
      // Non-fatal
    }
  }

  if (!isQuotedOurMessage && !botIsMentioned) {
    // Not addressed to us — ignore
    return;
  }

  // Strip @-mention from the question text before routing
  const question = trimmed.replace(/@\d+/g, "").trim();
  if (!question) return;

  logger.info({ jid, fromJid, question }, "Routing BI question to ask engine");

  try {
    const result = await askQuestion(question, { usageContext: { source: "whatsapp" } });
    const answer = result.answer;
    await reply(answer, msg);
  } catch (err) {
    logger.error({ err, jid, question }, "Failed to get ask answer");
    await reply("Sorry, I ran into an error fetching that answer. Please try again.", msg);
  }
}
