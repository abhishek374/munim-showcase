/**
 * Board persistence — the DB-backed replacement for the in-memory board array.
 *
 * Boards used to live in a module-scope array, so anything created at runtime
 * (including "Pin as board" from an Ask answer) disappeared on restart. They
 * also had no section, no source and no pinning, all of which the v2 design
 * needs: the sidebar shows only pinned boards with an "N pinned of M" count,
 * and the board browser filters by team and by generated-vs-hand-built.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { boardSpecVersion } from "./board-versions.js";
import {
  db,
  // Board list/detail reads run on every board open and page load, including
  // the response read-back after a write. Route them through the smaller
  // critical pool (T3) so they can't be starved by materialization traffic
  // on the main pool; writes (seed, pin/unpin, create/update/delete) stay on
  // the main `db`.
  criticalDb,
  board,
  boardCard,
  boardPin,
  boardActionsMute,
  users,
  type Board as BoardRow,
  type BoardCard as BoardCardRow,
} from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { accessFor, viewerIsAdmin } from "./board-access.js";
import { isBoardVisible } from "./board-capabilities.js";
import { brandCopyConditions } from "./board-specs.js";
import { CARD_TEMPLATES, type CardSpec } from "./card-templates.js";



/** Board sections — the board browser's team filter vocabulary. */
export const BOARD_SECTIONS = [
  "trading",
  "inventory",
  "product",
  "marketing",
  "people",
] as const;
export type BoardSection = (typeof BOARD_SECTIONS)[number];

export function isBoardSection(v: unknown): v is BoardSection {
  return typeof v === "string" && (BOARD_SECTIONS as readonly string[]).includes(v);
}

/** builtin = shipped with the product, generated = created by Munim from an Ask answer. */
export const BOARD_SOURCES = ["builtin", "generated", "user"] as const;
export type BoardSource = (typeof BOARD_SOURCES)[number];

export function isBoardSource(v: unknown): v is BoardSource {
  return typeof v === "string" && (BOARD_SOURCES as readonly string[]).includes(v);
}

// ── Seed ──────────────────────────────────────────────────────────────────────

interface SeedBoard {
  slug: string;
  title: string;
  icon: string;
  description: string;
  section: BoardSection;
  order: number;
  cardIds: string[];
  /**
   * Titles this board shipped under in earlier seed generations. When the DB
   * row still carries one of these, the seeder migrates its chrome to the
   * current seed values; a user rename (any other title) is never touched.
   */
  previousTitles?: string[];
  /** The description for a brand that cannot see Inventory & Cash (board-specs BrandCopy). */
  descriptionWithoutInventory?: string;
}

/**
 * The five boards that used to be hardcoded. Sections follow the v2 handoff's
 * function-level grouping.
 */
const SEED_BOARDS: SeedBoard[] = [
  {
    slug: "network-pulse",
    title: "Sales Deep Dive",
    icon: "BarChart2",
    description:
      "What we sold, where it came from, and how that compares with what we expected — for the daily check and the weekly sales review.",
    section: "trading",
    order: 1,
    cardIds: ["network-kpis", "network-trend", "store-breakdown"],
    previousTitles: ["Network Pulse", "Sales"],
  },
  {
    slug: "sales-hourly",
    title: "Sales Live Tracking",
    icon: "Clock",
    description:
      "Where is today going to land, and who needs a call before it does. Every comparison struck at the same hour.",
    section: "trading",
    order: 2,
    cardIds: [],
    previousTitles: ["Hourly sales deep dive"],
  },
  {
    slug: "product-catalogue",
    title: "Product Catalogue",
    icon: "Package",
    description:
      "What the customer wants — what's selling, what's gaining or losing momentum, which characteristics work, " +
      "and what demand moments are coming. The demand board; stock actions execute on Inventory & Cash.",
    descriptionWithoutInventory:
      "What the customer wants — what's selling, what's gaining or losing momentum, which characteristics work, " +
      "and what demand moments are coming.",
    section: "product",
    order: 4,
    cardIds: [],
  },
  {
    slug: "inventory-aging",
    title: "Inventory & Cash",
    icon: "Layers",
    description:
      "Where capital is stuck, and what single move frees the most — stock-outs, transfers, dead stock and " +
      "turns, SKU × store.",
    section: "inventory",
    order: 5,
    cardIds: [],
    previousTitles: ["Inventory Aging"],
  },
  {
    slug: "web-flow",
    title: "Web Flow",
    icon: "Globe",
    description:
      "How the website is doing right now, what needs a call today, and why net sales moved — sessions, " +
      "conversion, checkout and payment, product and search, decomposed against the same-hour baseline.",
    section: "marketing",
    order: 3,
    cardIds: [],
  },
  {
    // Permanent scratch board (2026-09-05): every "Add to a board" flow and
    // the tile "Move to another board…" action need a default landing spot
    // that always exists, so a card can be pinned/moved before its real home
    // is decided. Renders like any user board — board.cards tile grid, no
    // template page — Board.tsx already falls through to UserBoardView for
    // an isSystem board with no spec and no SYSTEM_BOARD_COMPONENTS entry.
    slug: "wip",
    title: "WIP board",
    icon: "FlaskConical",
    description:
      "Scratch cards — anything built for a question or a demo lands here first, then moves to its home board.",
    section: "trading",
    order: 6,
    cardIds: [],
  },
];

