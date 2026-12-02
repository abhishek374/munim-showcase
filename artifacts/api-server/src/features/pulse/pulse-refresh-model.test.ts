/**
 * Contract: pulse.refresh_mode and PulseView.liveAvailable
 * (HANDOFF-pulse-create-step.md §4B, rules 03/04).
 *
 * refresh_mode is independent of cadence/sendTime/days (the WhatsApp send
 * schedule) — new pulses default to 'daily' with no data migration needed.
 *
 * liveAvailable is true only when EVERY card on the pulse can be recomputed
 * on demand: an answer card with a re-runnable recipe, or a report card
 * whose digest builder exists. An empty pulse, or one with even one
 * unbuildable card, is not live-available.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse } from "@workspace/db";
import { createPulse, addCard, getPulse } from "./pulse-store.js";

const createdPulseIds: string[] = [];

afterEach(async () => {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
});

async function makePulse(name: string) {
  const p = await createPulse({ name, createdBy: "test" });
  if (!p) throw new Error("createPulse returned undefined");
  createdPulseIds.push(p.id);
  return p;
}

describe("pulse.refresh_mode", () => {
  it("defaults to 'daily' for a newly created pulse", async () => {
    const p = await makePulse("refresh-model-default");
    expect(p.refreshMode).toBe("daily");
  });

  it("is independent of cadence/sendTime/days", async () => {
    const p = await makePulse("refresh-model-independent");
    await db.update(pulse).set({ refreshMode: "live" }).where(eq(pulse.id, p.id));
    const reloaded = await getPulse(p.id);
    expect(reloaded?.refreshMode).toBe("live");
    // Untouched — refresh_mode and the WA schedule fields don't interact.
    expect(reloaded?.cadence).toBe("daily");
    expect(reloaded?.sendTime).toBe("07:30");
  });
});

describe("PulseView.liveAvailable", () => {
  it("is false for a pulse with no cards", async () => {
    const p = await makePulse("live-available-empty");
    expect(p.liveAvailable).toBe(false);
  });

  it("is true for a pulse whose only card is a buildable answer card", async () => {
    let p = await makePulse("live-available-answer");
    p = (await addCard(p.id, {
      title: "Sales by day",
      kind: "answer",
      cardSpec: { answer: { tableData: [{ day: "Mon", sales: 100 }] } },
    }))!;
    expect(p.liveAvailable).toBe(true);
  });

  it("is false for a pulse whose only card is an answer card with no re-runnable recipe", async () => {
    let p = await makePulse("live-available-answer-unbuildable");
    p = (await addCard(p.id, {
      title: "Sales by day",
      kind: "answer",
      cardSpec: { answer: {} },
    }))!;
    expect(p.liveAvailable).toBe(false);
  });

  it("is true for a report card whose digest builder exists (R1)", async () => {
    let p = await makePulse("live-available-r1");
    p = (await addCard(p.id, { title: "Morning Brief", reportType: "R1_MORNING" }))!;
    expect(p.liveAvailable).toBe(true);
  });

  it("is false for a report card with no digest builder (R8)", async () => {
    let p = await makePulse("live-available-r8");
    p = (await addCard(p.id, { title: "Store Scorecard", reportType: "R8_STORE_SCORECARD" }))!;
    expect(p.liveAvailable).toBe(false);
  });

  it("requires EVERY card to be buildable — one bad card sinks the whole pulse", async () => {
    let p = await makePulse("live-available-mixed");
    p = (await addCard(p.id, { title: "Morning Brief", reportType: "R1_MORNING" }))!;
    p = (await addCard(p.id, { title: "Store Scorecard", reportType: "R8_STORE_SCORECARD" }))!;
    expect(p.liveAvailable).toBe(false);
  });
});
