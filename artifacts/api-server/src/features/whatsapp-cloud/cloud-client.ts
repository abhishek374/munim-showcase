/**
 * Outbound sending over Meta's Graph API.
 *
 * A plain REST POST — deliberately NOT Baileys. features/whatsapp keeps the
 * unofficial socket for pulse/board delivery and is not touched by anything
 * here (plan D1). No SDK: the messages endpoint is one POST with a JSON body,
 * and the Graph SDKs pull in a large dependency to wrap it.
 */
import { logger } from "../../lib/logger.js";
import type { CloudApiConfig } from "./config.js";
import { maskPhone } from "./phone.js";
import { checkWhatsappRecipient, type InboundReply } from "../../lib/delivery-gate.js";
import type { InteractivePayload } from "./interactive.js";

export interface SendTextResult {
  ok: boolean;
  /** Meta's id for the message we sent ("wamid.…"), when it accepted it. */
  wamid?: string;
  error?: string;
}

/**
 * The interface dm-handler depends on, so its tests can inject a fake instead
 * of reaching the network. `sendImage` is optional — audio/image DM handling
 * never sends one, and every existing test fake predates it; a sender missing
 * it is a valid `CloudSender`, and a caller that wants an image degrades to
 * text when it's absent rather than requiring every fake to grow a stub.
 */
export interface CloudSender {
  sendText(to: string, body: string): Promise<SendTextResult>;
  /** `caption` follows Meta's own image-message limit (1024 chars), not WA_TEXT_LIMIT. */
  sendImage?(to: string, image: Buffer, caption?: string): Promise<SendTextResult>;
  /**
   * An interactive list or reply-button message (interactive.ts builds the
   * payload). Optional for the same reason as sendImage: a sender without it
   * is valid, and the caller sends the plain-text version instead.
   */
  sendInteractive?(to: string, interactive: InteractivePayload): Promise<SendTextResult>;
}

/**
 * A send that never rejects.
 *
 * The webhook has already returned 200 by the time this runs, so a rejection
 * here has nowhere to go but an unhandled promise rejection. Every failure
 * comes back as { ok: false } and is logged with the reason.
 */
export interface CloudSenderOptions {
  /**
   * Set only when every send from this sender answers one inbound message:
   * the reply context of that message's sender (delivery-gate inboundReply).
   * A send to that same number then passes WHATSAPP_TEST_ALLOWLIST; a send to
   * any other number is fenced exactly as without it.
   */
  replyTo?: InboundReply;
}

export function createCloudSender(
  config: CloudApiConfig,
  fetchImpl: typeof fetch = fetch,
  opts: CloudSenderOptions = {},
): CloudSender {
  const replyTo = opts.replyTo;
  const messagesUrl = `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`;
  const mediaUrl = `https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/media`;

  async function postMessage(body: Record<string, unknown>, to: string, action: string): Promise<SendTextResult> {
    if (!checkWhatsappRecipient(to, `cloud:${action}`, process.env, replyTo)) {
      return { ok: false, error: "recipient not on WHATSAPP_TEST_ALLOWLIST" };
    }
    try {
      const res = await fetchImpl(messagesUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

      const payload: unknown = await res.json().catch(() => null);

      if (!res.ok) {
        const message = extractGraphError(payload) ?? `HTTP ${res.status}`;
        logger.error({ status: res.status, to: maskPhone(to), error: message }, `whatsapp-cloud: ${action} failed`);
        return { ok: false, error: message };
      }

      return { ok: true, ...(extractWamid(payload) ? { wamid: extractWamid(payload)! } : {}) };
    } catch (err) {
      logger.error({ err, to: maskPhone(to) }, `whatsapp-cloud: ${action} threw`);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return {
    async sendText(to: string, body: string): Promise<SendTextResult> {
      return postMessage(
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "text",
          // preview_url off: Munim answers routinely contain bare numbers and
          // store names, and letting WhatsApp unfurl anything it decides is a
          // link puts an uncontrolled third-party preview under a data answer.
          text: { preview_url: false, body },
        },
        to,
        "send",
      );
    },

    async sendInteractive(to: string, interactive: InteractivePayload): Promise<SendTextResult> {
      // postMessage applies the WHATSAPP_TEST_ALLOWLIST gate like every send.
      return postMessage(
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "interactive",
          interactive,
        },
        to,
        "interactive send",
      );
    },

    async sendImage(to: string, image: Buffer, caption?: string): Promise<SendTextResult> {
      // Two Graph API calls: upload the bytes, then reference the returned
      // media id in a message — there is no one-shot "send these bytes"
      // endpoint. A `link` field would skip the upload, but that requires the
      // image to already be hosted at a stable, publicly fetchable URL, which
      // a card rendered fresh per-turn is not.
      if (!checkWhatsappRecipient(to, "cloud:image", process.env, replyTo)) {
        return { ok: false, error: "recipient not on WHATSAPP_TEST_ALLOWLIST" };
      }
      let uploadRes: Response;
      try {
        const form = new FormData();
        form.append("messaging_product", "whatsapp");
        form.append("file", new Blob([new Uint8Array(image)], { type: "image/png" }), "card.png");
        form.append("type", "image/png");
        uploadRes = await fetchImpl(mediaUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${config.accessToken}` },
          body: form,
        });
      } catch (err) {
        logger.error({ err, to: maskPhone(to) }, "whatsapp-cloud: image upload threw");
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      const uploadPayload: unknown = await uploadRes.json().catch(() => null);
      if (!uploadRes.ok) {
        const message = extractGraphError(uploadPayload) ?? `HTTP ${uploadRes.status}`;
        logger.error({ status: uploadRes.status, to: maskPhone(to), error: message }, "whatsapp-cloud: image upload failed");
        return { ok: false, error: message };
      }
      const mediaId = extractMediaId(uploadPayload);
      if (!mediaId) {
        logger.error({ to: maskPhone(to) }, "whatsapp-cloud: image upload returned no media id");
        return { ok: false, error: "upload returned no media id" };
      }

      return postMessage(
        {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "image",
          image: { id: mediaId, ...(caption ? { caption } : {}) },
        },
        to,
        "image send",
      );
    },
  };
}

/** Graph errors arrive as { error: { message, code, error_subcode } }. */
function extractGraphError(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const error = (payload as { error?: unknown }).error;
  if (error === null || typeof error !== "object") return null;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : null;
}

/** Success is { messages: [{ id: "wamid.…" }] }. */
function extractWamid(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const messages = (payload as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const first = messages[0];
  if (first === null || typeof first !== "object") return null;
  const id = (first as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/** A media upload's success body is { id: "…" } — no messages array involved. */
function extractMediaId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const id = (payload as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}
