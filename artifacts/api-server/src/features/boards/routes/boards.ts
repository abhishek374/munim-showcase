/**
 * Boards API — DB-backed (was an in-memory array).
 *
 * GET    /api/boards               — list; ?section= ?source= ?pinned=true ?q=
 * GET    /api/boards/:idOrSlug     — board with its cards
 * POST   /api/boards               — create (incl. generated from an Ask answer)
 * PUT    /api/boards/:idOrSlug     — replace title/icon/description/cards
 * PATCH  /api/boards/:idOrSlug     — partial edit (title, section, visibility…)
 * DELETE /api/boards/:idOrSlug     — delete a user-created board (400 on system boards)
 * POST   /api/boards/:idOrSlug/transfer   — hand ownership to another account
 * POST   /api/boards/:idOrSlug/duplicate  — "save as copy" into the caller's own boards
 * POST   /api/boards/:idOrSlug/cards          — append a tile
 * POST   /api/boards/:idOrSlug/cards/reorder  — replace the card order
 * GET    /api/boards/:idOrSlug/cards/:cardId/history — that tile's last edits
 * POST   /api/boards/:idOrSlug/cards/:cardId/refresh — re-run the tile's question
 * POST   /api/boards/:idOrSlug/cards/:cardId/send-whatsapp — one-off send to a channel
 * POST   /api/boards/:idOrSlug/cards/:cardId/move — move a tile to another board
 * DELETE /api/boards/:idOrSlug/cards/:cardId  — remove a tile
 * POST   /api/boards/:idOrSlug/pin            — pin for the current user
 * DELETE /api/boards/:idOrSlug/pin            — unpin
 * POST   /api/boards/:idOrSlug/actions-mute   — drop this board from
 *                                               "Actions across boards"
 * DELETE /api/boards/:idOrSlug/actions-mute   — put it back
 *
 * Multi-user rules (5-Sep-2026):
 *   - Every write runs through withBoardWrite (board-write.ts): the board row
 *     is locked for the transaction, so concurrent editors queue rather than
 *     interleave, and the version log is appended in the same transaction.
 *   - A write may carry `expectedRevision` (body) or `If-Match` (header): the
 *     revision the client loaded. A mismatch is 409 { code: "revision_conflict",
 *     board } with the live board, never a silent overwrite. Omitting it keeps
 *     the old last-write-wins behaviour for callers that have not adopted it.
 *   - Only the owner or an admin (lib/admin.ts) may write; others get 403
 *     { code: "forbidden", ownerEmail }. Private boards are invisible (404)
 *     to everyone but the owner and admins.
 *
 * The list response keeps its old top-level-array shape when no filters are
 * used so existing callers (the sidebar) do not break; pass ?meta=1 to get
 * { boards, pinnedCount, totalCount } for the "N pinned of M" counter.
 */
import { brandClientId } from "../../../lib/brand-context.js";
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { and, eq, sql } from "drizzle-orm";
import { db, board, boardCard, channel, users, type Board as BoardRow } from "@workspace/db";
import { askQuestion } from "../../ask/ask-service.js";
import { withoutStandingContext } from "../../ask/standing-context.js";
import { markAcceptedOnSuccess } from "../../ask/llm-usage-ledger.js";
import { suggestBoardTargets } from "../../ask/card-proposals.js";
import { answerCardBuildable, renderAnswerCard, resolveAnswerTable } from "../../pulse/index.js";
import * as whatsapp from "../../whatsapp/index.js";
import { logger } from "../../../lib/logger.js";
import { CARD_TEMPLATES, type CardSpec } from "../card-templates.js";
import { getBoardSpec } from "../board-specs.js";
import {
  findBoard,
  getBoardCards,
  getBoardDetail,
  isBoardSection,
  isBoardSource,
  isUuid,
  listBoards,
  nextOrder,
  pinBoard,
  unpinBoard,
  muteBoardActions,
  unmuteBoardActions,
  uniqueSlug,
  withSlugRetry,
} from "../board-store.js";
import { serviceUnavailableFor } from "../../../lib/service-unavailable.js";
import { boardAccess, isVisibility } from "../board-access.js";
import { BoardNotFound, BoardRevisionConflict, expectedRevisionFrom, withBoardWrite } from "../board-write.js";
import {
  cardHistory,
  listBoardVersions,
  rollbackBoard,
  undoTargetVersion,
} from "../board-versions.js";
import { draftBoardInstructions } from "../instructions-draft.js";
import { validateMoveRequestBody, validateMoveTarget } from "../move-validation.js";

/** Optional caller-supplied one-liner for the version log ("Replaced 'Top
 *  sellers' via Ask"); falls back to the route's own generic label. */
