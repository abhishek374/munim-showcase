/**
 * presetQuestions(surface) — every preset a brand is offered maps to a
 * computable metric and names nothing the brand does not have (founder,
 * 5-Oct-2026: PilotStore, online-only with no reliable stock and no costs, was
 * offered "Which stores have the most cash frozen in ageing stock…").
 *
 * The brand is read at import (P1 single-brand), so each case re-imports with
 * MUNIM_BRAND_DIR pointing at a temp copy of the fixture brand carrying the
 * PilotStore rel5 capabilities (`capabilities.pilotstore-rel5.fixture.json`).
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn(), embedContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// lib/db refuses to import without a URL; nothing here queries it. A closed
// local port, never the shared database.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");
const PILOTSTORE_CAPS = path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-rel5.fixture.json");

/** PilotStore's own overlay sample questions (its 5-Oct export), as d2c's builder wrote them. */
const PILOTSTORE_SAMPLES = [
  "How many DIY block sets did we sell this week compared to last week?",
  "What is the average order value for orders placed on the web channel?",
  "Which of our top products drove the most net sales in September?",
  "What is the repeat customer share for the last 30 days?",
  "How are our newly launched glass tumblers performing in terms of units sold?",
  "What percentage of our orders used the DIY100 discount code this month?",
  "Can you show me the daily net sales trend during our peak week in August?",
  "Which payment gateway processes the highest volume of our sales?",
  "How many items do customers typically buy per order?",
];

/** What prod offered PilotStore on 5-Oct — each must be dropped for it. */
const RETAIL_CHAIN = [
  "How did the network trade on the latest day?",
  "Which stores have the most cash frozen in ageing stock, and where should I rebalance first?",
  "Which stores turn floor space into sales most efficiently — and where is the biggest gap?",
  "Why is Koramangala's margin lower than other stores?",
  "How much stock hasn't sold in 90 days or more?",
  "What did our campaigns actually earn — incremental revenue and ROI?",
];

/** Words an online-only brand with no stock and no costs must never be offered. */
const FORBIDDEN_FOR_PILOTSTORE = /\b(?:stores?|stock|margins?|network)\b/i;

/** A reviewed list in d2c's shape (presets.reviewed.json → brand.json reviewed_questions). */
const REVIEWED = [
  { question: "Which of our top products drove the most net sales last month?", surfaces: ["landing", "board", "whatsapp"],
    eval: { run: "2026-10-05-batch4", id: "s3", verdict: "exact-as-original; rewording pending re-test" } },
  { question: "Break down net sales by category for the last 30 days.", surfaces: ["landing", "board", "tour", "whatsapp"],
    eval: { run: "2026-10-05-batch2", id: "a08", verdict: "exact" } },
  { question: "How many orders did we get in the last 7 days?", surfaces: ["landing", "whatsapp"],
    eval: { run: "2026-10-05-batch3", id: "a03", verdict: "exact" } },
  // Judged PARTIAL: never shown, whatever the list says.
  { question: "What is the average order value for orders placed on the web channel?", surfaces: ["landing"],
    eval: { run: "2026-10-05-batch4", id: "s2", verdict: "partial" } },
];

function brandDir(opts: { samples?: string[]; physicalStores?: boolean; reviewed?: unknown[]; overlayReviewed?: unknown[] } = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "preset-questions-"));
  copyFileSync(path.join(FIXTURE, "business_context.md"), path.join(dir, "business_context.md"));
  const brand = JSON.parse(readFileSync(path.join(FIXTURE, "brand.json"), "utf8"));
  if (opts.reviewed) brand.reviewed_questions = opts.reviewed;
  writeFileSync(path.join(dir, "brand.json"), JSON.stringify(brand));
  const overlay = JSON.parse(readFileSync(path.join(FIXTURE, "semantic_overlay.json"), "utf8"));
  overlay.sample_questions = opts.samples ?? [...PILOTSTORE_SAMPLES, ...RETAIL_CHAIN];
  if (opts.overlayReviewed) overlay.reviewed_questions = opts.overlayReviewed;
  writeFileSync(path.join(dir, "semantic_overlay.json"), JSON.stringify(overlay));
  const caps = JSON.parse(readFileSync(PILOTSTORE_CAPS, "utf8"));
  if (opts.physicalStores) caps.flags.has_physical_stores = true;
  writeFileSync(path.join(dir, "capabilities.json"), JSON.stringify(caps));
  return dir;
}

async function load(dir: string | null) {
  vi.resetModules();
  if (dir) process.env["MUNIM_BRAND_DIR"] = dir;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  return import("./preset-questions.js");
}

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
});

