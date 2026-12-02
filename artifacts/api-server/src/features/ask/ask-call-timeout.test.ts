/**
 * The per-call ceiling on a Gemini generateContent (lib policy.ts
 * withCallTimeout; config.ts ASK_LLM_CALL_TIMEOUT_MS), and the in-flight
 * registry's own rules (ask-inflight.ts). Prod, 18-Nov-2026: one agent call
 * hung ~4 minutes, after the request's idleness budget was gone. No network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallTimeoutError, setCallTimeoutResolver, withCallTimeout, type PolicyParams } from "@workspace/integrations-gemini-ai/policy";
import { parseCallTimeout } from "./config.js";
import { isTransient } from "./transient.js";
import { cancelInflight, clearInflightForTest, inflightOf, INFLIGHT_TTL_MS, settleInflight, startInflight, wasCancelled } from "./ask-inflight.js";

type Req = PolicyParams & { config?: Record<string, unknown> };

/** A send that never answers until its abortSignal fires (as the SDK does). */
function hangingSend() {
  return vi.fn(
    (p: Req) =>
      new Promise((_resolve, reject) => {
        const s = p.config?.abortSignal as AbortSignal | undefined;
        s?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
      }),
  );
}

afterEach(() => setCallTimeoutResolver(undefined));

describe("withCallTimeout — a hung call is cut and retried as transient", () => {
  it("cuts a call with no response past the ceiling, as a CallTimeoutError the Ask retry treats as transient", async () => {
    setCallTimeoutResolver(() => 30);
    const send = hangingSend();
    const err = await withCallTimeout(send)({ model: "gemini-3.6-flash" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CallTimeoutError);
    expect(isTransient(err)).toBe(true);
    expect((send.mock.calls[0]![0] as Req).config?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("a call that answers in time is returned as is", async () => {
    setCallTimeoutResolver(() => 1_000);
    const send = vi.fn(async () => ({ text: "ok" }));
    expect(await withCallTimeout(send)({ model: "m" })).toEqual({ text: "ok" });
  });

  it("never touches Flex, a caller's own abortSignal, or a request outside an Ask scope", async () => {
    const send = vi.fn(async (p: Req) => p);
    setCallTimeoutResolver(() => 30);
    const flex = (await withCallTimeout(send)({ model: "m", config: { serviceTier: "flex" } })) as Req;
    expect(flex.config?.abortSignal).toBeUndefined();
    const own = new AbortController().signal;
    const mine = (await withCallTimeout(send)({ model: "m", config: { abortSignal: own } } as Req)) as Req;
    expect(mine.config?.abortSignal).toBe(own);
    setCallTimeoutResolver(() => undefined);
    const bg = (await withCallTimeout(send)({ model: "m" })) as Req;
    expect(bg.config?.abortSignal).toBeUndefined();
  });

  it("a failure that is not the ceiling passes through unchanged", async () => {
    setCallTimeoutResolver(() => 1_000);
    const boom = new Error("got status: 400");
    await expect(withCallTimeout(vi.fn(async () => Promise.reject(boom)))({ model: "m" })).rejects.toBe(boom);
  });

  it("ASK_LLM_CALL_TIMEOUT_MS: unset or junk → 90 s, 0 → off, a number → that", () => {
    expect(parseCallTimeout(undefined)).toBe(90_000);
    expect(parseCallTimeout("")).toBe(90_000);
    expect(parseCallTimeout("soon")).toBe(90_000);
    expect(parseCallTimeout("0")).toBe(0);
    expect(parseCallTimeout("45000")).toBe(45_000);
  });
});

describe("ask-inflight — the registry a dropped client reads", () => {
  afterEach(() => clearInflightForTest());
  const T = "t1";

  it("running → answered, for the asking user and question only", () => {
    startInflight(T, "u1", "q");
    expect(inflightOf(T, "u1", "q")).toEqual({ state: "running" });
    expect(inflightOf(T, "u2", "q")).toEqual({ state: "none" });
    expect(inflightOf(T, "u1", "other")).toEqual({ state: "none" });
    settleInflight(T, "q", { state: "answered" });
    expect(inflightOf(T, "u1", "q")).toEqual({ state: "answered" });
  });

  it("a newer question replaces the older one and aborts it; the older one's late settle is ignored", () => {
    const first = startInflight(T, "u1", "q1");
    startInflight(T, "u1", "q2");
    expect(first.aborted).toBe(true);
    settleInflight(T, "q1", { state: "answered" });
    expect(inflightOf(T, "u1", "q2")).toEqual({ state: "running" });
  });

  it("cancel: only the owner's running ask; a cancelled ask stays cancelled", () => {
    const signal = startInflight(T, "u1", "q");
    expect(cancelInflight(T, "u2")).toBe(false);
    expect(cancelInflight(T, "u1")).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(wasCancelled(T, "q")).toBe(true);
    settleInflight(T, "q", { state: "answered" });
    expect(inflightOf(T, "u1", "q")).toEqual({ state: "cancelled" });
    expect(cancelInflight(T, "u1")).toBe(false);
  });

  it("forgets an ask after the TTL", () => {
    startInflight(T, "u1", "q", 0);
    expect(inflightOf(T, "u1", "q", INFLIGHT_TTL_MS + 1)).toEqual({ state: "none" });
  });
});
