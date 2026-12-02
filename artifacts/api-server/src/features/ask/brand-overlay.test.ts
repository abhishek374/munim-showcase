/**
 * Brand folder (MUNIM_BRAND_DIR) on the Ask prompts — munim-brand-contract.md §1-§2.
 *
 * Legacy mode (no env) keeps the PilotStore POS overlay: its gotchas, sample
 * questions and business context, exactly as before. With the fixture
 * Shopify brand (one `web` store, a small overlay, a business_context.md) the
 * planner prompt carries the brand's context and gotchas and none of the
 * PilotStore-POS gotchas.
 *
 * The brand is read once at import (P1), so each mode re-imports the modules.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// lib/db refuses to import without a URL; nothing here queries it. A closed
// local port, never the shared database.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");

/** Text that is only true of the PilotStore POS universe — must not reach another brand. */
const PILOTSTORE_POS_GOTCHAS = [
  "2026-08-08 in the synthetic universe",
  "₹3.19Cr of ₹23.7Cr",
  "75 rows, one snapshot",
  "What share of Koramangala's stock value is perishable?",
  "Which SKUs at Yelahanka have not moved in 60 days?",
  "Which hour does Jayanagar bill the most on Saturdays?",
  "no first-ever (fresh) customer arrives after Nov-2025",
  "identified (loyalty) customers only; anonymous bills",
  "Pixel went live ~120 days before the data end",
  "~98% of its orders check out through GoKwik",
  "PilotStore's catalogue",
  "~340 rows against ~40",
  "8 current rows share a name",
  "11-store",
  "Bangalore",
];

/**
 * PilotStore worked examples inside the planner / answer / standing-context
 * prompts (store names, the synthetic data edge, PilotStore products). Legacy
 * keeps them verbatim; a brand gets a neutral example instead.
 */
const PILOTSTORE_WORKED_EXAMPLES = [
  "Koramangala",
  "Yelahanka",
  "Whitefield",
  "all 11 stores",
  "(11 stores)",
  "eleven stores",
  "2026-08-08",
  "8 Aug 2026",
  "up to 8 August",
  "Disney",
  "North zone",
  "a candle and a greeting card",
];

/** Metrics the Shopify bank's refusal questions lean on (eval/ask-munim/questions/shopify-brand-40.jsonl). */
const REFUSAL_METRICS = [
  "v4_inventory_snapshot.days_of_cover",
  "v4_inventory_snapshot.dead_stock_value",
  "v4_input_metrics.footfall",
  "v4_input_metrics.conversion_rate",
  "campaigns.incremental_revenue",
  "fact_web_event.view_to_cart_rate",
  "drop_sellthrough.sell_through_by_drop",
  "v4_trading_day.mtd_pace",
  "meta_ads.meta_spend",
];

async function loadAsk(brandDir: string | null) {
  vi.resetModules();
  if (brandDir) process.env["MUNIM_BRAND_DIR"] = brandDir;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  const planner = await import("./planner.js");
  const schema = await import("./semantic-layer/schema.js");
  const context = await import("./business-context.js");
  const agent = await import("./agent-engine.js");
  const router = await import("./router-prompt.js");
  const cv = await import("./semantic-layer/column-values-source.js");
  const targets = await import("./semantic-layer/business-targets.js");
  const generated = await import("./semantic-layer/business-targets.generated.js");
  return { planner, schema, context, agent, router, cv, targets, generated };
}

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
});

