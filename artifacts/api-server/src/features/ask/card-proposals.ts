/**
 * Card / board / pulse edit proposals — computed in code, never by the model.
 *
 * Moved out of `routes/ask.ts` (P1 of the agent write-tools spec,
 * `.agents/specs/agent-write-tools.md` §2.2 step 1) so both the route (the
 * workflow-engine path, unchanged) and the future `propose_card` agent tool
 * (§2.2, P2) call ONE implementation of the replace/add/remove/move scoring
 * and the pulse registry-card placement. This move is behaviour-preserving:
 * every threshold, regex and wording below is copied verbatim from the route.
 *
 * `getBoardDetail` / `getPulse` reach the database (`@workspace/db` throws at
 * import time without `DATABASE_URL`), so the real stores are loaded lazily
 * on first use — the same pattern `card-numbers.ts` uses — and every
 * exported function takes an optional `CardProposalsDeps` so tests can inject
 * fakes with no database at all.
 */
import type { BoardEditProposal, PulseEditProposal } from "./ask-service.js";
import type { getBoardDetail } from "../boards/board-store.js";
import type { getPulse } from "../pulse/pulse-store.js";

export interface CardProposalsDeps {
  getBoardDetail: typeof getBoardDetail;
  getPulse: typeof getPulse;
}

let defaultDeps: Promise<CardProposalsDeps> | undefined;

/** The real stores — loaded once, on first use (see the import note above). */
function loadDefaultDeps(): Promise<CardProposalsDeps> {
  defaultDeps ??= Promise.all([
    import("../boards/board-store.js"),
    import("../pulse/pulse-store.js"),
  ]).then(([boardStore, pulseStore]) => ({
    getBoardDetail: boardStore.getBoardDetail,
    getPulse: pulseStore.getPulse,
  }));
  return defaultDeps;
}

async function resolveDeps(injected?: CardProposalsDeps): Promise<CardProposalsDeps> {
  return injected ?? loadDefaultDeps();
}

/**
 * The real stores, with the board lookups made AS the requesting user: a
 * private board is invisible to getBoardDetail without its owner (board-store
 * accessFor), so a proposal on it found no editable tiles and a tile turn on
 * it had no stored plan. Undefined without a user — the default lookups, as
 * before (WhatsApp, a tile refresh).
 */
export function boardDepsForUser(userId: string | undefined): CardProposalsDeps | undefined {
  if (!userId) return undefined;
  const getBoardDetail = (async (idOrSlug: string) => (await loadDefaultDeps()).getBoardDetail(idOrSlug, userId)) as CardProposalsDeps["getBoardDetail"];
  const getPulse = (async (id: string) => (await loadDefaultDeps()).getPulse(id)) as CardProposalsDeps["getPulse"];
  return { getBoardDetail, getPulse };
}

// ── Tokenizing / scoring helpers ──────────────────────────────────────────────

const STOP = new Set(["the", "and", "for", "with", "what", "which", "show", "this", "that", "how", "did", "are", "was", "were", "per", "each", "over", "last", "most", "top"]);

/** Light stemmer so "stores/store", "performance/perform", "compared/compare"
 * land on the same token — full stemming is overkill for tile titles. */
function stem(t: string): string {
  return t
    .replace(/(ance|ence|tion|sion|ment|ings?)$/u, "")
    .replace(/(ed|es|s)$/u, "")
    .replace(/(ly)$/u, "");
}

function tokenSet(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !STOP.has(t))
      .map(stem)
      .filter((t) => t.length >= 3),
  );
}

/** Overlap coefficient — forgiving when one side is phrased longer. Used for
 * COLUMN fingerprints only; for text it over-matches short titles ("Store
 * Sales Ranking" scored 1.0 against "Store Sales Density Ranking"). */
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / Math.min(a.size, b.size);
}

/** Jaccard — the stricter text similarity. */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** A new answer replaces an existing tile only when it clearly IS that tile,
 * revised — otherwise adding is the safe default. */
const REPLACE_THRESHOLD = 0.5;

const COMMAND_WORDS = new Set(["remove", "delete", "drop", "move", "put", "reorder", "tile", "card", "board", "bottom", "first", "please"]);

function targetTokens(question: string): Set<string> {
  const t = tokenSet(question);
  for (const w of COMMAND_WORDS) t.delete(stem(w));
  return t;
}

