/**
 * Pure validation for the move-tile endpoint (POST .../cards/:cardId/move).
 * No database — routes/boards.ts wires these into the actual route.
 */
import { describe, expect, it } from "vitest";
import { validateMoveRequestBody, validateMoveTarget } from "./move-validation.js";

describe("validateMoveRequestBody", () => {
  it("accepts a non-empty toBoardId and trims it", () => {
    const v = validateMoveRequestBody({ toBoardId: "  some-board-id  " });
    expect(v).toEqual({ ok: true, toBoardId: "some-board-id" });
  });

  it("rejects a missing toBoardId", () => {
    const v = validateMoveRequestBody({});
    expect(v).toEqual({ ok: false, error: "toBoardId is required" });
  });

  it("rejects a non-string toBoardId", () => {
    expect(validateMoveRequestBody({ toBoardId: 42 }).ok).toBe(false);
    expect(validateMoveRequestBody(null).ok).toBe(false);
    expect(validateMoveRequestBody(undefined).ok).toBe(false);
  });

  it("rejects a blank toBoardId", () => {
    const v = validateMoveRequestBody({ toBoardId: "   " });
    expect(v).toEqual({ ok: false, error: "toBoardId is required" });
  });
});

describe("validateMoveTarget", () => {
  it("refuses to move a tile onto the board it's already on", () => {
    const v = validateMoveTarget("board-1", "board-1");
    expect(v).toEqual({ ok: false, error: "That tile is already on this board" });
  });

  it("allows a genuinely different target board", () => {
    expect(validateMoveTarget("board-1", "board-2")).toEqual({ ok: true });
  });
});
