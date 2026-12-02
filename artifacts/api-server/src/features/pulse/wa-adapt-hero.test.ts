/**
 * Contract: the phone layout's hero is one given row — its label, value and
 * delta always belong to the same figure of the draft. Pins the wiring of
 * narration-verify.ts `backedHero` into wa-adapt.ts `sanitize`: checking the
 * value alone shipped "HSR Layout · ₹18.6L · -12.4%", a driver's label and
 * delta over the network figure. Gemini is mocked and the card builders are
 * stubbed — no model call, no data service, no database (wa-adapt.test.ts is
 * the DB-backed route suite).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

const modelReply = vi.hoisted(() => ({ text: "" }));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn(async () => ({ text: modelReply.text })) } },
}));
vi.mock("../digest/digest-service.js", () => ({ builderForReportType: () => null }));
vi.mock("./answer-card.js", () => ({ buildAnswerCardDraft: async () => null }));
vi.mock("./card-models.js", () => ({ hasAdapter: () => false, resolveSources: async () => [], buildCardModel: () => null }));
vi.mock("./renderer-draft.js", () => ({ draftFromRendererModel: () => null }));

import type { DigestCardDraft } from "../digest/digest-service.js";
import { adaptForWhatsApp } from "./wa-adapt.js";

afterEach(() => vi.unstubAllEnvs());

const draft = {
  severity: "needs_look",
  title: "Network sales closed 4.2% under target",
  value: "₹18.6L",
  deltaPrior: "-4.2%",
  deltaPriorDirection: -1,
  deltaTarget: "-6.0%",
  why: null,
  driverSummary: null,
  drivers: [
    { label: "HSR Layout", value: "₹2,41,300", delta: "-12.4%" },
    { label: "Whitefield", value: "₹1,98,000", delta: "-3.1%" },
    { label: "Koramangala", value: "₹1,77,500", delta: "+1.0%" },
  ],
  sparkSeries: [],
} as unknown as DigestCardDraft;

function modelSays(hero: Record<string, unknown>): void {
  modelReply.text = JSON.stringify({ title: "HSR Layout fell hardest", hero, secondary: [], changeText: "Regrouped around the biggest mover" });
}

describe("adaptForWhatsApp — the hero is one given row", () => {
  it("a driver hero with a re-typed value ships that driver's own value, never the headline's", async () => {
    modelSays({ label: "HSR Layout", value: "₹2.4L", deltaText: "-12.4%", deltaUp: false });
    const { spec } = await adaptForWhatsApp(draft, []);
    expect(spec.hero).toEqual({ label: "HSR Layout", value: "₹2,41,300", deltaText: "-12.4%", deltaUp: false });
  });

  it("a delta borrowed from another row is replaced by the hero row's own, arrow included", async () => {
    modelSays({ label: "Koramangala", value: "₹1,77,500", deltaText: "-12.4%", deltaUp: false });
    const { spec } = await adaptForWhatsApp(draft, []);
    expect(spec.hero).toEqual({ label: "Koramangala", value: "₹1,77,500", deltaText: "+1.0%", deltaUp: true });
  });

  it("a hero that binds to nothing ships the draft's headline whole", async () => {
    modelSays({ label: "Network avg", value: "₹1.84L", deltaText: "-3.1%", deltaUp: true });
    const { spec } = await adaptForWhatsApp(draft, []);
    // The label is the title shortened at a word, before its first figure —
    // slice(0, 24) shipped "Network sales closed 4.2" (wa-adapt-robust.test.ts).
    expect(spec.hero).toEqual({ label: "Network sales closed…", value: "₹18.6L", deltaText: "-4.2%", deltaUp: false });
  });

  it("an exact hero passes through unchanged", async () => {
    modelSays({ label: "Network", value: "₹18.6L", deltaText: "-6.0% vs target", deltaUp: false });
    const { spec } = await adaptForWhatsApp(draft, []);
    expect(spec.hero).toEqual({ label: "Network", value: "₹18.6L", deltaText: "-6.0% vs target", deltaUp: false });
  });

  it("PULSE_NARRATION_VERIFY=off restores the trim-only path", async () => {
    vi.stubEnv("PULSE_NARRATION_VERIFY", "off");
    modelSays({ label: "HSR Layout", value: "₹2.4L", deltaText: "-12.4%", deltaUp: false });
    const { spec } = await adaptForWhatsApp(draft, []);
    expect(spec.hero).toEqual({ label: "HSR Layout", value: "₹2.4L", deltaText: "-12.4%", deltaUp: false });
  });
});
