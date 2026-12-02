/**
 * Pure pieces of the multi-user board write path — no database:
 *   - classifyCardChange: how tile history is derived from two snapshots
 *   - expectedRevisionFrom: how a write's revision precondition is read
 */
import { describe, expect, it } from "vitest";
import type { Request } from "express";
import { classifyCardChange } from "./board-versions.js";
import { expectedRevisionFrom } from "./board-write.js";

const card = (over: Partial<{ title: string; description: string; cardSpec: unknown; order: number }> = {}) => ({
  cardId: "c1",
  templateId: null,
  title: "Sales by store",
  description: "",
  cardSpec: { vizType: "table", answer: { a: 1, b: [1, 2] } },
  order: 0,
  ...over,
});

describe("classifyCardChange", () => {
  it("absent → present is added; present → absent is removed", () => {
    expect(classifyCardChange(undefined, card())).toBe("added");
    expect(classifyCardChange(card(), undefined)).toBe("removed");
    expect(classifyCardChange(undefined, undefined)).toBeNull();
  });

  it("a title change is a rename even when the spec also changed", () => {
    expect(classifyCardChange(card(), card({ title: "Revenue by store", order: 3 }))).toBe("renamed");
  });

  it("a spec change with the same title is an edit; key order does not count", () => {
    expect(classifyCardChange(card(), card({ cardSpec: { vizType: "chart", answer: { a: 1, b: [1, 2] } } }))).toBe("edited");
    expect(
      classifyCardChange(card(), card({ cardSpec: { answer: { b: [1, 2], a: 1 }, vizType: "table" } })),
    ).toBeNull();
  });

  it("only the order moving is a move; nothing changed is null", () => {
    expect(classifyCardChange(card(), card({ order: 2 }))).toBe("moved");
    expect(classifyCardChange(card(), card())).toBeNull();
  });
});

function req(body: unknown, headers: Record<string, string> = {}): Request {
  return {
    body,
    header: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

describe("expectedRevisionFrom", () => {
  it("reads the body first, then If-Match (with or without quotes)", () => {
    expect(expectedRevisionFrom(req({ expectedRevision: 7 }))).toBe(7);
    expect(expectedRevisionFrom(req({}, { "if-match": '"12"' }))).toBe(12);
    expect(expectedRevisionFrom(req({}, { "if-match": "3" }))).toBe(3);
    expect(expectedRevisionFrom(req({ expectedRevision: 0 }))).toBe(0);
  });

  it("absent or malformed means no precondition (legacy callers still work)", () => {
    expect(expectedRevisionFrom(req({}))).toBeNull();
    expect(expectedRevisionFrom(req(undefined))).toBeNull();
    expect(expectedRevisionFrom(req({ expectedRevision: "abc" }))).toBeNull();
    expect(expectedRevisionFrom(req({ expectedRevision: -1 }))).toBeNull();
    expect(expectedRevisionFrom(req({ expectedRevision: 1.5 }))).toBeNull();
  });
});
