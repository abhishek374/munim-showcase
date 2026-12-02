/**
 * Ask Munim — save a custom formula as a DRAFT metric, on the user's yes
 * (5-Oct-2026).
 *
 * When an answer ran a formula no registered metric covers (a rawSpec, or the
 * composer's custom formula), the route attaches `draftMetricOffer` to the
 * stored answer and ends the reply with a fixed line offering to save it.
 * Nothing is written then. Only when the NEXT message is a yes ("yes, save it
 * as a draft metric", "keep it for future use", "reuse it") does code file a
 * metric_request (status pending, the DraftMetric attached) — the same row
 * "Suggested from Ask" files — and reply with a fixed confirmation. An admin
 * approves or rejects it on /metrics → Drafts; the daily job merges approved
 * drafts into schema.ts (munim-add-metric).
 *
 * The model never says a formula was saved, filed or requested
 * (derived-query.ts DERIVED_GATHERED_NOTE): those words come only from here,
 * and only after the row exists.
 *
 * Pure except saveDraftMetric, which reaches the ledger lazily (the ledger's
 * own rule: @workspace/db throws at import without DATABASE_URL).
 */
import type { MetricCall, MetricResult } from "./metric-tool.js";
import { proseFigures } from "./window-line.js";
import { draftMetricFor, gapKeyOf, shapeOf, type DraftMetric } from "./rawspec-gap.js";
import { isUploadTableName } from "./upload-tables.js";

export interface DraftMetricOffer {
  /** rawspec-gap.ts gapKeyOf — one open request per key. */
  key: string;
  /** The real table the formula reads first. */
  tableName: string;
  draft: DraftMetric;
  /** The question that composed it — the request's description. */
  question: string;
  /** An open request already holds this formula: nothing to offer. */
  alreadySaved?: boolean;
}

/** The chip the /ask page shows under an answer that carries an offer. */
export const SAVE_DRAFT_CHIP = "Save it as a draft metric";

/**
 * The formula an answer ran that no metric covers, as a draft — the first
 * such call (a turn rarely composes more than one). Null for an answer built
 * only from registered metrics, or from a file the user attached (an upload
 * table lives a day; it is no one's metric).
 */
export function draftOfferFor(calls: readonly MetricCall[] | undefined, question: string): DraftMetricOffer | null {
  for (const call of calls ?? []) {
    const key = gapKeyOf(call);
    const shape = key ? shapeOf(call) : null;
    if (!key || !shape || isUploadTableName(shape.table)) continue;
    return { key, tableName: shape.table, draft: draftMetricFor(shape), question: question.trim().slice(0, 500) };
  }
  return null;
}

/**
 * The custom formulas whose figures the answer actually states (20-Nov-2026,
 * prod: three probes the agent ran to see which days had data — "check
 * latest order dates" — ended the answer with an offer to save one as a
 * metric). Structural: a result's own value or row figures, found in the
 * answer's prose or table. A formula the answer never quotes is not offered.
 */
export function citedDraftCalls(
  gathered: readonly Pick<MetricResult, "call" | "status" | "value" | "series">[],
  answer: string,
  tableData?: readonly Record<string, unknown>[] | null,
): MetricCall[] {
  const stated = proseFigures(`${answer} ${JSON.stringify(tableData ?? [])}`).filter((n) => n > 0);
  const near = (f: number) => stated.some((n) => Math.abs(n - f) <= Math.max(0.051, f * 0.012));
  const out: MetricCall[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !gapKeyOf(r.call)) continue;
    const figs: number[] = [];
    if (typeof r.value === "number") figs.push(Math.abs(r.value));
    for (const row of (r.series ?? []).slice(0, 100)) for (const v of Object.values(row)) if (typeof v === "number") figs.push(Math.abs(v));
    // a figure under 10 (a count of 2, a rank) matches too much prose to count as cited
    if (figs.some((f) => f >= 10 && near(f))) out.push(r.call);
  }
  return out;
}

/**
 * The formula in the owner's words, for the lines they read: a custom
 * formula's own definition, else the draft's description up to its
 * reviewer-facing tail (" — custom formula composed in Ask over … (a derived
 * query; its steps are in spec.derived.shape)", seen live on dev 5-Oct). The
 * full description stays on the draft for the reviewer.
 */
export function plainFormula(draft: DraftMetric): string {
  const own = draft.spec.derived?.definition?.trim();
  const text = own || draft.formulaDescription.split(" — ")[0]!.trim();
  return text.replace(/[.\s]+$/, "");
}

