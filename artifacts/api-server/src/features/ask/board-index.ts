/**
 * The board index and board reads (founder, 19-Nov-2026): "how is my business
 * doing?" and "anything I should worry about?" should start from what the
 * boards already show, not from a blank plan.
 *
 *   - The BOARDS index rides in every Ask turn's per-question context (planner
 *     and agent loop): each board the user can see, its one-line description
 *     and its tiles with the question each answers. A few hundred characters,
 *     no figures, no data-service call.
 *   - A board READ fetches one board's current figures: every tile's own
 *     CARD NUMBERS block (card-numbers.ts, the same builder a board-scoped
 *     ask uses) plus that board's open action items from the insight ledger.
 *     The planner asks for one through `boards` in its plan; the agent loop
 *     through the read_board tool. The block reaches the answer as standing
 *     context and grounds the review gate's broad pool, exactly as a board
 *     the user opened does.
 *
 * Behind ASK_BOARD_INDEX (config.ts). Off = no index, no field, no tool:
 * every prompt is byte-identical to before.
 */
import { logger } from "../../lib/logger.js";
import { getBrand } from "../../lib/brand-profile.js";
// Type-only: card-numbers loads the board and pulse stores, which the planner and the
// agent engine (both import this module) must not pull in at import time.
import type { CardNumbersDeps } from "./card-numbers.js";

/** One board as the index lists it. */
export interface BoardIndexEntry {
  slug: string;
  title: string;
  description: string;
  /** "Tile title — the question it answers", in board order. */
  tiles: string[];
}

export const BOARD_INDEX_HEADER = "BOARDS";
export const BOARD_READS_HEADER = "BOARD FIGURES READ FOR THIS QUESTION";
/** Boards one turn may read: each is several tile models. */
export const MAX_BOARD_READS = 3;
const MAX_INDEX_BOARDS = 12;
const MAX_INDEX_TILES = 10;

/** What the index needs from the stores — tests inject these. */
export interface BoardIndexDeps {
  listBoards: (userId?: string) => Promise<Array<{ slug: string; title: string; description: string }>>;
  boardTiles: (slug: string, userId?: string) => Promise<string[]>;
  isBoardVisible: (slug: string) => boolean;
}

async function defaultIndexDeps(): Promise<BoardIndexDeps> {
  const [store, specs, caps, tileCards] = await Promise.all([
    import("../boards/board-store.js"),
    import("../boards/board-specs.js"),
    import("../boards/board-capabilities.js"),
    import("../pulse/tile-cards.js"),
  ]);
  return {
    listBoards: async (userId) => (await store.listBoards(userId ? { userId } : {})).boards,
    boardTiles: async (slug, userId) => {
      const hidden = new Set(caps.hiddenTileKeys());
      const spec = specs.getBoardSpec(slug);
      // Only tiles a read returns figures for (eval 19-Nov: the planner chose
      // Sales Deep Dive, whose three cards have no stored answer, and read nothing):
      // a built-in tile with a server-side card model, an Ask-added card with a stored answer.
      const own = (spec?.tiles ?? [])
        .filter((t) => !hidden.has(t.key) && t.vizKind !== "actions-today" && hasServerModel(tileCards.cardForRef(t.key, "tile").cardSpec))
        .map((t) => tileLine(t.title, t.question || t.subtitle))
        .filter(Boolean);
      const detail = (await store.getBoardDetail(slug, userId).catch(() => null)) as { cards?: Array<{ title?: string; description?: string; answer?: unknown }> } | null;
      const added = (detail?.cards ?? []).filter((c) => c.title && c.answer).map((c) => tileLine(c.title!, c.description ?? ""));
      return [...own, ...added];
    },
    isBoardVisible: (slug) => caps.isBoardVisible(slug),
  };
}

/** card-numbers.ts boardNumbers' test: a renderer and a source, or the tile is drawn in the browser only. */
function hasServerModel(cardSpec: unknown): boolean {
  const rs = cardSpec as { renderer?: unknown; source?: unknown } | null;
  return Boolean(rs && typeof rs.renderer === "string" && Array.isArray(rs.source) && rs.source.length);
}

function tileLine(title: string, about: string): string {
  const a = about.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  const t = title.trim();
  // A banner tile has no title of its own: its question names it.
  return t && a ? `${t} — ${a}` : t || a;
}

