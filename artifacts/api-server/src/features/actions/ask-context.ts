/**
 * What Munim is told when the user opens Ask from "Actions across boards"
 * (HANDOFF-actions-across-boards.md §21.6) — the same dock the boards and
 * Pulse Studio have, with the ledger as its context instead of a board.
 *
 * The description is the ranked list the pane shows, in words: band, board,
 * title, the rupees it is ranked by, the next step where one is held, and
 * whether an investigation has run. When the user asked from ONE row, that
 * row is named first as the subject. Nothing here is computed — it is the
 * ledger read back, so what Munim discusses is what the pane states (§6).
 */
import { listInsightsForBoards, findByItemRef } from "./insight-ledger.js";
import { getBoardDetail } from "../boards/board-store.js";
import { inr } from "./format.js";
import { renderCardNumbersBlock, type CardNumbers } from "../ask/card-numbers.js";
import { SEVERITY_ORDER, type ActionSeverity, type InsightRow } from "./types.js";

/** The boards the pane reads today — the same list the actions pulse declares. */
export const ACTIONS_BOARDS = ["network-pulse", "product-catalogue", "inventory-aging", "web-flow"] as const;

const BAND_LABEL: Record<ActionSeverity, string> = {
  act_today: "ACT TODAY",
  needs_look: "NEEDS A LOOK",
  worth_knowing: "WORTH KNOWING",
};

interface Line {
  boardSlug: string;
  severity: ActionSeverity;
  impact: number;
  title: string;
  action: string | null;
  investigated: boolean;
  verdict: string | null;
  why: string | null;
  itemId: string;
}

function linesOf(rows: InsightRow[]): Line[] {
  const out: Line[] = [];
  for (const row of rows) {
    if (row.status === "recovered" || row.status === "resolved") continue;
    if (row.source === "holistic-scan" || row.source === "lookback-scan") {
      const ref = row.itemRefs[0];
      if (!ref || !row.title || !row.severity) continue;
      out.push({ boardSlug: ref.boardSlug, severity: row.severity, impact: row.impactInr ?? 0, title: row.title, action: row.action, investigated: row.why != null, verdict: row.verdict, why: row.why, itemId: ref.itemId });
      continue;
    }
    // A flagged row: one line per board item on it (the pane shows the lead
    // and names the rest — here the model may as well see them all).
    for (const ref of row.itemRefs) {
      out.push({ boardSlug: ref.boardSlug, severity: ref.severity, impact: ref.impactRupees, title: ref.title, action: row.why != null ? row.action : null, investigated: row.why != null, verdict: row.verdict, why: row.why, itemId: ref.itemId });
    }
  }
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.impact - a.impact);
}

/**
 * The verdict a summary prompt is told. A "not-an-anomaly" row whose check
 * could not judge the move reads "untested" (ACTIONS-RENDERING-GUIDELINES
 * §0.4): its rendered why says "Munim could not tell", or — a row written
 * before 24-Nov-2026 — printed a usual swing of ±0.0%, which is the same
 * untested check under the old wording (the Batman row that went out as
 * "within its normal range at ₹24.4k against ₹95.4k expected").
 */
export function summaryVerdict(verdict: string | null, why: string | null): string | null {
  if (verdict !== "not-an-anomaly" || !why) return verdict;
  return /^Munim could not tell|usual swing is ±0\.0%/.test(why) ? "untested" : verdict;
}

/**
 * One board's open items as the Actions pane ranks them, one line each — the
 * board read's action part (ask/board-index.ts).
 */
export function actionLinesForBoard(rows: InsightRow[], slug: string): string[] {
  return linesOf(rows)
    .filter((l) => l.boardSlug === slug)
    .map((l) => {
      const verdict = summaryVerdict(l.verdict, l.why);
      return `- ${BAND_LABEL[l.severity]}: ${l.title}${l.impact ? ` (money involved: ${inr(l.impact)})` : ""}${l.action ? ` → ${l.action}` : ""}${l.investigated ? ` (investigated${verdict ? `: ${verdict}` : ""}${l.why ? ` — ${l.why}` : ""})` : ""} [item ${l.itemId}]`;
    });
}

export interface SourceBoard {
  title: string;
  description?: string | null;
}

/**
 * "actions:<slug>|<itemId>" → its two halves; null for the whole list
 * ("actions", or the older "all") and for anything malformed. The "actions:"
 * prefix is what lets the dock's history menu find these threads.
 */
export function parseItemRef(ref: string | null | undefined): { boardSlug: string; itemId: string } | null {
  if (!ref || ref === "all" || ref === "actions") return null;
  const body = ref.startsWith("actions:") ? ref.slice("actions:".length) : ref;
  const sep = body.indexOf("|");
  if (sep <= 0 || sep === body.length - 1) return null;
  return { boardSlug: body.slice(0, sep), itemId: body.slice(sep + 1) };
}

