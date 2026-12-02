/**
 * Contract: the create-step draft flow's atomic create and its two meta
 * endpoints (HANDOFF-pulse-create-step.md §4A).
 *
 * POST /pulses with cards[] must create the pulse and every card together —
 * no intermediate state where the pulse exists with only some of its cards
 * (createPulseWithCards wraps both in one db.transaction; pulse-store.ts).
 */
import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse } from "@workspace/db";
import pulsesRouter from "./routes/pulses.js";

const createdPulseIds: string[] = [];

function makeApp(sessionUserId = "test") {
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

describe("POST /pulses — atomic create with cards[]", () => {
  it("creates the pulse and every card together, in order", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/pulses")
      .send({
        name: "Create-step draft test",
        sourceKind: "answer",
        sourceRef: null,
        sourceLabel: "Ask Munim",
        refreshMode: "live",
        cards: [
          { title: "First", kind: "report", reportType: "R1_MORNING" },
          { title: "Second", kind: "answer", cardSpec: { answer: { tableData: [{ x: 1 }] } } },
        ],
      });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);

    expect(res.body.refreshMode).toBe("live");
    expect(res.body.cards).toHaveLength(2);
    expect(res.body.cards[0].title).toBe("First");
    expect(res.body.cards[0].order).toBe(0);
    expect(res.body.cards[1].title).toBe("Second");
    expect(res.body.cards[1].order).toBe(1);
    // Auto-subscribed the creator, same as the legacy create path.
    expect(res.body.createdBy).toBeTruthy();
  });

  it("defaults refreshMode to daily when omitted", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/pulses")
      .send({ name: "Draft default refresh", cards: [{ title: "Only card", reportType: "R1_MORNING" }] });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);
    expect(res.body.refreshMode).toBe("daily");
  });

  it("creates an empty pulse when cards is an empty array (never 400)", async () => {
    const app = makeApp();
    const res = await request(app).post("/pulses").send({ name: "Draft, no cards yet", cards: [] });
    expect(res.status).toBe(201);
    createdPulseIds.push(res.body.id);
    expect(res.body.cards).toHaveLength(0);
    expect(res.body.liveAvailable).toBe(false);
  });

  it("rejects a card with no title as 400, creating nothing", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/pulses")
      .send({ name: "Should not exist — pulse-create-step-test", cards: [{ title: "" }] });
    expect(res.status).toBe(400);
    // Named uniquely and checked directly, rather than counting all rows in
    // the shared table — other test files insert/delete pulses concurrently
    // under vitest's parallel file execution, so a before/after total count
    // is inherently racy.
    const rows = await db
      .select({ id: pulse.id })
      .from(pulse)
      .where(eq(pulse.name, "Should not exist — pulse-create-step-test"));
    expect(rows.length).toBe(0);
  });

  it("rejects an invalid refreshMode as 400", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/pulses")
      .send({ name: "Bad refresh", refreshMode: "weekly", cards: [] });
    expect(res.status).toBe(400);
  });
});

describe("GET /pulses/meta/card-for-ref", () => {
  it("returns a fallback name/reportType for an unrecognized tile ref", async () => {
    const app = makeApp();
    const res = await request(app).get("/pulses/meta/card-for-ref").query({
      ref: "some-unknown-board:some-tile",
      kind: "tile",
    });
    expect(res.status).toBe(200);
    expect(typeof res.body.pulseName).toBe("string");
    expect(res.body.pulseName.length).toBeGreaterThan(0);
  });

  it("returns the empty-ref shape when ref is missing", async () => {
    const app = makeApp();
    const res = await request(app).get("/pulses/meta/card-for-ref").query({ kind: "tile" });
    expect(res.status).toBe(200);
    expect(res.body.pulseName).toBe("New pulse");
    expect(res.body.reportType).toBeNull();
  });
});

describe("POST /pulses/meta/live-available", () => {
  it("is true for a report card with a digest builder", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/pulses/meta/live-available")
      .send({ cards: [{ reportType: "R1_MORNING" }] });
    expect(res.status).toBe(200);
    expect(res.body.liveAvailable).toBe(true);
  });

  it("is false for an empty cards array", async () => {
    const app = makeApp();
    const res = await request(app).post("/pulses/meta/live-available").send({ cards: [] });
    expect(res.status).toBe(200);
    expect(res.body.liveAvailable).toBe(false);
  });

  it("400s when cards is missing", async () => {
    const app = makeApp();
    const res = await request(app).post("/pulses/meta/live-available").send({});
    expect(res.status).toBe(400);
  });
});
