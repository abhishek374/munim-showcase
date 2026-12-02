/**
 * Meta Cloud API webhook payload -> the flat messages this feature acts on.
 *
 * Pure and total: any input, including garbage, produces a result rather than
 * a throw. That is not defensiveness for its own sake — Meta RETRIES any
 * delivery it does not get a 200 for, so a parse that throws on one
 * unfamiliar message type turns into a redelivery loop for that message,
 * forever. Unknown shapes are dropped and counted instead.
 *
 * The envelope is deeply nested (entry[] -> changes[] -> value -> messages[])
 * and a single POST can legitimately batch several messages from several
 * senders, so flattening it here keeps the handler from re-deriving that
 * structure.
 */

import { resolveInteractiveReply } from "./interactive.js";

/** Fields every answerable inbound message carries, whatever it was made of. */
interface InboundMessageBase {
  /** Meta's message id ("wamid.…"). The idempotency key: Meta redelivers. */
  wamid: string;
  /** Sender, digits only with country code — Meta's own format. */
  from: string;
  /** Which of our numbers it arrived on. Guards against cross-account delivery. */
  phoneNumberId: string;
  /** The business number it arrived on (metadata.display_phone_number), when Meta sends it. */
  toNumber?: string;
  /** Unix seconds, as Meta sends it (a string). */
  timestamp: string;
  /** Set when the user swiped-to-reply: the wamid they quoted. */
  quotedWamid?: string;
  /** WhatsApp profile name. Display only — never identity. */
  profileName?: string;
}

/** A `type: "text"` inbound message — a typed question. */
export interface InboundTextMessage extends InboundMessageBase {
  kind: "text";
  text: string;
  /**
   * Set when the "text" is a tapped interactive reply (a suggested-question
   * row or a choice button) rather than typed: `text` is then what the tap
   * stands for (interactive.ts resolveInteractiveReply), so the handler
   * answers it exactly as if it had been typed, on the same thread.
   */
  interactive?: { type: "list_reply" | "button_reply"; id: string; title?: string };
}

/**
 * A `type: "audio"` inbound message — a voice note, or a shared audio file.
 *
 * Meta NEVER inlines media bytes in a webhook: the payload carries only a
 * media id, which has to be exchanged for a short-lived download URL through
 * the Graph API (see media-client.ts). That is why this type has a `mediaId`
 * and no content — at parse time there is nothing to transcribe yet.
 */
export interface InboundAudioMessage extends InboundMessageBase {
  kind: "audio";
  /** Graph media id. Exchange it for a URL, then download; the bytes are not here. */
  mediaId: string;
  /** Meta's raw string, e.g. "audio/ogg; codecs=opus". Unnormalised on purpose. */
  mimeType?: string;
  /**
   * True when the clip was recorded in WhatsApp's press-and-hold recorder;
   * false/absent when the user attached an existing audio file.
   *
   * BOTH are accepted and answered — the flag is carried for logging, not for
   * gating. A user who records a memo in another app and shares it wants the
   * same thing as one who holds the mic button, and the distinction is an
   * artefact of how WhatsApp's composer was used, not of what was asked. It is
   * kept as a field rather than dropped so the choice stays visible, and so a
   * later decision to treat shared files differently has something to switch on.
   */
  voice: boolean;
}

/**
 * A `type: "image"` inbound message — a photo, from the camera or the gallery.
 *
 * Like audio, the webhook carries only a media id (see media-client.ts); the
 * pixels are not here.
 *
 * `type: "image"` is exactly and only a photo. STICKERS arrive as
 * `type: "sticker"` and DOCUMENTS as `type: "document"`, each with their own
 * node — so matching on "image" keeps both out of scope by construction rather
 * than by a filter someone could later loosen. A photo sent "as a document"
 * (WhatsApp's uncompressed option) is therefore NOT answered, which is the
 * right call for now: it is the rarer path, and admitting it would mean
 * admitting every PDF and spreadsheet with it.
 */
