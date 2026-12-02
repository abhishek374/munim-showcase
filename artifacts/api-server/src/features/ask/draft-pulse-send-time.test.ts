/**
 * The send time an ask names travels with the draft (live test 15-Sep:
 * "every morning at 9" became send_time 07:30 — the draft kept the time only
 * as schedule prose, and accepting it sent none). draftPulse puts a parsed
 * HH:MM on the ReportDraft; accepting it creates the pulse with it.
 */
import { describe, it, expect, vi } from "vitest";
import { draftPulse, sendTimeOf } from "./draft-pulse.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";

const netSales = { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" };
const execute = vi.fn(async (calls: MetricCall[]): Promise<MetricResult[]> => calls.map((call) => ({ call, status: "ok", label: "Net Sales (₹)", value: 9110000 })));

describe("sendTimeOf", () => {
  it("reads the time an ask names", () => {
    expect(sendTimeOf("Send me net sales every morning at 9")).toBe("09:00");
    expect(sendTimeOf("every day at 7:30 pm")).toBe("19:30");
    expect(sendTimeOf("a 6pm summary")).toBe("18:00");
    expect(sendTimeOf("at 8 in the evening")).toBe("20:00");
    expect(sendTimeOf("at 12 am")).toBe("00:00");
    expect(sendTimeOf("Daily at 7:30 am")).toBe("07:30");
  });

  it("names none when the ask does not (or when it is not a time)", () => {
    expect(sendTimeOf("Send me this every morning")).toBeUndefined();
    expect(sendTimeOf("stores at 95% of target")).toBeUndefined();
    expect(sendTimeOf("at 27")).toBeUndefined();
    expect(sendTimeOf(undefined)).toBeUndefined();
  });
});

describe("draftPulse carries the send time", () => {
  it("from the ask on a draft; the tool's own HH:MM wins; none named → none on the spec", async () => {
    const fromAsk = await draftPulse({ name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "Send me net sales every morning at 9", ledger: [], execute });
    expect(fromAsk.draft?.spec.sendTime).toBe("09:00");
    const fromTool = await draftPulse({ name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales], sendTime: "08:15" }, { question: "Send me net sales every morning at 9", ledger: [], execute });
    expect(fromTool.draft?.spec.sendTime).toBe("08:15");
    const none = await draftPulse({ name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "Send me net sales every morning", ledger: [], execute });
    expect(none.draft?.spec).not.toHaveProperty("sendTime");
  });

  it("on a registered report the ask's time beats the report's own schedule line", async () => {
    const p = await draftPulse({ registryId: "R1" }, { question: "Send me the morning brief at 9", ledger: [], execute });
    expect(p.draft?.spec.sendTime).toBe("09:00");
  });
});
