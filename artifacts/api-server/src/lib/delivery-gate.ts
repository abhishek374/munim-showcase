/**
 * Delivery gates for a server that shares prod's database (4-Oct-2026).
 *
 * Dev and prod read ONE Neon database, so the pulse and digest schedulers on
 * a dev server would register prod's enabled pulses and send them a second
 * time. Two env switches, both read at the moment they matter:
 *
 *   DELIVERY_SCHEDULER=off      no scheduled pulse (pulse/scheduler.ts) or
 *                               digest (digest/digest-scheduler.ts) cron job
 *                               registers on this server — at boot or on a
 *                               hot reload. Default "on": prod is unchanged.
 *   WHATSAPP_TEST_ALLOWLIST     comma-separated phone numbers (digits with
 *                               country code; "+", spaces and dashes ignored).
 *                               When set, every proactive WhatsApp send from
 *                               this server (Baileys and Cloud API: pulses,
 *                               digests, briefs, groups, manual or test sends)
 *                               goes only to those numbers. Anything else —
 *                               another number or a group — is refused with a
 *                               log line. Unset: no restriction.
 *
 * One exemption (8-Oct-2026): a Cloud API message that directly replies to a
 * person who has just messaged the Munim number. Meta's own test-number list
 * already limits who can message us, so answering that sender is safe, and the
 * founder keeps only Meta's list. The exemption is not a flag: the send must
 * carry an InboundReply (made only by `inboundReply(from)` from the inbound
 * message's own sender) and the recipient must be that same number. A
 * proactive send has no InboundReply, so it cannot claim the exemption, and a
 * reply context aimed at another number is refused. Baileys never passes one.
 */
import { logger } from "./logger.js";

type Env = Record<string, string | undefined>;

export function deliverySchedulerEnabled(env: Env = process.env): boolean {
  return (env.DELIVERY_SCHEDULER ?? "on").trim().toLowerCase() !== "off";
}

/** The allowlisted numbers as bare digits, or null when no allowlist is set. */
export function whatsappAllowlist(env: Env = process.env): Set<string> | null {
  const raw = env.WHATSAPP_TEST_ALLOWLIST?.trim();
  if (!raw) return null;
  const nums = raw.split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean);
  return nums.length ? new Set(nums) : null;
}

/**
 * The phone number a recipient names, as digits: "+91 98…", "9198…",
 * "9198…@s.whatsapp.net" (a Baileys JID, device suffix ":12" dropped).
 * A group JID ("…@g.us") or a linked-id ("…@lid") names no phone number: null.
 */
export function recipientNumber(to: string): string | null {
  const s = to.trim();
  const at = s.indexOf("@");
  if (at >= 0) {
    if (s.slice(at + 1) !== "s.whatsapp.net") return null;
    const digits = s.slice(0, at).split(":")[0]!.replace(/\D/g, "");
    return digits || null;
  }
  const digits = s.replace(/\D/g, "");
  return digits || null;
}

/** Module-private brand: only inboundReply() can make an InboundReply. */
const INBOUND_REPLY: unique symbol = Symbol("inbound-reply");

/**
 * Proof that a send answers an inbound message: the digits of the number that
 * just messaged us. Built only by inboundReply(); not a boolean, so a
 * proactive send cannot opt in by accident.
 */
export interface InboundReply {
  readonly [INBOUND_REPLY]: true;
  /** The inbound sender's number, digits only. */
  readonly sender: string;
}

/** The reply context for an inbound message from `from`; undefined when `from` names no phone number. */
export function inboundReply(from: string): InboundReply | undefined {
  const sender = recipientNumber(from);
  return sender ? { [INBOUND_REPLY]: true, sender } : undefined;
}

function isInboundReply(x: unknown): x is InboundReply {
  return typeof x === "object" && x !== null && (x as Record<symbol, unknown>)[INBOUND_REPLY] === true;
}

/** True when `reply` is a genuine reply context and `to` is its sender. */
function repliesToSender(to: string, reply: InboundReply | undefined): boolean {
  if (!isInboundReply(reply)) return false;
  const n = recipientNumber(to);
  return n !== null && n === reply.sender;
}

