/**
 * WhatsApp Cloud API interactive messages — clickable follow-ups.
 *
 * Pure: builders that turn an answer's follow-ups and choices into Graph API
 * `interactive` payloads, the codec for the reply ids those payloads carry,
 * and the 24-hour customer-service-window check. No I/O.
 *
 * Shapes and limits from Meta's docs (checked 4-Oct-2026):
 *   list    — body ≤4096, button label ≤20, section title ≤24, ≤10 rows in
 *             total, row title ≤24, row description ≤72, row id ≤200.
 *   buttons — body ≤1024, ≤3 reply buttons, title ≤20, id ≤256.
 *   Inbound: messages[].type "interactive" with interactive.type
 *   "list_reply" { id, title, description } or "button_reply" { id, title }.
 *
 * A free-form (non-template) message — interactive included — may only be
 * sent within 24 hours of the user's last inbound message. Every send here
 * answers an inbound message, but the window is still checked against that
 * message's own timestamp, and anything outside it (or with no timestamp)
 * goes out as plain text instead.
 *
 * The reply ids carry what the tap stands for, so the inbound side needs no
 * stored state: "q:<question>" for a suggested question, "a:<answer>" for a
 * choice. A tapped row is answered exactly as if the user had typed the
 * question, on the same thread.
 */

export const LIST_MAX_ROWS = 10;
export const LIST_ROW_TITLE_MAX = 24;
export const LIST_ROW_DESC_MAX = 72;
export const LIST_ROW_ID_MAX = 200;
export const LIST_BUTTON_MAX = 20;
export const LIST_SECTION_TITLE_MAX = 24;
export const LIST_BODY_MAX = 4096;
export const BUTTONS_MAX = 3;
export const BUTTON_TITLE_MAX = 20;
export const BUTTON_ID_MAX = 256;
export const BUTTONS_BODY_MAX = 1024;

/** WhatsApp's customer-service window. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface InteractiveList {
  type: "list";
  body: { text: string };
  action: {
    button: string;
    sections: { title: string; rows: { id: string; title: string; description?: string }[] }[];
  };
}

export interface InteractiveButtons {
  type: "button";
  body: { text: string };
  action: { buttons: { type: "reply"; reply: { id: string; title: string } }[] };
}

export type InteractivePayload = InteractiveList | InteractiveButtons;

const QUESTION_PREFIX = "q:";
const ANSWER_PREFIX = "a:";

/** Clip to `max` characters, at a word boundary when one is near, with an ellipsis. */
export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const room = t.slice(0, max - 1);
  const space = room.lastIndexOf(" ");
  const cut = space >= max * 0.5 ? room.slice(0, space) : room;
  return `${cut.replace(/[\s,;:.-]+$/, "")}…`;
}

