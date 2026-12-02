/**
 * WhatsApp phone-fit card adaptation (Phase 4, HANDOFF-pulse-create-step.md
 * §4D — board-origin pulses only; ask-origin cards are already WA-ready,
 * rule 12).
 *
 * Takes an already-computed DigestCardDraft — the exact same real numbers a
 * digest card would show, from the exact same builders (digest-service.ts /
 * answer-card.ts) — and asks Gemini to pick ONE hero figure (the latest,
 * most-moving number) plus up to 3 secondary ones, narrower than the digest
 * layout. Same contract as digest-service.ts's narrateCard(): given numbers,
 * never invented ones, deterministic fallback if the model call fails. No
 * color/font/layout in the output — content and density only (Abhishek was
 * explicit about this).
 */
import { generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { logger } from "../../lib/logger.js";
import type { DigestCardDraft } from "../digest/digest-service.js";
import { builderForReportType } from "../digest/digest-service.js";
import { buildAnswerCardDraft } from "./answer-card.js";
import { hasAdapter, resolveSources, buildCardModel } from "./card-models.js";
import type { CardSource } from "./pulse-registry.js";
import { draftFromRendererModel } from "./renderer-draft.js";
import type { WaVariantSpec } from "./report-renderer.js";
import { backedHero, backedSecondary, describeUnbacked, narrationVerifyEnabled, unbackedFigures } from "./narration-verify.js";

// The one configured model (GEMINI_MODEL, ask/config.ts) — not a pinned literal: the old
// default, gemini-2.5-flash, 404s for keys created after Google closed it to new projects.
import { GEMINI_MODEL } from "../ask/config.js";

/** The character budget of a hero / secondary label on the phone card. */
const LABEL_MAX = 24;

/**
 * The phone layout's shape, enforced by the API rather than described only in
 * the prompt. Every figure is still re-checked in sanitize().
 */
const WA_LAYOUT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    hero: {
      type: "object",
      properties: {
        label: { type: "string" },
        value: { type: "string" },
        deltaText: { type: "string" },
        deltaUp: { type: "boolean" },
      },
      required: ["label", "value"],
    },
    secondary: {
      type: "array",
      items: {
        type: "object",
        properties: { label: { type: "string" }, value: { type: "string" } },
        required: ["label", "value"],
      },
    },
    changeText: { type: "string" },
  },
  required: ["title", "hero", "secondary", "changeText"],
};

/**
 * Output budget per attempt: the first call, then ONE retry with twice the
 * room. The cap counts thought tokens on Gemini 3 (measured 27-Sep-2026 on the
 * Hourly Store Sales card: 1,470 thought tokens against a 1,536 cap, finish
 * reason MAX_TOKENS, ~60 tokens left for the layout — and what came back as
 * "text" was the tail of the model's thinking, which is why the parse errors
 * read "Unexpected token 'P', \" Peak Drop\""). So the call runs thinkingLevel
 * LOW (lib/gemini-reply.ts, shared with every small call) with a cap it cannot
 * reach.
 */
const OUTPUT_BUDGETS = [4096, 8192] as const;

export interface WaAdaptResult {
  spec: WaVariantSpec;
  changeText: string;
}

/** A reference screenshot of how the owner wants the card to LOOK — it may
 *  steer grouping/emphasis only; every number still comes from the draft. */
export interface ReferenceImage {
  mimeType: string;
  /** base64, no data: prefix. */
  data: string;
}

/** Resolve one pulse card's real, already-computed numbers — the same draft
 *  a digest card would get, regardless of whether it's a report or an
 *  answer card. Null when the card can't be built right now (mirrors
 *  isDigestCapable/buildDigestCard's honesty: never fabricate). */
export async function resolveCardDraft(card: {
  kind: string;
  title: string;
  reportType: string | null;
  cardSpec?: unknown;
  createdAt?: Date | null;
}): Promise<DigestCardDraft | null> {
  if (card.kind === "answer") {
    return buildAnswerCardDraft(card.cardSpec, card.title, card.createdAt ?? null);
  }
  // Registry cards (reportType null, renderer key on the spec): flatten the
  // SAME model the digest and the PNG render — never a second computation.
  const spec = card.cardSpec as { renderer?: string; source?: CardSource[] } | null | undefined;
  if (spec?.renderer && Array.isArray(spec.source) && hasAdapter(spec.renderer)) {
    try {
      const sources = await resolveSources(spec.source);
      const model = buildCardModel(spec.renderer, sources);
      return draftFromRendererModel(spec.renderer, model, card.title);
    } catch (err) {
      logger.warn({ err, renderer: spec.renderer, title: card.title }, "resolveCardDraft: registry card model failed to build");
      return null;
    }
  }
  const builder = builderForReportType(card.reportType);
  if (!builder) return null;
  return builder();
}

