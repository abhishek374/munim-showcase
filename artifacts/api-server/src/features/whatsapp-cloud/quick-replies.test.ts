/**
 * WhatsApp quick replies — the pure parts: the library (no figures, IST date,
 * variation), the router's decision and thresholds, Jev failure → fallback →
 * Ask, and the in-flight registry's holding-message rate rule. No network, no
 * database: Jev and the fallback are injected fakes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACK_KINDS,
  ACK_LIBRARY,
  HOLDING_LIBRARY,
  STATIC_LIBRARY,
  CORRECTION_ECHO_MAX,
  correctionEcho,
  correctionHolding,
  fill,
  pickVariant,
  todayIst,
  type QuickReplyContext,
} from "./quick-replies-library.js";
import {
  decide,
  fallbackAnswers,
  fallbackSchema,
  quickRepliesEnabled,
  ROUTE_CORRECTION,
  routeCriteria,
  routeQuestions,
  scoreMessage,
  THRESHOLDS,
  type RouteScores,
} from "./quick-router.js";
import {
  HOLDING_MAX_PER_RUN,
  HOLDING_MIN_GAP_MS,
  STALE_MS,
  __resetInFlight,
  cancelRun,
  combineCorrection,
  correctRun,
  finishRun,
  inFlight,
  nextVariantIndex,
  startRun,
  takeHoldingSlot,
} from "./in-flight.js";
import type { JevAnswer } from "../ask/jev-client.js";

const CTX: QuickReplyContext = { brand: "web", today: "Thursday, 8 October 2026", dataAsOf: "7 Oct" };

/** Scores with `top` as the clear route pick. */
function scores(top: string, p: number, dq: number, over: Partial<RouteScores> = {}): RouteScores {
  const route: Record<string, number> = Object.fromEntries(Object.keys(routeCriteria()).map((k) => [k, (1 - p) / 20]));
  route[top] = p;
  return { route, dataQuestion: dq, ackKind: "general", sameAsPending: null, checker: "jev", ...over };
}

describe("the static library", () => {
  it("never produces a figure: no template holds a digit, ₹ or %", () => {
    const templates = [
      ...STATIC_LIBRARY.flatMap((e) => e.variants),
      ...ACK_KINDS.flatMap((k) => ACK_LIBRARY[k].variants),
      ...Object.values(HOLDING_LIBRARY).flat(),
    ];
    expect(templates.length).toBeGreaterThan(40);
    for (const t of templates) expect(t, t).not.toMatch(/[0-9₹%]|\blakh|\bcrore|\bk\b/i);
  });

  it("rendered replies carry only the code-filled date as digits", () => {
    for (const e of STATIC_LIBRARY) {
      e.variants.forEach((v, i) => {
        const out = pickVariant(e.variants, CTX, i)!;
        const rest = out.replace(CTX.today, "").replace(CTX.dataAsOf!, "");
        expect(rest, `${e.id}: ${v}`).not.toMatch(/[0-9₹%]/);
      });
    }
  });

  it("every entry has an id, a 'when' for Jev and a reply (its own variants or an existing handler)", () => {
    const ids = new Set<string>();
    for (const e of STATIC_LIBRARY) {
      expect(ids.has(e.id)).toBe(false);
      ids.add(e.id);
      expect(e.when.length).toBeGreaterThan(20);
      expect(e.variants.length > 0 || !!e.handledBy).toBe(true);
    }
  });

  it("the human entry never shows a phone number", () => {
    const human = STATIC_LIBRARY.find((e) => e.id === "human")!;
    for (const v of human.variants) expect(v).not.toMatch(/\d{6,}|\+91|wa\.me/);
  });

  it("skips a variant whose live value is missing (no data-as-of → the date-only variant)", () => {
    const date = STATIC_LIBRARY.find((e) => e.id === "date_today")!;
    const noAsOf = { ...CTX, dataAsOf: null };
    expect(fill(date.variants[0]!, noAsOf)).toBeNull();
    expect(pickVariant(date.variants, noAsOf, 0)).toBe("Today is Thursday, 8 October 2026 (India time).");
    expect(fill("Hi {brand}", { ...CTX, brand: null })).toBe("Hi your store");
  });

  it("dates in IST: 20:00 UTC on 7 Oct is already 8 Oct in India", () => {
    expect(todayIst(new Date("2026-10-07T20:00:00Z"))).toBe("Thursday, 8 October 2026");
    expect(todayIst(new Date("2026-10-07T18:00:00Z"))).toBe("Wednesday, 7 October 2026");
  });
});