export interface InboundImageMessage extends InboundMessageBase {
  kind: "image";
  /** Graph media id. Exchange it for a URL, then download; the bytes are not here. */
  mediaId: string;
  /** Meta's raw string, e.g. "image/jpeg". Unnormalised on purpose. */
  mimeType?: string;
  /**
   * WhatsApp's optional caption.
   *
   * When present this is the user's actual question about the photo ("is this
   * shelf understocked?"). When absent the photo still gets answered — see
   * composeImageQuestion in dm-core.ts for the implicit-question framing. It
   * is optional here rather than defaulted so the handler can tell "the user
   * asked something" from "the user just sent a photo", which are different
   * questions and get different framing.
   */
  caption?: string;
}

/** Anything the handler can turn into a question, in arrival order. */
export type InboundConversationMessage =
  | InboundTextMessage
  | InboundAudioMessage
  | InboundImageMessage;

/** Anything inbound we can't turn into a question: document, sticker, location, … */
export interface InboundUnsupportedMessage {
  wamid: string;
  from: string;
  phoneNumberId: string;
  type: string;
}

export interface ParsedWebhook {
  texts: InboundTextMessage[];
  audio: InboundAudioMessage[];
  images: InboundImageMessage[];
  /**
   * `texts`, `audio` and `images` interleaved in the order Meta listed them.
   *
   * The handler iterates THIS, not the per-kind arrays: a batched POST is
   * usually several turns of one conversation, and draining texts before media
   * would answer a follow-up before the voice note or photo it follows up on.
   */
  inOrder: InboundConversationMessage[];
  unsupported: InboundUnsupportedMessage[];
  /** Count only. Delivery/read receipts are logged, never stored (plan §5 C1). */
  statusCount: number;
}

const EMPTY: ParsedWebhook = {
  texts: [],
  audio: [],
  images: [],
  inOrder: [],
  unsupported: [],
  statusCount: 0,
};

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const asString = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