function versionLabelFrom(body: unknown, fallback: string): string {
  const v = (body as { versionLabel?: unknown })?.versionLabel;
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

const router = Router();

/** Resolve a board the viewer may SEE, or send 404 (private boards of others
 *  are indistinguishable from missing ones). */
async function requireBoard(req: Request, res: Response): Promise<BoardRow | undefined> {
  const b = await findBoard(String(req.params.id));
  if (!b || !(await boardAccess(b, req.session?.userId)).canView) {
    res.status(404).json({ error: "Board not found" });
    return undefined;
  }
  return b;
}

/** Resolve a board the viewer may EDIT, or send 404 / 403. */
async function requireEditableBoard(req: Request, res: Response): Promise<BoardRow | undefined> {
  const b = await findBoard(String(req.params.id));
  const access = b ? await boardAccess(b, req.session?.userId) : null;
  if (!b || !access?.canView) {
    res.status(404).json({ error: "Board not found" });
    return undefined;
  }
  if (!access.canEdit) {
    const [owner] = b.ownerUserId
      ? await db.select({ email: users.email }).from(users).where(eq(users.id, b.ownerUserId)).limit(1)
      : [];
    res.status(403).json({
      error: owner
        ? `Only ${owner.email} or an admin can edit this board — duplicate it to your boards to make it yours.`
        : "Only an admin can edit this board — duplicate it to your boards to make it yours.",
      code: "forbidden",
      ownerEmail: owner?.email ?? null,
    });
    return undefined;
  }
  return b;
}

/** Map a write failure to 409 (conflict, with the live board), 404, or 500. */
async function sendWriteError(err: unknown, req: Request, res: Response, what: string): Promise<Response> {
  if (err instanceof BoardRevisionConflict) {
    return res.status(409).json({
      error: "This board changed since you loaded it — reload to see the latest, or overwrite.",
      code: "revision_conflict",
      currentRevision: err.current,
      expectedRevision: err.expected,
      board: await getBoardDetail(err.boardId, req.session?.userId),
    });
  }
  if (err instanceof BoardNotFound) return res.status(404).json({ error: "Board not found" });
  return res.status(500).json({ error: `Failed to ${what}: ${String(err)}` });
}

// ── GET /api/boards ───────────────────────────────────────────────────────────
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await listBoards({
      userId: req.session?.userId,
      section: typeof req.query.section === "string" ? req.query.section : undefined,
      source: typeof req.query.source === "string" ? req.query.source : undefined,
      pinnedOnly: req.query.pinned === "true",
      search: typeof req.query.q === "string" ? req.query.q : undefined,
    });

    // Envelope only when asked for — the sidebar still consumes a bare array.
    if (req.query.meta === "1") return res.json(result);
    return res.json(result.boards);
  } catch (err) {
    return next(serviceUnavailableFor("board list", err));
  }
});

// ── POST /api/boards/suggest — ranked board targets for a card ────────────────
// The board picker's "…" path (the answer strip gets the same list on its
// boardProposal.candidates). Static path: registered before every /:id route.
// Runs as the requesting user — listBoards/getBoardDetail apply the private-
// board rules, and only boards the user can EDIT are returned. Writes nothing.
router.post("/suggest", async (req: Request, res: Response, next: NextFunction) => {
  const body = (req.body ?? {}) as {
    cardSpec?: { title?: unknown; sourceQuestion?: unknown; tableData?: unknown };
    question?: unknown;
    context?: { kind?: unknown; ref?: unknown } | null;
  };
  const spec = body.cardSpec;
  if (!spec || typeof spec.title !== "string" || !spec.title.trim()) {
    return res.status(400).json({ error: "cardSpec.title is required" });
  }
  const sourceQuestion = typeof spec.sourceQuestion === "string" ? spec.sourceQuestion : "";
  const question = typeof body.question === "string" ? body.question : sourceQuestion;
  const tableData = Array.isArray(spec.tableData)
    ? (spec.tableData.filter((r) => r && typeof r === "object") as Record<string, unknown>[]).slice(0, 1)
    : null;
  const context =
    body.context && typeof body.context.kind === "string"
      ? { kind: body.context.kind, ref: typeof body.context.ref === "string" ? body.context.ref : null }
      : null;
  try {
    const suggestions = await suggestBoardTargets(
      { userId: req.session?.userId, spec: { title: spec.title, sourceQuestion, tableData }, question, context, scoreSimilar: "always" },
      { listBoards, getBoardDetail },
    );
    return res.json({ suggestions });
  } catch (err) {
    return next(serviceUnavailableFor("board suggestions", err));
  }
});

// ── GET /api/boards/:id ───────────────────────────────────────────────────────
router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const detail = await getBoardDetail(String(req.params.id), req.session?.userId);
    if (!detail) return res.status(404).json({ error: "Board not found" });
    // Spec boards ship their tile spec with the detail — the frontend's
    // generic renderer and Ask Munim both read the same object.
    const spec = getBoardSpec(detail.slug);
    return res.json(spec ? { ...detail, spec } : detail);
  } catch (err) {
    return next(serviceUnavailableFor("board detail", err));
  }
});

