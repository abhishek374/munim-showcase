/**
 * The batched rolling summary (conversation-memory.ts).
 *
 * What this proves, against the pre-batching behaviour it replaces: a thread
 * growing one exchange at a time past HISTORY_WINDOW does NOT fire a
 * summarisation call per turn. It fires none until SUMMARY_BATCH_SIZE
 * messages have aged out, then exactly one — and at every step in between
 * the messages that aged out are still in the verbatim history the model
 * receives. Asserted on the actual history array, not just the call count.
 *
 * No database, no Gemini: the client module throws at import without a key,
 * so it is mocked, and the persistence write is injected.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { HISTORY_WINDOW, SUMMARY_BATCH_SIZE, planHistoryWindow, rollConversationMemory } = await import(
  "./conversation-memory.js"
);

type Msg = { role: "user" | "munim"; text: string };

/** n messages, oldest first, alternating user/munim, each labelled by index. */
const messages = (n: number): Msg[] =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "munim", text: `m${i}` }));

const texts = (ms: { text: string }[]) => ms.map((m) => m.text);

describe("planHistoryWindow", () => {
  it("under the window: everything verbatim, nothing to fold", () => {
    const plan = planHistoryWindow(messages(5), 0);
    expect(texts(plan.verbatim)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(plan.toFold).toEqual([]);
    expect(plan.summarizedMessageCount).toBe(0);
  });

  it("just past the window: the aged-out message stays verbatim rather than folding alone", () => {
    const plan = planHistoryWindow(messages(HISTORY_WINDOW + 1), 0);
    // 9 messages, window 8: m0 has aged out but is one short of a batch —
    // it is still sent, so the model sees all 9.
    expect(plan.verbatim).toHaveLength(HISTORY_WINDOW + 1);
    expect(plan.toFold).toEqual([]);
    expect(plan.summarizedMessageCount).toBe(0);
  });

  it("folds exactly when a full batch is pending, and the window snaps back to strict", () => {
    const n = HISTORY_WINDOW + SUMMARY_BATCH_SIZE;
    const plan = planHistoryWindow(messages(n), 0);
    expect(texts(plan.toFold)).toEqual(texts(messages(SUMMARY_BATCH_SIZE)));
    expect(texts(plan.verbatim)).toEqual(texts(messages(n)).slice(SUMMARY_BATCH_SIZE));
    expect(plan.summarizedMessageCount).toBe(SUMMARY_BATCH_SIZE);
  });

  it("summary-covered plus verbatim is always every prior message (no gap, no overlap)", () => {
    for (let n = 0; n <= 40; n++) {
      for (let covered = 0; covered <= n; covered++) {
        const plan = planHistoryWindow(messages(n), covered);
        const firstVerbatim = plan.verbatim[0]?.text;
        // The verbatim slice starts exactly where the (possibly advanced)
        // summary coverage ends.
        if (plan.verbatim.length > 0) expect(firstVerbatim).toBe(`m${plan.summarizedMessageCount}`);
        expect(plan.summarizedMessageCount + plan.verbatim.length).toBe(n);
        // And a fold, when it happens, covers precisely the gap it closes.
        if (plan.toFold.length) {
          expect(plan.toFold[0]!.text).toBe(`m${Math.min(covered, n - HISTORY_WINDOW)}`);
          expect(plan.toFold.at(-1)!.text).toBe(`m${plan.summarizedMessageCount - 1}`);
        }
      }
    }
  });

  it("tolerates a stored count ahead of the window (hand-edited row) without a negative slice", () => {
    const plan = planHistoryWindow(messages(6), 50);
    expect(plan.verbatim).toHaveLength(6);
    expect(plan.summarizedMessageCount).toBe(0);
  });
});

describe("rollConversationMemory — a conversation growing one exchange per turn", () => {
  /**
   * Simulates the real loop: each turn appends a user question and a Munim
   * answer, then the NEXT turn reads the thread (prior = all messages so far)
   * and rolls memory. `thread.summarizedMessageCount` is carried forward the
   * way the store would carry it.
   */
  async function growThread(turns: number) {
    const summarize = vi.fn(async (existing: string | null | undefined, folded: { text: string }[]) =>
      `${existing ?? ""}[${texts(folded).join(",")}]`,
    );
    const persist = vi.fn(async () => undefined);
    const thread = { id: "t", summary: null as string | null, summarizedMessageCount: 0 };
    const log: { priorLen: number; calls: number; verbatim: string[]; summary: string | undefined }[] = [];

    for (let turn = 1; turn <= turns; turn++) {
      const prior = messages(turn * 2);
      const before = summarize.mock.calls.length;
      const rolled = await rollConversationMemory({ thread, prior, summarize, persist });
      // Mirror what the store would hold after persist.
      const last = persist.mock.calls.at(-1) as unknown as [string, string, number] | undefined;
      if (summarize.mock.calls.length > before && last) {
        thread.summary = last[1];
        thread.summarizedMessageCount = last[2];
      }
      log.push({
        priorLen: prior.length,
        calls: summarize.mock.calls.length - before,
        verbatim: texts(rolled.verbatim),
        summary: rolled.summary,
      });
    }
    return { log, summarize, persist };
  }

  it("fires 0 calls while the batch fills, then exactly 1 per batch, with every message verbatim in between", async () => {
    // Derived from the constants rather than hand-picked turn numbers, so
    // this stays correct however SUMMARY_BATCH_SIZE is tuned — pending grows
    // 2/turn past the window and a fold fires the first turn it reaches (or
    // passes) the batch size, folding however many are pending at that point
    // (not necessarily exactly SUMMARY_BATCH_SIZE — see planHistoryWindow).
    const firstFoldAtPending = Math.ceil(SUMMARY_BATCH_SIZE / 2) * 2; // next even number >= batch size
    const firstFoldTurn = (HISTORY_WINDOW + firstFoldAtPending) / 2;
    const secondFoldTurn = firstFoldTurn + firstFoldAtPending / 2;
    const { log, summarize } = await growThread(secondFoldTurn);

    const byLen = Object.fromEntries(log.map((l) => [l.priorLen, l]));

    // Within the window: no call, nothing pending.
    expect(byLen[HISTORY_WINDOW]!.calls).toBe(0);
    // The turn right before the first fold: everything pending is still
    // verbatim, none dropped, no call yet.
    const justBeforeLen = firstFoldTurn * 2 - 2;
    if (justBeforeLen > HISTORY_WINDOW) {
      expect(byLen[justBeforeLen]!.calls).toBe(0);
      expect(byLen[justBeforeLen]!.verbatim).toEqual(texts(messages(justBeforeLen)));
    }

    const firstFoldLen = firstFoldTurn * 2;
    expect(byLen[firstFoldLen]!.calls).toBe(1);
    expect(byLen[firstFoldLen]!.verbatim).toEqual(texts(messages(firstFoldLen)).slice(firstFoldAtPending));
    expect(byLen[firstFoldLen]!.summary).toBe(`[${texts(messages(firstFoldAtPending)).join(",")}]`);

    const secondFoldLen = secondFoldTurn * 2;
    expect(byLen[secondFoldLen]!.calls).toBe(1);
    expect(byLen[secondFoldLen]!.summary).toBe(
      `[${texts(messages(firstFoldAtPending)).join(",")}]` +
        `[${texts(messages(secondFoldLen - HISTORY_WINDOW).slice(firstFoldAtPending)).join(",")}]`,
    );

    // The headline property: batching cuts summarisation calls roughly in
    // proportion to SUMMARY_BATCH_SIZE — per-turn fold-in would have made
    // one call for every turn past the window instead of one per batch.
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("never sends a message that is neither summarised nor verbatim, at any step", async () => {
    const { log } = await growThread(12);
    for (const step of log) {
      const summarisedTexts = step.summary?.match(/m\d+/g) ?? [];
      const seen = new Set([...summarisedTexts, ...step.verbatim]);
      for (const m of messages(step.priorLen)) expect(seen.has(m.text), `${m.text} missing at prior=${step.priorLen}`).toBe(true);
    }
  });

  // A prior length guaranteed to trigger exactly one fold from a fresh
  // thread (pending == SUMMARY_BATCH_SIZE exactly satisfies the >= gate) —
  // derived from the constants so this stays correct however batch size is
  // tuned, same reasoning as planHistoryWindow's own boundary test above.
  const ONE_FOLD_LEN = HISTORY_WINDOW + SUMMARY_BATCH_SIZE;

  it("persists the new count together with the summary on a fold", async () => {
    const summarize = vi.fn(async (existing: string | null | undefined, folded: { text: string }[]) =>
      `[${texts(folded).join(",")}]`,
    );
    const persist = vi.fn(async () => undefined);
    const thread = { id: "t", summary: null as string | null, summarizedMessageCount: 0 };
    await rollConversationMemory({ thread, prior: messages(ONE_FOLD_LEN), summarize, persist });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith("t", `[${texts(messages(SUMMARY_BATCH_SIZE)).join(",")}]`, SUMMARY_BATCH_SIZE);
  });

  it("a failed fold keeps the stored summary, does not advance the count, and keeps the batch verbatim", async () => {
    const summarize = vi.fn(async () => {
      throw new Error("gemini down");
    });
    const persist = vi.fn(async () => undefined);
    const thread = { id: "t", summary: "old", summarizedMessageCount: 0 };
    const rolled = await rollConversationMemory({ thread, prior: messages(ONE_FOLD_LEN), summarize, persist });
    expect(rolled.summary).toBe("old");
    expect(rolled.verbatim).toHaveLength(ONE_FOLD_LEN); // nothing dropped
    expect(persist).not.toHaveBeenCalled();
  });

  it("an UNCHANGED summary from the summariser counts as a failed fold (it swallows Gemini errors)", async () => {
    // summarizeOlderMessages returns the existing summary when its call
    // fails. Advancing the count on that would silently lose the batch.
    const summarize = vi.fn(async (existing: string | null | undefined) => existing ?? "");
    const persist = vi.fn(async () => undefined);
    const thread = { id: "t", summary: "old", summarizedMessageCount: 0 };
    const rolled = await rollConversationMemory({ thread, prior: messages(ONE_FOLD_LEN), summarize, persist });
    expect(persist).not.toHaveBeenCalled();
    expect(rolled.verbatim).toHaveLength(ONE_FOLD_LEN);
  });

  it("fires onSummarizing only when a call actually runs", async () => {
    const onSummarizing = vi.fn();
    const summarize = vi.fn(async () => "s");
    const persist = vi.fn(async () => undefined);
    // One short of a fold: no call.
    await rollConversationMemory({ thread: { id: "t", summary: null, summarizedMessageCount: 0 }, prior: messages(ONE_FOLD_LEN - 1), summarize, persist, onSummarizing });
    expect(onSummarizing).not.toHaveBeenCalled();
    // Exactly enough to fold: one call.
    await rollConversationMemory({ thread: { id: "t", summary: null, summarizedMessageCount: 0 }, prior: messages(ONE_FOLD_LEN), summarize, persist, onSummarizing });
    expect(onSummarizing).toHaveBeenCalledTimes(1);
  });
});
