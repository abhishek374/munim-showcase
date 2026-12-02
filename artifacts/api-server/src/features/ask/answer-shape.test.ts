import { describe, expect, it } from "vitest";
import { bulletsInRankOrder, rankedLabels, shapePyramid } from "./answer-layout.js";
import { actionPart, factPart } from "./capability-honesty.js";
import { scorecardHeadline } from "./scorecard.js";

// 20-Nov-2026 prod, "How's the performance of business doing today?"
const PROD = [
  "Net sales reached ₹95.7K on the latest complete data day (Thu 19 Nov 2026), up 24.5% versus last week — maintain checkout momentum on Gokwik UPI into peak gifting season.",
  "• Month to date net sales are ₹16.50L, up 29.0% on the same days of October (1–19 Oct).",
  "• Orders rose to 201 on 19 Nov from 167 on 12 Nov.",
  "• Gokwik UPI carried 61.2% of prepaid orders this month.",
  "• Average order value held at ₹476 against ₹460 a week earlier.",
  "• Razorpay cards carried ₹12.4K of the day's sales; protect Gokwik UPI checkout stability to preserve daily throughput.",
].join("\n");
const TAIL = "\n\nWindow: Thu 19 Nov against Thu 12 Nov (the same weekday a week earlier); 1–19 Nov against 1–19 Oct (the same days last month).";

const W = { mtd: ["2026-11-01", "2026-11-19"] as [string, string], lmtd: ["2026-10-01", "2026-10-19"] as [string, string] };
const HEAD = scorecardHeadline({ label: "Net sales", unit: "INR", day: 95_700, dayPrev: 76_900, mtd: 1_650_000, lmtd: 1_279_000 }, W)!;

describe("factPart / actionPart", () => {
  it("keeps the fact and drops the tacked-on action", () => {
    expect(factPart("Razorpay cards carried ₹12.4K of the day's sales; protect Gokwik UPI checkout stability.")).toBe("Razorpay cards carried ₹12.4K of the day's sales.");
    expect(actionPart("Net sales reached ₹95.7K — keep checkout momentum into the season.")).toBe("keep checkout momentum into the season");
  });
  it("drops a line that is only an action, and keeps a plain fact as it is", () => {
    expect(factPart("Keep the DIY-kit push going into the gifting season.")).toBeNull();
    const fact = "Orders rose to 201 on 19 Nov from 167 on 12 Nov.";
    expect(factPart(fact)).toBe(fact);
    expect(actionPart(fact)).toBeNull();
  });
});

describe("scorecardHeadline", () => {
  it("states month to date against the same days last month, from the figures", () => {
    expect(HEAD.text).toBe("Month to date (1–19 Nov), net sales are ₹16.50L, up 29.0% on the same days of October");
    expect(HEAD.pct).toBeCloseTo(29.0, 0);
  });
  it("is null without a month-to-date figure", () => {
    expect(scorecardHeadline({ label: "Net sales", unit: "INR", day: 1, dayPrev: 1, mtd: null, lmtd: 1 }, W)).toBeNull();
  });
});

describe("shapePyramid", () => {
  it("caps the insight lines at four and strips the action from the last one", () => {
    const out = shapePyramid(PROD + TAIL);
    const lines = out.split("\n\n")[0]!.split("\n");
    expect(lines.filter((l) => l.startsWith("• "))).toHaveLength(4);
    expect(out).not.toMatch(/protect Gokwik/);
    expect(out.endsWith(TAIL.trim())).toBe(true);
  });
  it("with a scorecard, rebuilds line 1 on month to date and keeps its action", () => {
    const out = shapePyramid(PROD + TAIL, HEAD);
    const lines = out.split("\n\n")[0]!.split("\n");
    expect(lines[0]).toBe("Month to date (1–19 Nov), net sales are ₹16.50L, up 29.0% on the same days of October — maintain checkout momentum on Gokwik UPI into peak gifting season.");
    // the old line 1's fact is the first insight; still four at most
    expect(lines[1]).toMatch(/^• Net sales reached ₹95\.7K .*up 24\.5% versus last week\.$/);
    expect(lines.filter((l) => l.startsWith("• "))).toHaveLength(4);
  });
  it("leaves line 1 alone when it already states month to date", () => {
    const good = "Sales are running 29.0% ahead of October — keep the DIY-kit push going.\n• Orders rose to 201 on 19 Nov from 167 on 12 Nov.";
    expect(shapePyramid(good, HEAD)).toBe(good);
  });
  it("leaves an answer without bullets as it is", () => {
    const plain = "Net sales were ₹16.5L in November so far.\n\n_Data as of 19 Nov_";
    expect(shapePyramid(plain)).toBe(plain);
  });
});

// 24-Nov-2026 dev, "Which of our top products drove the most net sales last month?"
describe("insight lines follow the executed ranking", () => {
  const RANKED = ["DIY Block Set Super Hero", "DIY Block set Anime", "DIY Kit - Marine Life", "DIY Pixel Character", "DIY - Cherry Blossom", "Shoe Charm - Astronaut"];
  const DEV = [
    "DIY Block Set Super Hero led all products in October 2026 with ₹4.88L in net sales.",
    "• DIY Block Set Super Hero took the top spot at ₹4.88L (2,396 units sold).",
    "• DIY - Cherry Blossom rounded out the top five at ₹1.05L (250 units).",
    "• The top five products — all DIY kits — generated ₹9.86L combined, comprising 49.4% of total net sales.",
    "• DIY Block set Anime (₹1.48L, 724 units) and DIY Kit - Marine Life (₹1.25L, 616 units) were the second and third largest revenue drivers. This week, push DIY Block Set Super Hero, DIY Block set Anime and DIY Kit - Marine Life, the top three by sku net sales here.",
  ].join("\n");

  it("ranks the named lines, keeps the unnamed line's slot and the close at the end", () => {
    const lines = shapePyramid(`${DEV}\n\n_Data as of 31 Oct_`, null, RANKED).split("\n\n")[0]!.split("\n");
    expect(lines.slice(1).map((l) => l.slice(0, 22))).toEqual([
      "• DIY Block Set Super H",
      "• DIY Block set Anime (",
      "• The top five products",
      "• DIY - Cherry Blossom ",
    ].map((p) => p.slice(0, 22)));
    expect(lines.at(-1)).toMatch(/250 units\)\. This week, push DIY Block Set Super Hero, DIY Block set Anime and DIY Kit - Marine Life, the top three by sku net sales here\.$/);
    expect(lines[2]).toMatch(/revenue drivers\.$/);
  });

  it("without a ranking, or with lines naming at most one entity, nothing moves", () => {
    expect(shapePyramid(DEV)).toBe(shapePyramid(DEV, null, []));
    expect(bulletsInRankOrder(["a total", "DIY - Cherry Blossom x"], RANKED)).toEqual(["a total", "DIY - Cherry Blossom x"]);
  });

  it("rankedLabels: largest value first; none for a breakdown by date", () => {
    expect(rankedLabels({ dimension: "p", rows: [{ p: "b", value: 1 }, { p: "a", value: 3 }] })).toEqual(["a", "b"]);
    expect(rankedLabels({ dimension: "d", rows: [{ d: "2026-10-01", value: 1 }, { d: "2026-10-02", value: 3 }] })).toEqual([]);
  });
});
