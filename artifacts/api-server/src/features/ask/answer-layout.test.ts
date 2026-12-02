import { describe, expect, it } from "vitest";
import { labelColumnFirst, layoutAnswer } from "./answer-layout.js";
import { formatProseForWhatsApp } from "../whatsapp-cloud/render.js";

describe("labelColumnFirst", () => {
  it("moves the naming column ahead of a leading number column", () => {
    const rows = labelColumnFirst([
      { Actual: "₹95.7K", Metric: "Net Sales (Yesterday)", Baseline: "₹76.9K" },
      { Actual: "201", Metric: "Orders (Bills)", Baseline: "—" },
    ]);
    expect(Object.keys(rows[0]!)).toEqual(["Metric", "Actual", "Baseline"]);
  });
  it("leaves a table that already leads with its label", () => {
    const rows = [{ Store: "A", Sales: 10 }, { Store: "B", Sales: 20 }];
    expect(labelColumnFirst(rows)).toBe(rows);
  });
  it("leaves an all-number table", () => {
    const rows = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
    expect(labelColumnFirst(rows)).toBe(rows);
  });
});

describe("layoutAnswer", () => {
  it("puts flattened bullets back on their own lines and keeps the code notes apart", () => {
    const flat = "Sales are 29% ahead of last month — keep the push. • Net sales ₹95.7K, +24.5% on last week. • Orders 201.\n\nWindow: 19 Nov 2026.";
    expect(layoutAnswer(flat)).toBe("Sales are 29% ahead of last month — keep the push.\n• Net sales ₹95.7K, +24.5% on last week.\n• Orders 201.\n\nWindow: 19 Nov 2026.");
  });
  it("leaves an answer with no bullets alone", () => expect(layoutAnswer("One line.\n\nWindow: x")).toBe("One line.\n\nWindow: x"));
});

describe("WhatsApp pyramid", () => {
  it("bolds line 1 and keeps each bullet on its line", () => {
    const out = formatProseForWhatsApp("Sales are ahead — keep going.\n• Net sales ₹95.7K, +24.5% on last week.\n\n_Data as of 19 Nov_");
    expect(out).toBe("*Sales are ahead — keep going.*\n• Net sales *₹95.7K*, *+24.5%* on last week.\n\n_Data as of 19 Nov_");
  });
});

describe("bullets are sentences to every check", () => {
  it("promotes the first bullet when line 1 is gone", () => expect(layoutAnswer("• Net sales ₹5.13L.\n• Orders 1,157.")).toBe("Net sales ₹5.13L.\n• Orders 1,157."));
});

describe("layoutAnswer on the 20-Nov browser answer (flattened by the issue check)", () => {
  it("restores line 1, the bullets and the close", () => {
    const flat =
      "Net sales reached ₹71.1K on 8 October — maintain ad spend to sustain MTD momentum. • On 8 October, net sales stood at ₹71.1K across 158 orders. • Month to date (1–8 October), net sales reached ₹5.88L, up +82.4% versus the same period in September. Next, ask: \"Which categories are driving MTD order growth in October?\"\n\nWindow: 8 Oct 2026 against 1 Oct.";
    expect(layoutAnswer(flat)).toBe(
      "Net sales reached ₹71.1K on 8 October — maintain ad spend to sustain MTD momentum.\n• On 8 October, net sales stood at ₹71.1K across 158 orders.\n• Month to date (1–8 October), net sales reached ₹5.88L, up +82.4% versus the same period in September.\n\nNext, ask: \"Which categories are driving MTD order growth in October?\"\n\nWindow: 8 Oct 2026 against 1 Oct.",
    );
  });
});