/** The boards this user can see, with their tiles. Never throws: a failure is an empty index. */
export async function loadBoardIndex(userId?: string, injected?: BoardIndexDeps): Promise<BoardIndexEntry[]> {
  if (!getBrand() && !injected) return [];
  try {
    const deps = injected ?? (await defaultIndexDeps());
    const boards = (await deps.listBoards(userId)).filter((b) => deps.isBoardVisible(b.slug)).slice(0, MAX_INDEX_BOARDS);
    const entries = await Promise.all(
      boards.map(async (b) => ({
        slug: b.slug,
        title: b.title,
        description: (b.description ?? "").replace(/\s+/g, " ").trim(),
        tiles: (await deps.boardTiles(b.slug, userId).catch(() => [] as string[])).slice(0, MAX_INDEX_TILES),
      })),
    );
    // A board with nothing on it has nothing to read.
    return entries.filter((e) => e.tiles.length);
  } catch (err) {
    logger.warn({ err }, "ask: board index could not be built");
    return [];
  }
}

/** The index as the planner and the agent loop read it. Empty string for no boards. */
export function renderBoardIndex(entries: BoardIndexEntry[], how: "plan" | "agent"): string {
  if (!entries.length) return "";
  const use =
    how === "plan"
      ? `To start from what a board shows, put its slug in the plan's "boards" (at most ${MAX_BOARD_READS}); its current tile figures and open action items are read and given to the answer.`
      : `To start from what a board shows, call read_board with its slug (at most ${MAX_BOARD_READS} boards a turn); it returns the board's current tile figures and open action items.`;
  return [
    `${BOARD_INDEX_HEADER} — the user's boards, each tile a chart they see every day. ${use} ` +
      `Read a board for a general question about the business ("how is the business doing", "anything I should worry about", "what needs attention") and when a tile below answers the question directly. ` +
      `A question about one specific measure, window or entity still gets its own metric calls; a board read is a starting point, not a substitute.`,
    ...entries.map((e) => `- ${e.slug} "${e.title}"${e.description ? `: ${e.description.replace(/\.$/, "")}` : ""}. Tiles: ${e.tiles.join("; ")}.`),
  ].join("\n");
}

/** Board slugs a plan or a tool call asked for, kept to the index and the cap. */
export function boardSlugsToRead(asked: unknown, allowed: string[]): string[] {
  if (!Array.isArray(asked)) return [];
  const ok = new Set(allowed);
  return [...new Set(asked.map((s) => String(s).trim()).filter((s) => ok.has(s)))].slice(0, MAX_BOARD_READS);
}

/** What a read needs beyond card-numbers — tests inject these. */
export interface BoardReadDeps {
  cardNumbers?: CardNumbersDeps;
  /** The board's BOARD NUMBERS block — tests inject it; absent = card-numbers.ts resolveCardNumbers. */
  numbers?: (entry: BoardIndexEntry, userId?: string) => Promise<string | undefined>;
  /** The board's open action lines (actions/ask-context.ts actionLinesForBoard). */
  actionLines?: (slug: string) => Promise<string[]>;
  /** false = the bare read (the summary pass reads the board this way, never its own earlier summary). Default true. */
  withSummary?: boolean;
  /** The board's stored summary as text (actions/board-summary.ts), or null — tests inject it. */
  summary?: (slug: string) => Promise<string | null>;
  /** The stored summary across boards as text, or null — tests inject it. */
  overall?: () => Promise<string | null>;
}

async function defaultSummaryText(slug: string): Promise<string | null> {
  const m = await import("../actions/board-summary.js");
  const s = await m.boardSummaryFor(slug);
  return s && s.status === "ok" ? m.boardSummaryText(s) : null;
}

async function defaultOverallText(): Promise<string | null> {
  try {
    const m = await import("../actions/board-summary.js");
    const { overall } = await m.listSummaries();
    if (!overall || overall.status !== "ok") return null;
    return [`${overall.headline}`, ...overall.points.map((p) => `- [${p.severity}] ${p.about}: ${p.text}`), `Action: ${overall.action ?? "none"}`].join("\n");
  } catch {
    return null;
  }
}

async function defaultActionLines(slug: string): Promise<string[]> {
  const [ledger, ctx] = await Promise.all([import("../actions/insight-ledger.js"), import("../actions/ask-context.js")]);
  return ctx.actionLinesForBoard(await ledger.listInsightsForBoards([slug]), slug);
}

