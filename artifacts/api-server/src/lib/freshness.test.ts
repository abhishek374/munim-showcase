import { afterEach, describe, expect, it } from "vitest";
import {
  currentFreshness,
  dataAsOfLabel,
  dataAsOfShort,
  dataAsOfStamp,
  freshnessFrom,
  setFreshness,
  windowTouchesUnsynced,
  type Freshness,
} from "./freshness.js";
import { applyDataAsOf, windowEnd } from "../features/ask/data-as-of.js";
import type { AskResult } from "../features/ask/ask-service.js";

const F: Freshness = {
  dataThrough: "2026-10-02T00:00:00+05:30",
  lastDay: "2026-10-01",
  lastSyncAt: "2026-10-02T03:23:09Z",
  timezone: "Asia/Kolkata",
  notSyncedFrom: "2026-10-02T00:00:00+05:30",
};
const LATER = new Date("2026-10-02T09:30:00Z"); // 15:00 IST on 2 Oct: the clock is past the data
const EARLIER = new Date("2026-10-01T12:00:00Z"); // 17:30 IST on 1 Oct: the data is current

afterEach(() => setFreshness(null));

describe("freshness (d2c contract §1)", () => {
  it("parses the /data/version block and refuses anything else", () => {
    expect(freshnessFrom(F)).toEqual(F);
    expect(freshnessFrom(null)).toBeNull();
    expect(freshnessFrom({ dataThrough: "not a date" })).toBeNull();
    expect(freshnessFrom({ dataThrough: "2026-10-02T00:00:00Z" })?.timezone).toBe("Asia/Kolkata");
  });

  it("is null until the data service reports one (legacy)", () => {
    expect(currentFreshness()).toBeNull();
    setFreshness(F);
    expect(currentFreshness()).toEqual(F);
  });

  it("names the last complete day, or the instant for a part day, in the brand's timezone", () => {
    expect(dataAsOfShort(F)).toBe("1 Oct");
    expect(dataAsOfShort({ ...F, dataThrough: "2026-10-02T14:00:00+05:30" })).toBe("2 Oct 14:00");
    expect(dataAsOfLabel(F)).toBe("Data as of 1 Oct (synced 2 Oct 08:53)");
  });

  it("a live slice (d2c munim-export.md 'Live') adds 'live to' and nothing else moves", () => {
    const live = freshnessFrom({ ...F, liveThrough: "2026-10-02T14:00:00+05:30", notSyncedFrom: "2026-10-02T14:00:00+05:30" })!;
    expect(live.liveThrough).toBe("2026-10-02T14:00:00+05:30");
    expect(dataAsOfShort(live)).toBe("1 Oct"); // the settled edge
    expect(dataAsOfStamp(live)).toBe("1 Oct, live to 2 Oct 14:00");
    expect(dataAsOfStamp(F)).toBe("1 Oct");
    expect(dataAsOfLabel(live)).toBe("Data as of 1 Oct, today live to 2 Oct 14:00 (synced 2 Oct 08:53)");
    expect(freshnessFrom({ ...F, liveThrough: "nonsense" })).toEqual(F);
    // Ask windows still end at the settled data
    expect(windowTouchesUnsynced(live, "2026-10-01", LATER)).toBe(true);
  });

  it("a window touches unsynced time when it reaches the last synced day and the clock is past the data", () => {
    expect(windowTouchesUnsynced(F, "2026-10-01", LATER)).toBe(true);
    expect(windowTouchesUnsynced(F, "2026-10-02", LATER)).toBe(true);
    expect(windowTouchesUnsynced(F, null, LATER)).toBe(true);
    expect(windowTouchesUnsynced(F, "2026-09-30", LATER)).toBe(false); // settled past
    expect(windowTouchesUnsynced(F, "2026-10-01", EARLIER)).toBe(false); // the data is current
  });
});

function answer(windows: string[], over: Partial<AskResult> = {}): AskResult {
  return {
    answer: "Net sales were ₹1,20,000.",
    workingDetail: windows.map((w) => ({ metric: "Net sales", definition: "", table: "t", conditions: "", window: w, result: "" })),
    ...over,
  } as AskResult;
}

describe("Ask: data as of", () => {
  it("states the as-of time when the window reaches the last synced day", () => {
    const r = applyDataAsOf(answer(["2026-09-25 → 2026-10-01"]), F, LATER);
    expect(r.answer).toContain("Data as of 1 Oct (synced 2 Oct 08:53)");
    expect(r.answer).toContain("not synced yet");
    expect(r.dataAsOf?.lastDay).toBe("2026-10-01");
  });

  it("leaves a settled window, legacy, a failure and a no-data answer unchanged", () => {
    const text = "Net sales were ₹1,20,000.";
    expect(applyDataAsOf(answer(["2026-09-01 → 2026-09-07"]), F, LATER).answer).toBe(text);
    expect(applyDataAsOf(answer(["2026-09-25 → 2026-10-01"]), null, LATER).answer).toBe(text);
    expect(applyDataAsOf(answer(["2026-09-25 → 2026-10-01"], { failed: true }), F, LATER).answer).toBe(text);
    expect(applyDataAsOf(answer([]), F, LATER).answer).toBe(text);
  });

  it("reads the window end from every executed metric", () => {
    expect(windowEnd(answer(["2026-09-01 → 2026-09-07", "2026-09-24 → 2026-09-30 (data only to 2026-09-30)"]))).toBe("2026-09-30");
    expect(windowEnd(answer(["last 7 days"]))).toBeNull();
  });
});
