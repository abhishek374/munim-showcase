/**
 * The drawer's regex route (routes/pulse-agent.ts), after the agent
 * write-tools P3: it emits the ONE ReportDraft shape (name, not title — the
 * same one draft_pulse emits and POST /pulse-config accepts), and its preview
 * is real: one executor call over the draft's metrics, never random.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MetricCall } from "../ask/metric-tool.js";
import { draftForPrompt } from "./routes/pulse-agent.js";
import { validateNewTile } from "./report-draft.js";

const execute = (value: number) =>
  vi.fn(async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "ok" as const, value, label: `${c.metric} (latest)` })));

describe("draftForPrompt", () => {
  it("emits a ReportDraft — name, not title — that the drawer's Accept gate takes", async () => {
    const r = await draftForPrompt("Morning brief for the owner", execute(100));
    expect(r.confidence).toBe("high");
    expect(r.spec.name).toBe("Custom Morning Brief");
    expect(r.spec).not.toHaveProperty("title");
    expect(validateNewTile(r.spec).valid).toBe(true);
  });

  it("previews with the executor's numbers — the same prompt twice gives the same preview", async () => {
    const a = await draftForPrompt("Morning brief for the owner", execute(9112194));
    const b = await draftForPrompt("Morning brief for the owner", execute(9112194));
    expect(a.spec.previewData).toEqual(b.spec.previewData);
    expect(a.spec.previewData).not.toBeNull();
  });

  it("a preview the data service does not back is null, never invented", async () => {
    const failing = vi.fn(async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "error" as const, label: "x", reason: "no such metric" })));
    const r = await draftForPrompt("hourly pacing vs the curve", failing);
    expect(r.spec.previewData).toBeNull();
  });

  it("no random number generator is left in the route", () => {
    const src = readFileSync(resolve(__dirname, "./routes/pulse-agent.ts"), "utf8");
    expect(src).not.toMatch(/Math\.random/);
  });
});
