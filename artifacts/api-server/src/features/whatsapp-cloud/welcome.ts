/**
 * The ONE standard WhatsApp greeting (founder, 8-Oct-2026). Two openings, one
 * body:
 *
 *   "connected"  the connect welcome: a number is linked (first link,
 *                re-enable) or an already-linked number sends d2c's
 *                "hi, code …". Opens "👋 Hi, I'm <Brand>'s analytics agent —
 *                you're connected."
 *   "back"       any later plain greeting ("hi", "hello", "namaste", …) in
 *                brand mode, from the command path and the quick-replies
 *                greeting entry. Opens "👋 Welcome back — I'm <Brand>'s
 *                analytics agent."
 *
 * The body says what it can answer (capabilities.json, capabilityAreas: never
 * an area the brand's data cannot answer; a fixed list when there is no
 * capability data), how far the data reaches (the same freshness the answers'
 * "Data as of" footer reads; the clause is dropped when unknown), and three
 * starter questions: the brand's WhatsApp presets (ask/preset-questions.ts
 * `presetQuestions("whatsapp")`, the reviewed list first), three generic ones
 * only when the brand has none. No figures, no LLM call.
 *
 * Inside WhatsApp's service window, and with a sender that can, the starters go
 * as tappable rows of the "Examples" list (one interactive message whose body
 * is the greeting); otherwise as plain text with bullets. One message either
 * way. Legacy mode (no capabilities.json) keeps dm-core's GREETING_TEXT.
 */
import { getBrand } from "../../lib/brand-profile.js";
import { getCapabilities } from "../../lib/capabilities.js";
import { currentFreshness, dataAsOfShort } from "../../lib/freshness.js";
import { logger } from "../../lib/logger.js";
import { capabilityAreas, joinList } from "../ask/capability-honesty.js";
import { presetQuestions } from "../ask/preset-questions.js";
import type { CloudSender } from "./cloud-client.js";
import { buildFollowUpList, type InteractiveList } from "./interactive.js";
import { maskPhone } from "./phone.js";

export const WELCOME_EXAMPLES = 3;

/** Only when the brand has no presets of its own. Brand-neutral, no figures. */
export const GENERIC_EXAMPLES = [
  "What were net sales last week?",
  "Which products sold the most this month?",
  "How many orders did we get yesterday?",
];

/** Only when there is no capability data to read the brand's areas from. */
export const DEFAULT_AREAS = ["sales", "products", "customers", "discounts", "traffic"];

export type GreetingKind = "connected" | "back";

export interface Welcome {
  /** Plain-text form: the greeting with the starters as bullets. */
  text: string;
  /** Interactive form: the greeting as the body, the starters as tappable rows. */
  list: InteractiveList | null;
}

export interface GreetingParts {
  brandName: string | null;
  /** What the brand's data can answer, one word each; null = DEFAULT_AREAS. */
  areas?: string[] | null;
  /** "7 Oct" — how far the data reaches; null drops the clause. */
  dataAsOf?: string | null;
  /** The brand's own starter questions; empty = GENERIC_EXAMPLES. */
  examples?: string[] | null;
}

const FOLLOW_UPS = "Follow-ups like _“and last week?”_ work. Send *new* to start fresh.";

export function buildGreeting(kind: GreetingKind, parts: GreetingParts): Welcome {
  const own = (parts.examples ?? []).map((q) => (typeof q === "string" ? q.replace(/\s+/g, " ").trim() : "")).filter(Boolean);
  const shown = (own.length ? own : GENERIC_EXAMPLES).slice(0, WELCOME_EXAMPLES);
  const name = parts.brandName?.trim();
  const who = name ? `${name}'s` : "your store's";
  const areas = parts.areas?.length ? parts.areas : DEFAULT_AREAS;
  const asOf = parts.dataAsOf?.trim();
  const opener = kind === "connected" ? `👋 Hi, I'm ${who} analytics agent — you're connected.` : `👋 Welcome back — I'm ${who} analytics agent.`;
  const intro =
    `${opener}\n` +
    `Ask me anything about your store in plain English: ${joinList(areas)}. ` +
    `I pull the real numbers from your Shopify data${asOf ? ` (up to ${asOf})` : ""}.`;
  return {
    text: `${intro}\n\nTry one of these:\n${shown.map((q) => `• ${q}`).join("\n")}\n\n${FOLLOW_UPS}`,
    list: buildFollowUpList(shown, {
      body: `${intro}\n\nReply with your own question, or tap *Examples* to try one.\n\n${FOLLOW_UPS}`,
      button: "Examples",
    }),
  };
}

/** The starter questions, the one source both greetings use: the brand's WhatsApp presets (null on any failure). */
export function greetingExamples(): string[] | null {
  try {
    return presetQuestions("whatsapp");
  } catch (err) {
    logger.warn({ err }, "whatsapp-cloud: greeting starters unavailable — generic ones");
    return null;
  }
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * The greeting for the brand in context (runWithBrand). Never throws: every
 * part falls back on its own (generic starters, fixed areas, no date).
 * `override` lets the DM handler pass what its brand intro already holds.
 */
export function brandGreeting(kind: GreetingKind, override: { brandName?: string | null; areas?: string[] | null } = {}): Welcome {
  const brandName = override.brandName?.trim() || safely(() => getBrand()?.brand.display_name?.trim() || null, null);
  const areas = override.areas?.length ? override.areas : safely(() => capabilityAreas(getCapabilities()), null);
  const dataAsOf = safely(() => {
    const f = currentFreshness();
    return f ? dataAsOfShort(f) : null;
  }, null);
  return buildGreeting(kind, { brandName, areas, dataAsOf, examples: greetingExamples() });
}

/** The connect welcome for the brand in context. */
export function brandWelcome(): Welcome {
  return brandGreeting("connected");
}

/** Send the greeting as one message: the tappable list when allowed, else text. True when it went out. */
export async function sendWelcome(sender: CloudSender, to: string, welcome: Welcome, interactiveOk: boolean): Promise<boolean> {
  if (interactiveOk && welcome.list && sender.sendInteractive) {
    const res = await sender.sendInteractive(to, welcome.list);
    if (res.ok) return true;
    logger.warn({ to: maskPhone(to), error: res.error }, "whatsapp-cloud: welcome list not sent — sending text");
  }
  const res = await sender.sendText(to, welcome.text);
  if (!res.ok) logger.warn({ to: maskPhone(to), error: res.error }, "whatsapp-cloud: welcome not sent");
  return res.ok;
}
