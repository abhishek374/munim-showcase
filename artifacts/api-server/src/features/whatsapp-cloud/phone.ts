/**
 * Phone-number normalisation for the Cloud API DM allowlist.
 *
 * Pure — no database, no network, no env. This is the single definition of
 * "the same number", and both sides of the allowlist comparison must go
 * through it: the admin who types "+91 98765 43210" into the allowlist and
 * Meta, which delivers `from: "919876543210"`, have to land on one key or the
 * lookup silently misses and a legitimate sender is treated as a stranger.
 */

/** Digits only, country code first, no '+' — the shape Meta's `from` uses. */
export type NormalisedPhone = string;

/** ITU E.164: at most 15 digits including the country code. Below ~8 is not a
 *  reachable international number, and accepting short strings would let a
 *  typo'd allowlist entry match a large set of real numbers. */
const MIN_DIGITS = 8;
const MAX_DIGITS = 15;

/**
 * Normalise a phone number to the allowlist key, or null when it cannot be one.
 *
 * Returning null rather than a best-effort string is deliberate: this value
 * decides who is allowed to ask Munim questions, so "I could not confidently
 * parse this" must be distinguishable from "here is a number", and a caller
 * that forgets to check gets a type error rather than a permissive default.
 */
export function normalisePhone(raw: string | null | undefined): NormalisedPhone | null {
  if (typeof raw !== "string") return null;

  let digits = raw.replace(/\D+/g, "");

  // "00" is the international access prefix in most of the world and means
  // exactly what a leading "+" means. Meta never sends it, but an admin
  // pasting a number from a contact card might.
  if (digits.startsWith("00")) digits = digits.slice(2);

  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return null;
  return digits;
}

/**
 * Last four digits, for logs.
 *
 * Inbound numbers are personal data and the bot logs every unrecognised
 * sender (see the Q6 default in dm-handler.ts), so the log would otherwise
 * accumulate a list of full phone numbers of people who messaged the
 * business. Four digits is enough for the founder to recognise his own number
 * in a log line while triaging, and not enough to reconstruct a stranger's.
 */
export function maskPhone(phone: string | null | undefined): string {
  if (typeof phone !== "string" || phone.length === 0) return "unknown";
  const digits = phone.replace(/\D+/g, "");
  if (digits.length <= 4) return `***${digits}`;
  return `***${digits.slice(-4)}`;
}