/**
 * Insert the built-in boards if they are absent. Idempotent — mirrors the
 * seedFounderChannel() pattern, safe on every boot.
 *
 * Only missing slugs are inserted; an existing board is left alone so a
 * renamed or re-sectioned board is not clobbered on restart.
 */
/**
 * Built-in boards retired in the four-board consolidation (Sales Deep Dive,
 * Sales Live Tracking, Product Catalogue, Inventory & Cash). Removed on boot,
 * defensively per slug so an FK from a pulse/ask-card to one never blocks the
 * others — if a delete fails it is logged and the board is left in place.
 * `product-drops` (old Drops.tsx) is superseded by the spec-driven
 * `product-catalogue`.
 */
const DEPRECATED_SLUGS = ["store-intelligence", "campaigns", "product-drops"];

/** A seed's description as this brand reads it: no pointer to a board it cannot see. */
function seedDescription(seed: SeedBoard): string {
  return seed.descriptionWithoutInventory && brandCopyConditions().noInventory ? seed.descriptionWithoutInventory : seed.description;
}

export async function seedBuiltinBoards(): Promise<void> {
  try {
    for (const slug of DEPRECATED_SLUGS) {
      try {
        const [row] = await db
          .select({ id: board.id })
          .from(board)
          .where(and(eq(board.clientId, brandClientId()), eq(board.slug, slug)));
        if (!row) continue;
        await db.delete(boardCard).where(eq(boardCard.boardId, row.id));
        await db.delete(board).where(eq(board.id, row.id));
        logger.info({ slug }, "Removed deprecated built-in board");
      } catch (err) {
        logger.warn({ err, slug }, "Could not remove deprecated board — leaving it in place");
      }
    }

    const existing = await db
      .select({ slug: board.slug, title: board.title })
      .from(board)
      .where(eq(board.clientId, brandClientId()));
    const have = new Map(existing.map((r) => [r.slug, r.title]));

    for (const seed of SEED_BOARDS) {
      // A board this brand's data cannot feed is not created (brand contract
      // §1: hidden, never zero). Legacy mode sees every board, as before; an
      // existing row is left alone and hidden on read (isBuiltinHidden).
      if (!have.has(seed.slug) && !isBoardVisible(seed.slug)) {
        logger.info({ slug: seed.slug }, "Built-in board not seeded — this brand's data cannot feed it");
        continue;
      }
      if (have.has(seed.slug)) {
        // Chrome migration: only when the row still carries a prior seed
        // title — a user rename is any other value, and is never clobbered.
        const current = have.get(seed.slug);
        if (seed.previousTitles?.includes(current ?? "")) {
          await db
            .update(board)
            .set({
              title: seed.title,
              description: seed.description,
              icon: seed.icon,
              section: seed.section,
              updatedAt: new Date(),
            })
            .where(and(eq(board.clientId, brandClientId()), eq(board.slug, seed.slug)));
          logger.info(
            { slug: seed.slug, from: current, to: seed.title },
            "Migrated built-in board chrome",
          );
        }
        continue;
      }

      const [inserted] = await db
        .insert(board)
        .values({
          clientId: brandClientId(),
          slug: seed.slug,
          title: seed.title,
          icon: seed.icon,
          description: seedDescription(seed),
          section: seed.section,
          source: "builtin",
          ownerLabel: "Built in",
          isSystem: true,
          order: seed.order,
          createdBy: "seed",
        })
        .returning({ id: board.id });

      if (!inserted) continue;

      const cards = seed.cardIds
        .map((id) => CARD_TEMPLATES.find((c) => c.id === id))
        .filter((c): c is CardSpec => Boolean(c));

      if (cards.length) {
        await db.insert(boardCard).values(
          cards.map((c, i) => ({
            boardId: inserted.id,
            templateId: c.id,
            title: c.title,
            description: c.description ?? "",
            cardSpec: c,
            order: i,
          })),
        );
      }

      logger.info({ slug: seed.slug }, "Seeded built-in board");
    }
  } catch (err) {
    logger.error({ err }, "Failed to seed built-in boards");
  }
}

