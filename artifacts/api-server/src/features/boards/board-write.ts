/**
 * The ONE way a board or its card set is written.
 *
 * Every mutation runs inside `withBoardWrite`, which:
 *   1. opens a transaction and locks the board row (SELECT … FOR UPDATE), so
 *      concurrent writers to the same board queue instead of interleaving —
 *      a reorder can no longer land half-way through someone else's reorder;
 *   2. compares the caller's `expectedRevision` (what their browser loaded)
 *      with the row's current revision and throws BoardRevisionConflict on a
 *      mismatch — the route turns that into a 409 carrying the live board, so
 *      the second editor sees "this changed since you loaded it" instead of
 *      silently overwriting;
 *   3. freezes the pre-change card set as v1 the first time a board is
 *      touched, runs the caller's change, bumps `revision`, and appends the
 *      post-change card set as the next version — all in the same
 *      transaction, so a version can never be dropped under contention (the
 *      row lock serialises the MAX+1) and never describe a state that was
 *      not actually committed.
 *
 * Callers that only touch board chrome (title, instructions, visibility)
 * pass `versionLabel: null`: the revision still bumps, no version is written,
 * matching the log's existing "card-set changes only" meaning.
 */
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { db, board, boardCard, boardVersion, type Board as BoardRow } from "@workspace/db";

export type BoardTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The revision the client loaded: body.expectedRevision, else If-Match.
 *  Absent or malformed = no precondition (legacy callers keep working). */
export function expectedRevisionFrom(req: {
  body?: unknown;
  header: (name: string) => string | undefined;
}): number | null {
  const fromBody = (req.body as { expectedRevision?: unknown } | undefined)?.expectedRevision;
  const raw = fromBody ?? req.header("if-match");
  if (raw == null || raw === "") return null;
  const n = Number(typeof raw === "string" ? raw.replace(/"/g, "") : raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Versions kept per board. The UI shows the last five; a few more stay so
 *  "undo" can walk back through consecutive rollbacks. */
export const VERSIONS_KEPT = 20;

export class BoardRevisionConflict extends Error {
  constructor(
    readonly boardId: string,
    readonly current: number,
    readonly expected: number,
  ) {
    super(`Board ${boardId} is at revision ${current}, caller expected ${expected}`);
    this.name = "BoardRevisionConflict";
  }
}

export class BoardNotFound extends Error {
  constructor(readonly boardId: string) {
    super(`Board ${boardId} not found`);
    this.name = "BoardNotFound";
  }
}

/** One card as frozen into a snapshot. `cardId` (the row id) is what keeps a
 *  tile's identity stable across a rollback — snapshots written before it
 *  existed lack it and restore as fresh rows, exactly as they always did. */
export interface SnapshotCard {
  cardId?: string;
  templateId: string | null;
  title: string;
  description: string;
  cardSpec: unknown;
  order: number;
}

export async function currentCardSet(tx: BoardTx | typeof db, boardId: string): Promise<SnapshotCard[]> {
  const rows = await tx
    .select()
    .from(boardCard)
    .where(eq(boardCard.boardId, boardId))
    .orderBy(asc(boardCard.order), asc(boardCard.createdAt));
  return rows.map((r) => ({
    cardId: r.id,
    templateId: r.templateId,
    title: r.title,
    description: r.description,
    cardSpec: r.cardSpec,
    order: r.order,
  }));
}

export async function latestVersion(tx: BoardTx | typeof db, boardId: string): Promise<number> {
  const [row] = await tx
    .select({ version: boardVersion.version })
    .from(boardVersion)
    .where(eq(boardVersion.boardId, boardId))
    .orderBy(desc(boardVersion.version))
    .limit(1);
  return row?.version ?? 0;
}

/** Append the given card set as the next version. Safe only under the board
 *  row lock (i.e. inside withBoardWrite) — that is what makes MAX+1 atomic. */
export async function appendVersion(
  tx: BoardTx,
  boardId: string,
  snapshot: SnapshotCard[],
  label: string,
  createdBy: string,
): Promise<number> {
  const next = (await latestVersion(tx, boardId)) + 1;
  await tx.insert(boardVersion).values({
    boardId,
    version: next,
    snapshot: snapshot as unknown as object,
    label: label.slice(0, 200),
    createdBy,
  });
  if (next > VERSIONS_KEPT) {
    await tx
      .delete(boardVersion)
      .where(and(eq(boardVersion.boardId, boardId), lt(boardVersion.version, next - VERSIONS_KEPT + 1)));
  }
  return next;
}

export interface BoardWriteOptions<T = unknown> {
  /** Revision the caller loaded. undefined/null = no check (legacy callers). */
  expectedRevision?: number | null;
  userId?: string;
  /** Version-log line for a card-set change; null = chrome-only edit, no
   *  version. A function receives the callback's result, for labels that are
   *  only known once the row has been read inside the transaction. */
  versionLabel: string | null | ((result: T) => string);
}

export interface BoardWriteResult<T> {
  result: T;
  revision: number;
  /** The version appended, or null for a chrome-only edit. */
  version: number | null;
}

export async function withBoardWrite<T>(
  boardId: string,
  opts: BoardWriteOptions<T>,
  fn: (tx: BoardTx, current: BoardRow) => Promise<T>,
): Promise<BoardWriteResult<T>> {
  const createdBy = opts.userId ?? "";
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(board).where(eq(board.id, boardId)).for("update");
    if (!row) throw new BoardNotFound(boardId);
    if (opts.expectedRevision != null && row.revision !== opts.expectedRevision) {
      throw new BoardRevisionConflict(boardId, row.revision, opts.expectedRevision);
    }

    if (opts.versionLabel !== null && (await latestVersion(tx, boardId)) === 0) {
      await appendVersion(tx, boardId, await currentCardSet(tx, boardId), "First tracked version", createdBy);
    }

    const result = await fn(tx, row);

    const revision = row.revision + 1;
    await tx
      .update(board)
      .set({ revision, updatedAt: sql`now()` })
      .where(eq(board.id, boardId));

    let version: number | null = null;
    if (opts.versionLabel !== null) {
      const label = typeof opts.versionLabel === "function" ? opts.versionLabel(result) : opts.versionLabel;
      version = await appendVersion(tx, boardId, await currentCardSet(tx, boardId), label, createdBy);
    }
    return { result, revision, version };
  });
}
