/**
 * The shared Gemini client's request policy (lib/integrations-gemini-ai
 * src/policy.ts + src/errors.ts): GEMINI_SERVICE_TIER injection and the
 * GEMINI_MODEL_FALLBACKS chain, with the SDK call replaced by a mock — no
 * network, no Gemini. Plus the ledger half: usageFromResponse names the model
 * that served a fallen-over call.
 */
import http from "node:http";
import { describe, it, expect, vi } from "vitest";
import {
  installGeminiPolicy,
  raiseFetchTimeouts,
  readGeminiPolicy,
  sendWithPolicy,
  withServiceTier,
  type GeminiPolicy,
  type PolicyParams,
} from "@workspace/integrations-gemini-ai/policy";
import { isBillingStop, isCapacityError, isModelUnavailable, modelsTriedBy } from "@workspace/integrations-gemini-ai/errors";
import { summarizeUsage, usageFromResponse } from "../features/ask/llm-usage.js";

type Req = PolicyParams & { contents?: unknown; config?: Record<string, unknown> };

/** An SDK ApiError look-alike: `status` plus the JSON body in the message. */
function apiError(status: number, message: string, apiStatus: string): Error {
  return Object.assign(
    new Error(`got status: ${status}. ${JSON.stringify({ error: { code: status, message, status: apiStatus } })}`),
    { status },
  );
}
const highDemand = () => apiError(503, "This model is currently experiencing high demand. Please try again later.", "UNAVAILABLE");
const spendCap = () => apiError(429, "Your project has exceeded its monthly spending cap. Raise it in AI Studio.", "RESOURCE_EXHAUSTED");

const CHAIN = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"];
const chainPolicy: GeminiPolicy = { chain: CHAIN };

function ok(model: string) {
  return { text: `{"from":"${model}"}`, modelVersion: model, usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 } };
}

/** A mocked SDK method: each model either answers or throws what `plan` says. */
function sdk(plan: Record<string, () => Error>) {
  return vi.fn(async (req: Req) => {
    const fail = plan[req.model];
    if (fail) throw fail();
    return ok(req.model);
  });
}

const silent = () => {};

