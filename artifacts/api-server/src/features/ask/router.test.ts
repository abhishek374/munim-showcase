/**
 * The router step's pure parts and its one LLM call (mocked): the shared
 * prompt (v2 verbatim + edit_previous), classifyRoute's config, parsing and
 * failure → "unknown", the code guard's pass/fail rules on the card-edits
 * bank's wordings, and the skip plan / overturn helpers.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

import { ai } from "@workspace/integrations-gemini-ai";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { NODE_GEN_CONFIG, ROUTER_MODEL } from "./config.js";
import { ROUTER_LABELS, ROUTER_SCHEMA, routerLabels, routerSchema, routerSystemPrompt, routerUserTurn } from "./router-prompt.js";
import {
  classifyRoute,
  editGuard,
  planFromPrevious,
  previousAnswerFrom,
  previousAnsweredTurn,
  answerOverturnReason,
  validatorOverturnReason,
  parseNeedsNewData,
  editAnswerBlock,
  type PreviousAnswer,
} from "./router.js";

const mGen = vi.mocked(ai.models.generateContent);

beforeEach(() => {
  vi.resetAllMocks();
});

// ── Fixtures: the previous answers the card-edits-25 chains start from ───────

const byStore: PreviousAnswer = {
  question: "Net sales by store for the last 7 days",
  lastMetricCalls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }],
  intent: "table",
  answerType: "table",
  tableData: [
    { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
    { Store: "Whitefield", "Net Sales (₹)": 4390000 },
    { Store: "HSR Layout", "Net Sales (₹)": 3120000 },
  ],
  chartData: null,
};

const vsBaseline: PreviousAnswer = {
  question: "Net sales vs weekday-matched baseline by store yesterday",
  lastMetricCalls: [
    { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "baseline", dimension: ["store_id"], dateRange: { lastNDays: 1 } },
  ],
  intent: "table",
  tableData: [{ Store: "Koramangala", "Net Sales (₹)": 612000, "Baseline (₹)": 650000, "vs baseline": "-5.8%" }],
};

const sellThrough: PreviousAnswer = {
  question: "What is the drop sell-through for the Rakhi Gifting Range 2026 by store?",
  lastMetricCalls: [
    { table: "drop_sellthrough", metric: "sell_through_by_drop", dimension: ["store_name"], filters: [{ column: "drop_name", op: "eq", value: "Rakhi Gifting Range 2026" }] },
  ],
  tableData: [{ Store: "Jayanagar", "Sell-through (%)": 62.1 }],
};

const dailyThreeStores: PreviousAnswer = {
  question: "Daily net sales for Koramangala, Indiranagar and Whitefield over the last 7 days",
  lastMetricCalls: [
    { table: "v4_trading_day", metric: "net_sales", dimension: ["date", "store_id"], filters: [{ column: "store_id", op: "in", value: ["s2", "s3", "s5"] }], dateRange: { lastNDays: 7 } },
  ],
  tableData: [{ Date: "2026-08-02", Store: "Koramangala", "Net Sales (₹)": 612000 }],
};

const byCategory: PreviousAnswer = {
  question: "Category sales for the last 7 days across the network",
  lastMetricCalls: [{ table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { lastNDays: 7 } }],
  tableData: [
    { Category: "Drinkware", "Sales (₹)": 910000 },
    { Category: "Greeting Cards", "Sales (₹)": 450000 },
  ],
};

// ── The prompt ───────────────────────────────────────────────────────────────

describe("router prompt (router-prompt.ts)", () => {
  it("keeps prompt v2's rules, adds edit_previous, ranking and trend, and offers all nine labels", () => {
    const p = routerSystemPrompt();
    expect(p).toContain(
      "- needs_new_data: ONLY when the question names a specific product, customer or campaign by name, asks for a custom formula, or asks for a fact no table below could hold (rent, weather, competitor prices…). If a table below plausibly covers the subject, label by shape (lookup/comparison/why/ranking/trend) and let the planner decide — never guess that a table lacks a column.",
    );
    expect(p).toContain('"Show me a board of X" and "build me a board" are board_edit; "show me X" alone is lookup.');
    expect(p).toContain("- edit_previous: ONLY when a PREVIOUS ANSWER block is given");
    expect(p).toContain(`Output: {"label": "<one of ${ROUTER_LABELS.join(" | ")}>", "why": "<at most 8 words>"}`);
    expect(ROUTER_LABELS).toEqual(["lookup", "comparison", "why", "ranking", "trend", "board_edit", "pulse", "needs_new_data", "edit_previous"]);
    expect(ROUTER_SCHEMA.properties.label.enum).toEqual([...ROUTER_LABELS]);
  });

  it("ranking and trend (16-Sep) are split out of lookup, each with its examples", () => {
    const p = routerSystemPrompt();
    expect(p).toContain("- lookup: what happened — a number, list, table, chart, share, insight or a health check, shown now in the chat.");
    expect(p).not.toMatch(/- lookup:[^\n]*\b(?:trend|ranking)\b/);
    expect(p).toContain('- ranking: orders entities to find the top, bottom, best or worst ("top 5 stores by sales", "which store sold the most last week"');
    expect(p).toContain("Two periods set against each other stay comparison.");
    expect(p).toContain('- trend: how a measure moves over time, as a series by day, week or month ("net sales over the last 8 weeks", "daily trend of bills this month"');
    // Order: the seven types' rules, then the routing labels'.
    const at = (s: string) => p.indexOf(`\n- ${s}:`);
    expect(at("why")).toBeLessThan(at("ranking"));
    expect(at("ranking")).toBeLessThan(at("trend"));
    expect(at("trend")).toBeLessThan(at("board_edit"));
  });

  it("pushback (ASK_AGENT_ON_PUSHBACK) is an extra label only when asked for: off, the prompt and schema are the ones without it byte for byte", () => {
    const off = routerSystemPrompt();
    expect(off).not.toContain("pushback");
    expect(routerSystemPrompt(undefined, {})).toBe(off);
    expect(routerSchema()).toEqual(ROUTER_SCHEMA);
    expect(routerLabels()).toEqual(ROUTER_LABELS);

    const on = routerSystemPrompt(undefined, { pushback: true });
    expect(on).toContain("- pushback: ONLY when a PREVIOUS ANSWER block is given and the question says that answer is wrong or incomplete");
    expect(on).toContain('"you missed X", "that number looks wrong"');
    expect(on).toContain("Without a PREVIOUS ANSWER block, never pushback.");
    expect(on).toContain(`Output: {"label": "<one of ${[...ROUTER_LABELS, "pushback"].join(" | ")}>"`);
    // The seven labels' rules are untouched; the pushback rule sits after edit_previous.
    expect(on.replace(/\n- pushback:[^\n]*/, "")).toBe(off.replace(ROUTER_LABELS.join(" | "), [...ROUTER_LABELS, "pushback"].join(" | ")));
    expect(routerSchema({ pushback: true }).properties.label.enum).toEqual([...ROUTER_LABELS, "pushback"]);
  });

  it("uses the FULL table index — every visible table's USE WHEN text", () => {
    const p = routerSystemPrompt();
    for (const t of Object.values(SEMANTIC_LAYER.tables).filter((t) => !t.hidden)) expect(p).toContain(`- ${t.name}: ${t.useWhen}`);
  });

  it("the user turn carries a PREVIOUS ANSWER block only when there is one", () => {
    expect(routerUserTurn("Net sales yesterday")).toBe("QUESTION: Net sales yesterday");
    const turn = routerUserTurn("Make it a bar chart instead.", byStore);
    expect(turn).toMatch(/^PREVIOUS ANSWER \(what the user is looking at now\)/);
    expect(turn).toContain("Shown: a table — columns Store | Net Sales (₹); 3 rows (Indiranagar, Whitefield, HSR Layout)");
    expect(turn).toContain("Computed from: v4_trading_day.net_sales by store_id");
    expect(turn.endsWith("QUESTION: Make it a bar chart instead.")).toBe(true);
  });

  it("the user turn says a file is attached — by name, never by content — and is unchanged without one", () => {
    const csv = { name: "promo-skus.csv", mimeType: "text/csv" };
    const turn = routerUserTurn("Summarise this file", undefined, [csv, { name: "shelf.png", mimeType: "image/png" }]);
    expect(turn).toBe(
      'ATTACHED TO THIS MESSAGE: "promo-skus.csv" (spreadsheet), "shelf.png" (image). The file is provided and its contents are in front of the answer — "this file", "this sheet", "these SKUs / stores" mean it. A question about it is NOT a request for data Munim lacks.\n\nQUESTION: Summarise this file',
    );
    expect(routerUserTurn("Net sales yesterday", undefined, [])).toBe("QUESTION: Net sales yesterday");
    // after the previous answer, before the question
    const both = routerUserTurn("And for the SKUs in this sheet?", byStore, [csv]);
    expect(both.indexOf("PREVIOUS ANSWER")).toBeLessThan(both.indexOf("ATTACHED TO THIS MESSAGE"));
    expect(both.indexOf("ATTACHED TO THIS MESSAGE")).toBeLessThan(both.indexOf("QUESTION:"));
    // a file name is the user's text: quoted, and cut short
    expect(routerUserTurn("x", undefined, [{ name: `${"a".repeat(200)}.csv`, mimeType: "text/csv" }]).length).toBeLessThan(400);
  });
});

