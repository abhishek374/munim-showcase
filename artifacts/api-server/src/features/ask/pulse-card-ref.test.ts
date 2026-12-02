import { describe, expect, it } from "vitest";
import { isPulseCardKind, parsePulseCardRef, pulseCardRef } from "./pulse-card-ref";

describe("pulse card refs (Pulse Studio dock context)", () => {
  it("round-trips <pulseId>:<cardId>", () => {
    const ref = pulseCardRef("p1", "c9");
    expect(ref).toBe("p1:c9");
    expect(parsePulseCardRef(ref)).toEqual({ pulseId: "p1", cardId: "c9" });
  });

  it("rejects refs without both halves", () => {
    expect(parsePulseCardRef("p1")).toBeNull();
    expect(parsePulseCardRef(":c9")).toBeNull();
    expect(parsePulseCardRef("p1:")).toBeNull();
    expect(parsePulseCardRef(null)).toBeNull();
  });

  it("keeps a uuid card id intact even though it contains no colon", () => {
    expect(parsePulseCardRef("p1:5c2e0b7a-1d3f-4e8a-9b6c-0a1b2c3d4e5f")?.cardId).toBe(
      "5c2e0b7a-1d3f-4e8a-9b6c-0a1b2c3d4e5f",
    );
  });

  it("names the two card-scoped kinds and nothing else", () => {
    expect(isPulseCardKind("pulse-card")).toBe(true);
    expect(isPulseCardKind("pulse-wa")).toBe(true);
    expect(isPulseCardKind("pulse")).toBe(false);
    expect(isPulseCardKind("tile")).toBe(false);
    expect(isPulseCardKind(null)).toBe(false);
  });
});