/** Remove/move phrasing, shared by the board-context and tile-context paths (and the workflow's proposal node, workflow-proposals.ts). */
export function structuralIntent(question: string): { wantsRemove: boolean; dir: "top" | "bottom" | "up" | "down" | null; wantsMove: boolean } {
  const wantsRemove = /\b(remove|delete|drop|get rid of)\b/i.test(question);
  const dir = /\b(?:to the )?top\b|\bfirst\b/i.test(question)
    ? ("top" as const)
    : /\b(?:to the )?bottom\b|\blast\b|\bend\b/i.test(question)
      ? ("bottom" as const)
      : /\bup\b/i.test(question)
        ? ("up" as const)
        : /\bdown\b/i.test(question)
          ? ("down" as const)
          : null;
  const wantsMove = /\b(move|reorder|put)\b/i.test(question) && dir !== null;
  return { wantsRemove, dir, wantsMove };
}

// ── Pulse edit proposals (Phase D) ────────────────────────────────────────────

/**
 * Registry-card placement for a pulse. Deterministic, in code: if the pulse
 * already sends this report, say so; on explicit swap language, replace the
 * most similar report-kind card; otherwise add. Approval executes through
 * POST/DELETE /api/pulses/:id/cards.
 */
export async function computePulseProposal(
  pulseId: string,
  reportType: string,
  reportName: string,
  question: string,
  /** Card-scoped dock (pulse-card context): the ref NAMES the card, so a
   *  registry match replaces THAT card — no title matching. */
  focusCardId: string | null = null,
  injected?: CardProposalsDeps,
): Promise<PulseEditProposal | undefined> {
  try {
    const deps = await resolveDeps(injected);
    const p = await deps.getPulse(pulseId);
    if (!p) return undefined;
    const cards = p.cards as { id: string; title: string; kind: string; reportType?: string | null }[];

    const focus = focusCardId ? cards.find((c) => c.id === focusCardId) : undefined;
    if (focus) {
      if (focus.reportType === reportType) {
        return {
          action: "already_present",
          pulseId,
          reportType,
          reportName,
          targetCardId: focus.id,
          targetTitle: focus.title,
          reason: `"${focus.title}" already sends ${reportName}`,
        };
      }
      return {
        action: "replace_card",
        pulseId,
        reportType,
        reportName,
        targetCardId: focus.id,
        targetTitle: focus.title,
        reason: "editing the card in context",
      };
    }

    const existing = cards.find((c) => c.reportType === reportType);
    if (existing) {
      return {
        action: "already_present",
        pulseId,
        reportType,
        reportName,
        targetCardId: existing.id,
        targetTitle: existing.title,
        reason: `this pulse already sends "${existing.title}"`,
      };
    }

    const wantsSwap = /\b(instead|replace|swap|rather than)\b|\bchange\s+(the|this)\s+card\b/i.test(question);
    const reportCards = cards.filter((c) => c.kind === "report" && c.reportType);
    if (wantsSwap && reportCards.length) {
      const qTokens = tokenSet(question);
      const target = reportCards
        .map((c) => ({ c, score: overlap(qTokens, tokenSet(c.title)) }))
        .sort((a, b) => b.score - a.score)[0]!.c;
      return {
        action: "replace_card",
        pulseId,
        reportType,
        reportName,
        targetCardId: target.id,
        targetTitle: target.title,
        reason: `you asked for ${reportName} instead of "${target.title}"`,
      };
    }

    return {
      action: "add_card",
      pulseId,
      reportType,
      reportName,
      targetCardId: null,
      targetTitle: null,
      reason: reportCards.length ? "joins the cards this pulse already sends" : "becomes this pulse's first sendable card",
    };
  } catch {
    return undefined;
  }
}

/**
 * The pulse dock's answer-card lanes (PulseDock.tsx proposalSlot), for the
 * ledger: an answer asked from a pulse card that carries data IS the modified
 * card (replace_card), one asked from the whole pulse is a new card
 * (add_card). Those proposals carry no pulseProposal object, so they were
 * never logged (live test 15-Sep: ask_llm_run.proposal null on an approved
 * "Add units sold as a column" edit). The WhatsApp version's lane redraws
 * instead of proposing — undefined.
 */
export function pulseDockProposal(
  contextKind: string | null | undefined,
  answer: { tableData?: unknown[] | null; chartData?: unknown[] | null },
): "replace_card" | "add_card" | undefined {
  const hasData = (answer.tableData?.length ?? 0) > 0 || (answer.chartData?.length ?? 0) > 0;
  if (!hasData) return undefined;
  if (contextKind === "pulse-card") return "replace_card";
  if (contextKind === "pulse") return "add_card";
  return undefined;
}

