/**
 * trimContext is not wired into any pipeline step (see context-trim.ts) —
 * these tests pin the pure function's behavior on its own, ahead of that
 * wiring: the order (history, then gathered, then memory), that it stops as
 * soon as it's under budget, and that it never mutates its input.
 */
import { describe, it, expect } from "vitest";
import { trimContext, type TrimmableContext } from "./context-trim.js";

// A simple, deterministic size function: history text + gathered row count*10
// (a stand-in "row is ~10 chars") + memory length.
function estimateChars(c: TrimmableContext): number {
  const historyChars = c.history.reduce((n, h) => n + h.text.length, 0);
  const gatheredChars = c.gathered.reduce((n, g) => n + g.rows.length * 10, 0);
  const memoryChars = c.memory?.length ?? 0;
  return historyChars + gatheredChars + memoryChars;
}

function makeContext(overrides: Partial<TrimmableContext> = {}): TrimmableContext {
  return {
    history: [
      { text: "a".repeat(100) },
      { text: "b".repeat(100) },
      { text: "c".repeat(100) },
    ],
    gathered: [{ table: "v4_trading_day", rows: new Array(80).fill({}) }],
    memory: "m".repeat(200),
    ...overrides,
  };
}

describe("trimContext", () => {
  it("does nothing when already under budget", () => {
    const input = makeContext();
    const total = estimateChars(input);
    const result = trimContext(input, total + 1, estimateChars);
    expect(result.trimmedHistoryTurns).toBe(0);
    expect(result.trimmedGatheredRows).toBe(0);
    expect(result.droppedMemory).toBe(false);
    expect(result.history).toEqual(input.history);
    expect(result.gathered).toEqual(input.gathered);
    expect(result.memory).toBe(input.memory);
  });

  it("trims oldest history turns first, stopping as soon as it's under budget", () => {
    const input = makeContext();
    // history is 300 chars, gathered is 800, memory is 200 -> total 1300.
    // Drop just enough history turns to get under 1250 (need to lose > 50 chars).
    const result = trimContext(input, 1250, estimateChars);
    expect(result.trimmedHistoryTurns).toBeGreaterThan(0);
    expect(result.trimmedGatheredRows).toBe(0);
    expect(result.droppedMemory).toBe(false);
    // Oldest turns (the front of the array) are the ones removed.
    expect(result.history).toEqual(input.history.slice(result.trimmedHistoryTurns));
  });

  it("caps gathered rows per table only once history is exhausted and still over budget", () => {
    const input = makeContext({ history: [{ text: "a".repeat(10) }] });
    // history 10, gathered 800 (80 rows * 10), memory 200 -> total 1010.
    // Target below what dropping the one history turn alone can reach.
    const result = trimContext(input, 900, estimateChars, 50);
    expect(result.trimmedHistoryTurns).toBe(1);
    expect(result.history).toEqual([]);
    expect(result.trimmedGatheredRows).toBe(30); // 80 - 50 cap
    expect(result.gathered[0]!.rows.length).toBe(50);
    expect(result.droppedMemory).toBe(false);
  });

  it("drops memory whole, last, only when history and gathered caps are not enough", () => {
    const input = makeContext({ history: [], gathered: [{ table: "t", rows: new Array(10).fill({}) }] });
    // gathered 100 (10 rows, under the 50 cap so untouched), memory 200 -> total 300.
    const result = trimContext(input, 150, estimateChars, 50);
    expect(result.trimmedHistoryTurns).toBe(0);
    expect(result.trimmedGatheredRows).toBe(0);
    expect(result.gathered[0]!.rows.length).toBe(10);
    expect(result.droppedMemory).toBe(true);
    expect(result.memory).toBeUndefined();
  });

  it("never mutates the input it was given", () => {
    const input = makeContext();
    const historyCopy = [...input.history];
    const gatheredCopy = input.gathered.map((g) => ({ ...g, rows: [...g.rows] }));
    trimContext(input, 10, estimateChars, 5);
    expect(input.history).toEqual(historyCopy);
    expect(input.gathered).toEqual(gatheredCopy);
    expect(input.memory).toBe("m".repeat(200));
  });

  it("leaves the context as over-budget as it can get when even the full trim order is not enough", () => {
    const input = makeContext();
    const result = trimContext(input, 1, estimateChars, 50);
    expect(result.history).toEqual([]);
    expect(result.droppedMemory).toBe(true);
    // gathered had only 80 rows, under nothing further to cut since cap is 50 -> 30 trimmed once.
    expect(result.trimmedGatheredRows).toBe(30);
  });
});