// ── POST /api/boards ──────────────────────────────────────────────────────────
router.post("/", async (req: Request, res: Response) => {
  const body = req.body as {
    title?: unknown;
    icon?: unknown;
    description?: unknown;
    section?: unknown;
    source?: unknown;
    ownerLabel?: unknown;
    visibility?: unknown;
    cardIds?: unknown;
    cards?: unknown;
    /** The Ask answer whose proposal this board accepts (ask_llm_run.proposal_accepted). */
    askId?: unknown;
  };
  markAcceptedOnSuccess(res, body.askId);

  if (!body.title || typeof body.title !== "string" || !body.title.trim()) {
    return res.status(400).json({ error: "title is required" });
  }
  if (body.section !== undefined && !isBoardSection(body.section)) {
    return res.status(400).json({ error: "invalid section" });
  }
  if (body.source !== undefined && !isBoardSource(body.source)) {
    return res.status(400).json({ error: "invalid source" });
  }
  if (body.visibility !== undefined && !isVisibility(body.visibility)) {
    return res.status(400).json({ error: "visibility must be public or private" });
  }

  const title = body.title.trim();
  const source = isBoardSource(body.source) ? body.source : "user";
  const userId = req.session?.userId;

  try {
    const order = await nextOrder();
    const [created] = await withSlugRetry(await uniqueSlug(title), (slug) =>
      db
      .insert(board)
      .values({
        clientId: brandClientId(),
        slug,
        title,
        icon: typeof body.icon === "string" ? body.icon : "LayoutDashboard",
        description: typeof body.description === "string" ? body.description : "",
        section: isBoardSection(body.section) ? body.section : "trading",
        source,
        ownerLabel:
          typeof body.ownerLabel === "string"
            ? body.ownerLabel
            : source === "generated"
              ? "Generated by Munim"
              : "Built by you",
        isSystem: false,
        order,
        createdBy: userId ?? "admin",
        // Whoever creates a board owns it; anyone may create their own.
        ownerUserId: userId && isUuid(userId) ? userId : null,
        visibility: isVisibility(body.visibility) ? body.visibility : "public",
      })
      .returning(),
    );

    if (!created) return res.status(500).json({ error: "Insert returned no row" });

    // Tiles arrive either as template ids (cardIds) or as full specs (cards),
    // the latter when Munim generates a board from an answer.
    const fromTemplates: CardSpec[] = Array.isArray(body.cardIds)
      ? (body.cardIds as unknown[])
          .map((id) => CARD_TEMPLATES.find((c) => c.id === id))
          .filter((c): c is CardSpec => Boolean(c))
      : [];
    const fromSpecs: CardSpec[] = Array.isArray(body.cards)
      ? (body.cards as CardSpec[]).filter((c) => c && typeof c.title === "string")
      : [];
    const cards = [...fromTemplates, ...fromSpecs];

    if (cards.length) {
      await db.insert(boardCard).values(
        cards.map((c, i) => ({
          boardId: created.id,
          templateId: CARD_TEMPLATES.some((t) => t.id === c.id) ? c.id : null,
          title: c.title,
          description: c.description ?? "",
          cardSpec: c,
          order: i,
        })),
      );
    }

    const detail = await getBoardDetail(created.id, userId);
    return res.status(201).json(detail);
  } catch (err) {
    return res.status(500).json({ error: `Failed to create board: ${String(err)}` });
  }
});

// ── PUT /api/boards/:id ───────────────────────────────────────────────────────
router.put("/:id", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  const body = req.body as {
    title?: unknown;
    icon?: unknown;
    description?: unknown;
    section?: unknown;
    cardIds?: unknown;
  };
  const replacesCards = Array.isArray(body.cardIds);

  try {
    await withBoardWrite(
      b.id,
      {
        expectedRevision: expectedRevisionFrom(req),
        userId: req.session?.userId,
        versionLabel: replacesCards ? versionLabelFrom(req.body, "Replaced tiles") : null,
      },
      async (tx) => {
        const patch: Record<string, unknown> = {};
        if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim();
        if (typeof body.icon === "string") patch.icon = body.icon;
        if (typeof body.description === "string") patch.description = body.description;
        if (isBoardSection(body.section)) patch.section = body.section;
        if (Object.keys(patch).length) await tx.update(board).set(patch).where(eq(board.id, b.id));

        // cardIds is a full replacement, matching the previous behaviour —
        // now atomic with the delete, so a reader never sees an empty board.
        if (replacesCards) {
          await tx.delete(boardCard).where(eq(boardCard.boardId, b.id));
          const cards = (body.cardIds as unknown[])
            .map((id) => CARD_TEMPLATES.find((c) => c.id === id))
            .filter((c): c is CardSpec => Boolean(c));
          if (cards.length) {
            await tx.insert(boardCard).values(
              cards.map((c, i) => ({
                boardId: b.id,
                templateId: c.id,
                title: c.title,
                description: c.description ?? "",
                cardSpec: c,
                order: i,
              })),
            );
          }
        }
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    return sendWriteError(err, req, res, "update board");
  }
});

// ── PATCH /api/boards/:id — function-label / title / visibility edit ─────────
router.patch("/:id", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  const body = req.body as {
    title?: unknown;
    section?: unknown;
    description?: unknown;
    instructions?: unknown;
    instructionsSource?: unknown;
    visibility?: unknown;
  };
  if (body.section !== undefined && !isBoardSection(body.section)) {
    return res.status(400).json({ error: "invalid section" });
  }
  if (body.visibility !== undefined && !isVisibility(body.visibility)) {
    return res.status(400).json({ error: "visibility must be public or private" });
  }
  if (body.visibility === "private" && b.isSystem) {
    return res.status(400).json({ error: "Built-in boards stay public" });
  }

  try {
    await withBoardWrite(
      b.id,
      { expectedRevision: expectedRevisionFrom(req), userId: req.session?.userId, versionLabel: null },
      async (tx) => {
        const patch: Record<string, unknown> = {};
        if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim();
        if (typeof body.description === "string") patch.description = body.description;
        if (isBoardSection(body.section)) patch.section = body.section;
        if (isVisibility(body.visibility)) patch.visibility = body.visibility;
        // Standing owner guidance for the dock (⋮ menu). Saving marks who wrote
        // it: an unmodified auto-draft stays 'drafted', anything the user typed
        // is 'edited' — the dialog's chip reads this back.
        if (typeof body.instructions === "string") {
          patch.instructions = body.instructions.slice(0, 4000);
          patch.instructionsSource =
            body.instructions.trim() === ""
              ? ""
              : body.instructionsSource === "drafted"
                ? "drafted"
                : "edited";
        }
        if (Object.keys(patch).length) await tx.update(board).set(patch).where(eq(board.id, b.id));
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    return sendWriteError(err, req, res, "patch board");
  }
});

// ── POST /api/boards/:id/instructions/draft — auto-draft from the board ──────
// Writes NOTHING: returns a proposed instructions text built from the board's
// own tiles/questions/grain, for the ⋮ dialog's textarea. Saving is the
// ordinary PATCH above.
router.post("/:id/instructions/draft", async (req: Request, res: Response) => {
  const b = await requireBoard(req, res);
  if (!b) return;
  try {
    const detail = await getBoardDetail(b.id, req.session?.userId);
    const spec = getBoardSpec(b.slug);
    const draft = await draftBoardInstructions({
      title: b.title,
      description: b.description,
      grain: b.grain,
      cards: (detail?.cards ?? []).map((c) => ({
        title: c.title,
        question:
          (c as { answer?: { boardCard?: { spec?: { sourceQuestion?: string } } } }).answer
            ?.boardCard?.spec?.sourceQuestion ?? (c as { description?: string }).description,
      })),
      specTiles: spec?.tiles.map((t) => ({ title: t.title, question: t.question })),
    });
    if (!draft) return res.status(422).json({ error: "Couldn't draft instructions from this board" });
    return res.json({ draft });
  } catch (err) {
    return res.status(500).json({ error: `Failed to draft instructions: ${String(err)}` });
  }
});

// ── DELETE /api/boards/:id ────────────────────────────────────────────────────
router.delete("/:id", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  // The seeded system boards are the app's navigation spine — deleting
  // one would orphan its hardcoded page component.
  if (b.isSystem) {
    return res.status(400).json({ error: "Built-in boards can't be deleted" });
  }

  try {
    // board_card and board_pin rows cascade (see ensure-schema.ts DDL).
    await db.delete(board).where(eq(board.id, b.id));
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: `Failed to delete board: ${String(err)}` });
  }
});

