/**
 * Ask Munim — standing context (27-Sep).
 *
 * Every answer prompt carries two blocks whatever the question was: the data
 * snapshot (pipeline-steps.ts buildDataSnapshot) and the STORES list with
 * each store's flat planning baseline (stores.ts). Both sit in the
 * validator's broad pool, so an answer may state them with no metric call in
 * the turn. Two things live here:
 *
 *   - withoutStandingContext: the stored form of an answer.
 *     `AskResult.standingContext` is the same few KB of prompt text on every
 *     answer, there for whoever reads the response (the eval's judge), not
 *     for history. The writes that STORE an answer — a conversation message,
 *     a refreshed board tile's spec — drop it.
 *   - STANDING_CONTEXT_RULE: rule 19 of the answer prompt, behind
 *     ASK_STANDING_CONTEXT_MARKER. How the prose presents such a fact.
 *
 * Its own module, with a type-only import, so a caller whose tests mock
 * ask-service.js whole (whatsapp-cloud/dm-handler.test.ts) still gets the
 * real function.
 */
import type { AskResult } from "./ask-service.js";
import { legacyOr } from "./semantic-layer/brand-overlay.js";

export function withoutStandingContext(result: AskResult): AskResult {
  if (!result.standingContext) return result;
  const { standingContext: _prompt, ...stored } = result;
  return stored;
}

/** The two phrases rule 19 asks for; the evaluator rubric names the same two. */
export const SNAPSHOT_MARKER = "as of the latest snapshot";
export const STORE_LIST_MARKER = "per the store list";

/**
 * The same instruction, at the point of use: the line directly above the
 * snapshot, behind the same flag as rule 19.
 *
 * Rule 19 alone did not work (runs/2026-09-27-standing-context: the snapshot
 * marker appeared in 0 of 6 answers). It is the last of some 260 lines of
 * rules, the block it talks about starts after it, and two earlier lines
 * tell the model to use the snapshot's numbers as they are. A label on the
 * block itself is read when the block is — and it carries the sentence to
 * copy, because "mark it" was followed less often than a worked line is.
 */
/** A function (multi-brand): its worked example is the demo's or a brand's (legacyOr). */
export const STANDING_SNAPSHOT_HEADER = (): string => `STANDING SNAPSHOT — the block below is in front of you on EVERY question; none of it was fetched for this one.
State a fact from it that no gathered result [dN] carries ONLY with its marker, where the fact first appears:
${legacyOr(
  `  "All 11 stores traded above their weekday-matched baseline, ${SNAPSHOT_MARKER} (8 Aug 2026)."
  "Koramangala led the network, ${SNAPSHOT_MARKER} (8 Aug 2026)."`,
  `  "Net sales were above the weekday-matched baseline, ${SNAPSHOT_MARKER} (<DATA AS OF date>)."
  "The top category led sales, ${SNAPSHOT_MARKER} (<DATA AS OF date>)."`,
)}
Use the block's own DATA AS OF date. A figure a gathered result carries is stated from that result, with no marker.`;

/**
 * Rule 19. The LAST rule of the answer prompt's static head, after rule 18,
 * so every byte in front of it is unchanged and the cached prefix only grows.
 */
export const STANDING_CONTEXT_RULE = `19. STANDING CONTEXT IS NOT THIS QUESTION'S FINDING. The STORES list above and the snapshot that follows
    these rules (DATA AS OF, NETWORK, STORE COMPARISON, INVENTORY, PRODUCT DROPS) are in front of you on
    every question, whatever was asked. The gathered results are what THIS question's own calls returned.
    When "answer" or "supportingData" states a figure, a count or a claim that you took from the snapshot
    or the STORES list, and no gathered result carries it, mark it where it first appears:
    "${SNAPSHOT_MARKER} (<the DATA AS OF date>)" for a snapshot fact, "${STORE_LIST_MARKER}" for a STORES
    figure. One marker covers the facts that follow it in the same sentence. Never word such a fact as
    something this question computed, checked or found — and that holds most of all when this question's
    calls failed or returned nothing. Keep the source's own label: the snapshot's "weekday-matched
    baseline" is not a "target", and a STORES figure is the "flat planning baseline". A figure that a
    gathered result carries is stated from the gathered result, with no marker.`;
