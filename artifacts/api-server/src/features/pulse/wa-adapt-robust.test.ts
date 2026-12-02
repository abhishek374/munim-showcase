/**
 * Contract: the phone-layout call cannot be starved of output, a reply that
 * is not a JSON layout is retried ONCE before the deterministic fallback, and
 * the fallback's hero label is a short name, never the narrated sentence.
 *
 * Measured 27-Sep-2026 (eval/ask-munim/runs/2026-09-27-pr89, Part D): the
 * Hourly Store Sales card failed JSON.parse 6 times of 6. Cause: the cap
 * counts thought tokens, the model spent 1,470 of 1,536 thinking, and the
 * "text" that came back was the tail of its thinking. The replies below are
 * the recorded ones. Gemini is mocked and the card builders are stubbed — no
 * model call, no data service, no database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<{ text?: string } | Error>,
  requests: [] as Array<{ config: Record<string, unknown> }>,
}));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: {
      generateContent: vi.fn(async (req: { config: Record<string, unknown> }) => {
        gemini.requests.push(req);
        const next = gemini.replies.shift();
        if (!next) throw new Error("test: no reply queued");
        if (next instanceof Error) throw next;
        return next;
      }),
    },
  },
}));
vi.mock("../digest/digest-service.js", () => ({ builderForReportType: () => null }));
vi.mock("./answer-card.js", () => ({ buildAnswerCardDraft: async () => null }));
vi.mock("./card-models.js", () => ({ hasAdapter: () => false, resolveSources: async () => [], buildCardModel: () => null }));
vi.mock("./renderer-draft.js", () => ({ draftFromRendererModel: () => null }));

import type { DigestCardDraft } from "../digest/digest-service.js";
import { adaptForWhatsApp, type CardContext } from "./wa-adapt.js";

beforeEach(() => {
  gemini.replies.length = 0;
  gemini.requests.length = 0;
});

/** The Hourly Store Sales draft as recorded in part-d/run2-after-tie-fix.json. */
const hourly = {
  severity: "on_track",
  title: "Network sales are running -4.1% vs the 7-day average pace, cumulative ₹91.1L.",
  value: "₹91.1L",
  deltaPrior: "-4.1% vs pace",
  deltaPriorDirection: -1,
  deltaTarget: null,
  deltaTargetDirection: 0,
  comparisonNote: null,
  why: null,
  driverSummary: null,
  drivers: [
    { label: "17:00", value: "₹59.3L", delta: "-5.4%" },
    { label: "18:00", value: "₹72.5L", delta: "-4.4%" },
    { label: "19:00", value: "₹83.1L", delta: "-4.4%" },
    { label: "20:00", value: "₹91.1L", delta: "-4.1%" },
  ],
  sparkSeries: [],
} as unknown as DigestCardDraft;

const inPulse: CardContext = { position: 2, total: 3, siblings: ["Daily Close", "Hourly Store Sales", "Profit per store"] };

const GOOD = JSON.stringify({
  title: "Network Sales Pace",
  hero: { label: "Sales at 17:00", value: "₹59.3L", deltaText: "-5.4%", deltaUp: false },
  secondary: [{ label: "20:00 Sales", value: "₹91.1L" }],
  changeText: "Highlighted 17:00 as the biggest mover",
});

/** What the model returned on 27-Sep: thinking that leaked into the reply. */
const LEAKED_THINKING = [
  ' Peak Drop"\n    *   *At most 3 secondary*: exactly 3 items.',
  "`changeText`\n        *   `hero`: `{ \"label\", \"value\", \"deltaText\", \"deltaUp\" }`",
  ' HERO figure*: Largest delta was 17:00 (-5.4%).\n    *   *Only JSON output*: checked.{\n  "title":',
];

const FALLBACK_TEXT = "Used the default phone layout (adaptation unavailable)";

describe("adaptForWhatsApp — the request", () => {
  it("sends a response schema, low thinking and an output budget the layout cannot reach", async () => {
    gemini.replies.push({ text: GOOD });
    await adaptForWhatsApp(hourly, []);
    expect(gemini.requests).toHaveLength(1);
    const config = gemini.requests[0]!.config;
    expect(config["responseMimeType"]).toBe("application/json");
    expect(config["thinkingConfig"]).toEqual({ thinkingLevel: "LOW" });
    expect(config["maxOutputTokens"]).toBe(4096);
    const schema = config["responseSchema"] as { required: string[]; properties: { hero: { required: string[] } } };
    expect(schema.required).toEqual(["title", "hero", "secondary", "changeText"]);
    expect(schema.properties.hero.required).toEqual(["label", "value"]);
  });

  it("a valid reply is used as is — clock-time rows are ordinary rows", async () => {
    gemini.replies.push({ text: GOOD });
    const { spec, changeText } = await adaptForWhatsApp(hourly, []);
    expect(spec.title).toBe("Network Sales Pace");
    expect(spec.hero).toEqual({ label: "Sales at 17:00", value: "₹59.3L", deltaText: "-5.4%", deltaUp: false });
    expect(spec.secondary).toEqual([{ label: "20:00 Sales", value: "₹91.1L" }]);
    expect(spec.rows).toHaveLength(4);
    expect(changeText).toBe("Highlighted 17:00 as the biggest mover");
  });
});