// ── POST /api/boards/:id/transfer — hand ownership to another account ────────
router.post("/:id/transfer", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;
  const raw = (req.body as { toUserId?: unknown; toEmail?: unknown } | undefined) ?? {};
  let target: { id: string; email: string } | undefined;
  if (typeof raw.toUserId === "string" && isUuid(raw.toUserId)) {
    [target] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, raw.toUserId));
  } else if (typeof raw.toEmail === "string" && raw.toEmail.trim()) {
    [target] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(sql`lower(${users.email})`, raw.toEmail.trim().toLowerCase()));
  } else {
    return res.status(400).json({ error: "toUserId or toEmail is required" });
  }
  if (!target) return res.status(400).json({ error: "Unknown user" });

  try {
    await withBoardWrite(
      b.id,
      { expectedRevision: expectedRevisionFrom(req), userId: req.session?.userId, versionLabel: null },
      async (tx) => {
        await tx.update(board).set({ ownerUserId: target!.id }).where(eq(board.id, b.id));
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    return sendWriteError(err, req, res, "transfer ownership");
  }
});

// ── POST /api/boards/:id/duplicate — "save as copy" ──────────────────────────
// The Tableau move: instead of editing someone else's board, take a private
// copy that is yours. Any viewer may copy a board they can see. Copies start
// private so a teammate's experiment never shows up in the shared list until
// they choose to publish it.
router.post("/:id/duplicate", async (req: Request, res: Response) => {
  const src = await requireBoard(req, res);
  if (!src) return;
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) return res.status(401).json({ error: "Authentication required" });

  const raw = (req.body as { title?: unknown; visibility?: unknown } | undefined) ?? {};
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : `Copy of ${src.title}`;
  const visibility = isVisibility(raw.visibility) ? raw.visibility : "private";

  try {
    const cards = await getBoardCards(src.id);
    const order = await nextOrder();
    const [created] = await withSlugRetry(await uniqueSlug(title), (slug) =>
      db
      .insert(board)
      .values({
        clientId: brandClientId(),
        slug,
        title,
        icon: src.icon,
        description: src.description,
        section: src.section,
        source: "user",
        ownerLabel: "Built by you",
        instructions: src.instructions,
        instructionsSource: src.instructionsSource,
        grain: src.grain,
        isSystem: false,
        order,
        createdBy: userId,
        ownerUserId: userId,
        visibility,
      })
      .returning(),
    );
    if (!created) return res.status(500).json({ error: "Insert returned no row" });
    if (cards.length) {
      await db.insert(boardCard).values(
        cards.map((c) => ({
          boardId: created.id,
          templateId: c.templateId,
          title: c.title,
          description: c.description,
          cardSpec: c.cardSpec as object,
          order: c.order,
        })),
      );
    }
    return res.status(201).json(await getBoardDetail(created.id, userId));
  } catch (err) {
    return res.status(500).json({ error: `Failed to copy board: ${String(err)}` });
  }
});