describe("the flag", () => {
  it("is off by default and on only for on / 1 / true", () => {
    expect(quickRepliesEnabled({})).toBe(false);
    expect(quickRepliesEnabled({ WA_QUICK_REPLIES: "off" })).toBe(false);
    expect(quickRepliesEnabled({ WA_QUICK_REPLIES: "on" })).toBe(true);
    expect(quickRepliesEnabled({ WA_QUICK_REPLIES: "1" })).toBe(true);
  });
});

describe("decide (nothing running)", () => {
  it("a confident static entry with a low data-question score → that static reply", () => {
    expect(decide(scores("thanks", 0.9, 0.05), false)).toEqual({ kind: "static", entry: "thanks", p: 0.9 });
  });

  it("a real question is never canned: the veto wins over a high static score", () => {
    const d = decide(scores("complaint_wrong", 0.95, THRESHOLDS.DQ_VETO), false);
    expect(d.kind).toBe("ask");
  });

  it("a static pick below threshold → Ask (unsure = Ask)", () => {
    expect(decide(scores("thanks", THRESHOLDS.STATIC_MIN - 0.01, 0.05), false).kind).toBe("ask");
    expect(decide(scores("other", 0.9, 0.05), false).kind).toBe("ask");
  });

  it("no scores (Jev and the fallback both failed) → Ask", () => {
    expect(decide(null, false)).toEqual({ kind: "ask", reason: "no-scores" });
  });

  it("a nudge with nothing running → status; cancel → cancel", () => {
    expect(decide(scores("status_check", 0.8, 0.1), false).kind).toBe("status");
    expect(decide(scores("cancel", 0.8, 0.1), false).kind).toBe("cancel");
  });
});

describe("decide (an answer running)", () => {
  it("never starts a second Ask: a different question queues, the same one is a repeat", () => {
    expect(decide(scores("data_question", 0.9, 0.9, { sameAsPending: 0.1 }), true).kind).toBe("queue");
    expect(decide(scores("data_question", 0.9, 0.9, { sameAsPending: 0.9 }), true).kind).toBe("repeat");
    expect(decide(null, true).kind).toBe("status");
  });

  it("a nudge, an unclear message and a greeting get the holding reply", () => {
    expect(decide(scores("status_check", 0.9, 0.1), true).kind).toBe("status");
    expect(decide(scores("other", 0.5, 0.1), true).kind).toBe("status");
    expect(decide(scores("greeting", 0.9, 0.1), true).kind).toBe("status");
  });

  it("cancel and a static entry keep their routes", () => {
    expect(decide(scores("cancel", 0.9, 0.1), true).kind).toBe("cancel");
    expect(decide(scores("who_are_you", 0.9, 0.1), true)).toMatchObject({ kind: "static", entry: "who_are_you" });
  });
});

