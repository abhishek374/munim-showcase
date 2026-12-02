/**
 * Board spec versions (Board Studio B5) — boards-as-data with a version log.
 *
 * Every card-set mutation appends the board's FULL post-change card set to
 * board_version as vN+1 (with a lazy v1 baseline of the pre-change state the
 * first time a board is touched). The appends happen inside the per-board
 * write transaction (board-write.ts), which is what makes them reliable under
 * concurrent editors — the older "MAX+1 with one retry" silently dropped
 * versions when five people edited at once.
 *
 * "Undo that" restores an older snapshot as a NEW version — the log is
 * append-only, a rollback never destroys history, and rolling back a rollback
 * works because it's just another restore. Since snapshots carry each card's
 * row id, a restore updates the existing rows IN PLACE: tile ids stay stable,
 * so a teammate with the board open keeps valid ids and their next edit is a
 * clean revision conflict rather than a "card not found".
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, board, boardCard, boardVersion } from "@workspace/db";
import { emailForUserId } from "../../lib/admin.js";
import {
  appendVersion,
  currentCardSet,
  latestVersion,
  withBoardWrite,
  type SnapshotCard,
} from "./board-write.js";

export type { SnapshotCard } from "./board-write.js";

export interface BoardVersionRow {
  version: number;
  label: string;
  createdBy: string;
  /** Resolved from createdBy when it is a user id; "" for seeds/unknown. */
  createdByEmail: string;
  createdAt: string;
}

async function resolveEmails(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(ids)) {
    const email = await emailForUserId(id);
    if (email) out.set(id, email);
  }
  return out;
}

export async function listBoardVersions(boardId: string, limit = 20): Promise<BoardVersionRow[]> {
  const rows = await db
    .select({
      version: boardVersion.version,
      label: boardVersion.label,
      createdBy: boardVersion.createdBy,
      createdAt: boardVersion.createdAt,
    })
    .from(boardVersion)
    .where(eq(boardVersion.boardId, boardId))
    .orderBy(desc(boardVersion.version))
    .limit(limit);
  const emails = await resolveEmails(rows.map((r) => r.createdBy));
  return rows.map((r) => ({
    ...r,
    createdByEmail: emails.get(r.createdBy) ?? "",
    createdAt: r.createdAt.toISOString(),
  }));
}

/** The board's current spec version (0 = never versioned). */
export async function boardSpecVersion(boardId: string): Promise<number> {
  try {
    return await latestVersion(db, boardId);
  } catch {
    return 0;
  }
}

/**
 * Where "undo that" should land: one state further BACK in history, walking
 * through prior rollbacks instead of oscillating. The latest version's own
 * label carries the chain — a version that restored vK means the next undo
 * targets vK-1; otherwise it's simply latest-1. Null = nothing to undo.
 */
export async function undoTargetVersion(boardId: string): Promise<number | null> {
  const [latest] = await db
    .select({ version: boardVersion.version, label: boardVersion.label })
    .from(boardVersion)
    .where(eq(boardVersion.boardId, boardId))
    .orderBy(desc(boardVersion.version))
    .limit(1);
  if (!latest || latest.version < 2) return null;
  const restored = /^Rolled back to v(\d+)$/.exec(latest.label);
  const target = restored ? Number(restored[1]) - 1 : latest.version - 1;
  return target >= 1 ? target : null;
}

/**
 * Restore version `toVersion`'s card set as a NEW version. Returns the new
 * version + revision, or null when the target version doesn't exist (or was
 * pruned — only the last VERSIONS_KEPT are retained).
 */