// ── Read ──────────────────────────────────────────────────────────────────────

/**
 * A built-in board this brand's data cannot feed (board-capabilities.ts):
 * left out of every list and answered as missing on detail. Only built-ins —
 * user and Ask-generated boards carry their own plans. Always false in legacy
 * mode (no capabilities.json).
 */
function isBuiltinHidden(r: Pick<BoardRow, "source" | "slug">): boolean {
  return r.source === "builtin" && !isBoardVisible(r.slug);
}

export interface BoardSummary {
  id: string;
  slug: string;
  title: string;
  icon: string;
  description: string;
  section: string;
  source: string;
  ownerLabel: string;
  order: number;
  isSystem: boolean;
  createdAt: string;
  cardCount: number;
  isPinned: boolean;
  /** Muted OUT of "Actions across boards". Default false — every board
   *  contributes unless the user removed it from that surface. */
  isActionsMuted: boolean;
  /** Optimistic-concurrency token — send back as expectedRevision on writes. */
  revision: number;
  ownerUserId: string | null;
  ownerEmail: string | null;
  visibility: string;
  /** The viewer may edit (owner or admin). */
  canEdit: boolean;
  isOwner: boolean;
}

export interface ListBoardsOptions {
  userId?: string;
  section?: string;
  source?: string;
  pinnedOnly?: boolean;
  search?: string;
}

export interface ListBoardsResult {
  boards: BoardSummary[];
  pinnedCount: number;
  totalCount: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/**
 * Board ids this user has pinned. Empty when unauthenticated.
 *
 * The uuid guard matters: board_pin.user_id is a uuid column, so passing a
 * non-uuid session userId makes Postgres throw and takes down the whole board
 * list rather than just the pin state. A malformed or stale session cookie
 * should degrade to "nothing pinned", not a 500.
 */
async function pinnedIdsFor(userId?: string): Promise<Set<string>> {
  if (!userId || !isUuid(userId)) return new Set();
  const rows = await criticalDb
    .select({ boardId: boardPin.boardId })
    .from(boardPin)
    .where(eq(boardPin.userId, userId));
  return new Set(rows.map((r) => r.boardId));
}

/**
 * Board ids this user has muted out of "Actions across boards".
 *
 * Same uuid guard and same degrade-to-empty rule as pinning — but note the
 * polarity: an empty set here means every board CONTRIBUTES, whereas an empty
 * pin set means nothing is pinned. Failing open is the safe direction for an
 * alert surface: a broken lookup must not silence a board.
 */
async function actionsMutedIdsFor(userId?: string): Promise<Set<string>> {
  if (!userId || !isUuid(userId)) return new Set();
  const rows = await criticalDb
    .select({ boardId: boardActionsMute.boardId })
    .from(boardActionsMute)
    .where(eq(boardActionsMute.userId, userId));
  return new Set(rows.map((r) => r.boardId));
}

/** id -> email for the given owner ids (one query). */
async function ownerEmailsFor(ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((v): v is string => Boolean(v)))];
  if (!wanted.length) return new Map();
  const rows = await criticalDb
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.email]));
}

