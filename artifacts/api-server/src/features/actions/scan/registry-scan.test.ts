/**
 * registryLookbackScan sends each policy's whole batch to the executor. Ask's
 * default cap is 8 calls; a look-back batch is 10 (this window and four prior,
 * observed and expected) or 11 (plus a share_of base), and the cap used to
 * drop the oldest history window and the share_of base without a word — a
 * share_of policy then had ₹0 at stake and could never flag.
 */
import { describe, expect, it, vi } from "vitest";

const seen: { calls: number; maxCalls: number | undefined }[] = [];
vi.mock("../../ask/metric-tool.js", () => ({
  executeMetricCalls: vi.fn(async (calls: unknown[], maxCalls?: number) => {
    seen.push({ calls: calls.length, maxCalls });
    return calls.map(() => ({ status: "ok", value: 100, series: [] }));
  }),
}));

describe("registryLookbackScan — the executor gets every call", () => {
  it("passes the batch's own length as the cap", async () => {
    const { registryLookbackScan } = await import("./registry.js");
    await registryLookbackScan();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((s) => s.calls > 8)).toBe(true);
    for (const s of seen) expect(s.maxCalls).toBe(s.calls);
  });
});