describe("legacy mode (MUNIM_BRAND_DIR unset)", () => {
  it("keeps the PilotStore POS gotchas, samples and business context", async () => {
    const { planner, context, schema, cv } = await loadAsk(null);
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Jayanagar (s1)");
    expect(prompt).toContain("2026-08-08 in the synthetic universe");
    expect(prompt).toContain("What share of Koramangala's stock value is perishable?");
    expect(prompt).toContain('"Malleshwaram", still filters on its store_id, e.g. "s6"');
    expect(prompt).not.toContain("BUSINESS CONTEXT");
    expect(context.businessContextBlock()).toContain("an 11-store gifting retail chain across Bangalore");
    expect(schema.SEMANTIC_LAYER.tables["v4_trading_day"]!.sampleQuestions).toHaveLength(3);
    const { COLUMN_VALUES } = await import("./semantic-layer/column-values.generated.js");
    expect(cv.COLUMN_VALUES).toEqual(COLUMN_VALUES);
  });

  it("keeps the PilotStore worked examples in the planner, answer and standing-context prompts", async () => {
    const { planner } = await loadAsk(null);
    const steps = await import("./pipeline-steps.js");
    const standing = await import("./standing-context.js");
    const plan = planner.buildPlannerPrompt("chat" as never, "  Jayanagar (s1)");
    expect(plan).toContain('"net sales, Koramangala, last 7 days"');
    expect(plan).toContain('if the latest day on record were 2026-08-08, "last month" would be JULY');
    expect(plan).toContain('"all 11 stores", "each store"');
    expect(plan).toContain("Disney-licensed SKUs in North zone stores");
    const answer = steps.buildSystemPrompt("  Jayanagar (s1)", "SNAP");
    expect(answer).toContain("Koramangala\n    led at ₹16.0L, Yelahanka trailed at ₹4.2L");
    expect(answer).toContain('"Why is Whitefield 9.7% below baseline?"');
    expect(answer).toContain("eleven stores against\n   their baselines");
    expect(standing.STANDING_SNAPSHOT_HEADER()).toContain("Koramangala led the network");
  });
});

describe("a Shopify brand folder: worked examples", () => {
  it("no PilotStore store, date or product example reaches the planner, answer, standing, router or agent prompt", async () => {
    const { planner, agent, router } = await loadAsk(FIXTURE);
    const steps = await import("./pipeline-steps.js");
    const standing = await import("./standing-context.js");
    const prompts = {
      planner: planner.buildPlannerPrompt("chat" as never, "  Online store (web)"),
      answer: steps.buildSystemPrompt("  Online store (web)", "SNAP"),
      standing: standing.STANDING_SNAPSHOT_HEADER(),
      router: router.routerSystemPrompt(),
      agent: agent.agentSystemPrompt({ storeList: "  Online store (web)" }),
    };
    for (const [name, text] of Object.entries(prompts)) {
      for (const g of PILOTSTORE_WORKED_EXAMPLES) expect(text, `${name}: ${g}`).not.toContain(g);
    }
    // The neutral examples stand in their place.
    expect(prompts.planner).toContain('"net sales, one category, last 7 days"');
    expect(prompts.answer).toContain("the top category\n    led at ₹16.0L");
    expect(prompts.standing).toContain("The top category led sales");
  });
});

describe("a Shopify brand folder with capabilities.json", () => {
  it("the bank's refusal metrics reach the planner as NOT COMPUTABLE and the executor returns the unblocker", async () => {
    const { mkdtempSync, copyFileSync } = await import("node:fs");
    const os = await import("node:os");
    const dir = mkdtempSync(path.join(os.tmpdir(), "brand-caps-"));
    for (const f of ["brand.json", "business_context.md", "semantic_overlay.json"]) copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
    copyFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), path.join(dir, "capabilities.json"));
    const { planner, schema } = await loadAsk(dir);
    const { resolveSpec } = await import("./metric-tool.js");
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    for (const ref of REFUSAL_METRICS) {
      const [table, name] = ref.split(".") as [string, string];
      const m = schema.SEMANTIC_LAYER.tables[table]!.metrics.find((x) => x.name === name)!;
      // Brand mode tags it with the unblocker too ("[NOT COMPUTABLE — needs: …]").
      expect(prompt, ref).toMatch(new RegExp(`${ref.replace(".", "\\.")} — [^\\n]*\\[NOT COMPUTABLE — needs: `));
      const spec = resolveSpec({ table, metric: name } as never);
      expect("kind" in spec && spec.kind, ref).toBe("not_computable");
      expect("kind" in spec && spec.kind === "not_computable" && spec.unblockedBy, ref).toBeTruthy();
      expect(m.spec.kind, ref).toBe("not_computable");
    }
    // An answerable metric stays an offer.
    expect(prompt).not.toMatch(/v4_trading_day\.net_sales — [^\n]*\[NOT COMPUTABLE/);
  });
});