// ── The call ─────────────────────────────────────────────────────────────────

const reply = (text: string) =>
  ({ text, usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 18, thoughtsTokenCount: 40, totalTokenCount: 5058 } }) as never;

describe("classifyRoute", () => {
  it("sends the node's model and gen config (LOW thinking, small cap) with the schema, and writes a 'router' usage row", async () => {
    mGen.mockResolvedValue(reply('{"label":"edit_previous","why":"chart type only"}'));
    const out = await classifyRoute("Make it a bar chart instead.", byStore);

    expect(out.decision).toEqual({ label: "edit_previous", reason: "chart type only", by: "llm" });
    const req = mGen.mock.calls[0]![0] as { model: string; config: Record<string, unknown>; contents: { parts: { text: string }[] }[] };
    expect(req.model).toBe(ROUTER_MODEL);
    expect(req.config).toMatchObject({ responseMimeType: "application/json", responseSchema: ROUTER_SCHEMA, ...NODE_GEN_CONFIG.router });
    expect(req.config["systemInstruction"]).toBe(routerSystemPrompt());
    expect(req.contents[0]!.parts[0]!.text).toContain("PREVIOUS ANSWER");
    expect(out.usage?.node).toBe("router");
    expect(out.usage?.contextSizes).toMatchObject({ question: "Make it a bar chart instead.".length });
    expect(out.usage?.estInputTokens).toBeGreaterThan(0);
  });

  it("with pushback offered: the eight-label prompt and schema go out, and a 'pushback' reply is a label", async () => {
    mGen.mockResolvedValue(reply('{"label":"pushback","why":"says the number is wrong"}'));
    const out = await classifyRoute("That number looks wrong.", byStore, { pushback: true });
    expect(out.decision).toEqual({ label: "pushback", reason: "says the number is wrong", by: "llm" });
    const req = mGen.mock.calls[0]![0] as unknown as { config: Record<string, unknown> };
    expect(req.config["systemInstruction"]).toBe(routerSystemPrompt(undefined, { pushback: true }));
    expect(req.config["responseSchema"]).toEqual(routerSchema({ pushback: true }));
  });

  it("with pushback not offered (the flag's default), a 'pushback' reply is outside the set — 'unknown'", async () => {
    mGen.mockResolvedValue(reply('{"label":"pushback","why":"?"}'));
    expect((await classifyRoute("That's wrong.", byStore)).decision.label).toBe("unknown");
    expect((mGen.mock.calls[0]![0] as unknown as { config: Record<string, unknown> }).config["systemInstruction"]).toBe(routerSystemPrompt());
  });

  it("ranking and trend replies are labels (question types, no routing change)", async () => {
    mGen.mockResolvedValueOnce(reply('{"label":"ranking","why":"top stores by sales"}'));
    expect((await classifyRoute("Top 5 stores by net sales last week")).decision).toEqual({ label: "ranking", reason: "top stores by sales", by: "llm" });
    mGen.mockResolvedValueOnce(reply('{"label":"trend","why":"a weekly series"}'));
    expect((await classifyRoute("Net sales over the last 8 weeks")).decision).toEqual({ label: "trend", reason: "a weekly series", by: "llm" });
    const schema = (mGen.mock.calls[1]![0] as unknown as { config: { responseSchema: typeof ROUTER_SCHEMA } }).config.responseSchema;
    expect(schema.properties.label.enum).toEqual(expect.arrayContaining(["ranking", "trend"]));
  });

  it("a label outside the set, or a reply that does not parse, is 'unknown' — the normal path", async () => {
    mGen.mockResolvedValueOnce(reply('{"label":"rewrite","why":"?"}'));
    expect((await classifyRoute("q")).decision.label).toBe("unknown");
    mGen.mockResolvedValueOnce(reply("not json"));
    expect((await classifyRoute("q")).decision.label).toBe("unknown");
  });

  it("a non-transient error is 'unknown' at once — one call, no throw", async () => {
    mGen.mockRejectedValue(new Error("400 bad request"));
    const out = await classifyRoute("q");
    expect(out.decision).toMatchObject({ label: "unknown", by: "llm" });
    expect(out.decision.reason).toMatch(/^router failed: 400 bad request/);
    expect(mGen).toHaveBeenCalledTimes(1);
  });

  it("a transient error is retried (3 attempts) before falling back to 'unknown'", async () => {
    mGen.mockRejectedValue(Object.assign(new Error("503 UNAVAILABLE: high demand"), { status: 503 }));
    const out = await classifyRoute("q");
    expect(out.decision.label).toBe("unknown");
    expect(mGen).toHaveBeenCalledTimes(3);
  });

  it("a model that rejects the thinking setting is asked once more without it (the probe's fallback)", async () => {
    mGen.mockRejectedValueOnce(new Error("INVALID_ARGUMENT: thinking level not supported")).mockResolvedValueOnce(reply('{"label":"lookup","why":"a number"}'));
    const out = await classifyRoute("Net sales yesterday");
    expect(out.decision.label).toBe("lookup");
    expect(mGen).toHaveBeenCalledTimes(2);
    expect((mGen.mock.calls[1]![0] as unknown as { config: Record<string, unknown> }).config["thinkingConfig"]).toBeUndefined();
  });
});

