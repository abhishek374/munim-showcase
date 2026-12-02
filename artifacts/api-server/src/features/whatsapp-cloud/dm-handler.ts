/**
 * One inbound WhatsApp DM -> one Ask Munim answer -> one outbound reply.
 *
 * This is the module the plan calls C2, and D5 is the reason it exists at all:
 * it deliberately does NOT build on features/whatsapp/inbound.ts, whose group
 * handler calls `askQuestion(question)` bare — no history, no summary, no
 * active context, so every question is answered in isolation. A DM is a
 * conversation, and the context assembly below is the same sequence
 * features/ask/routes/ask.ts performs for the web, minus the parts that are
 * genuinely HTTP (SSE, attachments, board/pulse proposals, `/createskill`).
 *
 * Deliberately duplicated rather than shared, for now. The plan's A1 task is
 * to extract that assembly into a `conversation-context.ts` both callers use;
 * until it lands, one caller reaching into the other's Express handler would
 * be worse than two readable copies. When A1 lands, this function's body
 * becomes `assembleContext -> recordUserTurn -> askQuestion -> recordAnswer`
 * and the block marked below disappears.
 *
 * Every dependency is injected so the tests can drive the whole flow with
 * fakes and no database, no Gemini key and no WhatsApp number.
 */
import { brandMode, runWithBrand } from "../../lib/brand-context.js";
import { brandForDmUser, NOT_LINKED_REPLY, shouldSendNotLinked } from "../whatsapp/brand-routing.js";
import { logger } from "../../lib/logger.js";
import {
  ACTIVE_CONTEXT_MAX_ANSWERS,
  askQuestion,
  buildActiveContextBlock,
  type AskResult,
} from "../ask/ask-service.js";
import { withoutStandingContext } from "../ask/standing-context.js";
import type { ConversationTurn } from "../ask/planner.js";
import { rollConversationMemory } from "../ask/conversation-memory.js";
import { loadDurableMemoryBlock, scheduleThreadMemoryFold } from "../ask/persona-memory.js";
import { emptyPersona, renderPersonaForUser } from "../ask/persona-memory-core.js";
import { clearUserMemory, getUserMemory } from "../ask/user-memory-store.js";
import {
  appendMessage,
  getMessages,
  getOwnedThread,
  startBackgroundThread,
  type AttachmentMeta,
  type StoredMessage,
} from "../ask/conversation-store.js";
import {
  clearActiveThread,
  resolveIdentity,
  setActiveThread,
  type ResolvedIdentity,
} from "./identity-store.js";
import { renderAnswerForWhatsApp, renderFollowUpsForWhatsApp } from "./render.js";
import { hasVisual, renderAnswerImage } from "./render-image.js";
import { startProgressNotices } from "./progress-notice.js";
import { maskPhone } from "./phone.js";
import { relayToD2c, type RelayFn } from "./d2c-relay.js";
import { brandGreeting, brandWelcome, sendWelcome } from "./welcome.js";
import type { CloudSender } from "./cloud-client.js";
import { markConnectedSent, openInboundExchange } from "../../lib/delivery-gate.js";
import type {
  InboundAudioMessage,
  InboundImageMessage,
  InboundTextMessage,
} from "./inbound-parse.js";
import type { MediaDownloader } from "./media-client.js";
import { getBrand } from "../../lib/brand-profile.js";
import { currentFreshness, dataAsOfShort } from "../../lib/freshness.js";
import type { LlmUsage } from "../ask/llm-usage.js";
import { decide, quickRepliesEnabled, scoreMessage, type QuickDecision, type RouteCall, type RouteInput } from "./quick-router.js";
import {
  ACK_LIBRARY,
  HOLDING_LIBRARY,
  correctionHolding,
  pickVariant,
  staticEntry,
  todayIst,
  type AckKind,
  type HoldingKind,
  type QuickReplyContext,
} from "./quick-replies-library.js";
import {
  cancelRun,
  combineCorrection,
  correctRun,
  finishRun,
  inFlight,
  nextVariantIndex,
  startRun,
  staticVariantIndex,
  takeHoldingSlot,
  type InFlightRun,
  type QueuedQuestion,
} from "./in-flight.js";
import { getCapabilities } from "../../lib/capabilities.js";
import { capabilityAreas, capabilitySentence, capabilitySuggestions } from "../ask/capability-honesty.js";
import { presetQuestions } from "../ask/preset-questions.js";
import {
  buildFollowUpList,
  buildReplyButtons,
  detectChoices,
  withinServiceWindow,
  type InteractivePayload,
} from "./interactive.js";
// TYPE-ONLY, and deliberately so: transcribe.ts and read-image.ts both import
// the Gemini singleton, which throws at import time when no key is configured.
// A value import here would drag that into every test that imports this
// module. Both are injected instead (see AudioDmHandlerDeps /
// ImageDmHandlerDeps), so the only place that loads them for real is routes.ts.
import type { Transcriber } from "./transcribe.js";
import type { ImageReader } from "./read-image.js";
// Type-only for a different reason: image-store.ts pulls in the S3 client and
// features/ask/attachments.ts (and with it `xlsx`). Injected, so a test that
// answers a photo never touches object storage.
import type { ImageStasher } from "./image-store.js";
import {
  classifySender,
  composeImageQuestion,
  decideThread,
  parseDmCommand,
  heardEchoText,
  seenEchoText,
  AUDIO_TOO_LARGE_TEXT,
  AUDIO_UNAVAILABLE_TEXT,
  AUDIO_UNCLEAR_TEXT,
  DM_CONTEXT_KIND,
  capabilitiesText,
  GREETING_TEXT,
  d2cVerifyCode,
  helpText,
  type BrandIntro,
  IMAGE_TOO_LARGE_TEXT,
  IMAGE_UNAVAILABLE_TEXT,
  IMAGE_UNCLEAR_TEXT,
} from "./dm-core.js";

/** What the caller injects. Defaults are the real implementations. */
export interface DmHandlerDeps {
  sender: CloudSender;
  resolveIdentity?: (phone: string) => Promise<ResolvedIdentity | null>;
  /** Multi-brand: the brand a resolved user is answered as (default: users.brand_id, features/whatsapp/brand-routing.ts). Null = not on this deployment. */
  resolveBrand?: (userId: string) => Promise<string | null>;
  setActiveThread?: (identityId: string, threadId: string) => Promise<void>;
  clearActiveThread?: (identityId: string) => Promise<void>;
  ask?: typeof askQuestion;
  now?: () => Date;
  /** Overrides the idle window; for tests. */
  idleMs?: number;
  /**
   * Durable memory (persona-memory.ts). `foldThreadMemory` is fired once for
   * a thread being LEFT BEHIND (idle timeout or "new"); `loadDurableMemory`
   * is the per-ask row read; the last two back the memory/forget commands.
   */
  foldThreadMemory?: (userId: string, threadId: string) => void;
  loadDurableMemory?: (userId: string) => Promise<string | undefined>;
  getUserMemory?: typeof getUserMemory;
  clearUserMemory?: typeof clearUserMemory;
  /**
   * The brand's capability-driven introduction (greeting, help, "do you have
   * access" answers). Null = legacy wording. Defaults to capabilities.json via
   * defaultBrandIntro.
   */
  brandIntro?: () => BrandIntro | null;
  /**
   * A text from a number with no enabled identity goes to d2c's WhatsApp page
   * (d2c-relay.ts), which may verify and link it. Default: relayToD2c, which is
   * off (null, nothing sent) unless WHATSAPP_RELAY_URL and _SECRET are set.
   */
  relayUnknown?: RelayFn;
  /**
   * WhatsApp quick replies (docs/features/whatsapp-quick-replies.md). `quickReplies`
   * overrides the WA_QUICK_REPLIES flag (tests); `quickRoute` replaces the Jev
   * router; `recordQuickUsage` replaces the ledger write; `quickContext` the
   * live values (brand, IST date, data-as-of).
   */
  quickReplies?: boolean;
  quickRoute?: (input: RouteInput) => Promise<RouteCall>;
  recordQuickUsage?: (label: string, usage: LlmUsage[], ms: number) => void;
  quickContext?: () => QuickReplyContext;
}

