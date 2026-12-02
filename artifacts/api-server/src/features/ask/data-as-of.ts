/**
 * "Data as of" on an Ask answer — d2c brand contract §1 "freshness".
 *
 * Ask's date windows anchor on the latest data day, so "today", "so far" and
 * "this week" end on the last SYNCED day while the owner's clock is later. When
 * an answer's executed window reaches that edge and the clock has passed the
 * data (lib/freshness.ts windowTouchesUnsynced), the answer says what it is as
 * of — "Data as of 1 Oct (synced 2 Oct 08:53); anything after that is not
 * synced yet, so it is not counted (it is not zero)" — and carries `dataAsOf`.
 *
 * Applied after the graph (askQuestion), so the planner, the executor and the
 * validator are untouched: the note names dates, never a business number.
 * Legacy Munim, a brand without freshness, an answer that ran nothing, or a
 * window wholly in the settled past: the result is returned unchanged.
 */
import { currentFreshness, unsyncedNote, windowTouchesUnsynced, type Freshness } from "../../lib/freshness.js";
import type { AskResult } from "./ask-service.js";

const ISO_DAY = /\d{4}-\d{2}-\d{2}/g;

/** The last day any executed metric's window reaches (null when none names a date). */
export function windowEnd(result: Pick<AskResult, "workingDetail">): string | null {
  const days = (result.workingDetail ?? []).flatMap((e) => e.window.match(ISO_DAY) ?? []);
  return days.length ? days.sort()[days.length - 1]! : null;
}

export function applyDataAsOf(
  result: AskResult,
  f: Freshness | null = currentFreshness(),
  now: Date = new Date(),
): AskResult {
  if (!f || result.failed || !result.workingDetail?.length) return result;
  if (!windowTouchesUnsynced(f, windowEnd(result), now)) return result;
  const note = unsyncedNote(f);
  result.dataAsOf = { ...f, note };
  if (!result.answer.includes("not synced yet")) result.answer = `${result.answer.trimEnd()}\n\n_${note}_`;
  return result;
}