// ── The code guard ───────────────────────────────────────────────────────────

describe("editGuard — passes (no new metric, value, entity or window)", () => {
  const cases: [string, PreviousAnswer][] = [
    ["Make it a bar chart instead.", byStore],
    ["Sort by the biggest drop.", vsBaseline],
    ["Only the top 3.", byStore],
    ["Show it as a table.", byStore],
    ["Explain what sell-through means here.", sellThrough],
    ["Round to lakhs.", byStore],
    ["Drop the percentage column.", byStore],
    ["Which of these is the biggest?", byCategory],
    ["Put stores as columns.", dailyThreeStores],
    ["Why is the total different from the sum of the rows?", byCategory],
    ["Shorter, just the headline.", byStore],
    ["Same but as a share of total.", byStore],
    ["Remove the baseline column.", vsBaseline],
    ["Explain the second row.", byStore],
    ["Show only the top 5.", byStore],
    ["Turn that into a table.", byStore],
    ["Only Indiranagar and Whitefield.", byStore], // a filter to rows already shown
  ];
  for (const [msg, prev] of cases) {
    it(`"${msg}"`, () => {
      const v = editGuard(msg, prev);
      expect(v.reason).toMatch(/^every term is covered/);
      expect(v.pass).toBe(true);
    });
  }
});