// ── Tile lookup, shared by the route and the propose_card tool ────────────────

/** Title scoring for a named tile — jaccard over the light-stemmed tokens, best first. */
function scoreTileTitles<T extends { title?: string | null }>(tiles: T[], qTokens: Set<string>): { c: T; score: number }[] {
  return tiles.map((c) => ({ c, score: jaccard(qTokens, tokenSet(c.title ?? "")) })).sort((a, b2) => b2.score - a.score);
}

/** "slug:cardId" → its parts; null when the ref does not name a card. */
export function tileRefParts(ref: string): { boardSlug: string; cardId: string } | null {
  const sep = ref.indexOf(":");
  if (sep <= 0 || sep === ref.length - 1) return null;
  return { boardSlug: ref.slice(0, sep), cardId: ref.slice(sep + 1) };
}

export interface BoardTileRef {
  cardId: string;
  title: string;
}

/** The ask-created tiles on a board — the only ones the edit lane touches (see computeTileProposal). */
async function editableTilesOf(boardRef: string, deps: CardProposalsDeps): Promise<BoardTileRef[]> {
  const b = await deps.getBoardDetail(boardRef);
  return (b?.cards ?? [])
    .filter((c) => (c as { cardId?: string }).cardId)
    .map((c) => ({ cardId: (c as { cardId: string }).cardId, title: c.title ?? "" }));
}

/** An ask-created tile on the board, by its row id; null when it is not there (or is spec-authored). */
export async function findBoardTile(boardRef: string, cardId: string, injected?: CardProposalsDeps): Promise<BoardTileRef | null> {
  try {
    const tiles = await editableTilesOf(boardRef, await resolveDeps(injected));
    return tiles.find((t) => t.cardId === cardId) ?? null;
  } catch {
    return null;
  }
}

/**
 * The tile a NAMED title points at — the propose_card tool's target lookup
 * (the model names the tile; code finds it). Same scoring as
 * computeStructuralProposal, at the bar that path uses when the question
 * mentions a tile explicitly (0.3): the model is always naming a tile here.
 * `tiles` lists what is on the board, so a miss can say what exists.
 */
export async function matchTileByTitle(
  boardRef: string,
  title: string,
  injected?: CardProposalsDeps,
): Promise<{ match: (BoardTileRef & { score: number }) | null; tiles: BoardTileRef[] }> {
  try {
    const tiles = await editableTilesOf(boardRef, await resolveDeps(injected));
    if (!tiles.length) return { match: null, tiles };
    const best = scoreTileTitles(tiles, tokenSet(title))[0]!;
    return { match: best.score >= 0.3 ? { ...best.c, score: Math.round(best.score * 100) / 100 } : null, tiles };
  } catch {
    return { match: null, tiles: [] };
  }
}

// ── Structural board proposals (remove / move a tile) ─────────────────────────

/**
 * Proposals for TILE context — what the Studio dock's tile icon sends. Unlike
 * the board path there is no title matching: the ref names the card
 * (`slug:cardId`), so the target is known, similarity 1. Structural phrasing
 * targets the context tile; otherwise an attachable answer proposes replacing
 * it (the propose-then-approve card is the user's judgment point — Dismiss is
 * one tap). A ref that is not an ask-created card on the board (a
 * spec-authored tile, a stale id) produces NO proposal: the structural lane
 * starts on ask-created tiles (docs/design/board-studio/OPEN-QUESTIONS.md).
 */
