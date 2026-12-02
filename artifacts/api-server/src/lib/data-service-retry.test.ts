/**
 * Contract: a data-service call is retried ONLY while the service is waking
 * (502/503/504 or no connection), never on success, a 4xx or its own 500,
 * never with a streamed body, and never after the caller aborts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWakingDataService, setDataServiceRetryDelays } from "./brand-context.js";

const URL_ = "http://data.internal/data/metric";
const ok = () => new Response("{}", { status: 200 });
const status = (s: number) => new Response("x", { status: s });

beforeEach(() => setDataServiceRetryDelays([1, 1, 1, 1]));
afterEach(() => setDataServiceRetryDelays([1000, 2000, 4000, 8000]));

describe("fetchWakingDataService", () => {
  it("does not retry a success", async () => {
    const f = vi.fn().mockResolvedValue(ok());
    expect((await fetchWakingDataService(f, URL_, {})).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it.each([400, 404, 422, 500])("does not retry a %i", async (s) => {
    const f = vi.fn().mockResolvedValue(status(s));
    expect((await fetchWakingDataService(f, URL_, {})).status).toBe(s);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("waits out a waking service: 502, 503, refused, then 200", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(status(502))
      .mockResolvedValueOnce(status(503))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(ok());
    expect((await fetchWakingDataService(f, URL_, { method: "POST", body: "{}" })).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(4);
  });

  it("gives up after the last wait and returns the last answer", async () => {
    const f = vi.fn().mockImplementation(async () => status(502));
    expect((await fetchWakingDataService(f, URL_, {})).status).toBe(502);
    expect(f).toHaveBeenCalledTimes(5);
  });

  it("gives up after the last wait and throws the last error", async () => {
    const f = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(fetchWakingDataService(f, URL_, {})).rejects.toThrow("fetch failed");
    expect(f).toHaveBeenCalledTimes(5);
  });

  it("never retries a streamed body", async () => {
    const f = vi.fn().mockResolvedValue(status(502));
    const body = new ReadableStream();
    expect((await fetchWakingDataService(f, URL_, { method: "POST", body })).status).toBe(502);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("never retries after the caller aborts", async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const f = vi.fn().mockRejectedValue(abort);
    await expect(fetchWakingDataService(f, URL_, { signal: new AbortController().signal })).rejects.toBe(abort);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