/** One board's read: its BOARD NUMBERS block and its open action items. Never throws. */
export async function readBoard(entry: BoardIndexEntry, userId?: string, deps: BoardReadDeps = {}): Promise<string> {
  const numbersOf =
    deps.numbers ??
    (async (e: BoardIndexEntry, u?: string) => {
      const { resolveCardNumbers } = await import("./card-numbers.js");
      return resolveCardNumbers({ kind: "board", ref: e.slug, label: e.title } as never, deps.cardNumbers, u);
    });
  const withSummary = deps.withSummary !== false;
  const [numbers, actions, summary] = await Promise.all([
    numbersOf(entry, userId),
    (deps.actionLines ?? defaultActionLines)(entry.slug).catch((err: unknown) => {
      logger.warn({ err, slug: entry.slug }, "ask: board action items could not be read");
      return null;
    }),
    withSummary ? (deps.summary ?? defaultSummaryText)(entry.slug).catch(() => null) : Promise.resolve(null),
  ]);
  const summaryPart = summary ? `BOARD SUMMARY of "${entry.title}" (written after the last sync from every tile above; its figures are the tiles' own):\n${summary}` : "";
  const actionPart =
    actions === null
      ? `OPEN ACTION ITEMS on "${entry.title}": could not be read just now.`
      : actions.length
        ? [`OPEN ACTION ITEMS on "${entry.title}" (${actions.length}, ranked as the board shows them):`, ...actions].join("\n")
        : `OPEN ACTION ITEMS on "${entry.title}": none — no item on this board needs a look today.`;
  return [numbers ?? "", actionPart, summaryPart].filter(Boolean).join("\n\n");
}

/** Several boards' reads under one header, in the order asked. Empty string for none. */
export async function readBoards(slugs: string[], index: BoardIndexEntry[], userId?: string, deps: BoardReadDeps = {}): Promise<string> {
  const bySlug = new Map(index.map((e) => [e.slug, e] as const));
  const entries = boardSlugsToRead(slugs, index.map((e) => e.slug)).map((s) => bySlug.get(s)!);
  if (!entries.length) return "";
  const [blocks, overall] = await Promise.all([
    Promise.all(entries.map((e) => readBoard(e, userId, deps))),
    deps.withSummary === false ? Promise.resolve(null) : (deps.overall ?? defaultOverallText)().catch(() => null),
  ]);
  const overallPart = overall ? `ACTIONS ACROSS BOARDS SUMMARY (written after the last sync from every board's summary):\n${overall}` : "";
  return joinBoardReads(overallPart ? [overallPart, ...blocks] : blocks);
}

/** The reads as one block the answer and the review gate see. */
export function joinBoardReads(blocks: string[]): string {
  const kept = blocks.filter((b) => b.trim());
  if (!kept.length) return "";
  return [
    `${BOARD_READS_HEADER} — read off the user's boards as they stand now, not computed for this question. Quote a figure as shown, and name its board once, the first time a figure from that board is used. A tile marked unavailable has no figures here; never guess them. A figure a gathered result [dN] also carries is stated from that result.`,
    ...kept,
  ].join("\n\n");
}

/**
 * The card-numbers grounding with this turn's board reads folded in. A read is
 * fetched FOR this question, so it grounds the narrow this-turn pool too
 * (isSubject): eval 19-Nov, the first draft quoted "DIY kits ₹55.0K (77.3%
 * share) per the Product Catalogue board" and the review gate, which grounds
 * a percentage only in the narrow pool, had it rewritten out.
 */
export function withBoardReads(
  card: { block: string; isSubject: boolean } | undefined,
  boardReads: string | undefined,
): { block: string; isSubject: boolean } | undefined {
  if (!boardReads?.trim()) return card;
  return { block: [card?.block, boardReads].filter(Boolean).join("\n\n"), isSubject: true };
}

/** This turn's reads so far plus new per-board blocks (the agent may read in several steps). */
export function mergeBoardReads(existing: string | undefined, blocks: string[]): string {
  const kept = blocks.filter((b) => b.trim());
  if (!kept.length) return existing ?? "";
  return existing?.trim() ? [existing, ...kept].join("\n\n") : joinBoardReads(kept);
}

/** Whether a board's read is already in this turn's block. */
export function alreadyReadBoard(reads: string | undefined, entry: BoardIndexEntry): boolean {
  return Boolean(reads?.includes(`OPEN ACTION ITEMS on "${entry.title}"`));
}

/** How many of the index's boards this turn has read. */
export function boardsReadIn(reads: string | undefined, index: BoardIndexEntry[]): number {
  return index.filter((e) => alreadyReadBoard(reads, e)).length;
}