export async function computeTileProposal(
  ref: string,
  label: string | null | undefined,
  question: string,
  answer: {
    boardCard?: { attachable?: boolean; spec?: unknown };
    tableData?: unknown[] | null;
    chartData?: unknown[] | null;
  },
  injected?: CardProposalsDeps,
): Promise<BoardEditProposal | undefined> {
  const sep = ref.indexOf(":");
  if (sep <= 0) return undefined;
  const boardSlug = ref.slice(0, sep);
  const cardId = ref.slice(sep + 1);
  try {
    const deps = await resolveDeps(injected);
    const b = await deps.getBoardDetail(boardSlug);
    const card = (b?.cards ?? []).find((c) => (c as { cardId?: string }).cardId === cardId);
    if (!card) return undefined;
    const targetTitle = card.title ?? label ?? "";
    const contentEdit = /\b(column|row)s?\b/i.test(question);
    const { wantsRemove, dir, wantsMove } = structuralIntent(question);
    if (wantsRemove && !contentEdit) {
      return { action: "remove", boardSlug, targetCardId: cardId, targetTitle, similarity: 1, reason: "the tile in context" };
    }
    if (wantsMove && !contentEdit) {
      return { action: "move", boardSlug, targetCardId: cardId, targetTitle, direction: dir!, similarity: 1, reason: "the tile in context" };
    }
    // The attachable flag varies with the model's answerType labeling
    // (same family as the report-mode block-emission variance) — what the
    // replace actually needs is DATA to put on the tile. Either signal
    // suffices; the client falls back to the tile's existing title when the
    // spec is absent.
    const hasData = (answer.tableData?.length ?? 0) > 0 || (answer.chartData?.length ?? 0) >= 2;
    if ((answer.boardCard?.attachable && answer.boardCard.spec) || hasData) {
      return { action: "replace", boardSlug, targetCardId: cardId, targetTitle, similarity: 1, reason: "editing the tile in context" };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove/move a tile, detected from the question in code — never by the
 * model. Column/row mentions are content edits, not structure, and bail out.
 * The target is the best title match among the ask-added tiles; a weak match
 * produces NO proposal (the answer stands alone) rather than a wrong target.
 */
export async function computeStructuralProposal(
  boardRef: string,
  question: string,
  injected?: CardProposalsDeps,
): Promise<BoardEditProposal | undefined> {
  if (/\b(column|row)s?\b/i.test(question)) return undefined;
  const { wantsRemove, dir, wantsMove } = structuralIntent(question);
  if (!wantsRemove && !wantsMove) return undefined;

  try {
    const deps = await resolveDeps(injected);
    const b = await deps.getBoardDetail(boardRef);
    const editable = (b?.cards ?? []).filter((c) => (c as { cardId?: string }).cardId);
    if (!editable.length) return undefined;
    const best = scoreTileTitles(editable, targetTokens(question))[0]!;
    // Weak match = wrong target waiting to happen. The mention of tile/card
    // lowers the bar slightly (the user is clearly talking about a tile).
    const bar = /\b(tile|card)\b/i.test(question) ? 0.3 : 0.5;
    if (best.score < bar) return undefined;

    const cardId = (best.c as { cardId: string }).cardId;
    if (wantsRemove) {
      return {
        action: "remove",
        boardSlug: boardRef,
        targetCardId: cardId,
        targetTitle: best.c.title ?? "",
        similarity: Math.round(best.score * 100) / 100,
        reason: "matched by title",
      };
    }
    return {
      action: "move",
      boardSlug: boardRef,
      targetCardId: cardId,
      targetTitle: best.c.title ?? "",
      direction: dir!,
      similarity: Math.round(best.score * 100) / 100,
      reason: "matched by title",
    };
  } catch {
    return undefined;
  }
}

// ── Tile similarity (shared by replace-first and the board-target ranking) ────

type ScoredTileRow = {
  cardId?: string;
  title?: string | null;
  description?: string;
  answer?: unknown;
};

/** The ask-added tiles on a board — rows with a card id AND a stored answer. */
function askAddedTiles<T>(cards: T[]): T[] {
  return cards.filter((c) => (c as ScoredTileRow).cardId && (c as ScoredTileRow).answer);
}

/**
 * How close a new card is to each tile, best first: title and source question
 * scored separately with strict Jaccard, or a near-exact column fingerprint.
 * Extracted verbatim from computeBoardProposal's per-tile loop so the board
 * picker's cross-board ranking (suggestBoardTargets) uses ONE scorer.
 */
export function scoreCardAgainstTiles(
  tiles: ScoredTileRow[],
  spec: { title: string; sourceQuestion: string; tableData?: Record<string, unknown>[] | null },
): { cardId: string; title: string; score: number }[] {
  const newTitleTokens = tokenSet(spec.title);
  const newQTokens = tokenSet(spec.sourceQuestion);
  const newCols = new Set((spec.tableData?.length ? Object.keys(spec.tableData[0]!) : []).map((k) => stem(k.toLowerCase())));
  const scored: { cardId: string; title: string; score: number }[] = [];
  for (const c of tiles) {
    const answer = c.answer as
      | {
          tableData?: Record<string, unknown>[];
          boardCard?: { spec?: { sourceQuestion?: string } };
        }
      | undefined;
    const q = answer?.boardCard?.spec?.sourceQuestion ?? c.description ?? "";
    // Title and question scored separately with strict Jaccard — a title
    // that merely CONTAINS the other's words ("Store Sales Ranking" inside
    // "Store Sales Density Ranking") must not read as the same tile when
    // the questions behind them differ.
    const textScore = (jaccard(newTitleTokens, tokenSet(c.title ?? "")) + jaccard(newQTokens, tokenSet(q))) / 2;
    // Column fingerprint: two tables showing the same columns are the same
    // subject seen the same way — the strongest replace signal there is.
    const oldCols = new Set(
      (answer?.tableData?.length ? Object.keys(answer.tableData[0]!) : []).map((k) => stem(k.toLowerCase())),
    );
    // Counts only when nearly exact: a category rollup and a SKU detail
    // table can share 2 of 3 columns and still be different views.
    const colOverlap = newCols.size && oldCols.size ? overlap(newCols, oldCols) : 0;
    const colScore = colOverlap >= 0.8 ? colOverlap : 0;
    const score = Math.max(textScore, 0.9 * colScore);
    scored.push({ cardId: c.cardId ?? "", title: c.title ?? "", score });
  }
  // Stable sort: ties keep board order, as the old first-best loop did.
  return scored.sort((a, b) => b.score - a.score);
}

// ── Board targets — which board a card goes on (the board picker) ─────────────

/** Why a board is suggested — the picker prints `reason` verbatim. */
export type BoardTargetReasonKind = "named" | "origin" | "similar" | "pinned" | "wip";

export interface BoardTargetSuggestion {
  boardId: string;
  slug: string;
  name: string;
  reasonKind: BoardTargetReasonKind;
  /** One line the strip and the Suggested group print as-is ("3 similar tiles"). */
  reason: string;
  /** 0–1. named 1, origin 0.95, similar = the tile score, pinned 0.2, wip 0.1. */
  score: number;
}

/** The slice of a board summary the ranking reads (board-store's BoardSummary). */
export interface BoardTargetRow {
  id: string;
  slug: string;
  title: string;
  isPinned: boolean;
  canEdit: boolean;
  cardCount: number;
  createdAt: string;
  order: number;
}

export interface BoardTargetDeps {
  listBoards: (opts: { userId?: string }) => Promise<{ boards: BoardTargetRow[] }>;
  getBoardDetail: CardProposalsDeps["getBoardDetail"];
}

/** Similarity under this is not a suggestion — the board is just listed. */
export const SIMILAR_MIN = 0.3;
/** At most this many boards get a getBoardDetail read per suggestion. */
export const SIMILAR_CANDIDATE_CAP = 20;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A board the question names by its title, as whole words — the longest such title wins. */
export function namedBoardIn<T extends { title: string }>(question: string, boards: T[]): T | null {
  let best: T | null = null;
  for (const b of boards) {
    const title = b.title.trim();
    if (title.length < 3) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(title)}($|[^\\p{L}\\p{N}])`, "iu");
    if (re.test(question) && (!best || title.length > best.title.length)) best = b;
  }
  return best;
}

/** The board a conversation came from: a board ref, or the board half of a "slug:cardId" tile ref. */
function originRef(context: { kind?: string | null; ref?: string | null } | null | undefined): string | null {
  if (!context?.ref) return null;
  if (context.kind === "board") return context.ref;
  if (context.kind === "tile") return tileRefParts(context.ref)?.boardSlug ?? null;
  return null;
}

/**
 * Ranked board targets for a card, AS the requesting user (design
 * board-picker §2.2): the board named in the question › the board the
 * conversation came from › the boards whose ask-added tiles are most similar
 * (scoreCardAgainstTiles across boards, ≥ SIMILAR_MIN, at most
 * SIMILAR_CANDIDATE_CAP boards read) › pinned › WIP. Only boards the user can
 * EDIT are targets; a private board of someone else never arrives from
 * listBoards. Each board appears once, at its highest rank. "Recent" is a
 * client-side rank (localStorage) and is merged in the browser.
 *
 * `scoreSimilar: "unless-decided"` (the answer-time call) skips the per-board
 * reads when a named or origin board already gives rank 1 — the cost guard.
 */
export async function suggestBoardTargets(
  input: {
    userId?: string;
    spec: { title: string; sourceQuestion: string; tableData?: Record<string, unknown>[] | null };
    question: string;
    context?: { kind?: string | null; ref?: string | null } | null;
    scoreSimilar?: "always" | "unless-decided";
    limit?: number;
  },
  deps: BoardTargetDeps,
): Promise<BoardTargetSuggestion[]> {
  const { userId, spec, question } = input;
  const { boards } = await deps.listBoards({ userId });
  const editable = boards.filter((b) => b.canEdit);
  const out: BoardTargetSuggestion[] = [];
  const seen = new Set<string>();
  const push = (b: BoardTargetRow, reasonKind: BoardTargetReasonKind, reason: string, score: number) => {
    if (seen.has(b.id)) return;
    seen.add(b.id);
    out.push({ boardId: b.id, slug: b.slug, name: b.title, reasonKind, reason, score: Math.round(score * 100) / 100 });
  };

  const named = namedBoardIn(`${question} ${spec.sourceQuestion}`, editable);
  if (named) push(named, "named", "named in your question", 1);
  const oref = originRef(input.context);
  const origin = oref ? editable.find((b) => b.slug === oref || b.id === oref) : undefined;
  if (origin) push(origin, "origin", "you came from this board", 0.95);

  const decided = Boolean(named || origin);
  if (input.scoreSimilar === "always" || !decided) {
    // Candidate set, never the universe: origin, pinned, then the most recently
    // created boards that hold tiles — each costs one getBoardDetail read.
    const withTiles = editable.filter((b) => b.cardCount > 0);
    const candidates = [
      ...withTiles.filter((b) => b.id === origin?.id),
      ...withTiles.filter((b) => b.isPinned),
      ...[...withTiles].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    ]
      .filter((b, i, all) => all.findIndex((x) => x.id === b.id) === i)
      .slice(0, SIMILAR_CANDIDATE_CAP);
    const scored = await Promise.all(
      candidates.map(async (b) => {
        try {
          const detail = await deps.getBoardDetail(b.slug, userId);
          const hits = scoreCardAgainstTiles(askAddedTiles((detail?.cards ?? []) as ScoredTileRow[]), spec).filter(
            (t) => t.score >= SIMILAR_MIN,
          );
          return hits.length ? { b, best: hits[0]!, count: hits.length } : null;
        } catch {
          return null;
        }
      }),
    );
    for (const s of scored
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => b.best.score - a.best.score || b.count - a.count)) {
      push(s.b, "similar", s.count >= 2 ? `${s.count} similar tiles` : `close to "${s.best.title}"`, s.best.score);
    }
  }

  // Sidebar order (listBoards sorts by order, then title).
  for (const b of editable.filter((x) => x.isPinned)) push(b, "pinned", "pinned", 0.2);
  const wip = editable.find((b) => b.slug === "wip");
  if (wip) push(wip, "wip", "your working board", 0.1);

  return out.slice(0, input.limit ?? 8);
}

// ── Board edit proposals (replace-first) ──────────────────────────────────────

/**
 * Replace-first placement: prefer replacing the existing ask-added tile the
 * new answer is a close variation of (title + source question overlap);
 * otherwise propose adding a new tile. Pure code, deterministic — the model
 * is told not to guess at placement.
 */
export async function computeBoardProposal(
  boardRef: string,
  spec: { title: string; sourceQuestion: string; tableData?: Record<string, unknown>[] | null },
  question: string,
  injected?: CardProposalsDeps,
): Promise<BoardEditProposal> {
  const add = (reason: string): BoardEditProposal => ({
    action: "add",
    boardSlug: boardRef,
    targetCardId: null,
    targetTitle: null,
    similarity: null,
    reason,
  });
  // Explicit user intent beats similarity: "add a tile/card/view", "as a new
  // tile" always adds, even when something similar exists.
  if (/\badd\s+(a\s+|another\s+)?(new\s+)?(tile|card|view)\b|\bas\s+a\s+new\s+(tile|card)\b/i.test(question)) {
    return add("you asked for a new tile");
  }
  try {
    const deps = await resolveDeps(injected);
    const b = await deps.getBoardDetail(boardRef);
    const editable = askAddedTiles(b?.cards ?? []);
    if (!editable.length) return add("no ask-added tiles on this board yet");

    const best = scoreCardAgainstTiles(editable, spec)[0] ?? null;
    if (best && best.score >= REPLACE_THRESHOLD) {
      return {
        action: "replace",
        boardSlug: boardRef,
        targetCardId: best.cardId,
        targetTitle: best.title,
        similarity: Math.round(best.score * 100) / 100,
        reason: `close variation of "${best.title}"`,
      };
    }
    return add(
      best
        ? `nothing similar enough to replace (closest: "${best.title}" at ${Math.round(best.score * 100)}%)`
        : "no comparable tile",
    );
  } catch {
    return add("could not inspect the board's tiles");
  }
}
