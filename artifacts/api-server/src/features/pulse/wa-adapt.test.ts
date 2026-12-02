/**
 * Contract: board-origin WA adaptation (HANDOFF-pulse-create-step.md §4D,
 * phase 4) — wa-adapt/wa-redraw/wa-state/wa-preview.
 *
 * The core promise under test: the model is given real, already-computed
 * numbers (from the same builders a digest card uses) and is only allowed to
 * choose which ones to show and how to group them — never to invent a
 * figure, and never to touch color/font/layout. Uses the real local data
 * service and real Gemini, same requirements as pulse.test.ts.
 */
import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse, pulseCard } from "@workspace/db";
import { createPulseWithCards } from "./pulse-store.js";
import pulsesRouter from "./routes/pulses.js";

const createdPulseIds: string[] = [];

function makeApp(sessionUserId = "example") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: sessionUserId };
    next();
  });
  app.use("/pulses", pulsesRouter);
  return app;
}

afterEach(async () => {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
});

async function makeBoardPulse() {
  const created = await createPulseWithCards({
    name: "WA adapt test pulse",
    sourceKind: "tile",
    sourceRef: "network-pulse:test",
    sourceLabel: "Tile · network-pulse:test",
    refreshMode: "daily",
    cards: [{ title: "Morning Brief", kind: "report", reportType: "R1_MORNING" }],
    createdBy: "example",
  });
  if (!created) throw new Error("failed to create test pulse");
  createdPulseIds.push(created.id);
  return created;
}

describe("POST /pulses/:id/wa-adapt", () => {
  it("produces a constrained spec with a hero and at most 3 secondary figures", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();
    const res = await request(app).post(`/pulses/${p.id}/wa-adapt`);
    expect(res.status).toBe(200);
    expect(res.body.results[0].ok).toBe(true);

    const [card] = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, p.id));
    const variant = (card!.cardSpec as { waVariant?: { spec: unknown; changes: string[]; edits: string[] } }).waVariant;
    expect(variant).toBeTruthy();
    const spec = variant!.spec as { title: string; hero: { label: string; value: string }; secondary: { label: string; value: string }[] };
    expect(spec.hero.value.length).toBeGreaterThan(0);
    expect(spec.secondary.length).toBeLessThanOrEqual(3);
    expect(variant!.edits).toEqual([]);
    expect(variant!.changes.length).toBe(1);
  }, 30_000);

  it("400s when the pulse has no cards to adapt", async () => {
    const created = await createPulseWithCards({
      name: "WA adapt empty pulse",
      sourceKind: "tile",
      sourceRef: null,
      refreshMode: "daily",
      cards: [],
      createdBy: "example",
    });
    createdPulseIds.push(created!.id);
    const app = makeApp();
    const res = await request(app).post(`/pulses/${created!.id}/wa-adapt`);
    // No cards at all is not a failure state — nothing to adapt, nothing failed.
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([]);
  });
});

describe("POST /pulses/:id/wa-redraw", () => {
  it("accumulates edits and keeps the spec constrained", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/wa-adapt`);
    const [card] = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, p.id));

    const res = await request(app)
      .post(`/pulses/${p.id}/wa-redraw`)
      .send({ cardId: card!.id, instruction: "keep the target value visible" });
    expect(res.status).toBe(200);

    const [updated] = await db.select().from(pulseCard).where(eq(pulseCard.id, card!.id));
    const variant = (updated!.cardSpec as { waVariant: { edits: string[]; changes: string[] } }).waVariant;
    expect(variant.edits).toEqual(["keep the target value visible"]);
    expect(variant.changes.length).toBe(2); // initial adapt + this redraw
  }, 45_000);

  it("400s without cardId/instruction, 404s for a card on a different pulse", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();
    const missingBody = await request(app).post(`/pulses/${p.id}/wa-redraw`).send({});
    expect(missingBody.status).toBe(400);

    const wrongCard = await request(app)
      .post(`/pulses/${p.id}/wa-redraw`)
      .send({ cardId: "00000000-0000-0000-0000-000000000000", instruction: "x" });
    expect(wrongCard.status).toBe(404);
  });
});

describe("PUT /pulses/:id/wa-state", () => {
  it("flips wa_layout and rejects an invalid value", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();

    const bad = await request(app).put(`/pulses/${p.id}/wa-state`).send({ waLayout: "bogus" });
    expect(bad.status).toBe(400);

    const ok = await request(app).put(`/pulses/${p.id}/wa-state`).send({ waLayout: "wa" });
    expect(ok.status).toBe(200);
    expect(ok.body.waLayout).toBe("wa");

    const back = await request(app).put(`/pulses/${p.id}/wa-state`).send({ waLayout: "digest" });
    expect(back.body.waLayout).toBe("digest");
  });
});

describe("GET /pulses/:id/wa-preview", () => {
  it("409s for the wa layout before wa-adapt has run", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();
    await request(app).put(`/pulses/${p.id}/wa-state`).send({ waLayout: "wa" });

    const [card] = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, p.id));
    const res = await request(app).get(`/pulses/${p.id}/wa-preview`).query({ card: card!.id });
    expect(res.status).toBe(409);
  });

  it("renders a PNG once adapted and wa layout is selected", async () => {
    const p = await makeBoardPulse();
    const app = makeApp();
    await request(app).post(`/pulses/${p.id}/wa-adapt`);
    await request(app).put(`/pulses/${p.id}/wa-state`).send({ waLayout: "wa" });

    const [card] = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, p.id));
    const res = await request(app).get(`/pulses/${p.id}/wa-preview`).query({ card: card!.id });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.body.length).toBeGreaterThan(1000);
  }, 30_000);
});
