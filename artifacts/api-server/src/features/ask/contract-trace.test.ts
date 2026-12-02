/**
 * Guard 1 — a set_contract item must trace to the question (contract-trace.ts).
 *
 * The fixtures are the REAL contracts the agent wrote on the 15-Sep final
 * eval (eval/ask-munim/runs/2026-09-15-final/R-agent/transcripts, the
 * set_contract step of each latency-10 question): lat-wf-recent is the one
 * that invented a Koramangala story and must be rejected; the other nine
 * must pass untouched.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { untracedContractItems } from "./contract-trace.js";
import { storeNameById } from "./stores.js";

const STORES: [string, string][] = [
  ["s1", "Jayanagar"], ["s2", "Koramangala"], ["s3", "Indiranagar"], ["s4", "HSR Layout"], ["s5", "Whitefield"], ["s6", "Malleshwaram"],
  ["s7", "JP Nagar"], ["s8", "Sadashivanagar"], ["s9", "Banashankari"], ["s10", "Yelahanka"], ["s11", "Electronic City"], ["web", "Online Store"],
];
beforeAll(() => {
  for (const [id, name] of STORES) storeNameById.set(id, name);
});
afterAll(() => storeNameById.clear());

/** The nine latency-10 contracts that were fine — question and the agent's own items, verbatim. */
const PASSING: { id: string; question: string; items: string[] }[] = [
  {
    id: "lat-inv-01",
    question: "Which SKUs are out of stock right now?",
    items: ["List of SKUs that are out of stock (quantity/stock = 0 or out of stock metric)", "SKU name and category"],
  },
  {
    id: "lat-rca-store",
    question: "Why did Whitefield trade below baseline last week?",
    items: ["Whitefield (s5) net sales vs baseline last week", "Anomaly status / baseline deviation", "Root cause investigation / key driver metrics and dimensions"],
  },
  { id: "lat-sales-01", question: "What were total network sales last month?", items: ["total network sales", "last calendar month"] },
  {
    id: "lat-wf-dim28",
    question: "Which search queries have the biggest revenue gap against their baseline right now?",
    items: [
      "search queries with revenue / conversion / baseline",
      "search query revenue vs baseline comparison / revenue gap",
      "ranking / top search queries with biggest revenue gap",
    ],
  },
  {
    id: "lat-wf-journeys",
    question: "How is the mobile experience — error rate and page load speed — trending over the last few weeks?",
    items: ["Mobile page load speed weekly trend (last 4-8 weeks)", "Mobile error rate weekly trend (last 4-8 weeks)"],
  },
  {
    id: "lat-wf-rca",
    question: "Why did checkout conversion drop last week?",
    items: ["checkout conversion rate last week", "checkout conversion rate prior week / baseline", "anomaly check result", "root cause analysis / driver breakdown"],
  },
  {
    id: "lat-wf-repeat",
    question: "What was the sessions to cart to purchase funnel by device for last week?",
    items: [
      "Sessions by device for last week",
      "Cart sessions/events by device for last week",
      "Purchase sessions/events by device for last week",
      "Funnel conversion rates (sessions -> cart -> purchase) by device",
    ],
  },
  {
    id: "lat-wf-settled",
    question: "What was the sessions to cart to purchase funnel by device for last week?",
    items: ["sessions, cart, purchase funnel metrics", "breakdown by device", "date window: last week (last 7 days)"],
  },
  {
    id: "lat-wf-span",
    question: "How did checkout conversion do over the last 7 days compared to the 7 days before that?",
    items: [
      "checkout conversion rate for the last 7 days",
      "checkout conversion rate for the prior 7 days (offset 7 days)",
      "change/delta in checkout conversion rate between the two periods",
    ],
  },
];

describe("the latency-10 contracts", () => {
  it.each(PASSING)("$id: every item traces to the question", ({ question, items }) => {
    expect(untracedContractItems(items, [question])).toEqual([]);
  });

  it("lat-wf-recent: the two invented Koramangala items are rejected, the real one kept", () => {
    const out = untracedContractItems(
      ["Payment failure count yesterday", "Koramangala net sales after festival week", "Drivers/root cause of Koramangala sales fall"],
      ["How many payment failures were there yesterday?"],
    );
    expect(out.map((u) => u.item)).toEqual(["Koramangala net sales after festival week", "Drivers/root cause of Koramangala sales fall"]);
    expect(out[0]!.why).toContain('store "Koramangala"');
  });
});

describe("what traces", () => {
  it("generic items pass on any question", () => {
    expect(untracedContractItems(["breakdown by day", "comparison to last week", "the change between them", "anomaly check result"], ["How many payment failures were there yesterday?"])).toEqual([]);
  });

  it("a metric the question never touches, sharing no word with it, is rejected", () => {
    const out = untracedContractItems(["net sales, last 7 days"], ["How many payment failures were there yesterday?"]);
    expect(out).toHaveLength(1);
    expect(out[0]!.why).toContain("Net Sales");
  });

  it("a store named in the thread's history or summary traces", () => {
    const history = "Koramangala's net sales fell 12% after festival week.";
    expect(untracedContractItems(["Koramangala net sales last 7 days"], ["and last week?", history])).toEqual([]);
  });

  it("a store id resolves to its store: s5 in an item traces to Whitefield in the question, s2 does not", () => {
    expect(untracedContractItems(["net sales for s5, last 7 days"], ["How did Whitefield do last week?"])).toEqual([]);
    expect(untracedContractItems(["net sales for s2, last 7 days"], ["How did Whitefield do last week?"])[0]!.why).toContain("Koramangala");
  });

  it("on a recovery run, a store the RECOVERY block filtered on traces", () => {
    const recovery = 'RECOVERY. The planner tried this question twice...\nREJECTED:\n- v4_trading_day.net_sales by week where store_id eq "s2" → dimension "week" is not valid';
    expect(untracedContractItems(["Koramangala net sales by week"], ["How are we trending by week?", recovery])).toEqual([]);
    expect(untracedContractItems(["Koramangala net sales by week"], ["How are we trending by week?"])).toHaveLength(1);
  });

  it("a category the question does not name is rejected; one it names by a word of its own traces", () => {
    expect(untracedContractItems(["Home Decor sales last week"], ["What were total network sales last week?"])[0]!.why).toContain('category "Home Decor"');
    expect(untracedContractItems(["Greeting Cards attach rate, last 30 days"], ["What is our greeting card attach rate?"])).toEqual([]);
  });
});