describe("editGuard — fails (anything new, or anything it cannot read)", () => {
  const cases: [string, PreviousAnswer, RegExp][] = [
    ["Show that for last month.", byStore, /new window: a relative window \("last month"\)/],
    ["Add a returns column.", byStore, /added measure/],
    ["And for Koramangala only?", byStore, /new scope \("and for"\)/],
    ["Compare with last year.", byStore, /new window/],
    ["Break it down by category.", byStore, /new breakdown/],
    ["What about units instead of sales?", byStore, /what about/],
    ["And for Jayanagar?", byStore, /and for/],
    ["Make it weekly.", byStore, /new window: a grain \("weekly"\)/],
    ["Only the gifting categories.", byStore, /new dimension: "category"/],
    ["Show the week before as well.", byStore, /new window: a prior window \("week before"\)/],
    ["Compare that with the same week last year.", byStore, /comparison|new window/],
    ["What about bills instead of sales?", byStore, /what about/],
    ["Add margin as a column.", byStore, /added measure/],
    ["Same for the web store.", byStore, /new scope/],
    ["Units instead.", byStore, /new metric: "unit"/],
    ["Only Koramangala.", byStore, /new store: "koramangala"/], // not in the rows shown
    ["Remove the baseline column.", byStore, /new metric: "baseline"/], // there was no baseline
    ["Show Monday only.", byStore, /a weekday/],
    ["Just August.", byStore, /a month/],
    ["Round to lakhs for the previous week.", byStore, /new window/],
    ["Sort by date.", byStore, /new dimension: "date"/],
  ];
  for (const [msg, prev, why] of cases) {
    it(`"${msg}"`, () => {
      const v = editGuard(msg, prev);
      expect(v.pass).toBe(false);
      expect(v.reason).toMatch(why);
    });
  }

  it("no previous answer, or one with no executed calls, never skips", () => {
    expect(editGuard("Make it a bar chart instead.", undefined)).toMatchObject({ pass: false, reason: "no previous answer with executed metric calls" });
    expect(editGuard("Make it a bar chart instead.", { ...byStore, lastMetricCalls: [] }).pass).toBe(false);
  });

  it("a tile turn never skips — the tile's stored plan and the dock's proposal path own it", () => {
    const v = editGuard("Make it a bar chart instead.", byStore, { tilePlan: { metricCalls: byStore.lastMetricCalls } });
    expect(v).toMatchObject({ pass: false });
    expect(v.reason).toMatch(/tile turn/);
  });

  it("the agent header, an attachment, a named reference tile, a card-scoped subject, or an RCA previous answer never skip", () => {
    expect(editGuard("Make it a bar chart.", byStore, { engine: "agent" }).pass).toBe(false);
    expect(editGuard("Make it a bar chart.", byStore, { attachments: [{}] }).pass).toBe(false);
    expect(editGuard("Make it a bar chart.", byStore, { referenceBlock: "REFERENCE TILE …" }).pass).toBe(false);
    expect(editGuard("Make it a bar chart.", byStore, { cardNumbers: { isSubject: true } }).pass).toBe(false);
    expect(editGuard("Make it a bar chart.", { ...byStore, intent: "rca" }).pass).toBe(false);
    expect(editGuard("Make it a bar chart.", { ...byStore, hadInvestigation: true }).pass).toBe(false);
  });

  it("a long message is not a reformat", () => {
    const long = "Make it a bar chart and then also think about whether the stores with the biggest numbers should be highlighted in a different colour please";
    expect(editGuard(long, byStore)).toMatchObject({ pass: false, reason: "too long to be only a reformat" });
  });
});