export async function listBoards(opts: ListBoardsOptions = {}): Promise<ListBoardsResult> {
  const isAdmin = await viewerIsAdmin(opts.userId);
  const rows = (
    await criticalDb
      .select()
      .from(board)
      .where(eq(board.clientId, brandClientId()))
      .orderBy(asc(board.order), asc(board.title))
  ).filter((r) => accessFor(r, opts.userId, isAdmin).canView && !isBuiltinHidden(r));
  const ownerEmails = await ownerEmailsFor(rows.map((r) => r.ownerUserId));

  const counts = await criticalDb
    .select({ boardId: boardCard.boardId, n: sql<number>`count(*)::int` })
    .from(boardCard)
    .groupBy(boardCard.boardId);
  const countBy = new Map(counts.map((c) => [c.boardId, c.n]));

  const pinned = await pinnedIdsFor(opts.userId);
  const actionsMuted = await actionsMutedIdsFor(opts.userId);

  const all: BoardSummary[] = rows.map((r: BoardRow) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    icon: r.icon,
    description: r.description,
    section: r.section,
    source: r.source,
    ownerLabel: r.ownerLabel,
    order: r.order,
    isSystem: r.isSystem,
    createdAt: r.createdAt.toISOString(),
    cardCount: countBy.get(r.id) ?? 0,
    isPinned: pinned.has(r.id),
    isActionsMuted: actionsMuted.has(r.id),
    revision: r.revision,
    ownerUserId: r.ownerUserId,
    ownerEmail: r.ownerUserId ? (ownerEmails.get(r.ownerUserId) ?? null) : null,
    visibility: r.visibility,
    canEdit: accessFor(r, opts.userId, isAdmin).canEdit,
    isOwner: accessFor(r, opts.userId, isAdmin).isOwner,
  }));

  // totalCount/pinnedCount describe the whole workspace, not the filtered view —
  // the sidebar's "N pinned of M" must not move when a filter is applied.
  const totalCount = all.length;
  const pinnedCount = all.filter((b) => b.isPinned).length;

  let filtered = all;
  if (opts.section) filtered = filtered.filter((b) => b.section === opts.section);
  if (opts.source) filtered = filtered.filter((b) => b.source === opts.source);
  if (opts.pinnedOnly) filtered = filtered.filter((b) => b.isPinned);
  if (opts.search) {
    const q = opts.search.toLowerCase();
    filtered = filtered.filter(
      (b) =>
        b.title.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q) ||
        b.section.toLowerCase().includes(q),
    );
  }

  return { boards: filtered, pinnedCount, totalCount };
}

/** Look up by uuid or slug — the frontend routes on slug, older links use it as the id. */
export async function findBoard(idOrSlug: string): Promise<BoardRow | undefined> {
  const rows = await criticalDb
    .select()
    .from(board)
    .where(
      and(
        eq(board.clientId, brandClientId()),
        isUuid(idOrSlug) ? eq(board.id, idOrSlug) : eq(board.slug, idOrSlug),
      ),
    )
    .limit(1);
  return rows[0];
}

export async function getBoardCards(boardId: string): Promise<BoardCardRow[]> {
  return criticalDb
    .select()
    .from(boardCard)
    .where(eq(boardCard.boardId, boardId))
    .orderBy(asc(boardCard.order), asc(boardCard.createdAt));
}

/**
 * Board + cards in the shape the existing frontend expects.
 *
 * `cards` keeps the old CardSpec shape (id/title/description/metricIds/scope/
 * vizType) so Board.tsx keeps working; `cardId` is the row id, needed to remove
 * a specific tile.
 */
