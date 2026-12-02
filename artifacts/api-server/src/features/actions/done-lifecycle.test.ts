/**
 * The done lifecycle (insight-ledger.ts nextFlaggedStatus) — what a row that
 * is flagged again becomes. Pure: the SQL that applies it is not under test.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({ pool: { query: vi.fn() } }));
vi.mock("../materializations/board-catalog.js", () => ({ snapshotKeyPrefix: () => "" }));

import { DONE_GRACE_DAYS, nextFlaggedStatus } from "./insight-ledger.js";

const DAY = 24 * 3600 * 1000;
const now = Date.parse("2026-11-20T12:00:00Z");
const ago = (days: number) => new Date(now - days * DAY).toISOString();

describe("nextFlaggedStatus", () => {
  it("a recovered row flagged again is a new episode", () => {
    expect(nextFlaggedStatus({ status: "recovered", firstSeenAt: ago(10), resolvedAt: ago(5) }, now)).toBe("new");
  });

  it("a new row seen on a later day is ongoing; the same day it stays new", () => {
    expect(nextFlaggedStatus({ status: "new", firstSeenAt: ago(2), resolvedAt: null }, now)).toBe("ongoing");
    expect(nextFlaggedStatus({ status: "new", firstSeenAt: ago(0.5), resolvedAt: null }, now)).toBe("new");
  });

  it("a done row still flagged stays done within the grace days", () => {
    expect(nextFlaggedStatus({ status: "resolved", firstSeenAt: ago(9), resolvedAt: ago(DONE_GRACE_DAYS - 1) }, now)).toBe("resolved");
  });

  it("a done row still flagged after the grace days comes back as ongoing", () => {
    expect(nextFlaggedStatus({ status: "resolved", firstSeenAt: ago(9), resolvedAt: ago(DONE_GRACE_DAYS + 0.5) }, now)).toBe("ongoing");
  });
});
