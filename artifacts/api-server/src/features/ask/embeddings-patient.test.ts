import { afterEach, describe, expect, it, vi } from "vitest";
import { embedTexts, patientDelayMs } from "./embeddings.js";

const QUOTA_429 = JSON.stringify({
  error: { code: 429, message: "You exceeded your current quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "23s" }] },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("patient embedding (graph.db bulk build)", () => {
  it("waits Gemini's retryDelay, else doubles from 5 s, capped at 65 s", () => {
    expect(patientDelayMs(QUOTA_429, 0)).toBe(24_000);
    expect(patientDelayMs("{}", 0)).toBe(5_000);
    expect(patientDelayMs("{}", 2)).toBe(20_000);
    expect(patientDelayMs("{}", 6)).toBe(65_000);
  });

  it("a patient build rides out a per-minute 429 and returns the vectors", async () => {
    vi.useFakeTimers();
    process.env["GEMINI_API_KEY"] = process.env["GEMINI_API_KEY"] || "test-key";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(QUOTA_429, { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ embeddings: [{ values: [3, 4] }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const p = embedTexts(["repeat rate"], "RETRIEVAL_DOCUMENT", { dims: 2, patient: true });
    await vi.advanceTimersByTimeAsync(24_000);
    const [v] = await p;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(Array.from(v!)).toEqual([0.6, 0.8].map((x) => Math.fround(x)));
  });
});
