/**
 * Pure validation for POST /api/boards/:id/cards/:cardId/move.
 *
 * Split out from the route handler (routes/boards.ts) so the request-shape
 * checks are testable without a database — the route itself still needs the
 * DB to resolve `toBoardId` to a real board and to move the card row.
 */

export type MoveRequestResult = { ok: true; toBoardId: string } | { ok: false; error: string };

/** Body must carry a non-empty `toBoardId` string. */
export function validateMoveRequestBody(body: unknown): MoveRequestResult {
  const toBoardId = (body as { toBoardId?: unknown } | null | undefined)?.toBoardId;
  if (typeof toBoardId !== "string" || !toBoardId.trim()) {
    return { ok: false, error: "toBoardId is required" };
  }
  return { ok: true, toBoardId: toBoardId.trim() };
}

/** A tile can't be "moved" onto the board it's already on. */
export function validateMoveTarget(
  fromBoardId: string,
  toBoardId: string,
): { ok: true } | { ok: false; error: string } {
  if (fromBoardId === toBoardId) {
    return { ok: false, error: "That tile is already on this board" };
  }
  return { ok: true };
}