// ── The previous answered turn (live dev test 15-Sep: pushback after a failed turn) ──

describe("previousAnsweredTurn", () => {
  const answered = { lastMetricCalls: byStore.lastMetricCalls, answer: "Indiranagar led." };
  it("skips a question that got no reply (a failed turn) and returns the answered turn with its question", () => {
    const prior = [
      { role: "user", text: "Show net sales by store for the last 7 days as a table." },
      { role: "munim", text: "Indiranagar led.", answer: answered },
      { role: "user", text: "Add this to my board." }, // failed: 503, nothing saved
    ];
    expect(previousAnsweredTurn(prior)).toEqual({ answer: answered, question: "Show net sales by store for the last 7 days as a table." });
    expect(previousAnswerFrom(previousAnsweredTurn(prior)!.answer, previousAnsweredTurn(prior)!.question)).toMatchObject({ question: "Show net sales by store for the last 7 days as a table.", lastMetricCalls: byStore.lastMetricCalls });
  });

  it("the plain case: the last message is the answer", () => {
    expect(previousAnsweredTurn([{ role: "user", text: "q" }, { role: "munim", text: "a", answer: answered }])).toEqual({ answer: answered, question: "q" });
  });

  it("none: an empty thread, only questions, or a reply with no answer object (a skill-save note) stops the search", () => {
    expect(previousAnsweredTurn([])).toBeUndefined();
    expect(previousAnsweredTurn([{ role: "user", text: "q" }])).toBeUndefined();
    expect(previousAnsweredTurn([{ role: "user", text: "q" }, { role: "munim", text: "a", answer: answered }, { role: "munim", text: "Saved as a skill" }])).toBeUndefined();
  });
});

