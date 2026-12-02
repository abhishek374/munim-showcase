/**
 * WhatsApp feature — outbound messaging and status reporting.
 *
 * Every function takes a `WhatsAppInstance` and sends/reports over THAT
 * instance's own socket — sending as any given user always means sending
 * through their own linked number, never a shared/global one.
 */
import type { WhatsAppInstance, WhatsAppStatus } from "./state.js";
import { checkWhatsappRecipient, RecipientNotAllowlistedError } from "../../lib/delivery-gate.js";

export function getStatus(inst: WhatsAppInstance): {
  status: WhatsAppStatus;
  qr?: string;
  qrReceivedAt?: string;
  connectedNumber?: string;
  pairingCode?: string;
  pairingCodeExpiresAt?: string;
  reconnectAttempts: number;
  lastDisconnectReason?: string;
  qrExpired: boolean;
} {
  const { state } = inst;
  // Only surface the pairing code if it hasn't expired yet
  const codeValid = state.pairingCode && state.pairingCodeExpiry && state.pairingCodeExpiry > new Date();
  return {
    status: state.status,
    qr: state.qrBase64,
    ...(state.qrReceivedAt ? { qrReceivedAt: state.qrReceivedAt.toISOString() } : {}),
    connectedNumber: state.connectedNumber,
    ...(codeValid
      ? {
          pairingCode: state.pairingCode,
          pairingCodeExpiresAt: state.pairingCodeExpiry!.toISOString(),
        }
      : {}),
    reconnectAttempts: state.reconnectAttempts,
    ...(state.lastDisconnectReason ? { lastDisconnectReason: state.lastDisconnectReason } : {}),
    qrExpired: state.qrExpired,
  };
}

/**
 * Send a text message to any JID — individual (`xxx@s.whatsapp.net`) or
 * group (`xxx-yyy@g.us`). The caller does not need to know the difference.
 */
export async function sendText(inst: WhatsAppInstance, jid: string, text: string): Promise<string> {
  if (!checkWhatsappRecipient(jid, "baileys:text")) throw new RecipientNotAllowlistedError("baileys:text");
  if (!inst.state.socket || inst.state.status !== "connected") {
    throw new Error("WhatsApp is not connected");
  }
  const result = await inst.state.socket.sendMessage(jid, { text });
  return result?.key?.id ?? "";
}

/**
 * Send an image message with an optional caption.
 * `image` must be a PNG/JPEG Buffer.
 * Caption is truncated to 1024 chars (WhatsApp limit).
 */
export async function sendImage(
  inst: WhatsAppInstance,
  jid: string,
  image: Buffer,
  caption?: string,
): Promise<string> {
  if (!checkWhatsappRecipient(jid, "baileys:image")) throw new RecipientNotAllowlistedError("baileys:image");
  if (!inst.state.socket || inst.state.status !== "connected") {
    throw new Error("WhatsApp is not connected");
  }
  const result = await inst.state.socket.sendMessage(jid, {
    image,
    caption: caption ? caption.slice(0, 1024) : undefined,
    mimetype: "image/png",
  });
  return result?.key?.id ?? "";
}

/** Convert a phone number like +910000000001 to a Baileys individual JID */
export function toJid(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `${digits}@s.whatsapp.net`;
}

/** Returns true if the given JID is a group JID */
export function isGroupJid(jid: string): boolean {
  return jid.endsWith("@g.us");
}