describe("scoreMessage: Jev, then the fallback, then Ask", () => {
  const jevAnswers: Record<string, JevAnswer> = {
    route: { probabilities: { thanks: 0.92, data_question: 0.03, other: 0.05 } },
    is_data_question: { noul: 0.04 },
    ack_kind: { probabilities: { general: 0.9 } },
  };
  const usage = { node: "wa-quick-route", model: "jev-1.13.0", promptTokens: 1500, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1500 };

  it("asks Jev once with the route, veto and ack questions (and same_as_pending only while running)", async () => {
    const ask = vi.fn(async () => ({ answers: jevAnswers, usage, ms: 300 }));
    const r = await scoreMessage({ message: "thanks", pending: null }, { ask, fallback: null });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(Object.keys((ask.mock.calls[0] as unknown as unknown[])[1] as object).sort()).toEqual(["ack_kind", "is_data_question", "route"]);
    expect(r.scores?.checker).toBe("jev");
    expect(decide(r.scores, false)).toMatchObject({ kind: "static", entry: "thanks" });
    expect(r.usage).toEqual([usage]);
    expect(Object.keys(routeQuestions("sales yesterday?"))).toContain("same_as_pending");
  });

  it("Jev failing → the flash-lite fallback decides", async () => {
    const ask = vi.fn(async () => ({ usage: { ...usage, node: "wa-quick-route-failed", promptTokens: 0, totalTokens: 0 } }));
    const fallback = vi.fn(async () => ({ answers: fallbackAnswers({ route: "date_today", is_data_question: false, ack_kind: "general" }, false)! }));
    const r = await scoreMessage({ message: "aaj kya date hai", pending: null }, { ask, fallback });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(r.scores?.checker).toBe("fallback");
    expect(decide(r.scores, false)).toMatchObject({ kind: "static", entry: "date_today" });
  });

  it("the fallback's data-question verdict vetoes a canned reply", async () => {
    const answers = fallbackAnswers({ route: "thanks", is_data_question: true, ack_kind: "lookup" }, false)!;
    expect(decide((await scoreMessage({ message: "thanks, sales?", pending: null }, { ask: async () => undefined, fallback: async () => ({ answers }) })).scores, false).kind).toBe("ask");
  });

  it("both failing → no scores → Ask", async () => {
    const r = await scoreMessage({ message: "thank you", pending: null }, { ask: async () => undefined, fallback: async () => ({ error: "503" }) });
    expect(r.scores).toBeNull();
    expect(r.failure).toMatch(/fallback failed: 503/);
    expect(decide(r.scores, false).kind).toBe("ask");
  });

  it("a Jev reply missing the veto score is read as a data question (never canned on a gap)", async () => {
    const ask = vi.fn(async () => ({ answers: { route: jevAnswers.route! }, usage, ms: 300 }));
    const r = await scoreMessage({ message: "thanks", pending: null }, { ask, fallback: null });
    expect(decide(r.scores, false).kind).toBe("ask");
  });
});

describe("in-flight runs and the holding-message rate rule", () => {
  beforeEach(() => __resetInFlight());

  it("one run per identity; finish frees it and hands back the queued question", () => {
    const run = startRun("id-1", "sales yesterday?", 1000)!;
    expect(startRun("id-1", "another", 1001)).toBeNull();
    expect(inFlight("id-1", 1002)).toBe(run);
    run.queued = { question: "and last week?", message: {}, ackKind: "comparison" };
    expect(finishRun(run)?.question).toBe("and last week?");
    expect(inFlight("id-1", 1003)).toBeNull();
  });

  it("a cancelled run drops its queued question", () => {
    const run = startRun("id-1", "q", 0)!;
    run.queued = { question: "q2", message: {}, ackKind: "general" };
    run.cancelled = true;
    expect(finishRun(run)).toBeNull();
  });

  it("a stale run (a crash that skipped finish) stops counting as running", () => {
    startRun("id-1", "q", 0);
    expect(inFlight("id-1", STALE_MS + 1)).toBeNull();
  });

  it("first follow-up gets a holding reply at once, then at most one per gap, at most N per run", () => {
    const run = startRun("id-1", "q", 0)!;
    expect(takeHoldingSlot(run, 1_000)).toBe(true);
    expect(takeHoldingSlot(run, 2_000)).toBe(false);
    expect(takeHoldingSlot(run, 1_000 + HOLDING_MIN_GAP_MS - 1)).toBe(false);
    let t = 1_000;
    let sent = 1;
    for (let i = 0; i < 10; i++) {
      t += HOLDING_MIN_GAP_MS;
      if (takeHoldingSlot(run, t)) sent++;
    }
    expect(sent).toBe(HOLDING_MAX_PER_RUN);
  });

  it("holding replies rotate, so a repeat never reads the same twice running", () => {
    const run = startRun("id-1", "q", 0)!;
    const a = HOLDING_LIBRARY.nudge[nextVariantIndex(run, "nudge") % HOLDING_LIBRARY.nudge.length];
    const b = HOLDING_LIBRARY.nudge[nextVariantIndex(run, "nudge") % HOLDING_LIBRARY.nudge.length];
    expect(a).not.toBe(b);
  });
});

