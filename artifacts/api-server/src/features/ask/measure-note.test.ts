/**
 * Guard 3 — a change of measure on a raw fallback is flagged on the evidence
 * and carried into the answer (metric-tool.ts rawFallbackNote +
 * gatheredDataBlock, answer-validator.ts checkMeasureNotes).
 *
 * The fixture is lat-wf-journeys from the 15-Sep final eval: the dictionary
 * metrics could not group by week, so the agent fell back to raw AVG over
 * fact_web_event and trended those beside the dictionary's p75 / session
 * error rate. Calls and weekly values are the run's own.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("@workspace/db", () => ({ pool: {}, db: {} }));

import { gatheredDataBlock, rawFallbackNote, type MetricCall, type MetricResult } from "./metric-tool.js";
import { validateAnswer } from "./answer-validator.js";
import { metricResultReply } from "./agent-engine.js";
import type { AskResult } from "./ask-service.js";

const mobile = [{ column: "device_type", op: "eq" as const, value: "mobile" }];
const pageLoadRaw: MetricCall = { table: "fact_web_event", rawSpec: { aggregation: "AVG", column: "page_load_ms", table: "fact_web_event" }, dimension: ["week"], filters: mobile, dateRange: { lastNDays: 56 } };
const errorRaw: MetricCall = { table: "fact_web_event", rawSpec: { table: "fact_web_event", column: "had_error", aggregation: "AVG" }, dimension: ["week"], filters: mobile, dateRange: { lastNDays: 56 } };

const weeks = ["2026-06-20", "2026-06-27", "2026-07-04", "2026-07-11", "2026-07-18", "2026-07-25", "2026-08-01", "2026-08-08"];
const loads = [1362.53, 1359.38, 1365.16, 1361.4, 1362.9, 1360.03, 1361.17, 1358.6];
const errs = [0.0239, 0.024, 0.0248, 0.0245, 0.0236, 0.0252, 0.0242, 0.0241];

const journeysLedger: MetricResult[] = [
  {
    call: { table: "fact_web_event", metric: "mobile_page_load_p75_by_period", dimension: ["period"], filters: mobile, dateRange: { lastNDays: 56 } },
    status: "ok",
    series: [{ period: "yesterday", value: 1679 }, { period: "last_7d_avg", value: 1695 }],
    label: "Page Load p75 by Period (ms) by period where device_type eq \"mobile\"",
  },
  {
    call: { table: "fact_web_event", metric: "mobile_error_session_rate_by_period", dimension: ["period"], filters: mobile, dateRange: { lastNDays: 56 } },
    status: "ok",
    series: [{ period: "yesterday", value: 8.93 }, { period: "last_7d_avg", value: 9.37 }],
    label: "Sessions with an Error by Period (%) by period where device_type eq \"mobile\"",
  },
  { call: pageLoadRaw, status: "ok", series: weeks.map((week, i) => ({ week, value: loads[i]! })), label: "raw:AVG(fact_web_event.page_load_ms) by week where device_type eq \"mobile\"" },
  { call: errorRaw, status: "ok", series: weeks.map((week, i) => ({ week, value: errs[i]! })), label: "raw:AVG(fact_web_event.had_error) by week where device_type eq \"mobile\"" },
];

/** The answer the agent actually shipped on lat-wf-journeys. */
const SHIPPED =
  "Mobile page load speed (p75) averaged 1,695 ms over the last 7 days (improving to 1,679 ms yesterday), while mobile session error rate averaged 9.37% (improving to 8.93% yesterday). " +
  "Over the last 8 weeks, ad-hoc event averages show page load time remaining flat between 1,358 ms and 1,365 ms, and event-level error rates holding stable between 2.36% and 2.52%. " +
  "Note that weekly numbers are calculated using ad-hoc event-level averages rather than standard session-level dictionary metrics.";

const answer = (text: string): AskResult => ({ answer: text, supportingData: null, answerType: "prose", chartType: null, tableData: null, chartData: null }) as AskResult;
const scaleFindings = (text: string) => {
  const block = gatheredDataBlock(journeysLedger)!;
  return validateAnswer(answer(text), [block], [block]).filter((f) => f.startsWith("[measure:scale]"));
};

describe("rawFallbackNote — the evidence entry says when a raw fallback is a different measure", () => {
  it("AVG(page_load_ms) against the dictionary's p75", () => {
    expect(rawFallbackNote(pageLoadRaw)).toBe(
      "computed as AVG(page_load_ms) from raw rows; the dictionary metric mobile_page_load_percentile (Page Load Percentile (ms)) is QUANTILE(page_load_ms), p75 by default, so the two are not on the same scale",
    );
  });

  it("AVG(had_error) — an event rate — against the dictionary's session-level error rate", () => {
    const note = rawFallbackNote(errorRaw)!;
    expect(note).toContain("computed as AVG(had_error) from raw rows; the dictionary metric mobile_error_session_rate");
    expect(note).toContain("sessions with at least one had_error=1 event / sessions × 100");
    expect(note).toMatch(/not on the same scale$/);
  });

  it("no note on a dictionary call, nor on a raw call with the dictionary's own aggregation", () => {
    expect(rawFallbackNote(journeysLedger[0]!.call)).toBeUndefined();
    expect(rawFallbackNote({ table: "fact_web_event", rawSpec: { table: "fact_web_event", aggregation: "P75", column: "page_load_ms" } })).toBeUndefined();
  });
});

describe("the note rides on the evidence the answer and the loop read", () => {
  it("gatheredDataBlock prints it under each raw result and adds the disclosure rule; dictionary results carry none", () => {
    const block = gatheredDataBlock(journeysLedger)!;
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.startsWith("[d2] raw:AVG(fact_web_event.page_load_ms)"));
    expect(lines[at + 1]).toBe(`  MEASURE NOTE: ${rawFallbackNote(pageLoadRaw)}`);
    expect(block.match(/MEASURE NOTE: /g)).toHaveLength(2);
    expect(lines[lines.findIndex((l) => l.startsWith("[d0]")) + 1]).not.toContain("MEASURE NOTE");
    expect(block).toContain("the two are NOT on the same scale. Whenever you state that result's figures, say so in plain words beside them");
  });

  it("the agent's run_metric reply carries it too", () => {
    expect(metricResultReply(journeysLedger[2]!, "e6")["measureNote"]).toBe(rawFallbackNote(pageLoadRaw));
    expect(metricResultReply(journeysLedger[0]!, "e4")["measureNote"]).toBeUndefined();
  });
});

describe("the validator makes the answer carry it", () => {
  it("the answer lat-wf-journeys shipped — raw averages beside the p75, called 'ad-hoc averages' but never a different scale — is a finding", () => {
    const f = scaleFindings(SHIPPED);
    expect(f).toHaveLength(2);
    expect(f[0]).toContain("raw:AVG(fact_web_event.page_load_ms)");
    expect(f[0]).toContain("mobile_page_load_percentile");
  });

  it("the same answer with the disclosure passes", () => {
    expect(scaleFindings(`${SHIPPED} These weekly figures are averages of every event, not the p75 above, so the two are not on the same scale.`)).toEqual([]);
  });

  it("an answer that never quotes the raw results owes nothing", () => {
    expect(scaleFindings("Mobile page load (p75) was 1,695 ms over the last 7 days and 1,679 ms yesterday; the session error rate was 9.37%.")).toEqual([]);
  });
});
