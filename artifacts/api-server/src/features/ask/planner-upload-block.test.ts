/**
 * The planner × session upload tables (T11 v1): with an upload block the
 * prompt carries ATTACHED TABLES right after STORES and its rule; without one
 * the prompt is byte-identical to the block-less call — the plan cache keys
 * on that static prompt, and a turn WITH uploads must never be served from
 * (or write to) the cache. The cache TTL is set BEFORE the import because
 * plan-cache.ts reads it once at module load.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.ASK_PLAN_CACHE_TTL_MIN = "60";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ai } = await import("@workspace/integrations-gemini-ai");
const { buildPlannerPrompt, planQuestion } = await import("./planner.js");
const { uploadTablesBlock, UPLOAD_TABLES_HEADER } = await import("./upload-tables.js");
type UploadTable = import("./upload-tables.js").UploadTable;

const generate = ai.models.generateContent as unknown as ReturnType<typeof vi.fn>;

const promo: UploadTable = {
  table: "upload_0123456789ab",
  name: "promo-list.xlsx",
  hash: "h",
  rowCount: 312,
  columns: [
    { name: "SKU", type: "VARCHAR" },
    { name: "Target", type: "DOUBLE" },
  ],
  expiresAt: "2099-01-01T00:00:00Z",
  objectPath: "/bucket/private/ask-attachments/u1/a",
};
const block = uploadTablesBlock([promo]);

const planResponse = () => ({
  text: JSON.stringify({
    intent: "question",
    tables: ["sales_sku_day"],
    metrics: [{ table: "sales_sku_day", metricName: "sku_net_sales" }],
    metricCalls: [{ table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom: { upload: promo.table, column: "SKU" } }], dateRange: { lastNDays: 7 } }],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: "",
  }),
  candidates: [{ finishReason: "STOP" }],
});

describe("buildPlannerPrompt × ATTACHED TABLES", () => {
  it("without a block the prompt is byte-identical to the two-argument call, and carries no ATTACHED TABLES block", () => {
    const plain = buildPlannerPrompt("none", "Koramangala = s2");
    expect(buildPlannerPrompt("none", "Koramangala = s2", undefined, undefined, undefined)).toBe(plain);
    expect(buildPlannerPrompt("none", "Koramangala = s2", undefined, undefined, "")).toBe(plain);
    expect(plain).not.toContain(UPLOAD_TABLES_HEADER);
    // The static rule is always there (it says when it applies), so the
    // planner is told what valueFrom is only in the context of the block.
    expect(plain).toContain("ATTACHED TABLES (only when that block appears above");
    // The join rule (spec step 3, T11 follow-up) is static too and sits right
    // after it: a join to the file is not available, the two-call shape is.
    const attachedAt = plain.indexOf("- ATTACHED TABLES (only when that block appears above");
    const joinAt = plain.indexOf("- JOIN TO AN ATTACHED TABLE");
    expect(joinAt).toBeGreaterThan(attachedAt);
    expect(plain.slice(attachedAt + 2, joinAt)).not.toContain("\n- "); // adjacent rules, nothing between
    expect(plain).toContain('never emit one, and never put a file column in "dimension" or "filters" of a metric call');
    expect(plain).toContain('{"table": "upload_x", "rawSpec": {"table": "upload_x", "aggregation": "MAX", "column": "Region"}, "dimension": ["SKU"]}');
  });

  it("with a block, the block sits right after STORES and before the SEMANTIC LAYER, and the rest is unchanged", () => {
    const plain = buildPlannerPrompt("none", "Koramangala = s2");
    const withBlock = buildPlannerPrompt("none", "Koramangala = s2", undefined, undefined, block);
    const at = withBlock.indexOf(UPLOAD_TABLES_HEADER);
    expect(at).toBeGreaterThan(withBlock.indexOf("STORES (the ONLY valid store_id values"));
    expect(at).toBeLessThan(withBlock.indexOf("SEMANTIC LAYER (the only tables/metrics that exist)"));
    expect(withBlock).toContain('{"column":"sku_id","op":"in","valueFrom":{"upload":"upload_0123456789ab","column":"SKU"}}');
    expect(withBlock).toContain("FILTER SOURCE, never something to transcribe");
    // Removing the inserted block gives back exactly the plain prompt.
    expect(withBlock.replace(`\n${block}\n`, "")).toBe(plain);
  });
});

describe("planQuestion × the plan cache", () => {
  beforeEach(() => {
    generate.mockReset();
    generate.mockResolvedValue(planResponse());
  });

  it("a turn with an upload block is never served from the cache, and never seeds it", async () => {
    const q = "net sales of the SKUs in my promo list, last 7 days";
    const a = await planQuestion(q, [], "none", "Koramangala = s2", undefined, undefined, undefined, block);
    expect(a.metricCalls[0]!.filters![0]!.valueFrom).toEqual({ upload: promo.table, column: "SKU" });
    await planQuestion(q, [], "none", "Koramangala = s2", undefined, undefined, undefined, block);
    expect(generate).toHaveBeenCalledTimes(2);
    // The system prompt of the upload turn carried the block…
    const sys = String((generate.mock.calls[0]![0] as { config: { systemInstruction: string } }).config.systemInstruction);
    expect(sys).toContain(UPLOAD_TABLES_HEADER);
    // …and the same question WITHOUT uploads is planned afresh (not served the upload turn's plan), then cached.
    await planQuestion(q, [], "none", "Koramangala = s2");
    expect(generate).toHaveBeenCalledTimes(3);
    await planQuestion(q, [], "none", "Koramangala = s2");
    expect(generate).toHaveBeenCalledTimes(3);
  });
});