export async function getBoardDetail(idOrSlug: string, userId?: string) {
  const b = await findBoard(idOrSlug);
  if (!b || isBuiltinHidden(b)) return undefined;

  const isAdmin = await viewerIsAdmin(userId);
  const access = accessFor(b, userId, isAdmin);
  // A private board someone else owns is invisible, not forbidden — the
  // route answers 404 for undefined, which is what we want.
  if (!access.canView) return undefined;

  const cards = await getBoardCards(b.id);
  const pinned = await pinnedIdsFor(userId);
  const actionsMuted = await actionsMutedIdsFor(userId);
  const specVersion = await boardSpecVersion(b.id);
  const ownerEmails = await ownerEmailsFor([b.ownerUserId]);

  return {
    id: b.id,
    // 0 = never edited since versioning shipped; the version chip hides then.
    specVersion,
    revision: b.revision,
    ownerUserId: b.ownerUserId,
    ownerEmail: b.ownerUserId ? (ownerEmails.get(b.ownerUserId) ?? null) : null,
    visibility: b.visibility,
    canEdit: access.canEdit,
    isOwner: access.isOwner,
    viewerIsAdmin: isAdmin,
    slug: b.slug,
    title: b.title,
    icon: b.icon,
    description: b.description,
    section: b.section,
    source: b.source,
    ownerLabel: b.ownerLabel,
    instructions: b.instructions,
    instructionsSource: b.instructionsSource,
    grain: b.grain,
    order: b.order,
    isSystem: b.isSystem,
    isPinned: pinned.has(b.id),
    isActionsMuted: actionsMuted.has(b.id),
    createdAt: b.createdAt.toISOString(),
    cards: cards.map((c) => ({
      ...(c.cardSpec as CardSpec),
      cardId: c.id,
      title: c.title,
      description: c.description,
    })),
  };
}

// ── Write ─────────────────────────────────────────────────────────────────────

/** Slugify a title, then de-duplicate against existing slugs. */
export async function uniqueSlug(title: string): Promise<string> {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "board";

  const taken = await db
    .select({ slug: board.slug })
    .from(board)
    .where(eq(board.clientId, brandClientId()));
  const have = new Set(taken.map((r) => r.slug));

  if (!have.has(base)) return base;
  let n = 2;
  while (have.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** Postgres unique-violation, whether thrown raw by pg or wrapped by Drizzle. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e && typeof e === "object" ? (e as { code?: unknown }).code : undefined);
  return code(err) === "23505" || code((err as { cause?: unknown } | null)?.cause) === "23505";
}

/**
 * uniqueSlug() picks a free slug from a snapshot of the table, so two people
 * creating (or copying) a board with the same title at the same moment both
 * pick the same one and the second insert hits board_client_slug_unique —
 * seen as 2 of 4 "save a copy" calls failing with 500 (5-Sep). Retry the
 * insert with a short random suffix instead of surfacing the race.
 */
export async function withSlugRetry<T>(firstSlug: string, insert: (slug: string) => Promise<T>): Promise<T> {
  let slug = firstSlug;
  for (let attempt = 0; ; attempt++) {
    try {
      return await insert(slug);
    } catch (err) {
      if (!isUniqueViolation(err) || attempt >= 4) throw err;
      slug = `${firstSlug}-${Math.random().toString(36).slice(2, 6)}`;
    }
  }
}

export async function nextOrder(): Promise<number> {
  const [row] = await db
    .select({ max: sql<number>`coalesce(max("order"), 0)::int` })
    .from(board)
    .where(eq(board.clientId, brandClientId()));
  return (row?.max ?? 0) + 1;
}

export async function pinBoard(userId: string, boardId: string): Promise<void> {
  await db.insert(boardPin).values({ userId, boardId }).onConflictDoNothing();
}

export async function unpinBoard(userId: string, boardId: string): Promise<void> {
  await db
    .delete(boardPin)
    .where(and(eq(boardPin.userId, userId), eq(boardPin.boardId, boardId)));
}

/** Remove this board from "Actions across boards" for this user only. */
export async function muteBoardActions(userId: string, boardId: string): Promise<void> {
  await db.insert(boardActionsMute).values({ userId, boardId }).onConflictDoNothing();
}

/** Put it back. Absence of a row is the default, so this is a plain delete. */
export async function unmuteBoardActions(userId: string, boardId: string): Promise<void> {
  await db
    .delete(boardActionsMute)
    .where(and(eq(boardActionsMute.userId, userId), eq(boardActionsMute.boardId, boardId)));
}

/** Test helper — remove boards by slug along with their cards and pins. */
export async function _deleteBoardsBySlug(slugs: string[]): Promise<void> {
  if (!slugs.length) return;
  const rows = await db
    .select({ id: board.id })
    .from(board)
    .where(and(eq(board.clientId, brandClientId()), inArray(board.slug, slugs)));
  const ids = rows.map((r) => r.id);
  if (!ids.length) return;
  // board_card and board_pin cascade on board delete.
  await db.delete(board).where(inArray(board.id, ids));
}