// ── POST /api/boards/:id/cards — Ask's "Add to a board" ───────────────────────
router.post("/:id/cards", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  const body = req.body as { templateId?: unknown; card?: unknown; title?: unknown; askId?: unknown };
  // An approved Ask proposal carries its answer's askId (proposal_accepted).
  markAcceptedOnSuccess(res, body.askId);

  let spec: CardSpec | undefined;
  if (typeof body.templateId === "string") {
    spec = CARD_TEMPLATES.find((c) => c.id === body.templateId);
    if (!spec) return res.status(400).json({ error: "unknown templateId" });
  } else if (body.card && typeof body.card === "object") {
    spec = body.card as CardSpec;
  }
  if (!spec || typeof spec.title !== "string") {
    return res.status(400).json({ error: "templateId or card is required" });
  }
  const cardTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim() : spec.title;

  try {
    const { result: cardId } = await withBoardWrite(
      b.id,
      {
        expectedRevision: expectedRevisionFrom(req),
        userId: req.session?.userId,
        versionLabel: versionLabelFrom(req.body, `Added “${cardTitle}”`),
      },
      async (tx) => {
        const [{ max }] = await tx
          .select({ max: sql<number>`coalesce(max("order"), -1)::int` })
          .from(boardCard)
          .where(eq(boardCard.boardId, b.id));
        const [inserted] = await tx
          .insert(boardCard)
          .values({
            boardId: b.id,
            templateId: typeof body.templateId === "string" ? body.templateId : null,
            title: cardTitle,
            description: spec!.description ?? "",
            cardSpec: spec!,
            order: (max ?? -1) + 1,
          })
          .returning({ id: boardCard.id });
        return inserted?.id;
      },
    );
    return res.status(201).json({
      cardId,
      board: await getBoardDetail(b.id, req.session?.userId),
    });
  } catch (err) {
    return sendWriteError(err, req, res, "add card");
  }
});

// ── POST /api/boards/:id/cards/reorder ────────────────────────────────────────
// Full replacement of the board's card order: body.cardIds must be exactly this
// board's card row ids in the desired sequence; each gets order = its index.
// Validated INSIDE the locked transaction, so it is judged against the card
// set as it is when the write lands, not as it was a moment earlier.
router.post("/:id/cards/reorder", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  const ids = (req.body as { cardIds?: unknown }).cardIds;
  markAcceptedOnSuccess(res, (req.body as { askId?: unknown }).askId);
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((v) => typeof v !== "string")) {
    return res.status(400).json({ error: "cardIds must be a non-empty array of card ids" });
  }

  class BadOrder extends Error {}
  try {
    await withBoardWrite(
      b.id,
      { expectedRevision: expectedRevisionFrom(req), userId: req.session?.userId, versionLabel: "Reordered tiles" },
      async (tx) => {
        const rows = await tx.select({ id: boardCard.id }).from(boardCard).where(eq(boardCard.boardId, b.id));
        const existing = new Set(rows.map((r) => r.id));
        const requested = new Set(ids as string[]);
        if (requested.size !== ids.length || existing.size !== requested.size || ids.some((id) => !existing.has(id as string))) {
          throw new BadOrder("cardIds must be exactly this board's card ids, each once");
        }
        for (let i = 0; i < ids.length; i++) {
          await tx
            .update(boardCard)
            .set({ order: i })
            .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, ids[i] as string)));
        }
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    if (err instanceof BadOrder) return res.status(400).json({ error: err.message });
    return sendWriteError(err, req, res, "reorder cards");
  }
});

function answerSupportsView(answer: unknown, vizType: "table" | "chart" | "kpi"): boolean {
  if (vizType === "kpi") return true;
  if (!answer || typeof answer !== "object") return false;
  const field = vizType === "chart" ? "chartData" : "tableData";
  const rows = (answer as Record<string, unknown>)[field];
  return Array.isArray(rows) && rows.length > 0;
}

// ── GET /api/boards/:id/cards/:cardId/history — this tile's last edits ────────
router.get("/:id/cards/:cardId/history", async (req: Request, res: Response) => {
  const b = await requireBoard(req, res);
  if (!b) return;
  const cardId = String(req.params.cardId);
  if (!isUuid(cardId)) return res.status(400).json({ error: "cardId must be a card row id" });
  try {
    const limit = Math.min(20, Math.max(1, Number(req.query["limit"]) || 5));
    return res.json({ cardId, history: await cardHistory(b.id, cardId, limit) });
  } catch (err) {
    return res.status(500).json({ error: `Failed to read tile history: ${String(err)}` });
  }
});