export async function rollbackBoard(
  boardId: string,
  toVersion: number,
  createdBy = "",
  expectedRevision?: number | null,
): Promise<{ version: number; revision: number } | null> {
  const [target] = await db
    .select()
    .from(boardVersion)
    .where(and(eq(boardVersion.boardId, boardId), eq(boardVersion.version, toVersion)));
  if (!target) return null;
  const snapshot = (Array.isArray(target.snapshot) ? target.snapshot : []) as SnapshotCard[];

  // withBoardWrite appends the post-change set itself; this label is the one
  // undoTargetVersion parses, so keep the exact "Rolled back to vN" form.
  const { revision, version } = await withBoardWrite(
    boardId,
    { expectedRevision, userId: createdBy, versionLabel: `Rolled back to v${toVersion}` },
    async (tx) => {
      const existing = await currentCardSet(tx, boardId);
      const existingIds = new Set(existing.map((c) => c.cardId!));
      const keep = new Set<string>();
      for (const c of snapshot) {
        const values = {
          templateId: c.templateId ?? null,
          title: c.title ?? "",
          description: c.description ?? "",
          cardSpec: (c.cardSpec ?? {}) as object,
          order: c.order ?? 0,
        };
        if (c.cardId && existingIds.has(c.cardId)) {
          await tx.update(boardCard).set(values).where(eq(boardCard.id, c.cardId));
          keep.add(c.cardId);
        } else {
          // A pre-ownership snapshot (no cardId) or a tile deleted since: the
          // restored tile gets a fresh row, like every restore used to.
          const [ins] = await tx.insert(boardCard).values({ boardId, ...values }).returning({ id: boardCard.id });
          if (ins) keep.add(ins.id);
        }
      }
      const drop = [...existingIds].filter((id) => !keep.has(id));
      if (drop.length) await tx.delete(boardCard).where(and(eq(boardCard.boardId, boardId), inArray(boardCard.id, drop)));
      await tx.update(board).set({ updatedAt: new Date() }).where(eq(board.id, boardId));
    },
  );
  return { version: version!, revision };
}

// ── Tile-level history ────────────────────────────────────────────────────────

export interface CardHistoryEntry {
  version: number;
  label: string;
  createdByEmail: string;
  createdAt: string;
  /** What changed for THIS tile at that version. */
  change: "added" | "renamed" | "edited" | "moved" | "removed";
  title: string;
}

function cardIn(snapshot: unknown, cardId: string): SnapshotCard | undefined {
  if (!Array.isArray(snapshot)) return undefined;
  return (snapshot as SnapshotCard[]).find((c) => c.cardId === cardId);
}

function stable(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );
}

/** Pure: classify how a tile differs between two consecutive snapshots. */
export function classifyCardChange(
  before: SnapshotCard | undefined,
  after: SnapshotCard | undefined,
): CardHistoryEntry["change"] | null {
  if (!before && !after) return null;
  if (!before) return "added";
  if (!after) return "removed";
  if (before.title !== after.title) return "renamed";
  if (stable(before.cardSpec) !== stable(after.cardSpec) || before.description !== after.description) return "edited";
  if (before.order !== after.order) return "moved";
  return null;
}

/**
 * The last `limit` versions in which this tile changed, newest first — derived
 * from the board's version log rather than a second table, so tile history
 * and board history can never disagree. Tiles restored from pre-ownership
 * snapshots (no cardId) have no history until their next edit.
 */
export async function cardHistory(boardId: string, cardId: string, limit = 5): Promise<CardHistoryEntry[]> {
  const rows = await db
    .select({
      version: boardVersion.version,
      label: boardVersion.label,
      createdBy: boardVersion.createdBy,
      createdAt: boardVersion.createdAt,
      snapshot: boardVersion.snapshot,
    })
    .from(boardVersion)
    .where(eq(boardVersion.boardId, boardId))
    .orderBy(desc(boardVersion.version));

  const out: CardHistoryEntry[] = [];
  for (let i = 0; i < rows.length && out.length < limit; i++) {
    const after = cardIn(rows[i]!.snapshot, cardId);
    const before = i + 1 < rows.length ? cardIn(rows[i + 1]!.snapshot, cardId) : undefined;
    const change = classifyCardChange(before, after);
    if (!change) continue;
    out.push({
      version: rows[i]!.version,
      label: rows[i]!.label,
      createdByEmail: "",
      createdAt: rows[i]!.createdAt.toISOString(),
      change,
      title: (after ?? before)!.title,
    });
  }
  const emails = await resolveEmails(
    out.map((e) => rows.find((r) => r.version === e.version)!.createdBy),
  );
  for (const e of out) {
    const row = rows.find((r) => r.version === e.version)!;
    e.createdByEmail = emails.get(row.createdBy) ?? "";
  }
  return out;
}

export { appendVersion };