describe("presetQuestions — legacy", () => {
  it("is null for every surface without a brand folder (callers keep their own lists)", async () => {
    const m = await load(null);
    expect(m.allPresetQuestions()).toBeNull();
    for (const s of m.PRESET_SURFACES) expect(m.presetQuestions(s)).toBeNull();
    expect(m.presetWordingProblem("Which stores are behind?", null)).toBeNull();
  });
});

describe("presetQuestions — PilotStore (online-only, no stock, no costs)", () => {
  it("every kept preset on every surface maps to a computable metric and names nothing PilotStore lacks", async () => {
    const m = await load(brandDir());
    const caps = JSON.parse(readFileSync(PILOTSTORE_CAPS, "utf8"));
    for (const surface of m.PRESET_SURFACES) {
      const verdicts = m.presetVerdicts(surface)!;
      const kept = m.presetQuestions(surface)!;
      for (const q of kept) {
        expect(q, `${surface}: "${q}" names stores / stock / margin / network`).not.toMatch(FORBIDDEN_FOR_PILOTSTORE);
        expect(m.presetWordingProblem(q, caps), `${surface}: "${q}"`).toBeNull();
        const v = verdicts.find((x) => x.q === q)!;
        expect(v.kept, `${surface}: "${q}" — ${v.reason}`).toBe(true);
      }
    }
  });

  it("every built-in data preset that is kept is found by retrieval, and its metric is computable", async () => {
    const m = await load(brandDir({ samples: [] }));
    for (const surface of m.PRESET_SURFACES) {
      for (const v of m.presetVerdicts(surface)!) {
        if (!v.kept) continue;
        // Re-run the metric check on its own: a kept data question has no problem.
        expect(v.reason, `${surface}: "${v.q}"`).toBeNull();
      }
    }
  });

  it("drops what prod offered on 5-Oct: network, stores, ageing stock, floor space, margin, campaigns", async () => {
    const m = await load(brandDir());
    const all = Object.values(m.allPresetQuestions()!).flat();
    for (const q of RETAIL_CHAIN) expect(all, q).not.toContain(q);
    const verdicts = m.presetVerdicts("landing")!;
    for (const q of RETAIL_CHAIN) expect(verdicts.find((v) => v.q === q)?.kept, q).toBe(false);
  });

  it("leads the landing with the brand's own sample questions, then the built-in set", async () => {
    const m = await load(brandDir());
    const landing = m.presetQuestions("landing")!;
    expect(landing.length).toBeGreaterThanOrEqual(4);
    expect(PILOTSTORE_SAMPLES).toContain(landing[0]);
    expect(m.presetQuestions("whatsapp")!.length).toBeGreaterThanOrEqual(3);
    expect(m.presetQuestions("tour")).toHaveLength(1);
    expect(m.presetQuestions("newBoard")!.length).toBeGreaterThanOrEqual(3);
    expect(m.presetQuestions("actions")).toEqual([
      "What should I do first today?",
      "Which of these are one problem?",
      "Which of these should I do first?",
    ]);
  });

  it("falls back to the built-in brand-safe set when the overlay has no sample questions", async () => {
    const m = await load(brandDir({ samples: [] }));
    const landing = m.presetQuestions("landing")!;
    expect(landing).toContain("Which categories led net sales over the last two weeks?");
    expect(landing).toContain("What were the top 10 products by net sales this month?");
    expect(landing.some((q) => /customer/i.test(q))).toBe(true);
    expect(landing.some((q) => /discount/i.test(q))).toBe(true);
    // The gated built-ins are not offered to a brand without the data.
    expect(landing).not.toContain("How much stock value has not sold in 90 days or more?");
    expect(landing).not.toContain("What was the gross margin last month?");
    expect(landing).not.toContain("What was the website conversion rate last week?");
    expect(landing).not.toContain("Which stores are below their baseline this week?");
    // A tile preset about stores is contextual but still worded for the brand.
    expect(m.presetQuestions("tile")).not.toContain("Which store looks worst on this measure?");
  });

  it("explains every drop", async () => {
    const m = await load(brandDir());
    const dropped = m.presetVerdicts("landing")!.filter((v) => !v.kept);
    expect(dropped.length).toBeGreaterThan(0);
    for (const v of dropped) expect(v.reason, v.q).toBeTruthy();
  });
});

