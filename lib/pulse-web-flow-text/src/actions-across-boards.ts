/**
 * "Actions across boards" — the pulse card's model and its WhatsApp text
 * ("actions:across-boards"), shared between api-server (the send, the send
 * gate and the PNG companion) and web (the Pulse Digest's rendition).
 *
 * Moved here from api-server's cards/actions-across-boards.ts on 28-Sep-2026
 * for the reason the two Web Flow cards were: the card is WhatsApp-TEXT-first,
 * the digest owes the reader what the send contains, and until the text lived
 * where the browser can import it the digest had no rendition at all and fell
 * back to the PNG (RegistryCards.test.tsx was red on it from early September).
 * One function, two callers — never a client copy.
 *
 * Nothing here computes a business number. The rows arrive ranked-by and
 * rupee-valued from the boards and the insight ledger (the api-server's
 * adapters/actions.ts); this module filters them by scope and mode, orders
 * them, and writes them out.
 */
import { inr } from "./format.js";

/** The three bands, as the Actions pane names them (api-server features/actions/types.ts ActionSeverity). */
export type ActionsBand = "act_today" | "needs_look" | "worth_knowing";

const BAND_ORDER: Record<ActionsBand, number> = { act_today: 0, needs_look: 1, worth_knowing: 2 };

export const ACTIONS_BAND_LABEL: Record<ActionsBand, string> = {
  act_today: "Act today",
  needs_look: "Needs a look",
  worth_knowing: "Worth knowing",
};

/**
 * How a row stands against what was last sent:
 *   new        never sent (no last_sent_signature)
 *   changed    sent before at a different signature — a band or rupee-bucket move
 *   unchanged  sent before at this signature — the daily copy counts it, does not repeat it
 *   recovered  sent before, and the board no longer states it — worth saying once
 */
export type Delivery = "new" | "changed" | "unchanged" | "recovered";

export interface ActionsRow {
  boardSlug: string;
  boardTitle: string;
  severity: ActionsBand;
  impactInr: number;
  title: string;
  /** The board's own next step, or the ledger's driver-derived one where an investigation wrote it. */
  action: string | null;
  /** The provider's item id (the ledger's item_refs key); absent for a row the ledger authored. */
  itemId?: string;
  /** The ledger row this item maps onto, when it has one. */
  ledgerKey: string | null;
  /** The ledger's current signature for the row (band + rupee bucket). */
  signature: string | null;
  /** "kind|id" of the thing the row is about — the merge key across sources. */
  entity?: string | null;
  source?: "board" | "holistic-scan" | "lookback-scan";
  delivery: Delivery;
}

export interface ActionsAcrossBoardsModel {
  /** Business date the boards are read at. */
  latest: string;
  /** Every board the adapter read, in registry order, so "nothing from X" is visible. */
  boards: { slug: string; title: string; items: number }[];
  /** Every open row, plus recovered ones (delivery "recovered") — the modes decide what prints. */
  rows: ActionsRow[];
}

/** Presentation, never numbers: which boards this copy is scoped to, and whether it carries the delta or everything. */
export interface ActionsPresentation {
  boards?: string[];
  mode?: "delta" | "all";
}

/** Ranked the way the pane ranks: band first, rupees within the band. */
export function rankRows(rows: ActionsRow[]): ActionsRow[] {
  return [...rows].sort((a, b) => BAND_ORDER[a.severity] - BAND_ORDER[b.severity] || b.impactInr - a.impactInr);
}

/** The open rows in scope (recovered ones excluded), ranked. */
export function scopedRows(m: ActionsAcrossBoardsModel, p?: ActionsPresentation): ActionsRow[] {
  const only = p?.boards?.length ? new Set(p.boards) : null;
  return rankRows(m.rows.filter((r) => r.delivery !== "recovered" && (!only || only.has(r.boardSlug))));
}

/** What this copy of the pulse prints — and, after a confirmed send, marks as sent. */
export function rowsToSend(m: ActionsAcrossBoardsModel, p?: ActionsPresentation): ActionsRow[] {
  const mode = p?.mode ?? "delta";
  const only = p?.boards?.length ? new Set(p.boards) : null;
  const inScope = m.rows.filter((r) => !only || only.has(r.boardSlug));
  if (mode === "all") return rankRows(inScope.filter((r) => r.delivery !== "recovered"));
  return rankRows(inScope.filter((r) => r.delivery === "new" || r.delivery === "changed" || r.delivery === "recovered"));
}

export function shortDate(iso: string): string {
  const [y, mo, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, mo! - 1, d!));
  return dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

