/**
 * Who may see and who may edit a board.
 *
 *   edit: the owner, a super admin, or the brand's own admin (lib/admin.ts canAdminBrand).
 *   view: everyone signed in for a public board; owner + admins for a
 *         private one.
 *
 * A board with no owner (never backfilled) is admin-only to edit — the safe
 * direction for shared numbers. Kept pure over an already-loaded row so the
 * list endpoint can evaluate it for every board with one admin lookup.
 */
import { canAdminBrand } from "../../lib/admin.js";

export interface BoardAccessRow {
  ownerUserId: string | null;
  visibility: string;
}

export interface BoardAccess {
  canView: boolean;
  canEdit: boolean;
  isOwner: boolean;
  isAdmin: boolean;
}

export type Visibility = "public" | "private";

export function isVisibility(v: unknown): v is Visibility {
  return v === "public" || v === "private";
}

/** Pure rule — `isAdmin` already resolved by the caller. */
export function accessFor(row: BoardAccessRow, userId: string | undefined, isAdmin: boolean): BoardAccess {
  const isOwner = Boolean(userId && row.ownerUserId && row.ownerUserId === userId);
  const canEdit = isAdmin || isOwner;
  const canView = row.visibility !== "private" || canEdit;
  return { canView, canEdit, isOwner, isAdmin };
}

/** One admin lookup per request — pass the result into accessFor for each row.
 *  Two-tier (lib/admin.ts): a super admin, or the admin of the brand this
 *  request runs as — boards are per brand (client_id), so a brand admin edits
 *  only their own brand's boards. */
export async function viewerIsAdmin(userId: string | undefined): Promise<boolean> {
  return canAdminBrand(userId);
}

export async function boardAccess(row: BoardAccessRow, userId: string | undefined): Promise<BoardAccess> {
  return accessFor(row, userId, await viewerIsAdmin(userId));
}
