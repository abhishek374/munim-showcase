/**
 * Contract: an answer card resolves to fresh numbers when its saved metric
 * calls re-run, falls back to the display-formatted snapshot when they can't,
 * and is "buildable" exactly when one of those two paths can produce output.
 * Both delivery surfaces (WhatsApp render, digest draft) consume this
 * resolution, so the fallback order is pinned here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const executeMetricCalls = vi.fn();
const getAllStorePulsesData = vi.fn();

vi.mock("../ask/metric-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ask/metric-tool.js")>();
  return { ...actual, executeMetricCalls: (...a: unknown[]) => executeMetricCalls(...a) };
});
vi.mock("./report-builder.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./report-builder.js")>();
  return { ...actual, getAllStorePulsesData: (...a: unknown[]) => getAllStorePulsesData(...a) };
});

const { answerCardBuildable, resolveAnswerTable, buildAnswerCardDraft } = await import(
  "./answer-card.js"
);

const SNAPSHOT_SPEC = {
  kind: "answer",
  question: "Show me a table of sales by store for the last 7 days",
  answer: {
    answer: "Koramangala led store sales at ₹1.05Cr.",
    tableData: [
      { Store: "Koramangala", "Net Sales": "₹1.05Cr" },
      { Store: "Indiranagar", "Net Sales": "₹82.7L" },
    ],
    entityDimension: "store_id",
    spec: { name: "Store Sales 7D", shortDescription: "7-day net sales by store" },
  },
  entityRow: null,
};

const FRESH_SPEC = {
  ...SNAPSHOT_SPEC,
  answer: {
    ...SNAPSHOT_SPEC.answer,
    lastMetricCalls: [
      {
        table: "v4_trading_day",
        metric: "net_sales",
        dimension: ["store_id"],
        dateRange: { lastNDays: 7 },
      },
    ],
  },
};

beforeEach(() => {
  executeMetricCalls.mockReset();
  getAllStorePulsesData.mockReset();
  getAllStorePulsesData.mockResolvedValue([{ storeId: "s2", storeName: "Koramangala" }]);
});

describe("answerCardBuildable", () => {
  it("accepts a spec with saved metric calls or a snapshot table", () => {
    expect(answerCardBuildable(FRESH_SPEC)).toBe(true);
    expect(answerCardBuildable(SNAPSHOT_SPEC)).toBe(true);
  });

  it("rejects empty and malformed specs", () => {
    expect(answerCardBuildable(null)).toBe(false);
    expect(answerCardBuildable({})).toBe(false);
    expect(answerCardBuildable({ answer: { tableData: [] } })).toBe(false);
  });
});

describe("resolveAnswerTable", () => {
  it("re-runs the saved calls and maps store ids to names (fresh path)", async () => {
    executeMetricCalls.mockResolvedValue([
      {
        status: "ok",
        call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] },
        series: [
          { store_id: "s2", net_sales: 10_500_000 },
          { store_id: "s3", net_sales: 8_270_000 },
          { store_id: "s5", net_sales: 5_670_000 },
        ],
        label: "v4_trading_day.net_sales by store_id (last 7d)",
      },
    ]);

    const resolved = await resolveAnswerTable(FRESH_SPEC, "fallback title");
    expect(resolved).not.toBeNull();
    expect(resolved!.source).toBe("fresh");
    expect(resolved!.title).toBe("Store Sales 7D");
    // Rows ranked by value, currency-formatted via the joined table's house
    // ladder (inrCompact), id mapped through the store list.
    expect(resolved!.rows[0]).toEqual({ label: "Koramangala", value: "₹1.05Cr" });
    expect(resolved!.rows[1]!.label).toBe("s3"); // unknown id passes through
    expect(resolved!.totalValue).toBe("₹2.44Cr");
    expect(resolved!.note).toBe("7-day net sales by store");
  });

  it("falls back to the snapshot when the executor throws", async () => {
    executeMetricCalls.mockRejectedValue(new Error("data service down"));

    const saved = new Date("2026-08-24T00:00:00Z");
    const resolved = await resolveAnswerTable(FRESH_SPEC, "fallback title", saved);
    expect(resolved!.source).toBe("snapshot");
    expect(resolved!.rows).toEqual([
      { label: "Koramangala", value: "₹1.05Cr" },
      { label: "Indiranagar", value: "₹82.7L" },
    ]);
    expect(resolved!.note).toContain("2026-08-24");
    expect(resolved!.narrative).toContain("Koramangala led");
  });

  it("uses the snapshot when there are no saved calls, without touching the executor", async () => {
    const resolved = await resolveAnswerTable(SNAPSHOT_SPEC, "fallback title");
    expect(resolved!.source).toBe("snapshot");
    expect(executeMetricCalls).not.toHaveBeenCalled();
  });

  it("returns null when neither path has data", async () => {
    expect(await resolveAnswerTable({ answer: {} }, "t")).toBeNull();
    expect(await resolveAnswerTable(null, "t")).toBeNull();
  });

  it("formats a percent breakdown column via the metric's semantic-layer unit, not a raw ratio (2026-09-02: 'Vs target' shipped '37.045')", async () => {
    executeMetricCalls.mockResolvedValue([
      {
        status: "ok",
        call: { table: "targets", metric: "vs_target", dimension: ["store_id"] },
        series: [
          { store_id: "s2", vs_target: 37.045 },
          { store_id: "s3", vs_target: 36.7719 },
          { store_id: "s5", vs_target: 20.1 },
        ],
        label: "targets.vs_target by store_id",
      },
    ]);

    const spec = {
      ...SNAPSHOT_SPEC,
      answer: {
        ...SNAPSHOT_SPEC.answer,
        lastMetricCalls: [
          { table: "targets", metric: "vs_target", dimension: ["store_id"] },
        ],
      },
    };
    const resolved = await resolveAnswerTable(spec, "fallback title");
    expect(resolved!.source).toBe("fresh");
    expect(resolved!.rows[0]).toEqual({ label: "Koramangala", value: "37.0%" });
    expect(resolved!.table!.rows[0]![resolved!.table!.columns[1]!]).toBe("37.0%");
  });
});

describe("a percentage the data service returns as a fraction", () => {
  // gross_margin_pct is a ratio spec with no scale: the data service answers
  // 0.357 for 35.7%. vs_target above is a registry function and answers 37.045.
  const marginCall = { table: "v4_trading_day", metric: "gross_margin_pct", dateRange: { lastNDays: 7 } };
  const specWith = (calls: unknown[]) => ({ ...SNAPSHOT_SPEC, answer: { ...SNAPSHOT_SPEC.answer, lastMetricCalls: calls } });

  it("prints a by-store margin in percent, in the row, the table cell and the chart point", async () => {
    executeMetricCalls.mockResolvedValue([
      {
        status: "ok",
        call: { ...marginCall, dimension: ["store_id"] },
        series: [
          { store_id: "s2", gross_margin_pct: 0.357 },
          { store_id: "s3", gross_margin_pct: 0.3412 },
          { store_id: "s5", gross_margin_pct: 0.29 },
        ],
        label: "v4_trading_day.gross_margin_pct by store_id (last 7d)",
      },
    ]);
    const resolved = await resolveAnswerTable(specWith([{ ...marginCall, dimension: ["store_id"] }]), "fallback title");
    expect(resolved!.source).toBe("fresh");
    expect(resolved!.rows[0]).toEqual({ label: "Koramangala", value: "35.7%" });
    expect(resolved!.table!.rows.map((r) => r[resolved!.table!.columns[1]!])).toEqual(["35.7%", "34.1%", "29.0%"]);
    expect(resolved!.chartPoints![0]!.value).toBeCloseTo(35.7, 6);
  });

  it("prints a single margin in percent", async () => {
    executeMetricCalls.mockResolvedValue([{ status: "ok", call: marginCall, value: 0.357, label: "Gross Margin (%) (last 7d)" }]);
    const resolved = await resolveAnswerTable(specWith([marginCall]), "fallback title");
    expect(resolved!.rows).toEqual([{ label: "Gross Margin (%) (last 7d)", value: "35.7%" }]);
  });
});

describe("buildAnswerCardDraft", () => {
  it("projects the resolved table into a neutral digest draft", async () => {
    executeMetricCalls.mockResolvedValue([
      {
        status: "ok",
        call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] },
        series: [
          { store_id: "s2", net_sales: 10_500_000 },
          { store_id: "s3", net_sales: 8_270_000 },
          { store_id: "s5", net_sales: 5_670_000 },
        ],
        label: "net sales by store",
      },
    ]);

    const draft = await buildAnswerCardDraft(FRESH_SPEC, "fallback title");
    expect(draft).not.toBeNull();
    expect(draft!.severity).toBe("on_track");
    expect(draft!.value).toBe("₹2.44Cr");
    expect(draft!.drivers.length).toBe(3);
    expect(draft!.driverSummary).toBe("Koramangala leads at ₹1.05Cr");
    // Fresh numbers get fresh prose (regenerated from today's table), never
    // the stale creation-day narrative — tracker row 238.
    expect(draft!.why).toContain("Koramangala leads");
  });
});