/**
 * The COMPLETE row list, straight from the computed draft — never from the
 * model. A phone fit REFORMATS; it must never drop data points (Abhishek,
 * 30-Aug: the store-status variant shipped 3 of 11 stores). The hero and
 * secondary tiles are callouts OVER this list; when the card has no more
 * rows than the callouts can carry, the list is omitted as pure repetition.
 */
function completeRows(draft: DigestCardDraft): WaVariantSpec["rows"] {
  if (draft.drivers.length <= 3) return undefined;
  return draft.drivers.map((d) => ({ label: d.label, value: d.value, delta: d.delta || undefined }));
}

/**
 * Cut to the label budget at a word boundary — a label never carries part of
 * a figure ("Network sales closed 4.2", "Cumulative Sales at 17:0"). A
 * narrated sentence also stops before its first figure; a label the model
 * wrote keeps the figures that fit whole (`keepFigures`).
 */
function shortLabel(text: string, keepFigures = false): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= LABEL_MAX) return clean;
  let out = "";
  for (const word of clean.split(" ")) {
    const next = out ? `${out} ${word}` : word;
    if ((!keepFigures && /\d/.test(word)) || next.length > LABEL_MAX - 1) break;
    out = next;
  }
  return `${out || clean.slice(0, LABEL_MAX - 1).trimEnd()}…`;
}

/**
 * The label beside the headline figure when the model supplied none that can
 * be used. draft.title is a narrated SENTENCE ("Network sales are running
 * -4.1% vs the 7-day average pace, …"), so the card's own name is preferred
 * when the caller sent it (context.siblings carries every card's title, this
 * one included); the sentence, shortened, is the last resort.
 */
function headlineLabel(draft: DigestCardDraft, context?: CardContext): string {
  const name = context?.siblings[context.position - 1]?.trim();
  return shortLabel(name || draft.title);
}

/** Deterministic fallback — a WA adaptation must never block on Gemini
 *  being down, same rule as narrateCard()'s fallbackNarration. */
function fallbackSpec(draft: DigestCardDraft, context?: CardContext): WaVariantSpec {
  return {
    title: draft.title,
    hero: {
      label: headlineLabel(draft, context),
      value: draft.value,
      deltaText: draft.deltaPrior ?? undefined,
      deltaUp: draft.deltaPriorDirection >= 0,
    },
    secondary: draft.drivers.slice(0, 3).map((d) => ({ label: d.label, value: d.value })),
    rows: completeRows(draft),
  };
}

/** Clamp/sanitize whatever the model returns into the constrained shape —
 *  unknown keys are dropped, not merged, so the model cannot smuggle a
 *  color/font/layout field through. */