/** The fixed line the reply ends with. */
export function draftOfferLine(offer: DraftMetricOffer): string {
  return offer.alreadySaved
    ? `This formula is already saved as a draft metric, pending review in Metric Dictionary → Drafts.`
    : `This used a formula that isn't a saved metric yet (${plainFormula(offer.draft)}). Want to keep it? Reply "save it as a draft metric" and it goes to Metric Dictionary → Drafts for review.`;
}

/**
 * A sentence the MODEL wrote about saving a draft metric ("The app can save
 * this definition … as a draft metric upon your confirmation") — prod, 5-Oct:
 * it appeared with no offer attached (a "yes" would then save nothing) and as
 * a duplicate of the code's own line. Only code speaks about saving.
 */
const DRAFT_CLAIM = /\bdraft metrics?\b|\b(?:save|saved|saving|file|filed|filing)\b[^.!?]{0,80}\b(?:metric dictionary|dictionary|as a (?:new |proposed )?metric)\b/i;

/** The answer without the model's own sentences about saving a draft metric. */
export function stripDraftClaims(answer: string): string {
  if (!DRAFT_CLAIM.test(answer)) return answer;
  const paras = answer.split(/\n{2,}/).map((para) =>
    para
      .split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/)
      .filter((sentence) => !DRAFT_CLAIM.test(sentence))
      .join(" "),
  );
  const kept = paras.filter((p) => p.trim()).join("\n\n");
  // Never strip an answer to nothing.
  return kept.trim() ? kept : answer;
}

const AFFIRM = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please(?: do)?|go ahead|do it|haan|ha)\b/i;
const SAVE_VERB = /\b(?:save|keep|store|add|file|log)\b/i;
const SAVE_OBJECT = /\b(?:draft|metric|it|this|that|formula|for (?:the )?future|for later)\b/i;
const REUSE = /\b(?:reuse|re-use|use (?:it|this) again|for future (?:use|purposes?))\b/i;
const NEGATION = /\b(?:no|not|don'?t|do not|never|cancel|skip|instead)\b/i;

/**
 * Is this message a yes to the previous answer's offer? Only consulted when
 * that answer carried one — so a bare "yes" is unambiguous there — and a
 * message that is really a new question (a "?" or anything long) falls
 * through to Ask. "save this to the board" is not a yes: board / pulse /
 * tile wording belongs to those proposals.
 */
export function isDraftSaveReply(message: string): boolean {
  const m = message.trim().replace(/\s+/g, " ");
  if (!m || m.length > 120 || m.includes("?")) return false;
  if (/\b(?:board|tile|pulse|card|skill)\b/i.test(m)) return false;
  if (NEGATION.test(m)) return false;
  if (AFFIRM.test(m)) return true;
  if (REUSE.test(m)) return true;
  return SAVE_VERB.test(m) && SAVE_OBJECT.test(m);
}

/** A stored answer's offer, when it has a live one. */
export function offerFromStoredAnswer(answer: unknown): DraftMetricOffer | null {
  if (!answer || typeof answer !== "object") return null;
  const o = (answer as { draftMetricOffer?: unknown }).draftMetricOffer;
  if (!o || typeof o !== "object") return null;
  const offer = o as DraftMetricOffer;
  if (typeof offer.key !== "string" || !offer.draft || typeof offer.draft.displayName !== "string") return null;
  return offer.alreadySaved ? null : offer;
}

export interface DraftSaveOutcome {
  status: "saved" | "already-saved";
  requestId: string;
  reply: string;
}

/** File the draft (or find the one already open for the same formula) and say so. */
export async function saveDraftMetric(offer: DraftMetricOffer, submittedBy: string | null): Promise<DraftSaveOutcome> {
  const ledger = await import("./rawspec-gap-ledger.js");
  const existing = await ledger.findOpenMetricRequestForKey(offer.key);
  if (existing) {
    return {
      status: "already-saved",
      requestId: existing.id,
      reply: `"${existing.draft?.displayName ?? existing.metricName}" is already saved as a draft metric, pending review in Metric Dictionary → Drafts. Nothing new was added.`,
    };
  }
  const created = await ledger.createMetricRequest({
    metricName: offer.draft.displayName,
    tableName: offer.tableName,
    requestType: "add_metric",
    description: offer.question || offer.draft.formulaDescription,
    sourceGapKey: offer.key,
    draft: offer.draft,
    submittedBy,
  });
  return {
    status: "saved",
    requestId: created.id,
    reply:
      `Saved "${offer.draft.displayName}" as a draft metric (${plainFormula(offer.draft)}). ` +
      `It's pending review in Metric Dictionary → Drafts — once an admin approves it there, the daily job adds it to the dictionary.`,
  };
}
