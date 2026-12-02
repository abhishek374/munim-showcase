/**
 * ASK_ISSUE_CHECK (5-Oct-2026, issue-check.ts) — the per-issue answer check
 * after finalize: one TypeSafe Jev request scores the finished answer on each
 * catalogue issue (jargon, data-less advice, invented specifics, generic next
 * step, unsupported cause, source-change cause, unsupported settling,
 * non-answer, window shift) and points at the sentence.
 *
 *   off     (default; prod) — the node is not visited; nothing changes.
 *   shadow  (dev)           — flags recorded on result.review.issueCheck and
 *                             the "issue-check" ledger row; the answer is
 *                             byte-for-byte what finalize built.
 *   drop                    — a flagged sentence is removed when it is safe
 *                             (issue-check.ts dropSafety); the rest is logged.
 *   revise                  — drop, then ONE revision pass for the flags a
 *                             drop cannot fix, re-checked once; never a loop.
 *
 * Kept OUT of config.ts on purpose: that file belongs to another workstream
 * this week (5-Oct coordination note). graph.ts imports the flag from here.
 * Any other value reads as off. Needs TYPESAFE_API_KEY; without it the check
 * is skipped ("no-key") and the answer ships unchanged.
 */
import definitions from "./issue-check.v1.json";

export type IssueCheckMode = "off" | "shadow" | "drop" | "revise";

export function parseIssueCheckMode(raw: string | undefined): IssueCheckMode {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "shadow" || v === "drop" || v === "revise" ? v : "off";
}

export const ASK_ISSUE_CHECK: IssueCheckMode = parseIssueCheckMode(process.env.ASK_ISSUE_CHECK);

/** The revision pass's model (revise mode only). Unset = GEMINI_MODEL, the answer's own model. */
export const ASK_ISSUE_CHECK_REVISE_MODEL = process.env.ASK_ISSUE_CHECK_REVISE_MODEL?.trim() || undefined;

export type IssueAction = "drop" | "revise" | "log";

export interface IssueDefinition {
  name: string;
  action: IssueAction;
  threshold: number;
  q: string;
  yes: string;
  no: string;
  fix: string;
}

export interface IssueCheckDefinitions {
  version: string;
  /** A pointer below this probability is not confident enough to drop by. */
  pointerMin: number;
  /** What one revision pass is assumed to cost, for the budget skip. */
  reviseEstimateCents: number;
  /** Skip the check / the revision when the request has less than this left of ASK_REQUEST_DEADLINE_MS. */
  deadlineMarginMs: { check: number; revise: number };
  issues: Record<string, IssueDefinition>;
}

/** The versioned definitions and thresholds (issue-check.v1.json). */
export const ISSUE_DEFINITIONS: IssueCheckDefinitions = definitions as IssueCheckDefinitions;