describe("corrections (an answer running)", () => {
  it("correction is a route option only while an answer runs", () => {
    expect(Object.keys(routeCriteria())).not.toContain(ROUTE_CORRECTION);
    expect(Object.keys(routeCriteria(true))).toContain(ROUTE_CORRECTION);
    expect(Object.keys((routeQuestions(null).route as { criteria: object }).criteria)).not.toContain(ROUTE_CORRECTION);
    expect(Object.keys((routeQuestions("sales yesterday?").route as { criteria: object }).criteria)).toContain(ROUTE_CORRECTION);
    expect(JSON.stringify(fallbackSchema(false))).not.toContain(ROUTE_CORRECTION);
    expect(JSON.stringify(fallbackSchema(true))).toContain(ROUTE_CORRECTION);
  });

  it("a confident correction → correction; unsure → queued, never merged", () => {
    expect(decide(scores("correction", 0.9, 0.9), true)).toMatchObject({ kind: "correction" });
    expect(decide(scores("correction", THRESHOLDS.CORRECTION_MIN - 0.05, 0.9), true).kind).toBe("queue");
    // below threshold and not a data question by the veto: still treated as a question, queued
    expect(decide(scores("correction", 0.5, 0.1), true).kind).toBe("queue");
    // with nothing running a stray correction pick is never acted on
    expect(decide(scores("correction", 0.9, 0.9), false).kind).toBe("ask");
  });

  it("the combined question is a fixed template with the original and every correction", () => {
    expect(combineCorrection("sales last week", ["only for socks"])).toBe(
      "Original question: sales last week\nCorrection: only for socks\nAnswer the original question with the correction applied.",
    );
    expect(combineCorrection("sales", ["by channel", "make it September"])).toContain("Correction: by channel\nCorrection: make it September");
  });

  it("correctRun aborts the run and keeps one redo; cancelRun aborts and drops everything", () => {
    __resetInFlight();
    const run = startRun("id-c", "sales last week")!;
    run.queued = { question: "refunds?", message: {}, ackKind: "general" };
    correctRun(run, "only for socks", {});
    correctRun(run, "make it September", {});
    expect(run.abort.signal.aborted).toBe(true);
    expect(run.redo).toMatchObject({ original: "sales last week", corrections: ["only for socks", "make it September"] });
    expect(finishRun(run)?.question).toBe("refunds?"); // the queued question survives a correction
    const run2 = startRun("id-c", "sales")!;
    run2.queued = { question: "refunds?", message: {}, ackKind: "general" };
    cancelRun(run2);
    expect(run2.abort.signal.aborted).toBe(true);
    expect(finishRun(run2)).toBeNull();
  });

  it("holding replies echo a short, cleaned correction and never a long one", () => {
    expect(correctionEcho("  *only*  for   socks!! ")).toBe("only for socks");
    expect(correctionEcho("x".repeat(CORRECTION_ECHO_MAX + 1))).toBeNull();
    expect(correctionEcho("see https://evil.example/x")).toBe("see");
    const echoed = [0, 1, 2, 3, 4, 5].map((n) => correctionHolding("nahi, GoKwik wala", n));
    expect(echoed.some((t) => t.includes("nahi, GoKwik wala"))).toBe(true);
    expect(new Set(echoed).size).toBeGreaterThan(3);
    const long = "no I meant the sales for only the socks category in september";
    for (let n = 0; n < 6; n++) {
      const t = correctionHolding(long, n);
      expect(t).not.toContain("{correction}");
      expect(t).not.toContain("socks");
    }
    expect(HOLDING_LIBRARY.correction.length).toBeGreaterThanOrEqual(4);
  });
});