describe("store list with no physical stores", () => {
  it("a brand falls back to brand.json's stores; legacy still refuses an empty list", async () => {
    const empty = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("[]", { status: 200 }));
    try {
      await loadAsk(FIXTURE);
      const brandStores = await import("./stores.js");
      const list = await brandStores.getStoreListContext();
      expect(list).toContain("Online store (store_id: web; online)");
      expect(brandStores.storeNameById.get("web")).toBe("Online store");
      await loadAsk(null);
      const legacy = await import("./stores.js");
      await expect(legacy.getStoreListContext()).rejects.toThrow(/returned no stores/);
    } finally {
      empty.mockRestore();
    }
  });
});

describe("a Shopify brand folder", () => {
  it("the planner prompt carries the brand context and overlay gotchas, no PilotStore-POS gotchas", async () => {
    const { planner } = await loadAsk(FIXTURE);
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    expect(prompt).toContain("ACME-CONTEXT: Acme Gifts is a Shopify-only gifting brand");
    expect(prompt).toContain("ACME-GOTCHA: about 90% of Acme's orders check out through GoKwik");
    expect(prompt).toContain('"How did the online store do yesterday?"');
    expect(prompt).toContain('"Online store", still filters on its store_id, e.g. "web"');
    for (const g of PILOTSTORE_POS_GOTCHAS) expect(prompt, g).not.toContain(g);
    // The brand-neutral half of a split gotcha survives.
    expect(prompt).toContain("\"yesterday\" is the table's latest date, never the wall clock");
  });

  it("the agent and router prompts name the brand, not the Bangalore chain", async () => {
    const { agent, router } = await loadAsk(FIXTURE);
    const sys = agent.agentSystemPrompt({ storeList: "  Online store (web)" });
    expect(sys).toContain("Acme Gifts (an online gifting brand selling through Shopify)");
    expect(sys).toContain("ACME-CONTEXT");
    expect(sys).toContain("ACME-GOTCHA");
    const route = router.routerSystemPrompt();
    expect(route).toContain("assistant for Acme Gifts");
    for (const g of PILOTSTORE_POS_GOTCHAS) {
      expect(sys, g).not.toContain(g);
      expect(route, g).not.toContain(g);
    }
  });

  it("business context comes from business_context.md, keeping Munim's voice", async () => {
    const { context } = await loadAsk(FIXTURE);
    const block = context.businessContextBlock();
    expect(block).toMatch(/^BUSINESS CONTEXT \(who this company is/);
    expect(block).toContain("ACME-CONTEXT");
    expect(block).toContain("Voice: Talk like a sharp, trusted munim");
    expect(block).not.toContain("11-store");
  });

  it("merges metric_overrides, never adds a metric, and swaps in the overlay's column values", async () => {
    const { schema, cv, targets, generated } = await loadAsk(FIXTURE);
    const t = schema.SEMANTIC_LAYER.tables["v4_trading_day"]!;
    expect(t.metrics.find((m) => m.name === "net_sales")!.formulaDescription).toContain("ACME-OVERRIDE");
    expect(t.metrics.some((m) => m.name === "not_a_metric")).toBe(false);
    expect(cv.COLUMN_VALUES).toEqual({ "dim_sku.category": ["Mugs", "Notebooks"] });
    expect(cv.columnValuesAsOf()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // No business_targets.json in the fixture: the base defaults stand.
    expect(targets.BUSINESS_TARGETS).toEqual(generated.BUSINESS_TARGETS);
  });
});