/** The introduction capabilities.json supports, or null in legacy mode. */
export function defaultBrandIntro(): BrandIntro | null {
  const caps = getCapabilities();
  const brandName = getBrand()?.brand.display_name ?? null;
  const sentence = capabilitySentence(caps, brandName);
  if (!sentence) return null;
  // The shared preset helper (ask/preset-questions.ts): the brand's own sample
  // questions and the built-in set, each mapped to a computable metric.
  const presets = presetQuestions("whatsapp");
  return { brandName, sentence, suggestions: presets?.length ? presets : capabilitySuggestions(caps), areas: capabilityAreas(caps) };
}

/**
 * What an inbound VOICE NOTE additionally needs.
 *
 * Both are required rather than defaulted. A default would mean this module
 * imports the real downloader and the real Gemini transcriber, which is both
 * an import-time credential dependency (see the `Transcriber` import above)
 * and a way for a test that forgot to pass a fake to quietly reach the
 * network. Requiring them makes the wiring visible in routes.ts and
 * un-forgettable in tests.
 */
export interface AudioDmHandlerDeps extends DmHandlerDeps {
  media: MediaDownloader;
  transcribe: Transcriber;
}

/**
 * What an inbound PHOTO additionally needs.
 *
 * All three required, for the same reasons as AudioDmHandlerDeps: defaulting
 * them would mean this module imports the real downloader, the real Gemini
 * reader and the real S3 client, and would let a test that forgot a fake reach
 * the network. `stashImage` is a collaborator rather than an inline call for
 * the third reason too — it is the ONE step here that is allowed to fail
 * without failing the turn, and a named seam makes that testable.
 */
export interface ImageDmHandlerDeps extends DmHandlerDeps {
  media: MediaDownloader;
  readImage: ImageReader;
  stashImage: ImageStasher;
}

export type DmOutcome =
  | { kind: "ignored"; reason: "not-allowlisted" }
  | { kind: "relayed"; verified: true }
  | { kind: "command"; command: string }
  | { kind: "answered"; threadId: string; parts: number }
  | { kind: "failed"; reason: string };

/**
 * Handle one inbound text message.
 *
 * Never throws. It is called after the webhook has already returned 200 (Meta
 * retries anything else, which for a message that reliably crashes the
 * handler means an infinite redelivery loop), so there is no caller left to
 * catch anything — every failure has to become a logged outcome and, where
 * the sender is known, an honest reply.
 */
export async function handleInboundDm(
  message: InboundTextMessage,
  deps: DmHandlerDeps,
): Promise<DmOutcome> {
  const gate = await resolveAllowlistedSender(message, deps, message.text);
  if (!gate.ok) return gate.outcome;

  // d2c's own "hi, code K7M2QX" from a number that is already linked: never a
  // question. Reply in code (no LLM) and still relay it, so d2c can mark its
  // waiting row Connected (d2c verifies by code + sender's number). The relay
  // runs inside an inbound exchange marked "connected sent", so d2c's /link
  // callback never sends a second "connected" (8-Oct-2026).
  if (d2cVerifyCode(message.text) !== null) {
    return runWithBrand(gate.brandId, () => answerKnownVerify(message, deps));
  }

  return runWithBrand(gate.brandId, () => answerQuestion(gate.identity, message, message.text.trim(), deps));
}

async function answerKnownVerify(message: InboundTextMessage, deps: DmHandlerDeps): Promise<DmOutcome> {
  const interactiveOk = withinServiceWindow(message.timestamp, (deps.now ?? (() => new Date()))());
  // One "connected" per exchange: this reply is it, and the exchange records
  // that, so /link (called back while the relay below is in flight) stays quiet.
  const closeExchange = openInboundExchange(message.from);
  let relayed: Awaited<ReturnType<RelayFn>> | null = null;
  try {
    const sent = await sendWelcome(deps.sender, message.from, brandWelcome(), interactiveOk).catch(() => false);
    if (sent) markConnectedSent(message.from);
    relayed = await (deps.relayUnknown ?? relayToD2c)({
      from: message.from,
      ...(message.toNumber ? { to: message.toNumber } : {}),
      text: message.text,
    }).catch(() => null);
  } finally {
    closeExchange();
  }
  logger.info(
    { from: maskPhone(message.from), wamid: message.wamid, verified: relayed?.verified ?? null },
    "whatsapp-cloud: known sender sent d2c's verification text — fixed reply, relayed, no Ask",
  );
  return { kind: "command", command: "d2c-verify" };
}

/**
 * Handle one inbound voice note (or shared audio file).
 *
 * The whole point of this function is how little of it there is: it turns
 * audio into a string and then hands that string to `answerQuestion`, the
 * exact function a typed message goes through. Identity, commands, thread
 * continuity, progress pings, rendering and persistence are therefore not
 * re-implemented here and cannot drift from the text path — a transcribed "hi"
 * hits the same greeting branch a typed "hi" does.
 *
 * ORDER MATTERS. Identity is resolved FIRST, before the media is downloaded
 * and before Gemini is called. Two reasons, and the first is the important
 * one: a stranger must get silence (Q6), so no failure reply can be reachable
 * before we know who is asking. The second is that it stops an unrecognised
 * number from spending download bandwidth and model tokens by sending audio.
 *
 * Never throws, for the same reason as handleInboundDm.
 */