/**
 * True when this server may send to `to`. Always true without an allowlist.
 * With one, a listed number, or the sender of the inbound message `reply`
 * answers (and only that sender).
 */
export function whatsappRecipientAllowed(to: string, env: Env = process.env, reply?: InboundReply): boolean {
  const list = whatsappAllowlist(env);
  if (!list) return true;
  const n = recipientNumber(to);
  if (n !== null && list.has(n)) return true;
  return repliesToSender(to, reply);
}

// ── Open inbound exchanges ───────────────────────────────────────────────────
// A reply that is not sent from inside the inbound handler — d2c's /link
// callback, which arrives while the relay of that person's "hi" is still in
// flight — finds its reply context here. In memory and per machine: a callback
// that lands on another machine finds none and stays fenced (fails closed).

/** Longer than the relay's 20 s timeout; the exchange is normally closed sooner. */
export const INBOUND_EXCHANGE_TTL_MS = 30_000;
const openExchanges = new Map<string, { count: number; until: number; connectedSent: boolean }>();

/**
 * Mark `from` as being in an inbound exchange until the returned function is
 * called (or the TTL passes). Returns a no-op for a sender with no number.
 */
export function openInboundExchange(from: string, now: () => number = Date.now): () => void {
  const reply = inboundReply(from);
  if (!reply) return () => {};
  const cur = openExchanges.get(reply.sender);
  openExchanges.set(reply.sender, {
    count: (cur?.count ?? 0) + 1,
    until: now() + INBOUND_EXCHANGE_TTL_MS,
    connectedSent: cur?.connectedSent ?? false,
  });
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const e = openExchanges.get(reply.sender);
    if (!e) return;
    if (e.count <= 1) openExchanges.delete(reply.sender);
    else e.count -= 1;
  };
}

/** The reply context for `to` while that number has an open inbound exchange; else undefined. */
export function openInboundReply(to: string, now: () => number = Date.now): InboundReply | undefined {
  const reply = inboundReply(to);
  if (!reply) return undefined;
  const e = openExchanges.get(reply.sender);
  if (!e) return undefined;
  if (now() > e.until) {
    openExchanges.delete(reply.sender);
    return undefined;
  }
  return reply;
}

/**
 * Record that the "connected" reply already went to `to` in its open inbound
 * exchange (the DM handler's fixed reply to a known sender's "hi, code …"), so
 * d2c's /link callback in that same exchange does not send it again. No-op
 * without an open exchange. One "connected" message per exchange (8-Oct-2026).
 */
export function markConnectedSent(to: string, now: () => number = Date.now): void {
  const reply = openInboundReply(to, now);
  const e = reply ? openExchanges.get(reply.sender) : undefined;
  if (e) e.connectedSent = true;
}

/** True when the "connected" reply already went to `to` in its open inbound exchange. */
export function connectedSentInExchange(to: string, now: () => number = Date.now): boolean {
  const reply = openInboundReply(to, now);
  return reply ? openExchanges.get(reply.sender)?.connectedSent === true : false;
}

/** Tests. */
export function _resetInboundExchangesForTest(): void {
  openExchanges.clear();
}

export class RecipientNotAllowlistedError extends Error {
  constructor(public readonly via: string) {
    super(`WhatsApp send refused: recipient is not on WHATSAPP_TEST_ALLOWLIST (${via})`);
    this.name = "RecipientNotAllowlistedError";
  }
}

/**
 * Check a recipient before a send; logs and returns false when refused. Pass
 * `reply` only from a Cloud API send answering that inbound sender.
 */
export function checkWhatsappRecipient(
  to: string,
  via: string,
  env: Env = process.env,
  reply?: InboundReply,
): boolean {
  if (whatsappRecipientAllowed(to, env, reply)) return true;
  const n = recipientNumber(to);
  logger.warn(
    { via, recipient: n ? `…${n.slice(-4)}` : "group-or-unknown" },
    "WhatsApp send refused: recipient not on WHATSAPP_TEST_ALLOWLIST",
  );
  return false;
}
