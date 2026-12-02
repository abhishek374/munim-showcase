/**
 * The data note (data-incident-note.ts): figures from d2c's register, only for
 * an incident whose days overlap an executed window AND whose tables include
 * one the turn read; another brand's file is never read as this brand's.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  clearIncidentCache,
  dataIncidentNote,
  dataNoteText,
  incidentContextBlock,
  incidentSentence,
  overlappingIncidents,
  parseIncidents,
  tablesRead,
  type DataIncident,
} from "./data-incident-note.js";
import { runWithBrand } from "../../lib/brand-context.js";
import type { MetricResult } from "./metric-tool.js";
import { CODE_LINE_RE } from "./owner-text.js";
import { codeLinePrefix } from "./issue-check.js";

const PARTIAL: DataIncident = {
  id: "sessions_hourly:partial:sessions:2026-09-30",
  table: "sessions_hourly",
  metric: "sessions",
  kind: "partial",
  date_from: "2026-09-30",
  date_to: "2026-10-01",
  status: "suspected",
  cause: null,
  resolved_at: null,
  munim_tables: ["fact_web_event", "native_session_funnel_hourly"],
  magnitude: { observed: 6, expected: 24, pct: -75, missing_units: 18, unit: "hours", day: "2026-09-30" },
};
const SPIKE: DataIncident = {
  id: "sessions_daily:spike:sessions:2026-09-15",
  table: "sessions_daily",
  metric: "sessions",
  kind: "spike",
  date_from: "2026-09-15",
  date_to: "2026-09-16",
  status: "confirmed",
  cause: "bot traffic (Singapore scrapers labelled human)",
  resolved_at: null,
  munim_tables: ["fact_web_event", "native_session_funnel_daily"],
  magnitude: { observed: 17637, expected: 5414, pct: 225.8, missing_units: null, unit: "sessions", day: "2026-09-16" },
};

const ok = (table: string, start: string, end: string, extra: Partial<MetricResult> = {}): MetricResult =>
  ({ call: { table, metric: "sessions" }, status: "ok", value: 1, label: "x", window: { start, end }, ...extra }) as MetricResult;

beforeEach(() => clearIncidentCache());

describe("which incidents an answer gets", () => {
  it("needs a window that overlaps the incident's days", () => {
    expect(overlappingIncidents([PARTIAL, SPIKE], [ok("fact_web_event", "2026-09-24", "2026-09-30")])).toEqual([PARTIAL]);
    expect(overlappingIncidents([PARTIAL, SPIKE], [ok("fact_web_event", "2026-09-01", "2026-09-30")])).toEqual([SPIKE, PARTIAL]);
    expect(overlappingIncidents([PARTIAL, SPIKE], [ok("fact_web_event", "2026-09-17", "2026-09-29")])).toEqual([]);
  });

  it("needs a table the turn read; an orders answer over the same days gets no sessions note", () => {
    expect(overlappingIncidents([PARTIAL], [ok("fact_order_line", "2026-09-24", "2026-10-02")])).toEqual([]);
    expect(overlappingIncidents([PARTIAL], [ok("fact_order_line", "2026-09-24", "2026-10-02", { status: "error" })])).toEqual([]);
  });

  it("counts the comparison window and a derived query's tables", () => {
    const cmp = ok("fact_web_event", "2026-10-02", "2026-10-03", { compareWindow: { start: "2026-09-25", end: "2026-09-30" } });
    expect(overlappingIncidents([PARTIAL], [cmp])).toEqual([PARTIAL]);
    const derived = {
      call: { table: "x", derived: { name: "conv", query: { steps: [{ from: "fact_order", joins: [{ to: "native_session_funnel_hourly" }] }] } } },
      status: "ok",
    } as unknown as MetricResult;
    expect([...tablesRead([derived])]).toEqual(expect.arrayContaining(["fact_order", "native_session_funnel_hourly"]));
  });
});

describe("the line", () => {
  it("states the register's own figures, the cause and whether it is confirmed", () => {
    expect(incidentSentence(PARTIAL)).toBe("Sessions for 30 Sep–1 Oct are incomplete — 6 of 24 hours were read on 30 Sep (suspected, not yet confirmed).");
    expect(incidentSentence(SPIKE)).toBe(
      "Sessions on 15–16 Sep include a spike — 17,637 on 16 Sep against about 5,414 a day; cause: bot traffic (Singapore scrapers labelled human).",
    );
    const gap = { ...PARTIAL, kind: "gap" as const, table: "orders", metric: "orders", date_to: "2026-09-30", munim_tables: ["fact_order"], magnitude: { observed: 0, expected: 120, unit: "orders", day: "2026-09-30" } };
    expect(incidentSentence(gap)).toBe("Orders for 30 Sep are missing — 0 against about 120 a day (suspected, not yet confirmed).");
    const line = dataNoteText([SPIKE, PARTIAL])!;
    expect(line.startsWith("Data note: Sessions on 15–16 Sep")).toBe(true);
    expect(dataNoteText([])).toBeNull();
  });

  it("is a code-built line for the shipped-text checks", () => {
    const line = dataNoteText([PARTIAL])!;
    expect(CODE_LINE_RE.test(line)).toBe(true);
    expect(codeLinePrefix(line)).toBe("Data note:");
  });

  it("puts one line per open incident in the standing context", () => {
    const block = incidentContextBlock([PARTIAL, SPIKE]);
    expect(block.split("\n")).toHaveLength(3);
    expect(block).toContain("17,637");
    expect(incidentContextBlock([])).toBe("");
  });
});

describe("reading the register (per brand)", () => {
  const body = (brandId: string, incidents: unknown[]) => ({ brandId, incidents });

  it("keeps only this brand's open, well-formed incidents", () => {
    const resolved = { ...PARTIAL, id: "r", resolved_at: "2026-10-04T00:00:00Z" };
    const dismissed = { ...SPIKE, id: "d", status: "dismissed" };
    expect(parseIncidents(body("t_a", [PARTIAL, resolved, dismissed, { kind: "x" }]), "t_a")).toEqual([PARTIAL]);
    expect(parseIncidents(body("t_b", [PARTIAL]), "t_a")).toEqual([]);
    expect(parseIncidents(null, "t_a")).toEqual([]);
  });

  it("fetches per brand and caches per brand; never throws", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(body("demo", [PARTIAL])), { status: 200 }));
    const gathered = [ok("fact_web_event", "2026-09-24", "2026-09-30")];
    const note = await dataIncidentNote("Sessions were 40,000.", gathered, fetcher as unknown as typeof fetch);
    expect(note).toBe(`Data note: ${incidentSentence(PARTIAL)}`);
    await dataIncidentNote("again", gathered, fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // another brand: its own fetch, and the demo's reply (brandId "demo") is refused for it
    const other = await runWithBrand("t_other", () => dataIncidentNote("x", gathered, fetcher as unknown as typeof fetch));
    expect(other).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    clearIncidentCache();
    const broken = vi.fn(async () => {
      throw new Error("down");
    });
    expect(await dataIncidentNote("x", gathered, broken as unknown as typeof fetch)).toBeNull();
    // an answer that already has the line gets no second one
    expect(await dataIncidentNote(`a\n\n${note}`, gathered, fetcher as unknown as typeof fetch)).toBeNull();
  });
});
