/**
 * draft_pulse in code (draft-pulse.ts): the registry path (a registered
 * report → a draft whose card is that report, or the Phase D placement with a
 * pulse in context), the draft path's gates (dictionary + computable metrics,
 * the shape standard, validateNewTile), and a REAL preview — from evidence
 * the loop gathered, or ONE executor call. The executor and the pulse store
 * are injected; nothing reaches the data service or a database.
 */
import { describe, expect, it, vi } from "vitest";
import type { CardProposalsDeps } from "./card-proposals.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";
import { draftPreviewData, draftPulse, draftReply, metricBackingError, vizTypeError } from "./draft-pulse.js";
import { SEMANTIC_LAYER, isComputable } from "./semantic-layer/schema.js";
import { validateNewTile } from "../pulse/report-draft.js";
import { answerCardBuildable } from "../pulse/answer-card.js";

const ok = (call: MetricCall, value: number, label: string): MetricResult => ({ call, status: "ok", value, label });

/** An executor that answers every call with a fixed figure — and records each batch. */
function fakeExecute(value = 9112194) {
  const batches: MetricCall[][] = [];
  const fn = vi.fn(async (calls: MetricCall[]) => {
    batches.push(calls);
    return calls.map((c) => ok(c, value, `${c.metric} (latest)`));
  });
  return { fn, batches };
}

const netSales = { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" };
const bills = { table: "v4_trading_day", metricName: "bills", displayLabel: "Bills" };

const notComputable = (() => {
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    const m = t.metrics.find((x) => !isComputable(x));
    if (m && !t.hidden) return { table: t.name, metricName: m.name };
  }
  return null;
})();

describe("the draft path", () => {
  it("a daily table card from dictionary metrics: ONE executor call for the latest day, a buildable answer card, and a spec the drawer's gate accepts", async () => {
    const ex = fakeExecute();
    const p = await draftPulse(
      { name: "Morning sales and bills", cadence: "daily", vizType: "table", metrics: [netSales, bills], reason: "the two numbers you check first" },
      { question: "Send me net sales and bills every morning", ledger: [], execute: ex.fn },
    );
    expect(p.errors).toEqual([]);
    expect(p).toMatchObject({ kind: "pulseDraft", tool: "draft_pulse", action: "create_draft", attachable: true, registryId: null });
    expect(ex.batches).toHaveLength(1);
    expect(ex.batches[0]).toEqual([
      { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } },
      { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 1 } },
    ]);
    const d = p.draft!;
    expect(d.card.kind).toBe("answer");
    expect(answerCardBuildable(d.card.cardSpec)).toBe(true);
    expect(validateNewTile(d.spec).valid).toBe(true);
    expect(d.spec).toMatchObject({ name: "Morning sales and bills", cadence: "daily", vizType: "table", triggerRule: "Always sends", fireCondition: "Always", agentReasoning: "the two numbers you check first" });
    expect(Array.isArray(d.spec.previewData)).toBe(true);
  });

  it("the same inputs give the same preview — never random", async () => {
    const args = { name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] };
    const a = await draftPulse(args, { question: "Send me net sales every morning", ledger: [], execute: fakeExecute().fn });
    const b = await draftPulse(args, { question: "Send me net sales every morning", ledger: [], execute: fakeExecute().fn });
    expect(a.draft!.spec.previewData).toEqual(b.draft!.spec.previewData);
  });

  it("previewEvidence the loop already gathered fills the card — no executor call", async () => {
    const ex = fakeExecute();
    const byStore: MetricResult = {
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
      status: "ok",
      label: "Net Sales (₹) by store_id (last 7d)",
      series: [
        { store_id: "s1", net_sales: 4412000 },
        { store_id: "s2", net_sales: 4390000 },
      ],
    };
    const p = await draftPulse(
      { name: "Weekly store sales", cadence: "weekly", vizType: "table", metrics: [netSales], previewEvidence: ["e0"] },
      { question: "A weekly pulse of net sales by store", ledger: [byStore], execute: ex.fn },
    );
    expect(p.attachable).toBe(true);
    expect(ex.fn).not.toHaveBeenCalled();
    expect(p.draft!.spec.metricCalls).toEqual([byStore.call]);
  });

  it("refuses a metric the dictionary does not have, and one the data service cannot compute", async () => {
    const unknown = await draftPulse({ name: "x", cadence: "daily", vizType: "table", metrics: [{ table: "v4_trading_day", metricName: "happiness" }] }, { question: "q", ledger: [], execute: fakeExecute().fn });
    expect(unknown.errors[0]).toMatch(/is not a dictionary metric/);
    if (notComputable) expect(metricBackingError(notComputable)).toMatch(/not computable on the data service/);
  });

  it("refuses a preview the data service did not back", async () => {
    const failing = vi.fn(async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "error" as const, label: "x", reason: "unknown column", errorKind: "plan" as const })));
    const p = await draftPulse({ name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "q", ledger: [], execute: failing });
    expect(p.attachable).toBe(false);
    expect(p.errors[0]).toMatch(/the data service did not back v4_trading_day\.net_sales: unknown column/);
  });

  it("the shape standard: a chart only when asked; stat_card is one number", async () => {
    expect(vizTypeError("bar", "Send me net sales every morning", 1, false)).toMatch(/did not ask for a chart/);
    expect(vizTypeError("line", "A daily trend of net sales", 1, false)).toBeNull();
    expect(vizTypeError("stat_card", "q", 2, false)).toMatch(/stat_card" is one number/);
    const p = await draftPulse({ name: "Sales chart", cadence: "daily", vizType: "bar", metrics: [netSales] }, { question: "Send me net sales every morning", ledger: [], execute: fakeExecute().fn });
    expect(p.errors[0]).toMatch(/did not ask for a chart/);
  });

  it("the name is a NAME (the 50-character cap); an exception pulse needs its trigger", async () => {
    const long = await draftPulse({ name: "A daily card showing how every single store sold yesterday morning", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "q", ledger: [], execute: fakeExecute().fn });
    expect(long.errors[0]).toMatch(/^name is \d+ characters, over the 50-character cap/);
    const exc = await draftPulse({ name: "Sales alert", cadence: "exception", vizType: "table", metrics: [netSales] }, { question: "q", ledger: [], execute: fakeExecute().fn });
    expect(exc.errors).toContain("an exception pulse needs a triggerRule — when it fires");
  });
});

