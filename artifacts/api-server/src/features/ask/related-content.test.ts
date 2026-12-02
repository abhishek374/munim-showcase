/**
 * Related-content matcher unit tests — matchRelated is pure in-memory
 * scoring; fetchRelatedCandidates (DB) is not exercised here.
 * Phase 0 of the LangGraph migration.
 */
import { describe, it, expect } from "vitest";
import { matchRelated, type RelatedCandidates } from "./related-content.js";
import type { AskResult } from "./ask-service.js";

const answer = (metrics: string[], reportType?: string): AskResult =>
  ({
    spec: { name: "t", metrics: metrics.map((m) => ({ table: "orders", metricName: m, displayLabel: m })) },
    matchedReportType: reportType ?? null,
    matchedReportName: reportType ? "Store Scorecard" : null,
  }) as unknown as AskResult;

const board = (slug: string, metrics: string[], isPinned = false) => ({
  slug,
  title: slug,
  isPinned,
  metricNames: new Set(metrics),
});

const pulse = (id: string, metrics: string[], over: Partial<{ subscribed: boolean; reportTypes: string[] }> = {}) => ({
  id,
  name: id,
  subscribed: over.subscribed ?? false,
  reportTypes: over.reportTypes ?? [],
  metricNames: new Set(metrics),
});

describe("matchRelated", () => {
  it("returns undefined when nothing overlaps", () => {
    const candidates: RelatedCandidates = {
      boards: [board("inventory", ["sell_through"])],
      pulses: [pulse("p1", ["sell_through"])],
    };
    expect(matchRelated(candidates, answer(["daily_sales"]))).toBeUndefined();
  });

  it("matches boards on metric overlap, pinned first, capped at 2, with a reason", () => {
    const candidates: RelatedCandidates = {
      boards: [
        board("a", ["daily_sales"]),
        board("b", ["daily_sales"], true),
        board("c", ["daily_sales"]),
        board("unrelated", ["sell_through"]),
      ],
      pulses: [],
    };
    const related = matchRelated(candidates, answer(["daily_sales"]));
    expect(related?.boards).toHaveLength(2);
    expect(related?.boards[0]?.slug).toBe("b");
    expect(related?.boards[0]?.reason).toContain("already tracks daily_sales");
  });

  it("scores an exact report-type match above metric overlap for pulses", () => {
    const candidates: RelatedCandidates = {
      boards: [],
      pulses: [
        pulse("overlap-only", ["daily_sales"]),
        pulse("same-report", [], { reportTypes: ["R8_STORE_SCORECARD"] }),
      ],
    };
    const related = matchRelated(candidates, answer(["daily_sales"], "R8_STORE_SCORECARD"));
    expect(related?.pulses[0]?.id).toBe("same-report");
    expect(related?.pulses[0]?.reason).toContain("sends this exact report");
    expect(related?.pulses[1]?.reason).toContain("already covers daily_sales");
  });

  it("drops pulses with a score but no reason text", () => {
    // Subscribed alone gives score 1.5 but no shared metrics and no report
    // match — reason stays empty, so the pulse must not surface.
    const candidates: RelatedCandidates = {
      boards: [],
      pulses: [pulse("subscribed-only", [], { subscribed: true })],
    };
    expect(matchRelated(candidates, answer(["daily_sales"]))).toBeUndefined();
  });
});