function sanitize(parsed: unknown, draft: DigestCardDraft, context?: CardContext): { spec: WaVariantSpec; changeText: string } {
  const p = (parsed ?? {}) as Record<string, unknown>;
  const hero = (p.hero ?? {}) as Record<string, unknown>;
  // Figures are SLOTS (narration-verify.ts): a hero or secondary value must
  // equal one of the draft's display strings byte for byte, a delta or title
  // figure must bind to a number the draft carries. Anything else falls back
  // to the draft's own figure — the model chooses and labels, it never
  // re-types a number. The hero is resolved as ONE row (backedHero): its
  // label, value and delta always belong to the same given figure.
  // PULSE_NARRATION_VERIFY=off restores the trim-only path.
  const verify = narrationVerifyEnabled();
  const givenText = [draft.title, draft.value, draft.deltaPrior, draft.deltaTarget, ...draft.drivers.flatMap((d) => [d.label, d.value, d.delta])];
  const titleRaw = typeof p.title === "string" && p.title.trim() ? p.title.trim().slice(0, 60) : draft.title;
  const titleUnbacked = verify ? unbackedFigures({ title: titleRaw }, givenText) : [];
  const title = titleUnbacked.length ? draft.title : titleRaw;
  const heroLabelRaw = typeof hero.label === "string" && hero.label.trim() ? hero.label.trim() : draft.title;
  const heroValueRaw = typeof hero.value === "string" && hero.value.trim() ? hero.value.trim() : draft.value;
  const deltaRaw = typeof hero.deltaText === "string" && hero.deltaText.trim() ? hero.deltaText.trim() : undefined;
  const bound = verify
    ? backedHero(
        { label: heroLabelRaw, value: heroValueRaw, deltaText: deltaRaw },
        { label: draft.title, value: draft.value, deltaPrior: draft.deltaPrior, deltaTarget: draft.deltaTarget },
        draft.drivers,
      )
    : null;
  // A hero that fell back to the headline takes the headline's short label,
  // never the narrated sentence cut at 24 characters.
  const heroLabelGiven = bound ? bound.label : heroLabelRaw;
  const heroLabel =
    heroLabelGiven.trim() === draft.title.trim() ? headlineLabel(draft, context) : shortLabel(heroLabelGiven, true);
  const heroValue = (bound ? bound.value : heroValueRaw).slice(0, 24);
  const deltaText = (bound ? bound.deltaText : deltaRaw)?.slice(0, 24);
  // The arrow follows the delta that ships: the model's own flag beside the
  // model's own delta, the given delta's sign when the row's delta replaced it.
  const deltaUp =
    bound?.deltaGiven && bound.boundTo === "driver" && bound.deltaText
      ? !/^\s*[-−]/.test(bound.deltaText)
      : typeof hero.deltaUp === "boolean" && !bound?.deltaGiven
        ? hero.deltaUp
        : draft.deltaPriorDirection >= 0;
  const secondaryRaw = Array.isArray(p.secondary) ? p.secondary : [];
  const secondaryCandidates = secondaryRaw
    .filter(
      (s): s is { label: string; value: string } =>
        typeof (s as Record<string, unknown>)?.label === "string" &&
        typeof (s as Record<string, unknown>)?.value === "string",
    )
    .map((s) => ({ label: s.label.trim(), value: s.value.trim() }));
  const backed = verify
    ? backedSecondary(
        secondaryCandidates,
        draft.drivers,
        // The headline and its two deltas are given figures too ("9 reorder SKUs").
        [draft.value, draft.deltaPrior, draft.deltaTarget].filter((v): v is string => Boolean(v?.trim())),
      )
    : { kept: secondaryCandidates.slice(0, 3), corrected: [] as string[], dropped: [] as string[] };
  const secondary = backed.kept.map((s) => ({ label: shortLabel(s.label, true), value: s.value.slice(0, 24) }));
  if (titleUnbacked.length || bound?.changes.length || backed.corrected.length || backed.dropped.length) {
    logger.warn(
      {
        title: draft.title,
        titleUnbacked: describeUnbacked(titleUnbacked) || undefined,
        hero: bound?.changes.length ? bound.changes : undefined,
        corrected: backed.corrected.length ? backed.corrected : undefined,
        dropped: backed.dropped.length ? backed.dropped : undefined,
      },
      "adaptForWhatsApp: model re-typed or invented a figure — replaced with the draft's own",
    );
  }
  const changeText =
    typeof p.changeText === "string" && p.changeText.trim() ? p.changeText.trim().slice(0, 120) : "Regrouped for a phone";

  return {
    // rows come from the DRAFT, unconditionally — the model chooses the
    // callouts and their labels, never which data points survive.
    spec: {
      title,
      hero: { label: heroLabel, value: heroValue, deltaText, deltaUp },
      secondary,
      rows: completeRows(draft),
    },
    changeText,
  };
}

/**
 * Adapt one card's already-computed numbers for WhatsApp. `priorEdits`
 * accumulates every accepted instruction so re-redrawing keeps honouring
 * earlier ones; `newInstruction` is the current wa-redraw request (omitted
 * on the first wa-adapt pass).
 */
/** Where the card sits in its pulse and what it currently looks like —
 *  attached to EVERY redraw by default (30-Aug), so instructions like
 *  "card 2", "the second tile" or "keep the current hero" resolve without
 *  the owner pasting anything. */
export interface CardContext {
  /** 1-based position in the pulse's delivery order. */
  position: number;
  total: number;
  /** Sibling card titles, in delivery order (this card included). */
  siblings: string[];
  /** The card's CURRENT phone layout, when one exists. */
  currentSpec?: WaVariantSpec | null;
}