describe("the registry path", () => {
  it("no pulse in context: a draft whose card IS the registered report", async () => {
    const p = await draftPulse({ registryId: "R1", name: "ignored", cadence: "daily", vizType: "table", metrics: [] }, { question: "Send me the morning brief", ledger: [], execute: fakeExecute().fn });
    expect(p).toMatchObject({ attachable: true, registryId: "R1", action: "create_draft" });
    expect(p.draft!.card).toMatchObject({ kind: "report", title: "Morning Brief" });
    expect(p.draft!.reportType).toBeTruthy();
    expect(p.draft!.spec).toMatchObject({ name: "Morning Brief", registryId: "R1" });
    expect(p.draft!.spec).not.toHaveProperty("id");
  });

  it("a pulse in context: the Phase D placement through computePulseProposal", async () => {
    const deps = {
      getBoardDetail: async () => null,
      getPulse: async () => ({ id: "p1", cards: [{ id: "k1", title: "Stock", kind: "report", reportType: "R5_STOCK" }] }),
    } as unknown as CardProposalsDeps;
    const p = await draftPulse({ registryId: "R1", name: "x", cadence: "daily", vizType: "table", metrics: [] }, { question: "Add the morning brief", ledger: [], editTarget: { kind: "pulse", ref: "p1" }, deps });
    expect(p.attachable).toBe(true);
    expect(p.pulseProposal).toMatchObject({ action: "add_card", pulseId: "p1", reportName: "Morning Brief" });
    expect(p.draft).toBeUndefined();
  });

  it("an unknown registry id is refused with the real ones", async () => {
    const p = await draftPulse({ registryId: "R42", name: "x", cadence: "daily", vizType: "table", metrics: [] }, { question: "q", ledger: [] });
    expect(p.errors[0]).toMatch(/"R42" is not a registered report — the registered ones are R1/);
  });
});

describe("draftPreviewData (the drawer's regex route uses it too)", () => {
  it("one call over the spec's metrics; null when nothing came back", async () => {
    const ex = fakeExecute(1234);
    const rows = await draftPreviewData({ metrics: [netSales, bills], cadence: "weekly", vizType: "table" }, ex.fn);
    expect(ex.batches[0]!.every((c) => (c.dateRange as { lastNDays: number }).lastNDays === 7)).toBe(true);
    expect(Array.isArray(rows)).toBe(true);
    const none = await draftPreviewData({ metrics: [netSales], cadence: "daily", vizType: "table" }, vi.fn(async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "error" as const, label: "x" }))));
    expect(none).toBeNull();
  });

  it("a stat card previews as a label → number map", async () => {
    const out = await draftPreviewData({ metrics: [netSales], cadence: "daily", vizType: "stat_card" }, fakeExecute(42).fn);
    expect(out).toEqual({ "net_sales (latest)": 42 });
  });
});

describe("draftReply", () => {
  it("says the user accepts it and nothing was created; a failure says whether a retry is left", async () => {
    const good = await draftPulse({ name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "q", ledger: [], execute: fakeExecute().fn });
    expect(draftReply(good, { final: false })).toMatchObject({ attachable: true, note: expect.stringContaining("never create or schedule") });
    const bad = await draftPulse({ name: "x", cadence: "hourly", vizType: "table", metrics: [netSales] }, { question: "q", ledger: [] });
    expect(draftReply(bad, { final: false })["hint"]).toMatch(/once more/);
    expect(draftReply(bad, { final: true })["hint"]).toMatch(/Do not call draft_pulse again/);
  });
});
