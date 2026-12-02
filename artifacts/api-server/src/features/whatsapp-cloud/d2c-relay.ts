/**
 * Relay of an unknown sender's text to d2c (Munim Intelligence), so a number an
 * organisation added on d2c's WhatsApp page can verify itself with one "hi".
 *
 * Only a sender with NO enabled whatsapp_identity is relayed, and only text: a
 * known sender is answered exactly as before and never leaves this server —
 * except d2c's own verification text ("hi, code K7M2QX", dm-core d2cVerifyCode),
 * which is relayed so d2c can mark that number's row Connected. d2c
 * applies its own rules (the row's code, `from` is that row's number, `to` is the
 * organisation's agent number) and, on a verified row, calls back
 * POST /api/whatsapp-cloud/link (link-routes.ts), which creates the identity and
 * sends the "you're connected" reply.
 *
 * Off unless BOTH are set (read per call, like config.ts):
 *   WHATSAPP_RELAY_URL     d2c's POST /api/whatsapp/inbound on the SAME environment
 *                          (Munim dev -> d2c dev, prod -> prod, never crossed)
 *   WHATSAPP_RELAY_SECRET  d2c's WHATSAPP_RELAY_SECRET (bearer), same value both sides
 * Off = today's behaviour exactly: nothing is sent anywhere.
 *
 * Never logs the text, the code or a full number; never throws.
 */
import { logger } from "../../lib/logger.js";
import { maskPhone, normalisePhone } from "./phone.js";

export interface RelayConfig {
  url: string;
  secret: string;
}

type Env = Record<string, string | undefined>;

export function relayConfig(env: Env = process.env): RelayConfig | null {
  const url = env["WHATSAPP_RELAY_URL"]?.trim();
  const secret = env["WHATSAPP_RELAY_SECRET"]?.trim();
  if (!url || !secret || !/^https?:\/\/[^/]/.test(url)) return null;
  return { url, secret };
}

/** d2c's answer, or null when the relay is off, refused, rate-limited or failed. */
export type RelayResult = { verified: boolean } | null;
export type RelayFn = (message: { from: string; to?: string; text: string }) => Promise<RelayResult>;

/**
 * Per attempt. d2c verifies and then calls back /link before answering, so allow
 * for both. A d2c machine that was fully stopped takes ~13 s to boot and listen
 * (24-Nov-2026: the first "hi" after a d2c restart timed out and was lost), so a
 * failed first attempt is retried once after RETRY_DELAY_MS, by which time d2c is up.
 */
const RELAY_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 3_000;
/** Statuses that mean "d2c is not up yet" (Fly's proxy) rather than a refusal. */
const RETRYABLE_STATUS = new Set([502, 503, 504]);
/** A "hi, code K7M2QX" is short; nothing longer needs to leave this server. */
const MAX_TEXT = 300;
/** A stranger (or another bot) writing in a loop must not become a stream of d2c calls. */
const PER_SENDER_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;
const recent = new Map<string, number[]>();

function allowedNow(sender: string, now: number): boolean {
  const hits = (recent.get(sender) ?? []).filter((t) => now - t < HOUR_MS);
  if (hits.length >= PER_SENDER_PER_HOUR) {
    recent.set(sender, hits);
    return false;
  }
  hits.push(now);
  recent.set(sender, hits);
  if (recent.size > 10_000) for (const [k, v] of recent) if (!v.some((t) => now - t < HOUR_MS)) recent.delete(k);
  return true;
}

/** Tests. */
export function _resetRelayLimitForTest(): void {
  recent.clear();
}

export function createRelay(
  opts: {
    config?: RelayConfig | null;
    fetchImpl?: typeof fetch;
    now?: () => number;
    /** Tests: the pause before the one retry. */
    sleep?: (ms: number) => Promise<void>;
  } = {},
): RelayFn {
  return async ({ from, to, text }) => {
    const cfg = opts.config === undefined ? relayConfig() : opts.config;
    if (!cfg) return null;
    const sender = normalisePhone(from);
    if (!sender || !text.trim()) return null;
    if (!allowedNow(sender, (opts.now ?? Date.now)())) {
      logger.info({ from: maskPhone(sender) }, "whatsapp-cloud: relay to d2c skipped — sender over the hourly limit");
      return null;
    }
    const receiver = to ? normalisePhone(to) : null;
    const body = JSON.stringify({ from: sender, ...(receiver ? { to: receiver } : {}), text: text.slice(0, MAX_TEXT) });
    const fetchImpl = opts.fetchImpl ?? fetch;
    const wait = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchImpl(cfg.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.secret}` },
          body,
          signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (attempt === 1 && RETRYABLE_STATUS.has(res.status)) {
            logger.info({ from: maskPhone(sender), status: res.status }, "whatsapp-cloud: relay to d2c not up yet — retrying once");
            await wait(RETRY_DELAY_MS);
            continue;
          }
          logger.warn({ from: maskPhone(sender), status: res.status, attempt }, "whatsapp-cloud: relay to d2c refused");
          return null;
        }
        const answer = (await res.json().catch(() => null)) as { verified?: unknown } | null;
        const verified = answer?.verified === true;
        logger.info({ from: maskPhone(sender), verified, attempt }, "whatsapp-cloud: relayed an unknown sender to d2c");
        return { verified };
      } catch (err) {
        const error = err instanceof Error ? err.name : "error";
        if (attempt === 1) {
          logger.info({ from: maskPhone(sender), error }, "whatsapp-cloud: relay to d2c failed — retrying once");
          await wait(RETRY_DELAY_MS);
          continue;
        }
        logger.warn({ from: maskPhone(sender), error, attempt }, "whatsapp-cloud: relay to d2c failed");
        return null;
      }
    }
    return null;
  };
}

/** The default: reads the env on every call, so a secret added later needs no restart. */
export const relayToD2c: RelayFn = (message) => createRelay()(message);