// ── PATCH /api/boards/:id/cards/:cardId — tile-level edits ────────────────────
// Rename, viz toggle, or replace the stored answer (the "Update tile" action
// from an Ask follow-up). Only the provided fields change.
router.patch("/:id/cards/:cardId", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  const body = req.body as { title?: unknown; vizType?: unknown; answer?: unknown; askId?: unknown; shortcut?: unknown };
  markAcceptedOnSuccess(res, body.askId);
  // Decision 3 (15-Sep): the dock applies an exact presentation toggle itself,
  // before Ask — logged here so the share of edits that never needed a model
  // shows up next to the ones that did.
  if (typeof body.shortcut === "string") {
    logger.info({ board: b.slug, cardId: String(req.params.cardId), vizType: body.vizType, shortcut: body.shortcut.slice(0, 40) }, "boards: presentation shortcut applied without Ask");
  }
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : undefined;
  const vizType: "table" | "chart" | "kpi" | undefined =
    typeof body.vizType === "string" && ["table", "chart", "kpi"].includes(body.vizType)
      ? body.vizType as "table" | "chart" | "kpi"
      : undefined;
  const answer = body.answer && typeof body.answer === "object" ? body.answer : undefined;
  if (!title && !vizType && !answer) {
    return res.status(400).json({ error: "Nothing to update — provide title, vizType, or answer" });
  }

  class Rejected extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  }
  try {
    await withBoardWrite<string>(
      b.id,
      // The label depends on the row as read inside the transaction, so the
      // callback returns it and withBoardWrite applies it to the version.
      { expectedRevision: expectedRevisionFrom(req), userId: req.session?.userId, versionLabel: (label) => label },
      async (tx) => {
        const [row] = await tx
          .select()
          .from(boardCard)
          .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, String(req.params.cardId))));
        if (!row) throw new Rejected(404, "Card not found on this board");

        const spec = { ...(row.cardSpec as Record<string, unknown>) };
        const savedVizType: "table" | "chart" | "kpi" =
          ["table", "chart", "kpi"].includes(String(spec["vizType"]))
            ? String(spec["vizType"]) as "table" | "chart" | "kpi"
            : "kpi";
        const effectiveVizType = vizType ?? savedVizType;
        const effectiveAnswer = answer ?? spec["answer"];
        if ((answer || vizType) && !answerSupportsView(effectiveAnswer, effectiveVizType)) {
          throw new Rejected(
            422,
            `This tile has no ${effectiveVizType === "chart" ? "chart" : "table"} data for the selected view`,
          );
        }
        if (title) spec["title"] = title;
        if (vizType) spec["vizType"] = vizType;
        if (answer) {
          spec["answer"] = answer;
          spec["refreshedAt"] = new Date().toISOString();
        }
        await tx
          .update(boardCard)
          .set({ cardSpec: spec, ...(title ? { title } : {}) })
          .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, row.id)));

        const fallbackLabel = answer
          ? `Updated “${title ?? row.title}” from Ask`
          : title
            ? `Renamed “${row.title}” to “${title}”`
            : `Switched “${row.title}” to ${vizType}`;
        return versionLabelFrom(req.body, fallbackLabel);
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    if (err instanceof Rejected) return res.status(err.status).json({ error: err.message });
    return sendWriteError(err, req, res, "update card");
  }
});

// ── POST /api/boards/:id/cards/:cardId/refresh ────────────────────────────────
// Re-run the tile's stored source question through the full Ask pipeline
// (planner temp 0 → code-executed metrics → contract validation) and swap the
// stored answer. The tile stops being a frozen snapshot; the contract check
// means a refresh can never leave a broken tile — on any failure the stored
// answer stays as it was. The slow Ask call runs OUTSIDE the board lock; only
// the swap is serialised. No revision check: a refresh changes one tile's
// numbers, never its identity or position, so it never needs to lose to a
// concurrent edit.
router.post("/:id/cards/:cardId/refresh", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;

  try {
    const [row] = await db
      .select()
      .from(boardCard)
      .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, String(req.params.cardId))));
    if (!row) return res.status(404).json({ error: "Card not found on this board" });

    const spec = row.cardSpec as {
      answer?: { boardCard?: { spec?: { sourceQuestion?: string } } } | null;
      [k: string]: unknown;
    };
    const question =
      spec?.answer?.boardCard?.spec?.sourceQuestion ??
      (typeof row.description === "string" && row.description.trim().endsWith("?")
        ? row.description.trim()
        : null);
    if (!spec?.answer || !question) {
      return res.status(400).json({ error: "This tile has no stored source question to re-run" });
    }

    const result = await askQuestion(question, { usageContext: { source: "board-tile" } });
    const verdict = result.boardCard;
    if (!verdict?.attachable || !verdict.spec) {
      return res.status(409).json({
        error: "The refreshed answer no longer fits a board tile — tile left unchanged",
        details: verdict?.errors ?? [],
      });
    }

    const newSpec = {
      ...spec,
      answer: withoutStandingContext(result),
      vizType: result.tableData?.length ? "table" : result.chartData?.length ? "chart" : "kpi",
      refreshedAt: new Date().toISOString(),
    };
    await withBoardWrite(
      b.id,
      { expectedRevision: null, userId: req.session?.userId, versionLabel: `Refreshed “${row.title}”` },
      async (tx) => {
        await tx
          .update(boardCard)
          .set({ cardSpec: newSpec })
          .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, row.id)));
      },
    );

    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    return sendWriteError(err, req, res, "refresh card");
  }
});