describe("presetQuestions — a brand with a REVIEWED list (eval-judged EXACT only)", () => {
  it("shows only the reviewed EXACT questions on the data surfaces, per entry surface, in order", async () => {
    const m = await load(brandDir({ reviewed: REVIEWED }));
    expect(m.presetQuestions("landing")).toEqual([REVIEWED[0]!.question, REVIEWED[1]!.question, REVIEWED[2]!.question]);
    expect(m.presetQuestions("board")).toEqual([REVIEWED[0]!.question, REVIEWED[1]!.question]);
    expect(m.presetQuestions("tour")).toEqual([REVIEWED[1]!.question]);
    expect(m.presetQuestions("whatsapp")).toEqual([REVIEWED[0]!.question, REVIEWED[1]!.question, REVIEWED[2]!.question]);
    for (const s of m.REVIEWED_SURFACES) {
      for (const v of m.presetVerdicts(s)!) expect(v.source).toBe("reviewed");
    }
  });

  it("never shows the generated sample_questions or the built-in data set on those surfaces", async () => {
    const m = await load(brandDir({ reviewed: REVIEWED }));
    for (const s of m.REVIEWED_SURFACES) {
      const shown = m.presetQuestions(s)!;
      for (const q of PILOTSTORE_SAMPLES) expect(shown, `${s}: ${q}`).not.toContain(q);
      expect(shown).not.toContain("Which categories led net sales over the last two weeks?");
    }
  });

  it("drops an entry whose verdict is not EXACT, and says why", async () => {
    const m = await load(brandDir({ reviewed: REVIEWED }));
    const v = m.presetVerdicts("landing")!.find((x) => x.q === REVIEWED[3]!.question)!;
    expect(v).toMatchObject({ kept: false, source: "reviewed" });
    expect(v.reason).toMatch(/not EXACT/);
    expect(m.isExactVerdict("exact")).toBe(true);
    expect(m.isExactVerdict("EXACT-as-original; rewording pending re-test")).toBe(true);
    expect(m.isExactVerdict("partial")).toBe(false);
    expect(m.isExactVerdict("inexact")).toBe(false);
    expect(m.isExactVerdict(undefined)).toBe(false);
  });

  it("leaves the other surfaces as they were without a list", async () => {
    const withList = await load(brandDir({ reviewed: REVIEWED }));
    const a = withList.allPresetQuestions()!;
    const without = await load(brandDir());
    const b = without.allPresetQuestions()!;
    for (const s of without.PRESET_SURFACES) {
      if (!without.REVIEWED_SURFACES.has(s)) expect(a[s], s).toEqual(b[s]);
    }
  });

  it("reads the overlay's reviewed_questions when brand.json has none; brand.json wins when both do", async () => {
    const m = await load(brandDir({ overlayReviewed: [REVIEWED[2]] }));
    expect(m.presetQuestions("landing")).toEqual([REVIEWED[2]!.question]);
    const both = await load(brandDir({ reviewed: [REVIEWED[1]], overlayReviewed: [REVIEWED[2]] }));
    expect(both.presetQuestions("landing")).toEqual([REVIEWED[1]!.question]);
  });

  it("falls back to today's behaviour when the list is absent or empty", async () => {
    const m = await load(brandDir({ reviewed: [] }));
    expect(m.reviewedQuestions()).toBeNull();
    expect(PILOTSTORE_SAMPLES).toContain(m.presetQuestions("landing")![0]);
  });

  it("the demo (no brand folder) is unchanged: null everywhere", async () => {
    const m = await load(null);
    expect(m.reviewedQuestions()).toBeNull();
    expect(m.allPresetQuestions()).toBeNull();
  });
});

describe("presetQuestions — a brand WITH physical stores", () => {
  it("keeps the store questions the data can answer", async () => {
    const m = await load(brandDir({ samples: [], physicalStores: true }));
    expect(m.presetQuestions("tile")).toContain("Which store looks worst on this measure?");
    // Past the landing's limit of 7, so read its verdict: kept, not dropped.
    expect(m.presetVerdicts("landing")!.find((v) => v.q === "Which stores are below their baseline this week?")).toMatchObject({ kept: true });
    expect(m.presetQuestions("board")).toContain("Which stores are below their baseline this week?");
  });
});

describe("WhatsApp's greeting list reads the same helper", () => {
  it("defaultBrandIntro().suggestions are the brand's whatsapp presets", async () => {
    const m = await load(brandDir());
    const { defaultBrandIntro } = await import("../whatsapp-cloud/dm-handler.js");
    const intro = defaultBrandIntro()!;
    expect(intro.suggestions).toEqual(m.presetQuestions("whatsapp"));
    for (const q of intro.suggestions) expect(q).not.toMatch(FORBIDDEN_FOR_PILOTSTORE);
  });
});