export function parseWebhookPayload(body: unknown): ParsedWebhook {
  const root = asRecord(body);
  if (!root) return EMPTY;

  // Meta sends this for every WhatsApp webhook. A different value means the
  // app is subscribed to some other product's topic and this handler has no
  // business interpreting it.
  if (root["object"] !== "whatsapp_business_account") return EMPTY;

  const texts: InboundTextMessage[] = [];
  const audio: InboundAudioMessage[] = [];
  const images: InboundImageMessage[] = [];
  const inOrder: InboundConversationMessage[] = [];
  const unsupported: InboundUnsupportedMessage[] = [];
  let statusCount = 0;

  for (const entryRaw of asArray(root["entry"])) {
    const entry = asRecord(entryRaw);
    if (!entry) continue;

    for (const changeRaw of asArray(entry["changes"])) {
      const change = asRecord(changeRaw);
      if (!change || change["field"] !== "messages") continue;

      const value = asRecord(change["value"]);
      if (!value) continue;

      const metadata = asRecord(value["metadata"]);
      const phoneNumberId = asString(metadata?.["phone_number_id"]) ?? "";
      const toNumber = asString(metadata?.["display_phone_number"]);

      statusCount += asArray(value["statuses"]).length;

      // contacts[] carries the profile name, keyed by wa_id, in a sibling
      // array rather than on the message itself.
      const names = new Map<string, string>();
      for (const contactRaw of asArray(value["contacts"])) {
        const contact = asRecord(contactRaw);
        const waId = asString(contact?.["wa_id"]);
        const name = asString(asRecord(contact?.["profile"])?.["name"]);
        if (waId && name) names.set(waId, name);
      }

      for (const messageRaw of asArray(value["messages"])) {
        const message = asRecord(messageRaw);
        if (!message) continue;

        const wamid = asString(message["id"]);
        const from = asString(message["from"]);
        const type = asString(message["type"]) ?? "unknown";
        // Without an id there is no idempotency key and no way to avoid
        // answering a redelivery twice; without a sender there is nobody to
        // resolve or reply to. Either missing makes the message unusable.
        if (!wamid || !from) continue;

        if (type === "interactive") {
          // A tap on one of our list rows or reply buttons. Anything else
          // interactive (a flow reply, an nfm_reply) is unsupported.
          const node = asRecord(message["interactive"]);
          const itype = asString(node?.["type"]);
          const reply =
            itype === "list_reply" || itype === "button_reply" ? asRecord(node?.[itype]) : null;
          const id = asString(reply?.["id"]);
          const title = asString(reply?.["title"]);
          const text = reply ? resolveInteractiveReply(id, title) : null;
          if (!text || (itype !== "list_reply" && itype !== "button_reply")) {
            unsupported.push({ wamid, from, phoneNumberId, type: itype ? `interactive:${itype}` : type });
            continue;
          }
          const quoted = asString(asRecord(message["context"])?.["id"]);
          const name = names.get(from);
          const parsedTap: InboundTextMessage = {
            kind: "text",
            wamid,
            from,
            phoneNumberId,
            ...(toNumber ? { toNumber } : {}),
            timestamp: asString(message["timestamp"]) ?? "",
            ...(quoted ? { quotedWamid: quoted } : {}),
            ...(name ? { profileName: name } : {}),
            text,
            interactive: { type: itype, id: id ?? "", ...(title ? { title } : {}) },
          };
          texts.push(parsedTap);
          inOrder.push(parsedTap);
          continue;
        }

        if (type !== "text" && type !== "audio" && type !== "image") {
          unsupported.push({ wamid, from, phoneNumberId, type });
          continue;
        }

        const quotedWamid = asString(asRecord(message["context"])?.["id"]);
        const profileName = names.get(from);
        const common = {
          wamid,
          from,
          phoneNumberId,
          ...(toNumber ? { toNumber } : {}),
          timestamp: asString(message["timestamp"]) ?? "",
          ...(quotedWamid ? { quotedWamid } : {}),
          ...(profileName ? { profileName } : {}),
        };

        if (type === "audio") {
          const node = asRecord(message["audio"]);
          const mediaId = asString(node?.["id"]);
          // Without a media id there is nothing to fetch, so this is an audio
          // message only in name. It falls through to `unsupported` rather than
          // being dropped, so the "we saw something we could not use" log line
          // still fires instead of the message vanishing.
          if (!mediaId) {
            unsupported.push({ wamid, from, phoneNumberId, type });
            continue;
          }

          const mimeType = asString(node?.["mime_type"]);
          const parsedAudio: InboundAudioMessage = {
            kind: "audio",
            ...common,
            mediaId,
            // Strictly `=== true`: Meta omits the key entirely for a shared
            // file, and a truthiness check would read a stray "false" string
            // as a voice note.
            voice: node?.["voice"] === true,
            ...(mimeType ? { mimeType } : {}),
          };
          audio.push(parsedAudio);
          inOrder.push(parsedAudio);
          continue;
        }

        if (type === "image") {
          const node = asRecord(message["image"]);
          const mediaId = asString(node?.["id"]);
          // Same reasoning as the audio branch: no media id means there is
          // nothing to fetch, so this is an image message only in name. It
          // lands in `unsupported` rather than being dropped, so the "we saw
          // something we could not use" log line still fires.
          if (!mediaId) {
            unsupported.push({ wamid, from, phoneNumberId, type });
            continue;
          }

          const mimeType = asString(node?.["mime_type"]);
          // asString already rejects "", so a photo sent with an empty caption
          // is indistinguishable from one sent with none — which is correct:
          // both mean "the user did not ask anything in words".
          const caption = asString(node?.["caption"]);
          const parsedImage: InboundImageMessage = {
            kind: "image",
            ...common,
            mediaId,
            ...(mimeType ? { mimeType } : {}),
            ...(caption ? { caption } : {}),
          };
          images.push(parsedImage);
          inOrder.push(parsedImage);
          continue;
        }

        const text = asString(asRecord(message["text"])?.["body"]);
        if (!text) continue;

        const parsedText: InboundTextMessage = { kind: "text", ...common, text };
        texts.push(parsedText);
        inOrder.push(parsedText);
      }
    }
  }

  return { texts, audio, images, inOrder, unsupported, statusCount };
}