// ── POST /api/boards/:id/cards/:cardId/send-whatsapp ──────────────────────────
// Quick action from the tile menu: send this ONE tile to a promoted WhatsApp
// channel right now, as a one-off — no pulse is created or touched. Reuses
// the exact resolve+render pair a pulse kind:"answer" card uses on send (see
// pulse/scheduler.ts) since a board tile's cardSpec carries the same shape
// ({ answer: <ask result>, ... }) — the image can never drift from what a
// pulse would have sent for the same underlying answer.
router.post("/:id/cards/:cardId/send-whatsapp", async (req: Request, res: Response) => {
  const b = await requireBoard(req, res);
  if (!b) return;

  const { channelId, note } = req.body as { channelId?: unknown; note?: unknown };
  if (typeof channelId !== "string" || !channelId.trim()) {
    return res.status(400).json({ error: "channelId is required" });
  }
  const senderNote = typeof note === "string" ? note.trim().slice(0, 500) : "";

  try {
    const [row] = await db
      .select()
      .from(boardCard)
      .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, String(req.params.cardId))));
    if (!row) return res.status(404).json({ error: "Card not found on this board" });
    if (!answerCardBuildable(row.cardSpec)) {
      return res.status(400).json({ error: "This tile has no data to send yet" });
    }

    // Brand isolation: only this brand's channels.
    const [ch] = await db.select().from(channel).where(and(eq(channel.id, channelId), eq(channel.clientId, brandClientId())));
    if (!ch) return res.status(404).json({ error: "Channel not found" });
    if (!ch.active) return res.status(400).json({ error: "This channel isn't active" });
    // Per-user WhatsApp connections: a channel is delivered over its OWNER's
    // own linked socket, never a generic shared one, so the send needs the
    // owning user id — same rule the pulse scheduler applies (authorizeSend in
    // pulse/scheduler.ts). A channel with no owner predates the backfill and
    // has no socket to send through; refusing is honest, whereas sending over
    // whoever happens to be connected would deliver from the wrong number.
    if (!ch.ownerUserId) {
      return res.status(409).json({
        error: "This channel has no owning WhatsApp connection — re-register it from Channels.",
      });
    }

    const resolved = await resolveAnswerTable(row.cardSpec, row.title, row.createdAt ?? null);
    if (!resolved) return res.status(409).json({ error: "This tile isn't buildable right now" });

    const savedViz = (row.cardSpec as { answer?: { preferredViz?: unknown } } | null)?.answer?.preferredViz;
    const png = renderAnswerCard(resolved, "red", savedViz === "chart" ? "chart" : "table");
    const caption = [senderNote, resolved.title, resolved.narrative ?? resolved.note]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1024);

    const messageId = await whatsapp.sendImage(ch.ownerUserId, ch.waJid, png, caption);
    return res.json({ ok: true, messageId, channel: ch.displayName });
  } catch (err) {
    logger.error({ err, boardId: b.id, cardId: req.params.cardId }, "Failed to send board tile to WhatsApp");
    return res.status(502).json({
      error: `Couldn't send to WhatsApp: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
});

// ── POST /api/boards/:id/cards/:cardId/move — move a tile to another board ───
// The tile menu's "Move to another board…". Same card row, same cardId — the
// row's board_id just changes — so anything that references the card by id
// (a pulse card, a flagged action, an "Ask" thread's tile context) keeps
// working after the move, no copy+delete needed. Appends at the end of the
// target board's order. Any board the caller may edit can be a target.
// Two boards means two locks; taken one after the other (source first), each
// its own consistent transaction — never both at once, so no deadlock.
router.post("/:id/cards/:cardId/move", async (req: Request, res: Response) => {
  const from = await requireEditableBoard(req, res);
  if (!from) return;

  const bodyCheck = validateMoveRequestBody(req.body);
  if (!bodyCheck.ok) return res.status(400).json({ error: bodyCheck.error });

  try {
    const to = await findBoard(bodyCheck.toBoardId);
    if (!to) return res.status(404).json({ error: "Target board not found" });
    const targetCheck = validateMoveTarget(from.id, to.id);
    if (!targetCheck.ok) return res.status(400).json({ error: targetCheck.error });
    const toAccess = await boardAccess(to, req.session?.userId);
    if (!toAccess.canView) return res.status(404).json({ error: "Target board not found" });
    if (!toAccess.canEdit) return res.status(403).json({ error: "You can't edit the target board", code: "forbidden" });

    const [row] = await db
      .select()
      .from(boardCard)
      .where(and(eq(boardCard.boardId, from.id), eq(boardCard.id, String(req.params.cardId))));
    if (!row) return res.status(404).json({ error: "Card not found on this board" });

    const userId = req.session?.userId ?? "";
    // Source: the tile leaves. Its version log records the departure.
    await withBoardWrite(
      from.id,
      { expectedRevision: expectedRevisionFrom(req), userId, versionLabel: `Moved “${row.title}” to ${to.title}` },
      async (tx) => {
        const [{ max }] = await tx
          .select({ max: sql<number>`coalesce(max("order"), -1)::int` })
          .from(boardCard)
          .where(eq(boardCard.boardId, to.id));
        await tx
          .update(boardCard)
          .set({ boardId: to.id, order: (max ?? -1) + 1 })
          .where(and(eq(boardCard.boardId, from.id), eq(boardCard.id, row.id)));
      },
    );
    // Target: nothing left to change, but its revision bumps and its log
    // records the arrival so readers of that board see the new tile.
    await withBoardWrite(
      to.id,
      { expectedRevision: null, userId, versionLabel: `Received “${row.title}” from ${from.title}` },
      async () => {},
    );

    return res.json({
      cardId: row.id,
      from: await getBoardDetail(from.id, req.session?.userId),
      to: await getBoardDetail(to.id, req.session?.userId),
    });
  } catch (err) {
    return sendWriteError(err, req, res, "move card");
  }
});

// ── DELETE /api/boards/:id/cards/:cardId ──────────────────────────────────────
router.delete("/:id/cards/:cardId", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;
  // The client sends the askId in the JSON body (boardWrite sends one on DELETE too); the query is the fallback.
  markAcceptedOnSuccess(res, (req.body as { askId?: unknown } | undefined)?.askId ?? req.query["askId"]);

  class Missing extends Error {}
  try {
    await withBoardWrite<string>(
      b.id,
      { expectedRevision: expectedRevisionFrom(req), userId: req.session?.userId, versionLabel: (label) => label },
      async (tx) => {
        const deleted = await tx
          .delete(boardCard)
          .where(and(eq(boardCard.boardId, b.id), eq(boardCard.id, String(req.params.cardId))))
          .returning({ id: boardCard.id, title: boardCard.title });
        if (!deleted.length) throw new Missing("Card not found on this board");
        return `Removed “${deleted[0]!.title}”`;
      },
    );
    return res.json(await getBoardDetail(b.id, req.session?.userId));
  } catch (err) {
    if (err instanceof Missing) return res.status(404).json({ error: err.message });
    return sendWriteError(err, req, res, "remove card");
  }
});

// ── Version log (Board Studio B5) ─────────────────────────────────────────────
// The board's spec versions: every card-set change appends vN+1. Rollback
// restores an older snapshot as a NEW version — history is append-only, so
// "undo that" never destroys anything and can itself be undone. Only the last
// VERSIONS_KEPT are retained.
router.get("/:id/versions", async (req: Request, res: Response) => {
  const b = await requireBoard(req, res);
  if (!b) return;
  try {
    const limit = Math.min(20, Math.max(1, Number(req.query["limit"]) || 20));
    return res.json({ versions: await listBoardVersions(b.id, limit) });
  } catch (err) {
    return res.status(500).json({ error: `Failed to list versions: ${String(err)}` });
  }
});

// "Undo that": one state further back in history (walks through prior
// rollbacks — see undoTargetVersion). 409 when there is nothing to undo.
router.post("/:id/undo", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;
  try {
    const target = await undoTargetVersion(b.id);
    if (target === null) return res.status(409).json({ error: "Nothing to undo on this board yet" });
    const done = await rollbackBoard(b.id, target, req.session?.userId ?? "", expectedRevisionFrom(req));
    if (done === null) return res.status(409).json({ error: "Nothing to undo on this board yet" });
    return res.json({
      rolledBackTo: target,
      version: done.version,
      board: await getBoardDetail(b.id, req.session?.userId),
    });
  } catch (err) {
    return sendWriteError(err, req, res, "undo");
  }
});

router.post("/:id/rollback", async (req: Request, res: Response) => {
  const b = await requireEditableBoard(req, res);
  if (!b) return;
  const to = Number((req.body as { toVersion?: unknown })?.toVersion);
  if (!Number.isInteger(to) || to < 1) {
    return res.status(400).json({ error: "toVersion must be a positive integer" });
  }
  try {
    const done = await rollbackBoard(b.id, to, req.session?.userId ?? "", expectedRevisionFrom(req));
    if (done === null) return res.status(404).json({ error: `No version ${to} on this board` });
    return res.json({
      rolledBackTo: to,
      version: done.version,
      board: await getBoardDetail(b.id, req.session?.userId),
    });
  } catch (err) {
    return sendWriteError(err, req, res, "roll back");
  }
});

// ── Pin / unpin ───────────────────────────────────────────────────────────────
router.post("/:id/pin", async (req: Request, res: Response) => {
  // Must be a real user row: board_pin.user_id is a uuid FK, so a malformed
  // session id would otherwise surface as a 500 from Postgres.
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const b = await requireBoard(req, res);
  if (!b) return;

  try {
    await pinBoard(userId, b.id);
    const { pinnedCount, totalCount } = await listBoards({ userId });
    return res.json({ id: b.id, slug: b.slug, isPinned: true, pinnedCount, totalCount });
  } catch (err) {
    return res.status(500).json({ error: `Failed to pin board: ${String(err)}` });
  }
});

router.delete("/:id/pin", async (req: Request, res: Response) => {
  // Must be a real user row: board_pin.user_id is a uuid FK, so a malformed
  // session id would otherwise surface as a 500 from Postgres.
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const b = await requireBoard(req, res);
  if (!b) return;

  try {
    await unpinBoard(userId, b.id);
    const { pinnedCount, totalCount } = await listBoards({ userId });
    return res.json({ id: b.id, slug: b.slug, isPinned: false, pinnedCount, totalCount });
  } catch (err) {
    return res.status(500).json({ error: `Failed to unpin board: ${String(err)}` });
  }
});

// ── Actions-across-boards mute ────────────────────────────────────────────────
// Opt-OUT, so POST creates the exclusion and DELETE restores the default.
// Scoped to that surface: muting does not touch the board's own tile or its
// pulses, which is why this is not a flag on the board row.
router.post("/:id/actions-mute", async (req: Request, res: Response) => {
  // Same uuid guard as pinning — board_actions_mute.user_id is a uuid FK.
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const b = await requireBoard(req, res);
  if (!b) return;

  try {
    await muteBoardActions(userId, b.id);
    return res.json({ id: b.id, slug: b.slug, isActionsMuted: true });
  } catch (err) {
    return res.status(500).json({ error: `Failed to mute board actions: ${String(err)}` });
  }
});

router.delete("/:id/actions-mute", async (req: Request, res: Response) => {
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) {
    return res.status(401).json({ error: "Authentication required" });
  }

  const b = await requireBoard(req, res);
  if (!b) return;

  try {
    await unmuteBoardActions(userId, b.id);
    return res.json({ id: b.id, slug: b.slug, isActionsMuted: false });
  } catch (err) {
    return res.status(500).json({ error: `Failed to unmute board actions: ${String(err)}` });
  }
});

export { CARD_TEMPLATES };
export type { CardSpec, Board } from "../card-templates.js";
export default router;
