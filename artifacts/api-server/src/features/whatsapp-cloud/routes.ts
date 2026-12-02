/**
 * Meta Cloud API webhook — GET verification handshake and POST message events.
 *
 * PUBLIC by necessity: Meta has no session cookie to present, so this router
 * is mounted OUTSIDE the requireAuth wrapper (routes/index.ts), exactly like
 * the shared-secret schedule-tick routes. Authentication is the verify token
 * on GET and X-Hub-Signature-256 on POST — never open by default: an
 * unconfigured feature 404s and a POST without a valid signature is rejected.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { logger } from "../../lib/logger.js";
import { cloudApiConfig } from "./config.js";
import { verifyHandshake, verifySignature } from "./webhook-verify.js";
import { parseWebhookPayload } from "./inbound-parse.js";
import { createCloudSender } from "./cloud-client.js";
import { createMediaDownloader } from "./media-client.js";
import { transcribeAudio } from "./transcribe.js";
import { readImage } from "./read-image.js";
import { stashInboundImage } from "./image-store.js";
import { handleInboundAudioDm, handleInboundDm, handleInboundImageDm } from "./dm-handler.js";
import { maskPhone } from "./phone.js";
import { inboundReply } from "../../lib/delivery-gate.js";
// Where this router is mounted — app.ts reads the same constant to decide
// which requests need their raw body retained for signature verification.
export { WEBHOOK_RAW_BODY_PATH } from "./constants.js";

export const whatsappCloudWebhookRouter: IRouter = Router();

/**
 * Recently handled inbound message ids.
 *
 * Meta redelivers any event it did not get a 200 for, and also occasionally
 * redelivers one it did. Without this, a redelivery re-runs the whole pipeline
 * — a second Gemini bill and a duplicate WhatsApp message for the user.
 *
 * In-memory and bounded rather than a table: the window that matters is
 * seconds to minutes, the cost of a miss after a restart is one duplicate
 * answer, and a durable dedupe table would be a schema and a cleanup job for
 * a problem that size. With autoscale at up to 3 machines a redelivery can
 * land on a different instance and slip through — accepted, same reasoning.
 */
const SEEN_LIMIT = 500;
const seenWamids = new Set<string>();

function alreadyHandled(wamid: string): boolean {
  if (seenWamids.has(wamid)) return true;
  seenWamids.add(wamid);
  // Set preserves insertion order, so the first key is the oldest.
  if (seenWamids.size > SEEN_LIMIT) {
    const oldest = seenWamids.values().next().value;
    if (oldest !== undefined) seenWamids.delete(oldest);
  }
  return false;
}

// ── GET /api/whatsapp-cloud/webhook — subscription handshake ─────────────────
whatsappCloudWebhookRouter.get("/", (req: Request, res: Response) => {
  const config = cloudApiConfig();
  if (!config) {
    // 404, not 503: to an unauthenticated caller this endpoint should be
    // indistinguishable from one that does not exist on a deploy where the
    // feature is off.
    res.status(404).json({ error: "Not found" });
    return;
  }

  const result = verifyHandshake(
    {
      mode: req.query["hub.mode"],
      token: req.query["hub.verify_token"],
      challenge: req.query["hub.challenge"],
    },
    config.verifyToken,
  );

  if (!result.ok) {
    logger.warn({ reason: result.reason }, "whatsapp-cloud: webhook handshake rejected");
    res.sendStatus(403);
    return;
  }

  logger.info("whatsapp-cloud: webhook handshake verified");
  // Meta requires the challenge as a BARE body, not JSON — res.json would wrap
  // it in quotes and the dashboard would report the webhook as unverified.
  res.type("text/plain").send(result.challenge);
});