/** A message body: like clip, but line breaks survive (a list body may be a short multi-line greeting). */
function clipBody(text: string, max: number): string {
  const t = text
    .split("\n")
    .map((l) => l.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length <= max ? t : clip(t, max);
}

/** A row's short title: the question without its trailing "?", clipped. */
function rowTitle(question: string): string {
  return clip(question.replace(/\?+$/, ""), LIST_ROW_TITLE_MAX);
}

/**
 * Suggested questions → an interactive list, or null when there are none.
 * Row title = the question shortened; description = the question (clipped
 * to 72); id = "q:" + the full question (clipped to the 200-char id limit).
 */
export function buildFollowUpList(
  questions: string[],
  opts: { body?: string; button?: string; sectionTitle?: string } = {},
): InteractiveList | null {
  const seen = new Set<string>();
  const rows: InteractiveList["action"]["sections"][number]["rows"] = [];
  for (const raw of questions) {
    const q = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
    if (!q) continue;
    const id = `${QUESTION_PREFIX}${clip(q, LIST_ROW_ID_MAX - QUESTION_PREFIX.length)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, title: rowTitle(q), description: clip(q, LIST_ROW_DESC_MAX) });
    if (rows.length === LIST_MAX_ROWS) break;
  }
  if (!rows.length) return null;
  return {
    type: "list",
    body: { text: clipBody(opts.body ?? "Reply with your own question, or tap a suggested one below.", LIST_BODY_MAX) },
    action: {
      button: clip(opts.button ?? "Suggestions", LIST_BUTTON_MAX),
      sections: [{ title: clip(opts.sectionTitle ?? "Suggested questions", LIST_SECTION_TITLE_MAX), rows }],
    },
  };
}

/**
 * Up to three choices → reply buttons, or null when there are fewer than two
 * or more than three. The id carries the choice's full text; the title is the
 * choice clipped to 20.
 */
export function buildReplyButtons(body: string, choices: string[]): InteractiveButtons | null {
  const clean = [...new Set(choices.map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean))];
  if (clean.length < 2 || clean.length > BUTTONS_MAX) return null;
  return {
    type: "button",
    body: { text: clip(body, BUTTONS_BODY_MAX) },
    action: {
      buttons: clean.map((c) => ({
        type: "reply" as const,
        reply: { id: `${ANSWER_PREFIX}${clip(c, BUTTON_ID_MAX - ANSWER_PREFIX.length)}`, title: clip(c, BUTTON_TITLE_MAX) },
      })),
    },
  };
}

/**
 * What a tapped row or button stands for, as the text the user "said".
 * "q:<question>" / "a:<answer>" → the carried text; any other id (a payload
 * from before this codec, or someone else's) → the visible title, else the id.
 */
export function resolveInteractiveReply(id: string | undefined, title: string | undefined): string | null {
  if (id?.startsWith(QUESTION_PREFIX) && id.length > QUESTION_PREFIX.length) return id.slice(QUESTION_PREFIX.length).trim();
  if (id?.startsWith(ANSWER_PREFIX) && id.length > ANSWER_PREFIX.length) return id.slice(ANSWER_PREFIX.length).trim();
  const t = title?.trim();
  if (t) return t;
  const i = id?.trim();
  return i ? i : null;
}

/**
 * True when a reply to an inbound message sent at `timestamp` (Meta's unix
 * seconds, as a string) is still inside the 24-hour window. A missing or
 * unreadable timestamp is treated as outside: plain text always delivers.
 */
export function withinServiceWindow(timestamp: string | undefined, now: Date): boolean {
  const secs = Number(timestamp);
  if (!timestamp || !Number.isFinite(secs) || secs <= 0) return false;
  const age = now.getTime() - secs * 1000;
  return age >= -5 * 60 * 1000 && age < SERVICE_WINDOW_MS;
}

// ── Choices in an answer ─────────────────────────────────────────────────────

/** Sentences, keeping decimals intact. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const OPTIONS_RE =
  /^(?:(?:so|or|also),?\s+)?(?:did you mean|do you mean|do you want(?: me to (?:use|show))?|would you like(?: me to (?:use|show))?|should i (?:use|show)|shall i (?:use|show)|is it|was it)\s+(.+?)\?$/i;
const YES_NO_RE =
  /^(?:(?:so|or|also),?\s+)?(?:do you want(?: me)? to|would you like(?: me)? to|shall i|should i|want me to|is that what you meant|is that right|did you mean|do you mean|are you asking)\b.*\?$/i;

/**
 * The choice an answer's LAST sentence asks the owner to make, or null.
 *   "Did you mean net sales or gross sales?" → ["Net sales", "Gross sales"]
 *   "Should I use calendar weeks instead?"   → ["Yes", "No"]
 * Options are taken only when there are 2–3 of them, each short enough for a
 * button title (20); otherwise a yes/no question still gets Yes / No.
 */
export function detectChoices(answer: string): { question: string; choices: string[] } | null {
  const last = sentences(typeof answer === "string" ? answer.trim() : "").at(-1)?.replace(/^[*_]+|[*_]+$/g, "");
  if (!last || !last.endsWith("?")) return null;
  const m = OPTIONS_RE.exec(last);
  if (m) {
    const parts = m[1]!
      .replace(/^(?:me\s+)?to\s+(?:see|use|show|look at|go with)\s+/i, "")
      .split(/\s*,\s*(?:or\s+)?|\s+or\s+/i)
      .map((p) => p.replace(/^(?:the|a|an)\s+/i, "").replace(/[“”"']/g, "").trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.length <= BUTTONS_MAX && parts.every((p) => p.length <= BUTTON_TITLE_MAX)) {
      return { question: last, choices: parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)) };
    }
  }
  if (YES_NO_RE.test(last)) return { question: last, choices: ["Yes", "No"] };
  return null;
}
