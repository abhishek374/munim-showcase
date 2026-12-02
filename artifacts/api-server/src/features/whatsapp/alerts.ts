/**
 * WhatsApp feature — disconnect alerting (email + webhook).
 *
 * A disconnect alert fires 60 s after an unexpected close unless the
 * connection recovers first. Operator-managed flows (QR expiry, pairing
 * restarts) cancel the timer so no false outage alerts fire.
 */
import nodemailer from "nodemailer";
import { logger } from "../../lib/logger.js";
import { DISCONNECT_ALERT_DELAY_MS, type WhatsAppInstance } from "./state.js";
import { pulseSenderName } from "../pulse/brand.js";

export async function fireDisconnectAlert(inst: WhatsAppInstance, reason: string) {
  const timestamp = new Date().toISOString();
  const who = inst.state.connectedNumber ? ` (${inst.state.connectedNumber})` : "";
  const alertMsg = `WhatsApp disconnected at ${timestamp} for user ${inst.userId}${who}. Reason: ${reason}. That user's reports are offline until reconnected.`;
  logger.error({ userId: inst.userId, reason, timestamp }, "Firing disconnect alert");

  // Email alert
  const smtpHost = process.env["SMTP_HOST"];
  const smtpUser = process.env["SMTP_USER"];
  const smtpPass = process.env["SMTP_PASS"];
  const opsEmail = process.env["OPS_ALERT_EMAIL"];

  if (smtpHost && smtpUser && smtpPass && opsEmail) {
    try {
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: parseInt(process.env["SMTP_PORT"] ?? "587"),
        secure: process.env["SMTP_SECURE"] === "true",
        auth: { user: smtpUser, pass: smtpPass },
      });
      await transporter.sendMail({
        from: smtpUser,
        to: opsEmail,
        subject: `🚨 ${pulseSenderName()} WhatsApp disconnected — ${timestamp}`,
        text: alertMsg,
      });
      logger.info({ opsEmail }, "Disconnect alert email sent");
    } catch (err) {
      logger.error({ err }, "Failed to send disconnect alert email");
    }
  } else {
    logger.warn("Disconnect alert email not configured (SMTP_HOST/SMTP_USER/SMTP_PASS/OPS_ALERT_EMAIL missing)");
  }

  // Webhook alert (Slack or generic HTTP POST)
  const webhookUrl = process.env["OPS_ALERT_WEBHOOK_URL"];
  if (webhookUrl) {
    try {
      const payload = {
        text: alertMsg,
        event: "whatsapp_disconnected",
        reason,
        timestamp,
        service: "pilotstore-pulse",
      };
      const resp = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        logger.warn({ status: resp.status }, "Disconnect alert webhook returned non-2xx");
      } else {
        logger.info({ webhookUrl }, "Disconnect alert webhook fired");
      }
    } catch (err) {
      logger.error({ err }, "Failed to send disconnect alert webhook");
    }
  } else {
    logger.warn("OPS_ALERT_WEBHOOK_URL not configured — webhook alert skipped");
  }
}

/**
 * Fire a clearly-labelled TEST alert through both channels (email + webhook).
 * Returns a result object describing what succeeded or failed so the caller
 * can surface it to the admin without requiring them to dig through logs.
 */
export async function fireTestAlert(): Promise<{
  email: { configured: boolean; ok: boolean; error?: string };
  webhook: { configured: boolean; ok: boolean; error?: string };
}> {
  const timestamp = new Date().toISOString();
  const alertMsg =
    `[TEST] ${pulseSenderName()} WhatsApp disconnect alert — sent at ${timestamp}. ` +
    `This is a test. No real disconnect has occurred.`;
  logger.info({ timestamp }, "Firing TEST disconnect alert");

  // ── Email ──────────────────────────────────────────────────────────────────
  const smtpHost = process.env["SMTP_HOST"];
  const smtpUser = process.env["SMTP_USER"];
  const smtpPass = process.env["SMTP_PASS"];
  const opsEmail = process.env["OPS_ALERT_EMAIL"];

  const emailResult: { configured: boolean; ok: boolean; error?: string } = {
    configured: !!(smtpHost && smtpUser && smtpPass && opsEmail),
    ok: false,
  };

  if (emailResult.configured) {
    try {
      const nodemailer = (await import("nodemailer")).default;
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: parseInt(process.env["SMTP_PORT"] ?? "587"),
        secure: process.env["SMTP_SECURE"] === "true",
        auth: { user: smtpUser, pass: smtpPass },
      });
      await transporter.sendMail({
        from: smtpUser,
        to: opsEmail,
        subject: `[TEST] ${pulseSenderName()} WhatsApp disconnect alert — ${timestamp}`,
        text: alertMsg,
      });
      emailResult.ok = true;
      logger.info({ opsEmail }, "Test disconnect alert email sent");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emailResult.error = msg;
      logger.error({ err }, "Failed to send test disconnect alert email");
    }
  }

  // ── Webhook ────────────────────────────────────────────────────────────────
  const webhookUrl = process.env["OPS_ALERT_WEBHOOK_URL"];
  const webhookResult: { configured: boolean; ok: boolean; error?: string } = {
    configured: !!webhookUrl,
    ok: false,
  };

  if (webhookResult.configured) {
    try {
      const payload = {
        text: alertMsg,
        event: "whatsapp_disconnected_test",
        reason: "TEST — manually triggered by admin",
        timestamp,
        service: "pilotstore-pulse",
        test: true,
      };
      const resp = await fetch(webhookUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        webhookResult.error = `HTTP ${resp.status}`;
        logger.warn({ status: resp.status }, "Test alert webhook returned non-2xx");
      } else {
        webhookResult.ok = true;
        logger.info({ webhookUrl }, "Test disconnect alert webhook fired");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      webhookResult.error = msg;
      logger.error({ err }, "Failed to send test disconnect alert webhook");
    }
  }

  return { email: emailResult, webhook: webhookResult };
}

export function startDisconnectAlertTimer(inst: WhatsAppInstance, reason: string) {
  clearDisconnectAlertTimer(inst);
  logger.info({ userId: inst.userId, delayMs: DISCONNECT_ALERT_DELAY_MS }, "Disconnect alert timer started");
  inst.runtime.disconnectAlertTimer = setTimeout(() => {
    inst.runtime.disconnectAlertTimer = null;
    fireDisconnectAlert(inst, reason);
  }, DISCONNECT_ALERT_DELAY_MS);
}

export function clearDisconnectAlertTimer(inst: WhatsAppInstance) {
  if (inst.runtime.disconnectAlertTimer) {
    clearTimeout(inst.runtime.disconnectAlertTimer);
    inst.runtime.disconnectAlertTimer = null;
    logger.info({ userId: inst.userId }, "Disconnect alert timer cancelled (reconnected)");
  }
}