// ── POST /api/whatsapp-cloud/webhook — message events ────────────────────────
whatsappCloudWebhookRouter.post("/", (req: Request, res: Response) => {
  const config = cloudApiConfig();
  if (!config) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const signature = verifySignature(
    (req as { rawBody?: Buffer }).rawBody,
    req.header("X-Hub-Signature-256"),
    config.appSecret,
  );

  if (!signature.ok) {
    // "no-app-secret" is a configuration state, not an attack: during first
    // setup the app secret may not be wired yet. It is still a rejection —
    // processing unauthenticated webhook bodies would let anyone who learns
    // the URL make Munim answer questions as an allowlisted user — but it is
    // logged loudly and distinctly so the cause is obvious from the logs.
    if (signature.reason === "no-app-secret") {
      logger.error(
        "whatsapp-cloud: WHATSAPP_CLOUD_APP_SECRET is not set — inbound webhooks cannot be " +
          "authenticated and are being rejected. Set it to the Meta app secret.",
      );
    } else {
      logger.warn({ reason: signature.reason }, "whatsapp-cloud: webhook signature rejected");
    }
    res.sendStatus(403);
    return;
  }

  // ACK FIRST, process after. Meta's delivery timeout is a few seconds and an
  // Ask Munim answer takes tens of seconds, so answering inline would time out
  // and Meta would redeliver — the same question answered several times over.
  res.sendStatus(200);

  void processWebhook(req.body).catch((err: unknown) => {
    // Nothing above can catch this: the response is already sent.
    logger.error({ err }, "whatsapp-cloud: webhook processing failed after ack");
  });
});

async function processWebhook(body: unknown): Promise<void> {
  const config = cloudApiConfig();
  if (!config) return;

  const parsed = parseWebhookPayload(body);
  if (parsed.statusCount > 0) {
    logger.debug({ count: parsed.statusCount }, "whatsapp-cloud: delivery statuses received");
  }

  const media = createMediaDownloader(config);

  for (const message of parsed.unsupported) {
    if (alreadyHandled(message.wamid)) continue;
    logger.info(
      { from: maskPhone(message.from), type: message.type },
      "whatsapp-cloud: unsupported inbound type — not answered",
    );
    // No reply, for the same Q6 reason as an unknown number: this branch is
    // reached before identity is resolved, so replying would answer strangers
    // who send a sticker. Text, audio and images are the whole answerable
    // surface (plan §7.4, plus the voice-note and photo additions); documents,
    // stickers, locations and contacts stay out of scope and stay silent.
  }

  // Sequential, not Promise.all: a batched POST is usually several turns of
  // ONE conversation, and answering them concurrently would race two writers
  // onto the same thread and interleave the replies. `inOrder` rather than
  // texts-then-audio for the same reason — the turns must stay in the order
  // the user sent them.
  for (const message of parsed.inOrder) {
    if (alreadyHandled(message.wamid)) {
      logger.debug({ wamid: message.wamid }, "whatsapp-cloud: duplicate delivery ignored");
      continue;
    }
    // A sender bound to THIS message's sender: replies to them pass
    // WHATSAPP_TEST_ALLOWLIST (Meta's test-number list already limits who can
    // message us); a send to any other number stays fenced (delivery-gate.ts).
    const replyTo = inboundReply(message.from);
    const sender = createCloudSender(config, fetch, replyTo ? { replyTo } : {});
    let outcome;
    if (message.kind === "audio") {
      outcome = await handleInboundAudioDm(message, { sender, media, transcribe: transcribeAudio });
    } else if (message.kind === "image") {
      outcome = await handleInboundImageDm(message, {
        sender,
        media,
        readImage,
        stashImage: stashInboundImage,
      });
    } else {
      outcome = await handleInboundDm(message, { sender });
    }
    logger.info(
      { wamid: message.wamid, kind: message.kind, outcome: outcome.kind, from: maskPhone(message.from) },
      "whatsapp-cloud: inbound handled",
    );
  }
}

/** Test seam — the dedupe set is module state and would leak between tests. */
export function __resetSeenWamids(): void {
  seenWamids.clear();
}
