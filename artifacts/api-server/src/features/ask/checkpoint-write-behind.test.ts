/**
 * WriteBehindSaver — the graph must never wait on the durable saver; writes
 * land in order in the background; after release() the durable copy serves
 * reads (resume keeps working).
 */
import { describe, it, expect } from "vitest";
import { MemorySaver, StateSchema, StateGraph, START, END } from "@langchain/langgraph";
import { z } from "zod-v4";
import { WriteBehindSaver } from "./checkpoint-write-behind.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A durable saver that is SLOW (simulated Neon round-trips). */
class SlowSaver extends MemorySaver {
  puts = 0;
  override async put(...args: Parameters<MemorySaver["put"]>) {
    await sleep(150);
    this.puts++;
    return super.put(...args);
  }
  override async putWrites(...args: Parameters<MemorySaver["putWrites"]>) {
    await sleep(50);
    return super.putWrites(...args);
  }
}

const S = new StateSchema({ n: z.number().default(0) });
const build = (saver: WriteBehindSaver) =>
  new StateGraph(S)
    .addNode("a", async (s) => ({ n: s.n + 1 }))
    .addNode("b", async (s) => ({ n: s.n + 10 }))
    .addNode("c", async (s) => ({ n: s.n + 100 }))
    .addEdge(START, "a").addEdge("a", "b").addEdge("b", "c").addEdge("c", END)
    .compile({ checkpointer: saver });

describe("WriteBehindSaver", () => {
  it("does not make the graph wait for the slow durable saver, then flushes every write in order", async () => {
    const slow = new SlowSaver();
    const saver = new WriteBehindSaver(slow);
    const g = build(saver);
    const cfg = { configurable: { thread_id: "t1" } };
    const t0 = Date.now();
    const out = await g.invoke({ n: 0 }, cfg);
    const elapsed = Date.now() - t0;
    expect(out.n).toBe(111);
    // 4 checkpoints (input + 3 steps) × 150ms would be ≥ 600ms if awaited.
    expect(elapsed).toBeLessThan(400);
    expect(saver.pending).toBeGreaterThan(0);
    await saver.flush();
    expect(saver.pending).toBe(0);
    expect(slow.puts).toBeGreaterThanOrEqual(4);
    // The durable copy has the final state.
    const durable = await slow.getTuple(cfg);
    expect(durable?.checkpoint.channel_values["n"]).toBe(111);
  });

  it("serves reads from the durable saver after release (resume still works)", async () => {
    const slow = new SlowSaver();
    const saver = new WriteBehindSaver(slow);
    const g = build(saver);
    const cfg = { configurable: { thread_id: "t2" } };
    await g.invoke({ n: 0 }, cfg);
    await saver.release("t2");
    const snap = await g.getState(cfg);
    expect(snap.values.n).toBe(111);
    expect(snap.next).toEqual([]);
  });
});