describe("adaptForWhatsApp — one bounded retry on a reply that is not a layout", () => {
  it.each(LEAKED_THINKING)("retries once with twice the budget after %j", async (leak) => {
    gemini.replies.push({ text: leak }, { text: GOOD });
    const { spec, changeText } = await adaptForWhatsApp(hourly, []);
    expect(gemini.requests.map((r) => r.config["maxOutputTokens"])).toEqual([4096, 8192]);
    expect(spec.hero.label).toBe("Sales at 17:00");
    expect(changeText).not.toBe(FALLBACK_TEXT);
  });

  it.each([
    ["an empty reply", { text: "" }],
    ["no text at all", {}],
    ["truncated JSON", { text: '{"title":"Network Sales Pace","hero":{"label":"Sales at' }],
    ["JSON with no hero", { text: "{}" }],
    ["JSON that is not an object", { text: '["₹91.1L"]' }],
  ])("%s is retried too", async (_name, reply) => {
    gemini.replies.push(reply, { text: GOOD });
    const { spec } = await adaptForWhatsApp(hourly, []);
    expect(gemini.requests).toHaveLength(2);
    expect(spec.hero.value).toBe("₹59.3L");
  });

  it("two bad replies end in the fallback — never a third call", async () => {
    gemini.replies.push({ text: LEAKED_THINKING[0] }, { text: LEAKED_THINKING[1] }, { text: GOOD });
    const { spec, changeText } = await adaptForWhatsApp(hourly, [], undefined, undefined, inPulse);
    expect(gemini.requests).toHaveLength(2);
    expect(changeText).toBe(FALLBACK_TEXT);
    expect(spec.hero.value).toBe("₹91.1L");
  });

  it("a call that throws is not retried", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"), { text: GOOD });
    const { changeText } = await adaptForWhatsApp(hourly, [], undefined, undefined, inPulse);
    expect(gemini.requests).toHaveLength(1);
    expect(changeText).toBe(FALLBACK_TEXT);
  });
});

describe("adaptForWhatsApp — the fallback layout", () => {
  const fallback = async (draft: DigestCardDraft, context?: CardContext) => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    return (await adaptForWhatsApp(draft, [], undefined, undefined, context)).spec;
  };

  it("labels the hero with the card's own name when the pulse sent it", async () => {
    const spec = await fallback(hourly, inPulse);
    expect(spec.hero).toEqual({ label: "Hourly Store Sales", value: "₹91.1L", deltaText: "-4.1% vs pace", deltaUp: false });
  });

  it("without a name, shortens the sentence at a word — inside the budget, no figure", async () => {
    const spec = await fallback(hourly);
    expect(spec.hero.label).toBe("Network sales are…");
    expect(spec.hero.label.length).toBeLessThanOrEqual(24);
  });

  it("stops before a figure rather than cutting through it", async () => {
    const spec = await fallback({ ...hourly, title: "Sales closed 4.2% under target" } as DigestCardDraft);
    expect(spec.hero.label).toBe("Sales closed…");
  });

  it("a title that already fits is kept whole", async () => {
    const spec = await fallback({ ...hourly, title: "Hourly pace" } as DigestCardDraft);
    expect(spec.hero.label).toBe("Hourly pace");
  });

  it("a card name over the budget is shortened the same way", async () => {
    const spec = await fallback(hourly, { position: 1, total: 1, siblings: ["Hourly Store Sales against the pace curve"] });
    expect(spec.hero.label).toBe("Hourly Store Sales…");
  });

  it("keeps the deterministic rest: three tiles and every row", async () => {
    const spec = await fallback(hourly, inPulse);
    expect(spec.title).toBe(hourly.title);
    expect(spec.secondary).toEqual([
      { label: "17:00", value: "₹59.3L" },
      { label: "18:00", value: "₹72.5L" },
      { label: "19:00", value: "₹83.1L" },
    ]);
    expect(spec.rows).toEqual(hourly.drivers);
  });
});

describe("adaptForWhatsApp — a model hero that falls back to the headline", () => {
  it("takes the short label too, not the sentence cut at 24 characters", async () => {
    gemini.replies.push({
      text: JSON.stringify({ title: "Pace", hero: { label: "Network avg", value: "₹1.84L" }, secondary: [], changeText: "Regrouped" }),
    });
    const { spec } = await adaptForWhatsApp(hourly, [], undefined, undefined, inPulse);
    expect(spec.hero).toEqual({ label: "Hourly Store Sales", value: "₹91.1L", deltaText: "-4.1% vs pace", deltaUp: false });
  });
});

describe("adaptForWhatsApp — a model label over the budget", () => {
  // The integrated run of 27-Sep shipped "Cumulative Sales at 17:0".
  it("is cut at a word, never through a figure — hero and tiles alike", async () => {
    gemini.replies.push({
      text: JSON.stringify({
        title: "Pace",
        hero: { label: "Cumulative Sales at 17:00", value: "₹59.3L", deltaText: "-5.4%", deltaUp: false },
        secondary: [
          { label: "20:00 Cumulative Sales Today", value: "₹91.1L" },
          { label: "Sales at 18:00", value: "₹72.5L" },
        ],
        changeText: "Regrouped",
      }),
    });
    const { spec } = await adaptForWhatsApp(hourly, []);
    expect(spec.hero.label).toBe("Cumulative Sales at…");
    expect(spec.secondary).toEqual([
      { label: "20:00 Cumulative Sales…", value: "₹91.1L" },
      { label: "Sales at 18:00", value: "₹72.5L" },
    ]);
  });
});