function targetText(row: InsightRow): string | null {
  const t = row.target;
  if (!t) return null;
  const where = t.filters?.length
    ? ` where ${t.filters.map((f) => (Array.isArray(f.value) ? `${f.column} in (${f.value.length} values)` : `${f.column} = ${f.value}`)).join(" and ")}`
    : "";
  return `${t.table}.${t.metric}${where} over ${t.windowDays} day${t.windowDays === 1 ? "" : "s"}`;
}

/**
 * Pure: the description from rows already read — tests feed rows directly.
 * With an item ref, the subject gets its SOURCE BOARD (the board's own framing)
 * and everything the ledger holds on the row — body, context line, drivers,
 * investigation — so the model reads the row the way the expanded panel
 * shows it, not just its title (founder ask, 6-Sep: "capture the main board
 * it is coming from, with the context of that as well").
 */
export function describeActionsRows(rows: InsightRow[], ref: string | null, label: string, board?: SourceBoard | null): string {
  const lines = linesOf(rows);
  const parsed = parseItemRef(ref);
  const subject = parsed ? lines.find((l) => l.boardSlug === parsed.boardSlug && l.itemId === parsed.itemId) : undefined;
  const subjectRow = parsed ? rows.find((r) => r.itemRefs.some((x) => x.boardSlug === parsed.boardSlug && x.itemId === parsed.itemId)) : undefined;
  const parts: string[] = [
    `The user has "${label}" open — Munim's read of every board's exceptions, ranked by band (act today, needs a look, worth knowing) and by rupees at stake within the band. The rupee is the gap or the value at stake the board itself states — a rank, not a forecast of what is lost.`,
  ];
  if (subject) {
    parts.push(
      "",
      `THE ITEM THE USER IS ASKING ABOUT: "${subject.title}" (${BAND_LABEL[subject.severity].toLowerCase()}, board ${subject.boardSlug}${subject.impact ? `, ${inr(subject.impact)}` : ""}).` +
        (subject.action ? ` Next step on record: ${subject.action}` : "") +
        (subject.why ? ` Munim's investigation so far: ${subject.why}` : " No investigation has run on it yet — if asked why, investigate rather than guess."),
    );
    if (board) {
      const framing = board.description?.trim().replace(/\.$/, "");
      parts.push(`SOURCE BOARD: "${board.title}"${framing ? ` — ${framing}` : ""}. Its tiles' figures follow under CARD NUMBERS; a question about this item is a question about that board's numbers.`);
    }
    if (subjectRow) {
      const detail: string[] = [];
      if (subjectRow.body) detail.push(`What the row states: ${subjectRow.body}`);
      if (subjectRow.contextLine) {
        detail.push(`Basis: ${subjectRow.contextLine}`);
        // A row compared against the demand forecast, investigated against the
        // weekday baseline (or the other way round), can read as two truths.
        // The answer must say which expectation it is answering against and
        // reconcile the two when they disagree — never silently switch.
        detail.push(`The row's own comparison is the one stated in its basis. If your figures use a different expectation (a weekday-matched baseline instead of the demand forecast, or a different window), say so and reconcile the two in one sentence — do not quietly answer against a different yardstick.`);
      }
      if (subjectRow.drivers?.length) detail.push(`What moved it: ${subjectRow.drivers.map((d) => `${d.label} ${d.value}${d.unit ? ` (${d.unit})` : ""}`).join("; ")}`);
      if (subjectRow.status === "ongoing") detail.push(`Open since ${subjectRow.firstSeenAt.slice(0, 10)} — not a new problem today.`);
      if (subjectRow.reviewVerdict) detail.push(`A person reviewed the diagnosis as ${subjectRow.reviewVerdict}.`);
      // The investigation already run for this row IS the shared context
      // (founder, 6-Sep): what was measured, which drivers and slices were
      // checked, the verdict — so an answer builds on it instead of starting
      // the same RCA over.
      const target = targetText(subjectRow);
      if (subjectRow.why != null) {
        detail.push(
          `INVESTIGATION ON RECORD${subjectRow.investigatedAt ? ` (run ${subjectRow.investigatedAt.slice(0, 10)}` : " ("}${subjectRow.verdict ? `, verdict ${subjectRow.verdict}` : ""}): ` +
            (target ? `measured ${target}. ` : "") +
            `Finding: ${subjectRow.why} ` +
            `Build on this — it already checked every driver and slice listed under "What moved it"; do not run the same investigation again unless the user asks for a fresh one.`,
        );
      } else if (target) {
        detail.push(`Not investigated yet. The investigation it would run: ${target}.`);
      }
      if (detail.length) parts.push(...detail);
    }
  }
  if (!lines.length) {
    parts.push("", "Nothing is outside its normal range today — the list is empty.");
  } else {
    parts.push("", `EVERY OPEN ITEM (${lines.length}):`);
    for (const band of ["act_today", "needs_look", "worth_knowing"] as const) {
      const inBand = lines.filter((l) => l.severity === band);
      if (!inBand.length) continue;
      parts.push(`${BAND_LABEL[band]} · ${inBand.length}`);
      for (const l of inBand) {
        parts.push(`- [${l.boardSlug}] ${l.title}${l.impact ? ` (money involved: ${inr(l.impact)})` : ""}${l.action ? ` → ${l.action}` : ""}${l.investigated ? ` (investigated${l.verdict ? `: ${l.verdict}` : ""})` : ""}`);
      }
    }
  }
  parts.push(
    "",
    "Answer about these items from the numbers stated. Rows marked (investigated) already hold a finished investigation — its finding is the shared context; build on it and quote it, do not repeat it from scratch. When the user asks why a row with NO investigation moved, run one rather than reasoning from the title. Do not propose board edits here — this is a reading surface, not a board.",
  );
  return parts.join("\n");
}

export async function describeActionsContext(ref: string | null, label: string): Promise<string> {
  const rows = await listInsightsForBoards([...ACTIONS_BOARDS]);
  const parsed = parseItemRef(ref);
  let board: SourceBoard | null = null;
  if (parsed) {
    const b = (await getBoardDetail(parsed.boardSlug).catch(() => null)) as { title?: string; description?: string | null } | null;
    if (b?.title) board = { title: b.title, description: b.description ?? null };
  }
  return describeActionsRows(rows, ref, label, board);
}

/**
 * "Why … again?", "run it fresh", "re-investigate": the user wants a new run,
 * not the record. Everything else about an investigated row builds on the
 * record (HANDOFF §21.6).
 */
export function wantsFreshInvestigation(question: string): boolean {
  return /\b(again|afresh|fresh|re-?run|re-?investigate|re-?check|from scratch|redo)\b/i.test(question);
}

/** The source tile of an item, as the ledger recorded it — the key CARD NUMBERS renders. */
export async function sourceTileOf(ref: string | null | undefined): Promise<{ boardSlug: string; sourceTileKey: string } | null> {
  const parsed = parseItemRef(ref);
  if (!parsed) return null;
  const row = await findByItemRef(parsed.boardSlug, parsed.itemId);
  const hit = row?.itemRefs.find((x) => x.boardSlug === parsed.boardSlug && x.itemId === parsed.itemId);
  return { boardSlug: parsed.boardSlug, sourceTileKey: hit?.sourceTileKey ?? "" };
}

/**
 * The same list as a CARD NUMBERS block (ask/card-numbers.ts) — the shape
 * whose figures the answer's review gate accepts as "the card's own displayed
 * figures". Without this the ledger's rupees in the description were not
 * citable: the gate only trusts numbers from executed metric calls, and the
 * first live ask on the dock came back as a generic morning brief with every
 * ledger figure rewritten out (6-Sep). One table per band, ranked as the pane.
 */
export function actionsCardNumbers(rows: InsightRow[]): CardNumbers {
  const lines = linesOf(rows);
  const asOf = rows.map((r) => r.lastSeenAt.slice(0, 10)).sort().at(-1) ?? new Date().toISOString().slice(0, 10);
  const tables = (["act_today", "needs_look", "worth_knowing"] as const)
    .map((band) => ({ band, inBand: lines.filter((l) => l.severity === band) }))
    .filter((t) => t.inBand.length)
    .map((t) => ({
      label: BAND_LABEL[t.band],
      columns: ["Item", "Board", "₹ at stake", "Next step"],
      rows: t.inBand.map((l) => [l.title, l.boardSlug, l.impact ? inr(l.impact) : "—", l.action ?? "—"]),
    }));
  const act = lines.filter((l) => l.severity === "act_today").length;
  return {
    title: "Actions across boards",
    asOf,
    headline: lines.length ? `${lines.length} open item${lines.length === 1 ? "" : "s"} across ${new Set(lines.map((l) => l.boardSlug)).size} boards, ${act} to act on today` : "Nothing is outside its normal range today",
    tables,
    facts: [`${lines.filter((l) => l.investigated).length} investigated`],
  };
}

export async function actionsNumbersBlock(): Promise<string> {
  const rows = await listInsightsForBoards([...ACTIONS_BOARDS]);
  return renderCardNumbersBlock(actionsCardNumbers(rows));
}