export function boardsInScope(m: ActionsAcrossBoardsModel, p?: ActionsPresentation) {
  return p?.boards?.length ? m.boards.filter((b) => p.boards!.includes(b.slug)) : m.boards;
}

/** One line for the digest's read-out under the card. */
export function actionsAcrossBoardsRead(m: ActionsAcrossBoardsModel, p?: ActionsPresentation): string {
  const open = scopedRows(m, p);
  if (!open.length) return "Nothing is outside its normal range today.";
  const mode = p?.mode ?? "delta";
  const send = rowsToSend(m, p);
  const boards = new Set(open.map((r) => r.boardSlug)).size;
  const act = open.filter((r) => r.severity === "act_today").length;
  const top = open[0]!;
  const head = `${open.length} item${open.length === 1 ? "" : "s"} across ${boards} board${boards === 1 ? "" : "s"}, ${act} to act on today`;
  if (mode === "delta") {
    const fresh = send.filter((r) => r.delivery !== "recovered").length;
    const gone = send.length - fresh;
    return `${head}. ${fresh} new or changed since the last send${gone ? `, ${gone} recovered` : ""}.`;
  }
  return `${head}. Top: ${top.title} (${top.boardTitle}${top.impactInr ? `, ${inr(top.impactInr)}` : ""}).`;
}

function rowLine(r: ActionsRow, marker: string): string[] {
  // A title that already carries its rupee figure ("— ₹3.5L of opportunity")
  // is not suffixed with it a second time.
  const rupees = r.impactInr > 0 && !r.title.includes(inr(r.impactInr)) ? ` — ${inr(r.impactInr)}` : "";
  const out = [`• ${marker}[${r.boardTitle}] ${r.title}${rupees}`];
  if (r.action) out.push(`  → ${r.action}`);
  return out;
}

function bandBlocks(rows: ActionsRow[], marker: (r: ActionsRow) => string): string[] {
  const lines: string[] = [];
  for (const band of ["act_today", "needs_look", "worth_knowing"] as const) {
    const inBand = rows.filter((r) => r.severity === band);
    if (!inBand.length) continue;
    lines.push("", `*${ACTIONS_BAND_LABEL[band].toUpperCase()} · ${inBand.length}*`);
    for (const r of inBand) lines.push(...rowLine(r, marker(r)));
  }
  return lines;
}

/**
 * The WhatsApp message. Delta: what is new, what changed, what recovered, and
 * one line counting the rest. All: the whole open list, band by band, "new"
 * rows marked. Complete either way: a phone fit reformats, it never drops a
 * row it set out to send.
 */
export function actionsAcrossBoardsText(m: ActionsAcrossBoardsModel, p?: ActionsPresentation): string {
  const mode = p?.mode ?? "delta";
  const only = boardsInScope(m, p);
  const scope = only.length === m.boards.length ? "" : ` · ${only.map((b) => b.title).join(", ")}`;
  const open = scopedRows(m, p);
  const send = rowsToSend(m, p);
  const lines: string[] = [];

  if (mode === "delta") {
    lines.push(`*Actions across boards · what moved* · ${shortDate(m.latest)}${scope}`);
    const fresh = send.filter((r) => r.delivery === "new");
    const changed = send.filter((r) => r.delivery === "changed");
    const recovered = send.filter((r) => r.delivery === "recovered");
    if (!send.length) {
      lines.push("Nothing new since the last send.");
    }
    if (fresh.length) {
      lines.push("", `*NEW · ${fresh.length}*`);
      lines.push(...bandBlocks(fresh, () => "").slice(1));
    }
    if (changed.length) {
      lines.push("", `*CHANGED · ${changed.length}* — moved band or size since last sent`);
      lines.push(...bandBlocks(changed, () => "").slice(1));
    }
    if (recovered.length) {
      lines.push("", `*RECOVERED · ${recovered.length}* — no longer flagged`);
      for (const r of recovered) lines.push(`• [${r.boardTitle}] ${r.title}`);
    }
    const unchanged = open.filter((r) => r.delivery === "unchanged").length;
    if (unchanged) lines.push("", `${unchanged} still open, unchanged since last sent — Monday's roll-up carries the whole list.`);
  } else {
    lines.push(`*Actions across boards · everything open* · ${shortDate(m.latest)}${scope}`);
    if (!open.length) lines.push("Nothing is outside its normal range today.");
    else lines.push(...bandBlocks(open, (r) => (r.delivery === "new" ? "(new) " : "")));
    const silent = only.filter((b) => b.items === 0).map((b) => b.title);
    if (silent.length) lines.push("", `Nothing from ${silent.join(", ")} today.`);
  }
  lines.push("", "Open Munim → Boards → Actions across boards for the full read.");
  return lines.join("\n");
}