describe("readGeminiPolicy", () => {
  it("defaults to standard (no tier sent) and the 3.x flash chain; flex only when asked; none turns the chain off", () => {
    expect(readGeminiPolicy({ GEMINI_MODEL: "gemini-3.6-flash" })).toEqual({ chain: ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"] });
    expect(readGeminiPolicy({ GEMINI_MODEL: "gemini-3.6-flash", GEMINI_SERVICE_TIER: "flex" }).tier).toBe("flex");
    expect(readGeminiPolicy({ GEMINI_MODEL: "gemini-3.8-flash" }).chain).toEqual(["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]);
    expect(readGeminiPolicy({ GEMINI_SERVICE_TIER: "off", GEMINI_MODEL_FALLBACKS: "none" })).toEqual({ chain: [] });
    // Unset GEMINI_MODEL: a live model heads the chain, never the retired gemini-2.5-flash.
    expect(readGeminiPolicy({}).chain).toEqual(["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]);
    expect(readGeminiPolicy({ GEMINI_SERVICE_TIER: "standard", GEMINI_MODEL_FALLBACKS: "none" }).tier).toBe("standard");
  });

  it("parses the tier, any case, and refuses anything else", () => {
    expect(readGeminiPolicy({ GEMINI_SERVICE_TIER: "FLEX" }).tier).toBe("flex");
    expect(readGeminiPolicy({ GEMINI_SERVICE_TIER: "priority" }).tier).toBe("priority");
    expect(() => readGeminiPolicy({ GEMINI_SERVICE_TIER: "flexi" })).toThrow(/flex, standard or priority/);
  });

  it("builds [GEMINI_MODEL, ...fallbacks], de-duplicated", () => {
    const p = readGeminiPolicy({ GEMINI_MODEL: "gemini-3.8-flash", GEMINI_MODEL_FALLBACKS: " gemini-3.7-flash, gemini-3.8-flash ,gemini-3.6-flash," });
    expect(p.chain).toEqual(CHAIN);
    // A "chain" of one model is no chain.
    expect(readGeminiPolicy({ GEMINI_MODEL: "gemini-3.6-flash", GEMINI_MODEL_FALLBACKS: "gemini-3.6-flash" }).chain).toEqual([]);
  });
});

describe("service tier", () => {
  it("injects config.serviceTier when the env sets a tier, keeping the caller's config", async () => {
    const send = sdk({});
    const params: Req = { model: "gemini-3.8-flash", contents: [], config: { responseMimeType: "application/json" } };
    await sendWithPolicy(send, params, { tier: "flex" as never, chain: [] }, silent);
    expect(send.mock.calls[0]![0].config).toEqual({ responseMimeType: "application/json", serviceTier: "flex" });
    // The caller's object is not mutated.
    expect(params.config).toEqual({ responseMimeType: "application/json" });
  });

  it("adds a config when the request had none", () => {
    expect(withServiceTier({ model: "m" }, "flex" as never)).toEqual({ model: "m", config: { serviceTier: "flex" } });
  });

  it("respects a tier the caller set itself", async () => {
    const send = sdk({});
    await sendWithPolicy(send, { model: "gemini-3.8-flash", config: { serviceTier: "standard" } }, { tier: "flex" as never, chain: [] }, silent);
    expect(send.mock.calls[0]![0].config!.serviceTier).toBe("standard");
  });

  it("unset: nothing is installed — the SDK method is the very same function", () => {
    const original = vi.fn();
    const originalStream = vi.fn();
    const models = { generateContent: original, generateContentStream: originalStream };
    expect(installGeminiPolicy(models, readGeminiPolicy({ GEMINI_SERVICE_TIER: "off", GEMINI_MODEL_FALLBACKS: "none" }), silent)).toBe(false);
    expect(models.generateContent).toBe(original);
    expect(models.generateContentStream).toBe(originalStream);
  });

  it("chain only (no tier): the request object is passed through untouched", async () => {
    const send = sdk({});
    const params: Req = { model: "gemini-3.8-flash", contents: [{ role: "user" }], config: { temperature: 0 } };
    await sendWithPolicy(send, params, chainPolicy, silent);
    expect(send.mock.calls[0]![0]).toBe(params);
  });
});

describe("model fallback chain", () => {
  it("503 on the primary → served by fallback 1, and the served model is reported", async () => {
    const send = sdk({ "gemini-3.8-flash": highDemand });
    const log = vi.fn();
    const res = (await sendWithPolicy(send, { model: "gemini-3.8-flash", config: { temperature: 0 } }, chainPolicy, log)) as ReturnType<typeof ok> & { servedModel?: string; requestedModel?: string };
    expect(send.mock.calls.map((c) => c[0].model)).toEqual(["gemini-3.8-flash", "gemini-3.7-flash"]);
    // The same request, only the model changed.
    expect(send.mock.calls[1]![0].config).toEqual({ temperature: 0 });
    expect(res.text).toBe('{"from":"gemini-3.7-flash"}');
    expect(res.servedModel).toBe("gemini-3.7-flash");
    expect(res.requestedModel).toBe("gemini-3.8-flash");
    // Non-enumerable: never leaks into a JSON dump of the response.
    expect(Object.keys(res)).not.toContain("servedModel");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/falling over/), { from: "gemini-3.8-flash", to: "gemini-3.7-flash", code: "503" });
  });

  it("503 on the primary and fallback 1 → fallback 2", async () => {
    const send = sdk({ "gemini-3.8-flash": highDemand, "gemini-3.7-flash": () => apiError(500, "Internal error encountered.", "INTERNAL") });
    const log = vi.fn();
    const res = (await sendWithPolicy(send, { model: "gemini-3.8-flash" }, chainPolicy, log)) as { servedModel?: string };
    expect(send.mock.calls.map((c) => c[0].model)).toEqual(CHAIN);
    expect(res.servedModel).toBe("gemini-3.6-flash");
    expect(log.mock.calls.map((c) => c[1])).toEqual([
      { from: "gemini-3.8-flash", to: "gemini-3.7-flash", code: "503" },
      { from: "gemini-3.7-flash", to: "gemini-3.6-flash", code: "500" },
    ]);
  });

  it("all fail → the ORIGINAL error is rethrown, tagged with the models tried", async () => {
    const first = highDemand();
    const send = vi.fn(async (req: Req) => {
      throw req.model === "gemini-3.8-flash" ? first : apiError(429, "Resource has been exhausted (e.g. check quota).", "RESOURCE_EXHAUSTED");
    });
    const err = await sendWithPolicy(send, { model: "gemini-3.8-flash" }, chainPolicy, silent).catch((e: unknown) => e);
    expect(err).toBe(first);
    expect(send).toHaveBeenCalledTimes(3);
    expect(modelsTriedBy(err)).toEqual(CHAIN);
  });

  it("a spend-cap 429 → no fallover", async () => {
    const send = sdk({ "gemini-3.8-flash": spendCap });
    await expect(sendWithPolicy(send, { model: "gemini-3.8-flash" }, chainPolicy, silent)).rejects.toThrow(/spending cap/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a billing stop on a fallback stops the walk; the original error surfaces", async () => {
    const first = highDemand();
    const send = vi.fn(async (req: Req) => {
      if (req.model === "gemini-3.8-flash") throw first;
      throw apiError(429, "Your prepayment credits are depleted.", "RESOURCE_EXHAUSTED");
    });
    await expect(sendWithPolicy(send, { model: "gemini-3.8-flash" }, chainPolicy, silent)).rejects.toBe(first);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a model not in the chain → no fallover (the router's flash-lite)", async () => {
    const send = sdk({ "gemini-3.5-flash-lite": highDemand });
    await expect(sendWithPolicy(send, { model: "gemini-3.5-flash-lite" }, chainPolicy, silent)).rejects.toThrow(/high demand/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a request for a later link only falls further down the chain", async () => {
    const send = sdk({ "gemini-3.7-flash": highDemand });
    const res = (await sendWithPolicy(send, { model: "gemini-3.7-flash" }, chainPolicy, silent)) as { servedModel?: string };
    expect(send.mock.calls.map((c) => c[0].model)).toEqual(["gemini-3.7-flash", "gemini-3.6-flash"]);
    expect(res.servedModel).toBe("gemini-3.6-flash");
    // The last link has nowhere to go.
    const last = sdk({ "gemini-3.6-flash": highDemand });
    await expect(sendWithPolicy(last, { model: "gemini-3.6-flash" }, chainPolicy, silent)).rejects.toThrow();
    expect(last).toHaveBeenCalledTimes(1);
  });

  it("a request bound to an explicit context cache never falls over (the cache belongs to one model)", async () => {
    const send = sdk({ "gemini-3.8-flash": highDemand });
    await expect(sendWithPolicy(send, { model: "gemini-3.8-flash", config: { cachedContent: "cachedContents/abc" } }, chainPolicy, silent)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a model retired for this key (404 'no longer available') falls over like a capacity failure", async () => {
    const retired = () => apiError(404, "This model models/gemini-3.8-flash is no longer available to new users. Please update your code.", "NOT_FOUND");
    const send = sdk({ "gemini-3.8-flash": retired });
    const log = vi.fn();
    const res = (await sendWithPolicy(send, { model: "gemini-3.8-flash" }, chainPolicy, log)) as ReturnType<typeof ok> & { servedModel?: string };
    expect(res.servedModel).toBe("gemini-3.7-flash");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/falling over/), { from: "gemini-3.8-flash", to: "gemini-3.7-flash", code: "404" });
  });

  it("a non-capacity failure (400, a timeout) → no fallover", async () => {
    const bad = sdk({ "gemini-3.8-flash": () => apiError(400, "Invalid JSON payload", "INVALID_ARGUMENT") });
    await expect(sendWithPolicy(bad, { model: "gemini-3.8-flash" }, chainPolicy, silent)).rejects.toThrow();
    expect(bad).toHaveBeenCalledTimes(1);
    const slow = sdk({ "gemini-3.8-flash": () => new Error("fetch failed") });
    await expect(sendWithPolicy(slow, { model: "gemini-3.8-flash" }, chainPolicy, silent)).rejects.toThrow();
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("tier and chain together: every link carries the tier", async () => {
    const send = sdk({ "gemini-3.8-flash": highDemand });
    await sendWithPolicy(send, { model: "gemini-3.8-flash" }, { tier: "flex" as never, chain: CHAIN }, silent);
    expect(send.mock.calls.map((c) => c[0].config?.serviceTier)).toEqual(["flex", "flex"]);
  });

  it("installGeminiPolicy covers generateContent and generateContentStream on the models object", async () => {
    const gen = sdk({ "gemini-3.8-flash": highDemand });
    const stream = sdk({ "gemini-3.8-flash": highDemand });
    const models = { generateContent: gen, generateContentStream: stream };
    expect(installGeminiPolicy(models, { tier: "flex" as never, chain: CHAIN }, silent)).toBe(true);
    await models.generateContent({ model: "gemini-3.8-flash" } as never);
    await models.generateContentStream({ model: "gemini-3.8-flash" } as never);
    expect(gen.mock.calls.map((c) => c[0].model)).toEqual(["gemini-3.8-flash", "gemini-3.7-flash"]);
    expect(stream.mock.calls.map((c) => c[0].model)).toEqual(["gemini-3.8-flash", "gemini-3.7-flash"]);
    expect(gen.mock.calls[0]![0].config?.serviceTier).toBe("flex");
  });
});

describe("classification", () => {
  it("capacity = 503 / 500 / 429 rate limit, by status or by message", () => {
    expect(isCapacityError(highDemand())).toBe(true);
    expect(isCapacityError(apiError(429, "Resource exhausted", "RESOURCE_EXHAUSTED"))).toBe(true);
    expect(isCapacityError(new Error("503 UNAVAILABLE: The model is overloaded"))).toBe(true);
    expect(isCapacityError(apiError(400, "max 500 tokens", "INVALID_ARGUMENT"))).toBe(false);
    expect(isCapacityError(apiError(404, "no longer available to new users", "NOT_FOUND"))).toBe(false);
  });

  it("a retired model is a 404 naming a model; a 404 about a cache or a file is not", () => {
    expect(isModelUnavailable(apiError(404, "This model models/gemini-2.5-flash is no longer available to new users.", "NOT_FOUND"))).toBe(true);
    expect(isModelUnavailable(apiError(404, "models/gemini-9-flash is not found for API version v1beta", "NOT_FOUND"))).toBe(true);
    expect(isModelUnavailable(apiError(404, "cachedContents/abc not found", "NOT_FOUND"))).toBe(false);
    expect(isModelUnavailable(apiError(400, "model not supported", "INVALID_ARGUMENT"))).toBe(false);
    expect(isCapacityError(apiError(404, "This model models/gemini-2.5-flash is no longer available to new users.", "NOT_FOUND"))).toBe(false);
  });

  it("billing stops are never capacity", () => {
    for (const msg of ["exceeded your spending cap", "prepayment credits depleted", "check your billing details", "no credits left"]) {
      const e = apiError(429, msg, "RESOURCE_EXHAUSTED");
      expect(isBillingStop(e)).toBe(true);
      expect(isCapacityError(e)).toBe(false);
    }
    // A 503 that mentions billing is still capacity: only a 429 is an account stop.
    expect(isBillingStop(apiError(503, "billing backend busy", "UNAVAILABLE"))).toBe(false);
  });
});

describe("the ledger prices the model that served the call", () => {
  it("a fallen-over response reports the served model, and keeps the requested one beside it", () => {
    const res = Object.defineProperty({ ...ok("gemini-3.1-pro-preview") }, "servedModel", { value: "gemini-pro-latest", enumerable: false });
    const usage = usageFromResponse("answer", "gemini-3.8-flash", res)!;
    expect(usage.model).toBe("gemini-pro-latest (gemini-3.1-pro-preview)");
    expect(usage.requestedModel).toBe("gemini-3.8-flash");
    // Priced at pro, not at the flash the caller asked for: 1000·$1.25/M + 100·$10/M = $0.00225.
    expect(summarizeUsage([usage]).estimatedCostCents).toBeCloseTo(0.225, 3);
  });

  it("an ordinary response is unchanged: requested name, resolved name in parentheses", () => {
    const usage = usageFromResponse("answer", "gemini-flash-latest", ok("gemini-3.8-flash"))!;
    expect(usage.model).toBe("gemini-flash-latest (gemini-3.8-flash)");
    expect(usage).not.toHaveProperty("requestedModel");
  });
});

describe("the ledger prices by tier (fix/ledger-tier-pricing)", () => {
  // gemini-3.8-flash's list rate: $0.75/M in, $3.75/M out (PRICE_TABLE in
  // llm-usage.ts). ok() sends 1000 prompt + 100 output tokens, no cache/thought.
  const STANDARD_CENTS = ((1000 * 0.75 + 100 * 3.75) / 1e6) * 100; // 0.1125
  const FLEX_CENTS = STANDARD_CENTS / 2; // FLEX_PRICE_MULTIPLIER default 0.5 — 0.05625

  it("a flex call prices at the discount", async () => {
    const send = sdk({});
    const response = await sendWithPolicy(send, { model: "gemini-3.8-flash" }, { tier: "flex" as never, chain: [] }, silent);
    const usage = usageFromResponse("answer", "gemini-3.8-flash", response as never)!;
    expect(usage.tier).toBe("flex");
    expect(summarizeUsage([usage]).estimatedCostCents).toBeCloseTo(FLEX_CENTS, 2);
  });

  it("a standard/unset call is unchanged (no tier sent, today's live-traffic default)", async () => {
    const send = sdk({});
    const response = await sendWithPolicy(send, { model: "gemini-3.8-flash" }, { chain: [] }, silent);
    const usage = usageFromResponse("answer", "gemini-3.8-flash", response as never)!;
    // Nothing was sent (DEFAULT_SERVICE_TIER="off") — no tier is stamped, and
    // pre-v34 rows carry the same undefined shape, so both price identically.
    expect(usage.tier).toBeUndefined();
    expect(summarizeUsage([usage]).estimatedCostCents).toBeCloseTo(STANDARD_CENTS, 2);
  });

  it("a caller-pinned standard under a flex env prices as standard, not flex", async () => {
    // Exactly NODE_GEN_CONFIG.router's shape (config.ts): the router pins its
    // own serviceTier even when GEMINI_SERVICE_TIER=flex, because its 8s
    // timeout can't tolerate Flex's minutes of latency.
    const send = sdk({});
    const response = await sendWithPolicy(
      send,
      { model: "gemini-3.8-flash", config: { serviceTier: "standard" } },
      { tier: "flex" as never, chain: [] },
      silent,
    );
    expect(send.mock.calls[0]![0].config!.serviceTier).toBe("standard");
    const usage = usageFromResponse("answer", "gemini-3.8-flash", response as never)!;
    expect(usage.tier).toBe("standard");
    expect(summarizeUsage([usage]).estimatedCostCents).toBeCloseTo(STANDARD_CENTS, 2);
  });

  it("a fallback-served call still prices by what served it, with the tier that was actually sent", async () => {
    const send = sdk({ "gemini-3.8-flash": highDemand });
    const response = (await sendWithPolicy(
      send,
      { model: "gemini-3.8-flash" },
      { tier: "flex" as never, chain: CHAIN },
      silent,
    )) as { servedModel?: string };
    expect(response.servedModel).toBe("gemini-3.7-flash");
    const usage = usageFromResponse("answer", "gemini-3.8-flash", response as never)!;
    expect(usage.model).toBe("gemini-3.7-flash");
    expect(usage.requestedModel).toBe("gemini-3.8-flash");
    expect(usage.tier).toBe("flex");
    // gemini-3.7-flash matches the same "3.7-flash" price row as 3.8-flash's
    // "3.8-flash" row (both $0.75/$3.75), so the discounted total is the same.
    expect(summarizeUsage([usage]).estimatedCostCents).toBeCloseTo(FLEX_CENTS, 2);
  });
});

describe("raiseFetchTimeouts (Flex)", () => {
  it("replaces Node fetch's dispatcher with one that honours the given header timeout", async () => {
    const key = Symbol.for("undici.globalDispatcher.1");
    const g = globalThis as unknown as Record<symbol, unknown>;
    void globalThis.fetch;
    const before = g[key];
    const srv = http.createServer((_req, res) => setTimeout(() => res.end("ok"), 3_000)).listen(0);
    await new Promise((r) => srv.once("listening", r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
    try {
      // A ceiling BELOW the server's delay proves the ceiling is the one fetch
      // uses. Whole seconds: undici's timers are coarse below ~1 s.
      expect(raiseFetchTimeouts(1_000)).toBe(true);
      expect(g[key]).not.toBe(before);
      const err = await fetch(url).catch((e: { cause?: { code?: string } }) => e);
      expect((err as { cause?: { code?: string } }).cause?.code).toBe("UND_ERR_HEADERS_TIMEOUT");
      expect(raiseFetchTimeouts(5_000)).toBe(true);
      expect(await (await fetch(url)).text()).toBe("ok");
    } finally {
      g[key] = before;
      srv.close();
    }
  });
});
