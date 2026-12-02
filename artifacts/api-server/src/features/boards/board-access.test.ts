/**
 * Pure rules only — no database. Who may see / edit a board given the row and
 * an already-resolved admin flag.
 */
import { describe, expect, it } from "vitest";
import { accessFor, isVisibility } from "./board-access.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("accessFor", () => {
  it("owner edits and sees their own board, public or private", () => {
    for (const visibility of ["public", "private"]) {
      const a = accessFor({ ownerUserId: OWNER, visibility }, OWNER, false);
      expect(a).toEqual({ canView: true, canEdit: true, isOwner: true, isAdmin: false });
    }
  });

  it("a teammate sees a public board but cannot edit it", () => {
    const a = accessFor({ ownerUserId: OWNER, visibility: "public" }, OTHER, false);
    expect(a.canView).toBe(true);
    expect(a.canEdit).toBe(false);
    expect(a.isOwner).toBe(false);
  });

  it("a teammate cannot even see a private board", () => {
    const a = accessFor({ ownerUserId: OWNER, visibility: "private" }, OTHER, false);
    expect(a.canView).toBe(false);
    expect(a.canEdit).toBe(false);
  });

  it("an admin sees and edits everything, including private boards of others", () => {
    const a = accessFor({ ownerUserId: OWNER, visibility: "private" }, OTHER, true);
    expect(a).toEqual({ canView: true, canEdit: true, isOwner: false, isAdmin: true });
  });

  it("an unowned board is admin-only to edit but public to see", () => {
    const teammate = accessFor({ ownerUserId: null, visibility: "public" }, OTHER, false);
    expect(teammate.canView).toBe(true);
    expect(teammate.canEdit).toBe(false);
    const admin = accessFor({ ownerUserId: null, visibility: "public" }, OTHER, true);
    expect(admin.canEdit).toBe(true);
  });

  it("an anonymous viewer never edits and never sees private boards", () => {
    expect(accessFor({ ownerUserId: OWNER, visibility: "public" }, undefined, false).canEdit).toBe(false);
    expect(accessFor({ ownerUserId: OWNER, visibility: "private" }, undefined, false).canView).toBe(false);
  });
});

describe("isVisibility", () => {
  it("accepts only the two values", () => {
    expect(isVisibility("public")).toBe(true);
    expect(isVisibility("private")).toBe(true);
    expect(isVisibility("hidden")).toBe(false);
    expect(isVisibility(undefined)).toBe(false);
  });
});
