/**
 * WhatsApp rendering. Pure — takes an AskResult-shaped object, returns strings.
 * The type import is erased at runtime, so this suite loads no ask-service
 * module and therefore no database or Gemini client.
 */
import { describe, expect, it } from "vitest";
import type { AskResult } from "../ask/ask-service.js";
import { renderAnswerForWhatsApp, splitForWhatsApp, WA_TEXT_LIMIT } from "./render.js";

const answer = (over: Partial<AskResult>): AskResult =>
  ({
    answer: "",
    confidence: "high",
    sourceFunction: "test",
    grain: "day",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "n/a", dateRange: "n/a", filters: "none", joinPath: "n/a" },
    spec: {} as AskResult["spec"],
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
    ...over,
  }) as AskResult;

describe("renderAnswerForWhatsApp", () => {
  it("renders prose on its own, with rupee figures bolded", () => {
    const [body, ...rest] = renderAnswerForWhatsApp(answer({ answer: "Revenue was ₹4.2L." }));
    expect(body).toBe("Revenue was *₹4.2L*.");
    expect(rest).toHaveLength(0);
  });

  it("renders a table as an aligned monospace block", () => {
    const parts = renderAnswerForWhatsApp(
      answer({
        answer: "Here are the stores.",
        answerType: "table",
        tableData: [
          { store: "HSR", revenue: 412000 },
          { store: "Indiranagar", revenue: 388500 },
        ],
      }),
    );
    const body = parts.join("\n");
    // The fences are what make WhatsApp use a fixed-width font; without them
    // the padding below is meaningless.
    expect(body).toContain("```");
    expect(body).toContain("store");
    expect(body).toContain("HSR");
    // Thousands separators — the raw float reads as a bug on a phone.
    expect(body).toContain("4,12,000");
  });

  it("hides internal underscore-prefixed columns, as the web table does", () => {
    const body = renderAnswerForWhatsApp(
      answer({ tableData: [{ store: "HSR", _rowId: "abc", revenue: 1000 }] }),
    ).join("\n");
    expect(body).not.toContain("_rowId");
    expect(body).not.toContain("abc");
  });

  it("caps the rows and says how many are left", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ store: `S${i}`, revenue: i }));
    const body = renderAnswerForWhatsApp(answer({ tableData: rows })).join("\n");
    expect(body).toContain("+18 more rows");
    expect(body).not.toContain("S29");
  });

  it("respects an overridden row cap", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ store: `S${i}`, revenue: i }));
    const body = renderAnswerForWhatsApp(answer({ tableData: rows }), { maxRows: 30 }).join("\n");
    expect(body).toContain("S29");
    expect(body).not.toContain("more rows");
  });

  it("renders a chart as a label:value list when there is no table", () => {
    const body = renderAnswerForWhatsApp(
      answer({ chartData: [{ label: "Mon", value: 100 }, { label: "Tue", value: 250 }] }),
    ).join("\n");
    expect(body).toContain("• Mon: 100");
    expect(body).toContain("• Tue: 250");
  });

  it("does not repeat the same series as both a table and a list", () => {
    const body = renderAnswerForWhatsApp(
      answer({
        tableData: [{ day: "Mon", value: 100 }],
        chartData: [{ label: "Mon", value: 100 }],
      }),
    ).join("\n");
    expect(body).toContain("```");
    expect(body).not.toContain("• Mon: 100");
  });

  it("appends at most three follow-ups", () => {
    const body = renderAnswerForWhatsApp(
      answer({ answer: "Done.", followUps: ["a", "b", "c", "d"] }),
    ).join("\n");
    expect(body).toContain("• a");
    expect(body).toContain("• c");
    expect(body).not.toContain("• d");
  });

  it("bolds rupee and percentage figures wherever they appear in the prose", () => {
    const [body] = renderAnswerForWhatsApp(
      answer({ answer: "Sales were ₹1.17Cr, up +5.4% against baseline, with ₹6.8L freeable." }),
    );
    expect(body).toContain("*₹1.17Cr*");
    expect(body).toContain("*+5.4%*");
    expect(body).toContain("*₹6.8L*");
    // A rupee amount's own decimal point must never be read as a sentence
    // boundary — "1.17Cr" has no space after the dot.
    expect(body).not.toContain("*₹1.17*");
  });

  it("breaks a long single-paragraph answer into shorter paragraphs by size, not a fixed sentence count", () => {
    const [body] = renderAnswerForWhatsApp(
      answer({
        answer:
          "Hello! Yesterday the network clocked ₹1.17Cr across 6,144 bills, running +5.4% above the weekday-matched baseline with all 11 physical stores beating their targets. On the inventory side, ₹1.02Cr remains tied up in frozen stock, though ₹6.8L is immediately freeable through transfers. Let me know what you'd like to dive into today.",
      }),
    );
    const paragraphs = body.split("\n\n");
    expect(paragraphs.length).toBeGreaterThan(1);
    // The short opener merges into the paragraph after it rather than
    // standing alone on its own line.
    expect(paragraphs[0]).not.toBe("Hello!");
    expect(paragraphs[0]).toContain("Hello!");
    expect(body).toContain("Let me know what you'd like to dive into today.");
  });

  it("leaves prose that already has paragraph breaks untouched in structure", () => {
    const [body] = renderAnswerForWhatsApp(answer({ answer: "First point.\n\nSecond point." }));
    expect(body).toBe("First point.\n\nSecond point.");
  });

  it("says something rather than nothing for an empty answer", () => {
    const parts = renderAnswerForWhatsApp(answer({}));
    expect(parts).toHaveLength(1);
    expect(parts[0]!.length).toBeGreaterThan(0);
  });

  it("splits an over-long answer into numbered parts, each within the limit", () => {
    const rows = Array.from({ length: 400 }, (_, i) => ({
      store: `Store number ${i}`,
      revenue: i * 1234,
    }));
    const parts = renderAnswerForWhatsApp(answer({ tableData: rows }), { maxRows: 400 });
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(WA_TEXT_LIMIT);
    expect(parts[0]).toContain(`(1/${parts.length})`);
  });
});

describe("splitForWhatsApp", () => {
  it("leaves a short body alone and unnumbered", () => {
    expect(splitForWhatsApp("short")).toEqual(["short"]);
  });

  it("prefers a line boundary over a hard cut", () => {
    const line = "x".repeat(50);
    const body = Array.from({ length: 40 }, () => line).join("\n");
    const parts = splitForWhatsApp(body, 500);
    // A line-boundary split means no part starts mid-"x"-run with a partial
    // line — every part's lines are whole.
    for (const p of parts) {
      for (const l of p.split("\n")) {
        if (l.startsWith("x")) expect(l).toBe(line);
      }
    }
  });

  it("still terminates on a body with no break characters at all", () => {
    const parts = splitForWhatsApp("y".repeat(10_000), 1_000);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("").replace(/\n\n_\(\d+\/\d+\)_/g, "")).toBe("y".repeat(10_000));
  });
});