// ── The skip plan and the overturn helpers ───────────────────────────────────

describe("the skip route's plan and answer context", () => {
  it("previousAnswerFrom parses the stored answer defensively; no executed calls → undefined", () => {
    expect(previousAnswerFrom(null)).toBeUndefined();
    expect(previousAnswerFrom({ answer: "hi", lastMetricCalls: [] })).toBeUndefined();
    const p = previousAnswerFrom(
      { answer: "Sales…", lastMetricCalls: [{ table: "v4_trading_day", metric: "net_sales" }, { bogus: true }], intent: "board", answerType: "table", tableData: [{ Store: "Jayanagar", Sales: 1 }], chartType: "pie", investigation: { outcome: "x" } },
      "Net sales by store",
    );
    expect(p).toMatchObject({ question: "Net sales by store", intent: "board", answerType: "table", hadInvestigation: true, chartData: null });
    expect(p!.lastMetricCalls).toEqual([{ table: "v4_trading_day", metric: "net_sales" }]);
    expect(p!.chartType).toBeUndefined();
  });

  it("planFromPrevious re-executes the previous calls with their tables and carries the intent (board stays board)", () => {
    const p = planFromPrevious({ ...vsBaseline, intent: "board", matchedRegistryId: "R6" });
    expect(p.metricCalls).toBe(vsBaseline.lastMetricCalls);
    expect(p.tables).toEqual(["v4_trading_day"]);
    expect(p.intent).toBe("board");
    expect(p.matchedRegistryId).toBe("R6");
    expect(p.contract).toEqual([]);
    expect(planFromPrevious({ ...byStore, intent: "weird" }).intent).toBe("question");
  });

  it("the answer's edit block carries the instruction, the previous table, and the needsNewData contract", () => {
    const b = editAnswerBlock("Make it a bar chart instead.", byStore);
    expect(b).toContain('"Make it a bar chart instead."');
    expect(b).toContain('"Store":"Indiranagar"');
    expect(b).toContain('"needsNewData"');
  });

  it("the overturn helpers: the answer's self-report, its prose, and the validator's data-missing findings", () => {
    expect(parseNeedsNewData(null)).toBeUndefined();
    expect(parseNeedsNewData({ reason: " last week's sales " })).toEqual({ reason: "last week's sales" });
    expect(answerOverturnReason({ reason: "needs last week" }, "…")).toBe("the answer asked for new data: needs last week");
    expect(answerOverturnReason(undefined, "The gathered data does not include last week's figures.")).toMatch(/cannot answer/);
    expect(answerOverturnReason(undefined, "Koramangala led with ₹6.1L.")).toBeNull();
    expect(validatorOverturnReason(['answer states "₹9.9L" which does not trace to any gathered metric result or snapshot figure — replace it'])).toMatch(/^1 finding with no source/);
    expect(validatorOverturnReason(['tableData column "Sales": the 3 rows shown sum to 10, but the "Total" row states 11 — recompute'])).toBeNull();
  });
});