export async function adaptForWhatsApp(
  draft: DigestCardDraft,
  priorEdits: string[],
  newInstruction?: string,
  referenceImage?: ReferenceImage,
  context?: CardContext,
): Promise<WaAdaptResult> {
  const driverLines = draft.drivers.map((d) => `- ${d.label}: ${d.value} (${d.delta})`).join("\n");
  const editLines = priorEdits.map((e) => `- ${e}`).join("\n");
  const contextLines = context
    ? [
        `THIS CARD IS ${context.position} OF ${context.total} in the pulse, delivered in this order:`,
        ...context.siblings.map((t, i) => `  ${i + 1}. ${t}${i + 1 === context.position ? "  <- THIS card" : ""}`),
        context.currentSpec
          ? `ITS CURRENT PHONE LAYOUT (what the owner sees now — "the hero", "the tiles" refer to this):\n${JSON.stringify(
              { title: context.currentSpec.title, hero: context.currentSpec.hero, secondary: context.currentSpec.secondary },
              null,
              2,
            )}`
          : "It has no phone layout yet — this is the first adaptation.",
      ].join("\n")
    : "";

  const prompt = `You are adapting ONE report card for a WhatsApp message, read on a phone
screen, not a desktop. You are given already-computed, real numbers — do not
invent, adjust, or restate any number differently than given.

CARD TITLE: ${draft.title}
COMPUTED HEADLINE VALUE: ${draft.value}
DELTA VS PRIOR: ${draft.deltaPrior ?? "(none)"}
DELTA VS TARGET: ${draft.deltaTarget ?? "(none)"}
COMPUTED DRIVER ROWS (pick from these for secondary figures, do not change the numbers):
${driverLines || "(none)"}
${contextLines ? `\n${contextLines}` : ""}
${editLines ? `\nEARLIER ACCEPTED EDITS TO KEEP HONOURING:\n${editLines}` : ""}
${newInstruction ? `\nNEW INSTRUCTION FROM THE OWNER: ${newInstruction}` : ""}
${
  referenceImage
    ? `\nA REFERENCE IMAGE is attached showing how the owner wants the card to LOOK.
Imitate its GROUPING, emphasis and ordering only. Every figure must still come
from the computed numbers above — never copy a number, label or claim from the
image itself.`
    : ""
}

RULES FOR A PHONE-SIZED CARD:
- You are choosing CALLOUTS, not survivors: every driver row above will ALSO be
  listed in full, compactly, below your callouts — the app appends that list
  itself. Never claim rows were removed; none are.
- The HERO figure must be whichever number is the LATEST and MOST-MOVING for
  this card (the largest recent delta) — not necessarily the headline value
  above, if a driver row moved more.
- At most 3 secondary figures. Shorten labels to fit (e.g. "Average Bill Value" -> "Avg Bill").
- Do NOT suggest colors, fonts, or any visual styling — content and grouping only.

Return JSON with exactly these keys:
{
  "title": "short card title, same subject as before",
  "hero": { "label": "short label", "value": "the exact given value, unchanged", "deltaText": "short delta text, or omit", "deltaUp": true|false },
  "secondary": [ { "label": "short label", "value": "exact given value" } ],
  "changeText": "one short clause describing what you changed, e.g. 'Regrouped around today's biggest mover'"
}`;

  try {
    for (const [attempt, maxOutputTokens] of OUTPUT_BUDGETS.entries()) {
      const response = await generateLowThinking({
        model: GEMINI_MODEL,
        contents: [
          {
            role: "user",
            parts: referenceImage
              ? [{ inlineData: { mimeType: referenceImage.mimeType, data: referenceImage.data } }, { text: prompt }]
              : [{ text: prompt }],
          },
        ],
        config: {
          responseMimeType: "application/json",
          responseSchema: WA_LAYOUT_SCHEMA,
          maxOutputTokens,
        },
      });
      const layout = parseLayout(response.text);
      if (layout.ok) return sanitize(layout.value, draft, context);
      const last = attempt === OUTPUT_BUDGETS.length - 1;
      logger.warn(
        {
          title: draft.title,
          reason: layout.reason,
          ...replyDiagnostics(response),
          maxOutputTokens,
        },
        last
          ? "adaptForWhatsApp: Gemini call failed — using deterministic fallback"
          : "adaptForWhatsApp: the reply was not a JSON layout — retrying once",
      );
    }
  } catch (err) {
    // A failed CALL is not retried here: the shared client already falls over
    // on capacity errors, and wa-adapt runs every card of a pulse at once.
    logger.warn({ err, title: draft.title }, "adaptForWhatsApp: Gemini call failed — using deterministic fallback");
  }
  return { spec: fallbackSpec(draft, context), changeText: "Used the default phone layout (adaptation unavailable)" };
}

/** The reply as a layout object, or why it cannot be used. An empty reply and
 *  a reply with no hero are failures too — neither is a layout. */
function parseLayout(text: string | undefined): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (!text?.trim()) return { ok: false, reason: "empty reply" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const hero = (value as { hero?: unknown } | null)?.hero;
  if (!hero || typeof hero !== "object" || Array.isArray(hero)) return { ok: false, reason: "reply has no hero" };
  return { ok: true, value: value as Record<string, unknown> };
}