export async function handleInboundAudioDm(
  message: InboundAudioMessage,
  deps: AudioDmHandlerDeps,
): Promise<DmOutcome> {
  const gate = await resolveAllowlistedSender(message, deps);
  if (!gate.ok) return gate.outcome;

  logger.info(
    { from: maskPhone(message.from), wamid: message.wamid, voice: message.voice },
    "whatsapp-cloud: inbound audio — transcribing",
  );

  let question: string;
  try {
    const media = await deps.media.download(message.mediaId);
    if (!media.ok) {
      // Past the identity gate, so a reply is owed. Silence here would look
      // like the bot ignoring a voice note it had in fact received.
      await sendAll(deps.sender, message.from, [
        media.reason === "too-large" ? AUDIO_TOO_LARGE_TEXT : AUDIO_UNAVAILABLE_TEXT,
      ]);
      return { kind: "failed", reason: `audio-${media.reason}` };
    }

    const transcript = await deps.transcribe({ bytes: media.bytes, mimeType: media.mimeType });
    if (!transcript.ok) {
      // "empty", "unsupported-format" and "error" all collapse into one
      // message on purpose: the user can act on exactly one thing — say it
      // again, or type it — and naming the internal step that failed would be
      // noise dressed up as detail. The distinction is kept in the outcome and
      // the log.
      await sendAll(deps.sender, message.from, [AUDIO_UNCLEAR_TEXT]);
      return { kind: "failed", reason: `transcription-${transcript.reason}` };
    }

    question = transcript.text.trim();
    // transcribeAudio already rejects an empty transcript, but an all-
    // whitespace one would survive that check and reach the planner as an
    // empty ask — whose fallback is a full data digest, which is exactly the
    // "the bot ignored me" behaviour the greeting branch was added to kill.
    if (question.length === 0) {
      await sendAll(deps.sender, message.from, [AUDIO_UNCLEAR_TEXT]);
      return { kind: "failed", reason: "transcription-empty" };
    }
  } catch (err) {
    // Belt and braces. Both collaborators promise never to reject, but this
    // function's own never-throws contract is what stops Meta from redelivering
    // forever, and it should not rest on someone else keeping theirs.
    logger.error(
      { err, from: maskPhone(message.from), wamid: message.wamid },
      "whatsapp-cloud: voice note handling threw",
    );
    await sendAll(deps.sender, message.from, [AUDIO_UNCLEAR_TEXT]).catch(() => {
      /* the send is the last thing that can fail; nothing left to do */
    });
    return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  // Echo before answering. This is the acknowledgement that the note landed,
  // and the evidence that makes a mis-transcribed answer explicable rather
  // than baffling. Best-effort: if the echo fails to send, the answer is still
  // worth attempting.
  await sendAll(deps.sender, message.from, [heardEchoText(question)]);

  return runWithBrand(gate.brandId, () => answerQuestion(gate.identity, message, question, deps, { ack: false }));
}

/**
 * Handle one inbound photo, with or without a caption.
 *
 * Same shape as the audio handler and for the same reasons: turn the media
 * into a question, then hand that question to `answerQuestion`, the exact
 * function a typed message goes through. Commands, thread continuity, progress
 * pings, rendering and persistence are therefore not re-implemented and cannot
 * drift.
 *
 * ORDER MATTERS, identically and non-negotiably: identity is resolved FIRST,
 * before the download, before Gemini, before object storage. A stranger must
 * get silence (Q6), so no failure reply can be reachable before we know who is
 * asking — and an unrecognised number must not be able to spend bandwidth,
 * model tokens or storage by sending a picture.
 *
 * WHERE IT DIVERGES FROM AUDIO, and why. A voice note becomes a transcript and
 * the audio is then thrown away — the words ARE the question, losing nothing.
 * A photo is not like that: the picture carries more than any description of
 * it, so this path feeds the model BOTH.
 *
 *   · `readImage` produces a text reading, which is what the question is built
 *     around. This is for the PLANNER, which is text-only (planner.ts) and
 *     would otherwise have nothing at all to plan from.
 *   · `stashImage` puts the actual bytes where the ask pipeline's existing
 *     attachment replay can reach them, so the ANSWER model sees the pixels —
 *     the same inline-base64 path a web upload takes — and so a follow-up two
 *     turns later still has the photo in its history.
 *
 * The second is best-effort ON PURPOSE. If object storage is down the answer
 * still runs, grounded on the reading; the user loses fidelity, not their
 * answer. The first is not optional: without it there is no question.
 *
 * Never throws, for the same reason as handleInboundDm.
 */
export async function handleInboundImageDm(
  message: InboundImageMessage,
  deps: ImageDmHandlerDeps,
): Promise<DmOutcome> {
  const gate = await resolveAllowlistedSender(message, deps);
  if (!gate.ok) return gate.outcome;

  logger.info(
    { from: maskPhone(message.from), wamid: message.wamid, captioned: Boolean(message.caption) },
    "whatsapp-cloud: inbound photo — reading",
  );

  let question: string;
  let seen: string;
  let attachments: AttachmentMeta[] = [];
  try {
    const media = await deps.media.download(message.mediaId);
    if (!media.ok) {
      // Past the identity gate, so a reply is owed. Silence here would look
      // like the bot ignoring a photo it had in fact received.
      await sendAll(deps.sender, message.from, [
        media.reason === "too-large" ? IMAGE_TOO_LARGE_TEXT : IMAGE_UNAVAILABLE_TEXT,
      ]);
      return { kind: "failed", reason: `image-${media.reason}` };
    }

    const read = await deps.readImage({ bytes: media.bytes, mimeType: media.mimeType });
    if (!read.ok) {
      // "empty", "unsupported-format" and "error" collapse into one message,
      // same reasoning as the audio path: the user can act on exactly one
      // thing — send a clearer photo, or type it — and naming the internal
      // step that failed would be noise dressed as detail. The distinction
      // survives in the outcome and the log.
      await sendAll(deps.sender, message.from, [IMAGE_UNCLEAR_TEXT]);
      return { kind: "failed", reason: `image-read-${read.reason}` };
    }

    seen = read.seen;
    question = composeImageQuestion(message.caption, seen);

    // Best-effort, and the only step in this function allowed to fail
    // quietly. stashInboundImage already swallows its own errors and returns
    // null; the catch is for a fake or a future implementation that does not.
    const stashed = await deps.stashImage(gate.identity.userId, media, message.wamid).catch(
      (err: unknown) => {
        logger.warn({ err, wamid: message.wamid }, "whatsapp-cloud: photo stash threw — answering without it");
        return null;
      },
    );
    if (stashed) attachments = [stashed];
  } catch (err) {
    // Belt and braces, exactly as in the audio handler: this function's own
    // never-throws contract is what stops Meta redelivering forever, and it
    // should not rest on a collaborator keeping theirs.
    logger.error(
      { err, from: maskPhone(message.from), wamid: message.wamid },
      "whatsapp-cloud: photo handling threw",
    );
    await sendAll(deps.sender, message.from, [IMAGE_UNCLEAR_TEXT]).catch(() => {
      /* the send is the last thing that can fail; nothing left to do */
    });
    return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  // Echo before answering — what Munim SAW, not what the user sent. The photo
  // is already on their screen; Munim's reading of it is not, and a misreading
  // is otherwise invisible behind a confident answer. See seenEchoText.
  await sendAll(deps.sender, message.from, [seenEchoText(seen)]);

  return runWithBrand(gate.brandId, () => answerQuestion(gate.identity, message, question, deps, { attachments }));
}

// ── The shared gate and the shared pipeline ───────────────────────────────────

type SenderGate =
  | { ok: true; identity: ResolvedIdentity; brandId: string }
  | { ok: false; outcome: DmOutcome };

/**
 * Who is this, and are they allowed to reach the LLM at all?
 *
 * Extracted so text and audio cannot answer that question differently. The
 * bug this shape prevents is a real one: an audio path that resolved identity
 * *after* transcription would hand a stranger a "couldn't make that out"
 * reply, quietly turning the Q6 silence rule off for anyone who sends a voice
 * note instead of typing.
 */
async function resolveAllowlistedSender(
  message: { from: string; wamid: string; toNumber?: string },
  deps: DmHandlerDeps,
  /** Typed text only: what an unknown sender's message is relayed to d2c with. */
  relayText?: string,
): Promise<SenderGate> {
  const resolve = deps.resolveIdentity ?? resolveIdentity;

  let identity: ResolvedIdentity | null = null;
  try {
    identity = await resolve(message.from);
  } catch (err) {
    // A database blip must not be read as "this number is not allowed" and
    // then logged as a stranger — that would make a real outage look like an
    // access-control event in the log.
    logger.error({ err, from: maskPhone(message.from) }, "whatsapp-cloud: identity lookup failed");
    return { ok: false, outcome: { kind: "failed", reason: "identity-lookup-failed" } };
  }

  const verdict = classifySender(identity);
  if (verdict.kind === "ignore") {
    // An unknown number's "hi" may be a person d2c's WhatsApp page is waiting
    // for. d2c verifies it (its code, its own number, this agent number) and
    // links it through POST /whatsapp-cloud/link, which sends the "connected"
    // reply — so a verified relay sends nothing more here. Anything else falls
    // through to exactly today's behaviour.
    if (relayText !== undefined) {
      // d2c calls back /link while this relay is in flight; the open exchange
      // is what lets that "connected" reply to this same sender pass
      // WHATSAPP_TEST_ALLOWLIST (link-routes.ts, delivery-gate.ts).
      const closeExchange = openInboundExchange(message.from);
      const relayed = await (deps.relayUnknown ?? relayToD2c)({
        from: message.from,
        ...(message.toNumber ? { to: message.toNumber } : {}),
        text: relayText,
      })
        .catch(() => null)
        .finally(closeExchange);
      if (relayed?.verified) {
        logger.info({ from: maskPhone(message.from), wamid: message.wamid }, "whatsapp-cloud: unknown sender verified on d2c — linked");
        return { ok: false, outcome: { kind: "relayed", verified: true } };
      }
    }
    // Multi-brand: a number linked to no Munim user gets ONE polite reply a
    // day that names no brand and carries no data (NOT_LINKED_REPLY), so the
    // person knows to ask for access; everything else stays silent.
    if (brandMode() === "multi" && shouldSendNotLinked(`dm:${message.from}`)) {
      await sendAll(deps.sender, message.from, [NOT_LINKED_REPLY]).catch(() => {});
    }
    // Q6 default: log, do NOT reply. See classifySender for why. The number is
    // masked because this line fires for every stranger who messages the
    // business number and would otherwise become a list of their numbers.
    logger.info(
      { from: maskPhone(message.from), wamid: message.wamid, reason: verdict.reason },
      "whatsapp-cloud: inbound from an unrecognised number — ignored, no reply sent",
    );
    return { ok: false, outcome: { kind: "ignored", reason: verdict.reason } };
  }

  // Multi-brand: the user's brand (users.brand_id) — the only brand this
  // sender is ever answered as. A user whose brand is not on this deployment
  // gets the same not-linked reply as a stranger, and no data.
  let brandId: string | null;
  try {
    brandId = await (deps.resolveBrand ?? brandForDmUser)(identity!.userId);
  } catch (err) {
    logger.error({ err, from: maskPhone(message.from) }, "whatsapp-cloud: brand lookup failed");
    return { ok: false, outcome: { kind: "failed", reason: "identity-lookup-failed" } };
  }
  if (!brandId) {
    logger.warn({ from: maskPhone(message.from), userId: identity!.userId }, "whatsapp-cloud: sender's brand is not on this deployment — not answered");
    if (shouldSendNotLinked(`dm:${message.from}`)) await sendAll(deps.sender, message.from, [NOT_LINKED_REPLY]).catch(() => {});
    return { ok: false, outcome: { kind: "ignored", reason: "not-allowlisted" } };
  }
  return { ok: true, identity: identity!, brandId };
}

/**
 * One question from a known sender -> one answer.
 *
 * Everything after identity: commands, thread routing, context assembly, the
 * model call with its progress pings, rendering, sending and persistence.
 * Typed text and transcribed audio both arrive here, which is what makes them
 * the same feature rather than two that resemble each other.
 *
 * With WA_QUICK_REPLIES on, a message that is not one of our own commands goes
 * through `quickGate` first: Jev routes it to a static reply, a holding reply
 * (an answer is already running for this sender), or Ask — and a question for
 * Ask gets its instant acknowledgement before Ask starts. A different question
 * sent while one runs is queued and answered right after (one slot).
 */
async function answerQuestion(
  who: ResolvedIdentity,
  message: QuickMessage,
  question: string,
  deps: DmHandlerDeps,
  /**
   * Files this turn carries. Only the photo path passes any; text and audio
   * both leave it empty, so neither's behaviour moves. Threaded as an extra
   * argument rather than folded into DmHandlerDeps because it is per-message
   * data, not a collaborator. `ack: false` = no quick acknowledgement (a voice
   * note's "heard" echo already is one).
   */
  extra: { attachments?: AttachmentMeta[]; ack?: boolean } = {},
): Promise<DmOutcome> {
  const attachments = extra.attachments?.length ? extra.attachments : undefined;
  const now = deps.now ?? (() => new Date());

  // Interactive follow-ups only inside WhatsApp's 24-hour window, measured
  // from the message being answered; plain text otherwise.
  const interactiveOk = withinServiceWindow(message.timestamp, now());
  const intro = (() => {
    try {
      return (deps.brandIntro ?? defaultBrandIntro)();
    } catch (err) {
      logger.warn({ err }, "whatsapp-cloud: brand introduction unavailable — legacy wording");
      return null;
    }
  })();

  // ── Commands, in code, before any LLM call ─────────────────────────────────
  const quickOn = deps.quickReplies ?? quickRepliesEnabled();
  // A bare "hello??" while an answer runs means "where is it?": the holding
  // reply, not the full greeting (quick replies only).
  if (quickOn && parseDmCommand(question) === "greeting") {
    const running = inFlight<QuickMessage>(who.identityId);
    if (running) {
      const held = await holdIfAllowed(running, "nudge", (t) => sendAll(deps.sender, message.from, [t]));
      return { kind: "command", command: held ? "quick:nudge" : "quick:silent" };
    }
  }

  const commandOutcome = await runCommand(who, message, question, deps, intro, interactiveOk);
  if (commandOutcome) return commandOutcome;

  // ── Quick replies (WA_QUICK_REPLIES): Jev routes before Ask ────────────────
  if (!quickOn) {
    return askAndReply(who, message, question, deps, interactiveOk, attachments, null);
  }
  const gate = await quickGate(who, message, question, deps, intro, interactiveOk, extra);
  if (gate.kind === "done") return gate.outcome;

  // The run, then any question queued behind it, one after another.
  let run: InFlightRun<QuickMessage> = gate.run;
  let current = { who, message, question, attachments };
  for (;;) {
    let outcome: DmOutcome;
    let queued: QueuedQuestion<QuickMessage> | null;
    try {
      outcome = await askAndReply(current.who, current.message, current.question, deps, interactiveOk, current.attachments, run);
    } finally {
      queued = finishRun(run);
    }
    // The next question continues the thread this answer (or aborted run) used.
    const threadId = outcome.kind === "answered" ? outcome.threadId : run.threadId;
    const nextWho: ResolvedIdentity = threadId ? { ...current.who, activeThreadId: threadId, lastMessageAt: now() } : current.who;
    // A correction aborted this run: redo it ONCE with the original question and
    // the correction(s), before any queued question (which then runs after it).
    const redo = run.cancelled ? null : run.redo;
    if (redo) {
      const next = startRun<QuickMessage>(nextWho.identityId, combineCorrection(redo.original, redo.corrections), undefined, {
        original: redo.original,
        corrections: redo.corrections,
      });
      if (!next) return outcome; // another message started a run in between: it owns the sender now
      next.queued = queued;
      logger.info({ from: maskPhone(message.from), corrections: redo.corrections.length }, "whatsapp-cloud: quick route — redoing the corrected question");
      run = next;
      current = { who: nextWho, message: redo.message, question: next.question, attachments: undefined };
      continue;
    }
    if (!queued) return outcome;
    const next = startRun<QuickMessage>(nextWho.identityId, queued.question);
    if (!next) return outcome; // another message started a run in between: it owns the sender now
    run = next;
    await sendAll(deps.sender, message.from, [HOLDING_LIBRARY.queued_next[nextVariantIndex(run, "queued_next") % HOLDING_LIBRARY.queued_next.length]!]);
    current = { who: nextWho, message: queued.message, question: queued.question, attachments: undefined };
  }
}

/** The fields of an inbound message this pipeline reads. */
type QuickMessage = { from: string; wamid: string; timestamp?: string };

/** Our own exact command words — handled in code, never by a model. Null when not a command. */
async function runCommand(
  who: ResolvedIdentity,
  message: QuickMessage,
  question: string,
  deps: DmHandlerDeps,
  intro: BrandIntro | null,
  interactiveOk: boolean,
): Promise<DmOutcome | null> {
  const dropThreadPointer = deps.clearActiveThread ?? clearActiveThread;
  const foldThreadMemory = deps.foldThreadMemory ?? scheduleThreadMemoryFold;
  const command = parseDmCommand(question);
  if (command === "help") {
    await sendHelp(deps, message.from, intro);
    return { kind: "command", command: "help" };
  }

  if (command === "greeting") {
    await sendGreeting(deps, message.from, intro, interactiveOk);
    return { kind: "command", command: "greeting" };
  }

  // "Do you have access to …" — answered from capabilities.json. Legacy mode
  // has no capability list, so the question goes to the planner as before.
  if (command === "capabilities" && intro) {
    await sendCapabilities(deps, message.from, intro, interactiveOk);
    return { kind: "command", command: "capabilities" };
  }

  if (command === "memory") {
    let text: string;
    try {
      const stored = await (deps.getUserMemory ?? getUserMemory)(who.userId);
      text = renderPersonaForUser(stored?.persona ?? emptyPersona());
    } catch (err) {
      logger.warn({ err, userId: who.userId }, "whatsapp-cloud: could not read durable memory");
      text = "I couldn't read my notes just now. Try again in a moment?";
    }
    await sendAll(deps.sender, message.from, [text]);
    return { kind: "command", command: "memory" };
  }

  if (command === "forget") {
    try {
      await (deps.clearUserMemory ?? clearUserMemory)(who.userId);
      await sendAll(deps.sender, message.from, ["Done — I've cleared what I remembered about you. I'll start fresh from your next conversation."]);
    } catch (err) {
      logger.warn({ err, userId: who.userId }, "whatsapp-cloud: could not clear durable memory");
      await sendAll(deps.sender, message.from, ["I couldn't clear that just now. Try again in a moment?"]);
    }
    return { kind: "command", command: "forget" };
  }

  if (command === "new") {
    // The thread being abandoned is CLOSED as far as durable memory goes —
    // fold it into the user's persona, in the background, exactly once
    // (persona-memory.ts). This transition and the idle one below are the
    // ONLY moments memory extraction ever runs: never per turn.
    if (who.activeThreadId) foldThreadMemory(who.userId, who.activeThreadId);
    // Clearing the pointer is the whole operation: the next real question
    // finds no active thread and opens one. Creating an empty thread here
    // instead would leave a blank row behind for anyone who says "new" and
    // then never asks — the litter startThread's empty-thread reuse exists to
    // avoid on the web.
    await dropThreadPointer(who.identityId);
    await sendAll(deps.sender, message.from, [
      "Started a fresh conversation. What would you like to know?",
    ]);
    return { kind: "command", command: "new" };
  }
  return null;
}

async function sendHelp(deps: DmHandlerDeps, to: string, intro: BrandIntro | null): Promise<void> {
  await sendAll(deps.sender, to, [helpText(intro)]);
}

/**
 * A plain greeting. Brand mode: the standard greeting's "welcome back" form
 * (welcome.ts), the same text and starters as the connect welcome, as one
 * message. Legacy mode: GREETING_TEXT, unchanged.
 */
async function sendGreeting(deps: DmHandlerDeps, to: string, intro: BrandIntro | null, interactiveOk: boolean): Promise<void> {
  if (!intro) {
    await sendAll(deps.sender, to, [GREETING_TEXT]);
    return;
  }
  await sendWelcome(deps.sender, to, brandGreeting("back", { brandName: intro.brandName, areas: intro.areas ?? null }), interactiveOk).catch(() => false);
}

async function sendCapabilities(deps: DmHandlerDeps, to: string, intro: BrandIntro, interactiveOk: boolean): Promise<void> {
  if ((await sendAll(deps.sender, to, [capabilitiesText(intro)])) && intro.suggestions.length) {
    await sendInteractiveOrText(deps.sender, to, buildFollowUpList(intro.suggestions), interactiveOk, renderFollowUpsForWhatsApp(intro.suggestions));
  }
}

// ── Quick replies (WA_QUICK_REPLIES; docs/features/whatsapp-quick-replies.md) ──

type QuickGate = { kind: "done"; outcome: DmOutcome } | { kind: "ask"; run: InFlightRun<QuickMessage> };

/** "cancel" / "stop" — our own words (the holding replies name them), matched exactly in code. */
const CANCEL_WORD = /^(?:cancel|stop|\/cancel|\/stop)$/;
export function isCancelWord(text: string): boolean {
  return CANCEL_WORD.test(text.trim().toLowerCase().replace(/[.!]+$/, ""));
}

/** Same text, ignoring case, spacing and end punctuation — a structural check, not a meaning one. */
function sameText(a: string, b: string): boolean {
  const n = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/[?.!\s]+$/, "");
  return n(a) === n(b);
}

function quickContext(deps: DmHandlerDeps, intro: BrandIntro | null, now: Date): QuickReplyContext {
  if (deps.quickContext) return deps.quickContext();
  let brand: string | null = intro?.brandName?.trim() || null;
  if (!brand) {
    try {
      brand = getBrand()?.brand.display_name?.trim() || null;
    } catch {
      brand = null;
    }
  }
  let dataAsOf: string | null = null;
  try {
    const f = currentFreshness();
    dataAsOf = f ? dataAsOfShort(f) : null;
  } catch {
    dataAsOf = null;
  }
  return { brand, today: todayIst(now), dataAsOf };
}

/** The ledger write for the routing call(s): lazy (the ledger pulls in the database client), fire-and-forget. */
function defaultRecordQuickUsage(label: string, usage: LlmUsage[], ms: number): void {
  void import("../ask/llm-usage-ledger.js")
    .then(async ({ recordLlmCall }) => {
      for (const u of usage) await recordLlmCall(label, u, { source: "whatsapp-quick", totalMs: ms });
    })
    .catch((err: unknown) => logger.warn({ err }, "whatsapp-cloud: quick-route ledger write failed"));
}

/**
 * Route one message that is not a command. "done" = a reply (or silence) was
 * decided and sent here; "ask" = a run is registered for this sender and Ask
 * should start (its acknowledgement already sent).
 */
async function quickGate(
  who: ResolvedIdentity,
  message: QuickMessage,
  question: string,
  deps: DmHandlerDeps,
  intro: BrandIntro | null,
  interactiveOk: boolean,
  extra: { attachments?: AttachmentMeta[]; ack?: boolean },
): Promise<QuickGate> {
  const id = who.identityId;
  const reply = (text: string) => sendAll(deps.sender, message.from, [text]);
  const done = (command: string): QuickGate => ({ kind: "done", outcome: { kind: "command", command } });

  // Our own words first, in code.
  if (isCancelWord(question)) {
    const running = inFlight<QuickMessage>(id);
    if (running) {
      cancelRun(running);
      await reply(holdingText(running, "cancelled"));
      logger.info({ from: maskPhone(message.from), route: "cancel" }, "whatsapp-cloud: quick route — running answer cancelled");
      return done("quick:cancel");
    }
    await reply(HOLDING_LIBRARY.cancel_nothing[0]!);
    return done("quick:cancel-nothing");
  }

  // A photo: never routed (its "seen" echo is the acknowledgement); queued behind a running answer.
  if (extra.attachments?.length) {
    const running = inFlight<QuickMessage>(id);
    if (running) {
      logger.info({ from: maskPhone(message.from), route: "photo-while-running" }, "whatsapp-cloud: quick route — photo while an answer runs, held");
      await reply(holdingText(running, "nudge"));
      return done("quick:photo-held");
    }
    const run = startRun<QuickMessage>(id, question);
    if (run) return { kind: "ask", run };
  }

  const pendingAtCall = inFlight<QuickMessage>(id)?.question ?? null;
  const t0 = Date.now();
  let call: RouteCall;
  try {
    call = await (deps.quickRoute ?? scoreMessage)({ message: question, pending: pendingAtCall });
  } catch (err) {
    call = { scores: null, usage: [], ms: Date.now() - t0, failure: String((err as Error)?.message ?? err) };
  }

  // Re-read: another message from this sender may have started a run while Jev answered.
  const running = inFlight<QuickMessage>(id);
  let decision: QuickDecision = decide(call.scores, !!running);
  if (running && (decision.kind === "queue" || decision.kind === "status") && sameText(question, running.question)) {
    decision = { kind: "repeat", p: 1 };
  }
  const s = call.scores;
  logger.info(
    {
      from: maskPhone(message.from),
      route: decision.kind,
      ...(decision.kind === "static" ? { entry: decision.entry } : {}),
      p: "p" in decision ? Number(decision.p.toFixed(3)) : null,
      dataQuestion: s ? Number(s.dataQuestion.toFixed(3)) : null,
      ackKind: s?.ackKind ?? null,
      checker: s?.checker ?? "none",
      running: !!running,
      routeMs: call.ms,
      ...(call.failure ? { failure: call.failure } : {}),
    },
    "whatsapp-cloud: quick route",
  );
  if (call.usage.length) {
    (deps.recordQuickUsage ?? defaultRecordQuickUsage)(`wa-quick · ${decision.kind}${decision.kind === "static" ? `:${decision.entry}` : ""}`, call.usage, call.ms);
  }

  const ctx = quickContext(deps, intro, (deps.now ?? (() => new Date()))());

  // ── An answer is already running for this sender: never a second Ask run ──
  if (running) {
    switch (decision.kind) {
      case "cancel":
        cancelRun(running);
        await reply(holdingText(running, "cancelled"));
        return done("quick:cancel");
      case "correction": {
        // Abort the running answer for real and redo it once with the correction
        // (answerQuestion's loop starts the redo when the aborted run returns).
        correctRun(running, question, message);
        await reply(correctionHolding(question, nextVariantIndex(running, "correction")));
        return done("quick:correction");
      }
      case "queue": {
        if (running.queued && sameText(running.queued.question, question)) {
          return (await holdIfAllowed(running, "repeat", reply)) ? done("quick:repeat") : done("quick:silent");
        }
        const replaced = running.queued !== null;
        running.queued = { question, message, ackKind: s?.ackKind ?? "general" };
        await reply(holdingText(running, replaced ? "queue_replaced" : "queued"));
        return done(replaced ? "quick:queue-replaced" : "quick:queued");
      }
      case "repeat":
        return (await holdIfAllowed(running, "repeat", reply)) ? done("quick:repeat") : done("quick:silent");
      case "static": {
        const entry = staticEntry(decision.entry);
        if (!entry || entry.whileRunning === "silent") return done("quick:silent");
        return (await sendStatic(entry.id, who, message, deps, intro, interactiveOk, ctx)) ? done(`quick:${entry.id}`) : (await holdIfAllowed(running, "nudge", reply)) ? done("quick:nudge") : done("quick:silent");
      }
      default:
        return (await holdIfAllowed(running, "nudge", reply)) ? done("quick:nudge") : done("quick:silent");
    }
  }

  // ── Nothing running ──
  if (decision.kind === "static" && (await sendStatic(decision.entry, who, message, deps, intro, interactiveOk, ctx))) {
    return done(`quick:${decision.entry}`);
  }
  if (decision.kind === "status") {
    await reply(HOLDING_LIBRARY.nudge_nothing[staticVariantIndex(id, "nudge_nothing") % HOLDING_LIBRARY.nudge_nothing.length]!);
    return done("quick:nudge-nothing");
  }
  if (decision.kind === "cancel") {
    await reply(HOLDING_LIBRARY.cancel_nothing[0]!);
    return done("quick:cancel-nothing");
  }

  // A real question (or unsure): register the run, acknowledge, then Ask.
  const run = startRun<QuickMessage>(id, question);
  if (!run) {
    // Lost a race to another message from this sender: queue behind it.
    const other = inFlight<QuickMessage>(id)!;
    other.queued = { question, message, ackKind: s?.ackKind ?? "general" };
    await reply(holdingText(other, "queued"));
    return done("quick:queued");
  }
  if (extra.ack !== false) {
    const kind: AckKind = s?.ackKind ?? "general";
    const text = pickVariant(ACK_LIBRARY[kind].variants, ctx, staticVariantIndex(id, `ack:${kind}`));
    if (text) await reply(text);
  }
  return { kind: "ask", run };
}

/** The next variant of a holding reply for this run. */
function holdingText(run: InFlightRun, kind: HoldingKind): string {
  const list = HOLDING_LIBRARY[kind];
  return list[nextVariantIndex(run, kind) % list.length]!;
}

/** A rate-limited holding reply: true when one went out, false = silence (rate rule). */
async function holdIfAllowed(run: InFlightRun, kind: HoldingKind, reply: (t: string) => Promise<boolean>): Promise<boolean> {
  if (!takeHoldingSlot(run)) return false;
  await reply(holdingText(run, kind));
  return true;
}

/** Send a static-library reply. False when the entry cannot be answered here (the caller then goes on). */
async function sendStatic(
  entryId: string,
  who: ResolvedIdentity,
  message: QuickMessage,
  deps: DmHandlerDeps,
  intro: BrandIntro | null,
  interactiveOk: boolean,
  ctx: QuickReplyContext,
): Promise<boolean> {
  const entry = staticEntry(entryId);
  if (!entry) return false;
  if (entry.handledBy === "greeting") {
    await sendGreeting(deps, message.from, intro, interactiveOk);
    return true;
  }
  if (entry.handledBy === "help") {
    await sendHelp(deps, message.from, intro);
    return true;
  }
  if (entry.handledBy === "capabilities") {
    if (intro) await sendCapabilities(deps, message.from, intro, interactiveOk);
    else await sendHelp(deps, message.from, intro);
    return true;
  }
  const text = pickVariant(entry.variants, ctx, staticVariantIndex(who.identityId, entry.id));
  if (!text) return false;
  if (entry.id === "complaint_wrong") {
    // The note the reply promises: a log line the team reads (no figures, the number masked).
    logger.warn(
      { from: maskPhone(message.from), userId: who.userId, threadId: who.activeThreadId, wamid: message.wamid },
      "whatsapp-feedback: user said an answer was wrong",
    );
  }
  await sendAll(deps.sender, message.from, [text]);
  return true;
}

/**
 * The Ask half of a turn: thread routing, context, the model call with its
 * progress pings, the reply and persistence. `run` is the quick-replies run
 * (null with the flag off): its AbortController is Ask's `signal`, and a run
 * the user cancelled or corrected returns at once and never gets a reply (the
 * aborted Ask stops at its next node boundary in the background and records
 * its partial cost as "cancelled").
 */
async function askAndReply(
  who: ResolvedIdentity,
  message: QuickMessage,
  question: string,
  deps: DmHandlerDeps,
  interactiveOk: boolean,
  attachments: AttachmentMeta[] | undefined,
  run: InFlightRun<QuickMessage> | null,
): Promise<DmOutcome> {
  const pointAtThread = deps.setActiveThread ?? setActiveThread;
  const ask = deps.ask ?? askQuestion;
  const now = deps.now ?? (() => new Date());
  const foldThreadMemory = deps.foldThreadMemory ?? scheduleThreadMemoryFold;
  const loadDurableMemory = deps.loadDurableMemory ?? loadDurableMemoryBlock;

  // Not a command — a question. `userRequestedNew` is false here by
  // construction: the "new" branch above has already returned.
  const decision = decideThread({
    activeThreadId: who.activeThreadId,
    lastMessageAt: who.lastMessageAt,
    now: now(),
    userRequestedNew: false,
    ...(deps.idleMs !== undefined ? { idleMs: deps.idleMs } : {}),
  });

  // The idle rule just retired the previous thread: same fold as "new".
  // `activeThreadId` is non-null by construction when reason is "idle"
  // (decideThread only reaches the idle check with a pointer).
  if (decision.kind === "new" && decision.reason === "idle" && who.activeThreadId) {
    foldThreadMemory(who.userId, who.activeThreadId);
  }

  try {
    const [{ threadId, history, summary, activeContext }, durableMemory] = await Promise.all([
      assembleDmContext({
        userId: who.userId,
        question,
        decision,
        ...(attachments ? { attachments } : {}),
      }),
      loadDurableMemory(who.userId),
    ]);

    // The planner/executor/RCA round trip is the one part of a turn with no
    // fixed shape — a plain lookup and an RCA-triggered investigation can
    // differ by a minute or more — so a reassurance ping runs alongside it
    // and stops the instant it settles, success or failure.
    if (run) run.threadId = threadId;
    const progress = startProgressNotices(deps.sender, message.from);
    const signal = run?.abort.signal;
    let result: AskResult | null;
    try {
      const asking = ask(question, {
        history,
        destination: "none",
        threadId,
        ...(summary ? { summary } : {}),
        ...(activeContext ? { activeContext } : {}),
        ...(durableMemory ? { durableMemory } : {}),
        // The photo itself, replayed inline by the ask pipeline's existing
        // attachment loading — the same code path a web upload takes.
        ...(attachments ? { attachments } : {}),
        ...(signal ? { signal } : {}),
      });
      result = signal ? await untilAborted(asking, signal) : await asking;
    } finally {
      progress.stop();
    }

    if (run && (run.cancelled || run.redo || run.abort.signal.aborted || !result)) {
      // The user said "cancel", or corrected the question, while this ran: the
      // Ask run was aborted; no reply, no stored answer (the question stays in
      // the thread as a question with no reply, as a failed turn does).
      const corrected = !run.cancelled && !!run.redo;
      logger.info({ threadId, from: maskPhone(message.from), corrected }, "whatsapp-cloud: Ask run aborted by the user — its answer is never sent");
      await pointAtThread(who.identityId, threadId).catch(() => {});
      return { kind: "command", command: corrected ? "corrected" : "cancelled" };
    }
    if (!result) throw new Error("ask returned no result");

    if (result.failed) {
      logger.warn(
        { threadId, reason: result.failureReason, from: maskPhone(message.from) },
        "whatsapp-cloud: ask failed",
      );
      // The user gets the honest line rather than silence, but the failure is
      // NOT persisted as a Munim turn — the same rule the web route follows,
      // so "I ran into a problem" never becomes conversation history the next
      // question has to reason around.
      await sendAll(deps.sender, message.from, [
        "I couldn't work that one out just now. Try asking again in a moment?",
      ]);
      return { kind: "failed", reason: result.failureReason ?? "ask-failed" };
    }

    const partsSent = await sendAnswer(deps.sender, message.from, result, interactiveOk);

    // Persistence AFTER the send, and best-effort: the user has the answer,
    // and losing the stored copy costs continuity on the next turn, not this
    // one. Failing the whole turn over it would be strictly worse.
    await persistAnswer(threadId, result);
    await pointAtThread(who.identityId, threadId).catch((err: unknown) =>
      logger.warn({ err, threadId }, "whatsapp-cloud: could not move the DM thread pointer"),
    );

    return { kind: "answered", threadId, parts: partsSent };
  } catch (err) {
    logger.error({ err, from: maskPhone(message.from), wamid: message.wamid }, "whatsapp-cloud: DM handling failed");
    await sendAll(deps.sender, message.from, [
      "Something went wrong on my side. Try that again in a minute?",
    ]).catch(() => {
      /* the send is the last thing that can fail; nothing left to do */
    });
    return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The Ask result, or null as soon as `signal` fires. The aborted run goes on
 * to its next node boundary in the background (features/ask/ask-abort.ts) and
 * writes its own ledger row; its result or error is dropped here.
 */
function untilAborted<T>(asking: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    asking.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => {
      asking.catch(() => undefined);
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    asking.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

interface AssembledDmContext {
  threadId: string;
  history: ConversationTurn[];
  summary?: string;
  activeContext?: string;
}

/**
 * ── The block that becomes a call to A1's assembleContext ──────────────────
 * Thread routing, history window, rolling summary and active context — the
 * same order and the same semantics as routes/ask.ts, so the two surfaces
 * hand the engine equivalent AskOptions for an equivalent thread.
 */
async function assembleDmContext(input: {
  userId: string;
  question: string;
  decision: ReturnType<typeof decideThread>;
  attachments?: AttachmentMeta[];
}): Promise<AssembledDmContext> {
  const { userId, question, decision, attachments } = input;

  // A pointer can name a thread that was deleted (clearHistory) or, in
  // principle, another user's — getOwnedThread is the ownership check, and a
  // miss falls through to a fresh thread rather than erroring.
  let thread =
    decision.kind === "continue" ? await getOwnedThread(userId, decision.threadId) : undefined;

  if (!thread) {
    thread = await startBackgroundThread(
      userId,
      { kind: DM_CONTEXT_KIND, ref: null, label: "WhatsApp" },
      question,
    );
  }
  const threadId = thread.id;

  const prior = await getMessages(threadId);

  const recentAnswers = [...prior]
    .reverse()
    .filter((m: StoredMessage) => m.role === "munim" && m.answer)
    .slice(0, ACTIVE_CONTEXT_MAX_ANSWERS)
    .map((m: StoredMessage) => m.answer);
  const activeContext = buildActiveContextBlock(recentAnswers);

  // Persist the question BEFORE the LLM call, exactly as the web route does:
  // a thread holding the question with no reply is recoverable and readable,
  // a thread that lost the question is neither.
  // The attachment rides on the turn, not just on this request: that is what
  // makes "and the one on the right?" work two turns later — pipeline-steps'
  // toContents replays a history turn's attachments from object storage.
  await appendMessage(threadId, {
    role: "user",
    text: question,
    context: { kind: DM_CONTEXT_KIND, ref: null, label: "WhatsApp" },
    ...(attachments?.length ? { attachments } : {}),
  });

  // Verbatim window + rolling summary — the mechanism that keeps a months-long
  // DM thread's prompt bounded (plan §11). The SAME shared step the web route
  // runs (conversation-memory.ts): batched fold-in, widened window while a
  // batch accumulates, never throws.
  const rolled = await rollConversationMemory({ thread, prior });
  const summary = rolled.summary;
  const history: ConversationTurn[] = rolled.verbatim.map((m) => ({
    role: m.role === "user" ? "user" : "munim",
    text: m.text,
    // Prior turns' photos replay to the model, so "the one on the right in
    // that picture" still works a few turns later. Copied from routes/ask.ts,
    // which has always done this for web uploads; the DM path dropped it
    // because until photos landed there was never anything to replay.
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
  }));

  return {
    threadId,
    history,
    ...(summary ? { summary } : {}),
    ...(activeContext ? { activeContext } : {}),
  };
}

async function persistAnswer(threadId: string, result: AskResult): Promise<void> {
  try {
    await appendMessage(threadId, {
      role: "munim",
      text: typeof result.answer === "string" ? result.answer : "",
      answer: withoutStandingContext(result),
    });
  } catch (err) {
    logger.warn({ err, threadId }, "whatsapp-cloud: could not persist the answer turn");
  }
}

/**
 * Send a successful answer, as an image when it has a table or chart and the
 * sender can send one, as text otherwise; then its clickable part. Returns
 * how many messages went out, for the outcome's `parts` count.
 *
 * IMAGE SEND FAILURE FALLS BACK TO TEXT, not to silence — the render already
 * succeeded (it is pure and cannot fail the way a network call can), so a
 * failure here is specifically the Graph API upload/send round-trip, and the
 * user still gets an answer via the path that already worked before this
 * feature existed.
 *
 * THE CLICKABLE PART (interactive.ts) follows the answer as its own message:
 * reply buttons when the answer ends by asking the owner to choose (yes/no,
 * or 2-3 short options), else the follow-up questions as a tappable list.
 * Outside the 24-hour window, with a sender that cannot send interactive
 * messages, or when that send fails, the follow-ups go as the "You could
 * ask:" text they always were.
 */
async function sendAnswer(sender: CloudSender, to: string, result: AskResult, interactiveOk = false): Promise<number> {
  const choice = detectChoices(result.answer);
  const buttons = choice ? buildReplyButtons(choice.question, choice.choices) : null;
  const list = buttons ? null : buildFollowUpList(result.followUps ?? []);
  const interactive: InteractivePayload | null = buttons ?? list;
  const canInteract = interactiveOk && Boolean(sender.sendInteractive) && interactive !== null;
  // The follow-ups' text block is left out only when the list replaces it.
  const followUpsAsText = !(canInteract && list);
  const followUpText = renderFollowUpsForWhatsApp(result.followUps);

  let sent = 0;
  let answered = false;
  if (hasVisual(result) && sender.sendImage) {
    const image = renderAnswerImage(result);
    if (image) {
      const res = await sender.sendImage(to, image.png, image.caption || undefined);
      if (res.ok) {
        sent += 1;
        answered = true;
        if (followUpText && followUpsAsText && (await sendAll(sender, to, [followUpText]))) sent += 1;
      } else {
        logger.warn(
          { to: maskPhone(to), error: res.error },
          "whatsapp-cloud: image send failed — falling back to text",
        );
      }
    }
  }

  if (!answered) {
    const parts = renderAnswerForWhatsApp(result, { followUps: followUpsAsText });
    if (!(await sendAll(sender, to, parts))) return sent;
    sent += parts.length;
  }

  if (canInteract) {
    // A failed list falls back to its text; failed buttons need nothing —
    // the question is already the answer's last sentence.
    const fallback = list ? followUpText : null;
    if (await sendInteractiveOrText(sender, to, interactive, true, fallback)) sent += 1;
  }
  return sent;
}

/**
 * Send an interactive message when allowed, else (or when it fails) its
 * plain-text fallback. True when something was delivered. The sender's own
 * WHATSAPP_TEST_ALLOWLIST gate applies to both (a sender bound to the inbound
 * message's sender lets a reply to that number through; routes.ts).
 */
async function sendInteractiveOrText(
  sender: CloudSender,
  to: string,
  interactive: InteractivePayload | null,
  interactiveOk: boolean,
  fallback: string | null,
): Promise<boolean> {
  if (interactive && interactiveOk && sender.sendInteractive) {
    const res = await sender.sendInteractive(to, interactive);
    if (res.ok) return true;
    logger.warn(
      { to: maskPhone(to), error: res.error, type: interactive.type },
      "whatsapp-cloud: interactive send failed — sending text",
    );
  }
  return fallback ? sendAll(sender, to, [fallback]) : false;
}

/**
 * Send every part in order, stopping at the first failure. True when all
 * went out.
 *
 * Sequential rather than parallel because WhatsApp orders by arrival, and a
 * concurrent send would let part 2 of a table land above part 1. Stopping on
 * failure avoids delivering "(3/3)" to someone who never received "(1/3)".
 */
async function sendAll(sender: CloudSender, to: string, parts: string[]): Promise<boolean> {
  for (const part of parts) {
    const res = await sender.sendText(to, part);
    if (!res.ok) {
      logger.error({ to: maskPhone(to), error: res.error }, "whatsapp-cloud: reply send failed — stopping");
      return false;
    }
  }
  return true;
}
