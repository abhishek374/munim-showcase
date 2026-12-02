/**
 * Boards feature tests — board CRUD, sections/sources, pinning, card
 * templates.
 *
 * Boards are DB-backed as of the v2 redesign, so these tests hit the real
 * database like the pulse/channel suites do. They use a throwaway title
 * prefix and clean up after themselves.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { boardsRouter, cardsRouter, CARD_TEMPLATES } from "./index.js";
import { seedBuiltinBoards, _deleteBoardsBySlug } from "./board-store.js";
import { ensureBoardSchema } from "../../lib/ensure-schema.js";

const TEST_TITLE = "ZZ Test Board Boards Suite";
const TEST_SLUG = "zz-test-board-boards-suite";
// PUT renames the board but the slug is immutable, so cleanup keys on the
// original slug plus the de-duplicated variants a re-run would create.
const TEST_SLUGS = [TEST_SLUG, `${TEST_SLUG}-2`, `${TEST_SLUG}-3`];

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use("/boards", boardsRouter);
  app.use("/cards", cardsRouter);
  return app;
}

beforeAll(async () => {
  await ensureBoardSchema();
  await _deleteBoardsBySlug(TEST_SLUGS);
  await seedBuiltinBoards();
});

afterAll(async () => {
  await _deleteBoardsBySlug(TEST_SLUGS);
});

describe("boards routes", () => {
  it("lists system boards", async () => {
    const res = await request(makeApp()).get("/boards");
    expect(res.status).toBe(200);
    const boards = res.body.boards ?? res.body;
    expect(Array.isArray(boards)).toBe(true);
    expect(boards.length).toBeGreaterThan(0);
  });

  it("returns pinned/total counts when meta is requested", async () => {
    const res = await request(makeApp()).get("/boards?meta=1");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.boards)).toBe(true);
    expect(typeof res.body.totalCount).toBe("number");
    expect(typeof res.body.pinnedCount).toBe("number");
    expect(res.body.totalCount).toBeGreaterThan(0);
  });

  it("seeds built-in boards with a section and a builtin source", async () => {
    const res = await request(makeApp()).get("/boards");
    const boards = res.body.boards ?? res.body;
    const pulse = boards.find((b: { slug: string }) => b.slug === "network-pulse");
    expect(pulse).toBeTruthy();
    expect(pulse.section).toBe("trading");
    expect(pulse.source).toBe("builtin");
  });

  it("filters by section", async () => {
    const res = await request(makeApp()).get("/boards?section=inventory");
    expect(res.status).toBe(200);
    const boards = res.body.boards ?? res.body;
    expect(boards.length).toBeGreaterThan(0);
    for (const b of boards) expect(b.section).toBe("inventory");
  });

  it("rejects an invalid section on create", async () => {
    const res = await request(makeApp())
      .post("/boards")
      .send({ title: "Bad Section Board", section: "not-a-team" });
    expect(res.status).toBe(400);
  });

  it("creates, fetches, and updates a custom board", async () => {
    const app = makeApp();
    const created = await request(app)
      .post("/boards")
      .send({ title: TEST_TITLE, description: "created by test", cardIds: [] });
    expect(created.status).toBeLessThan(300);
    const board = created.body.board ?? created.body;
    expect(board.id).toBeTruthy();
    expect(board.slug).toBe(TEST_SLUG);

    // Reachable by slug as well as uuid — the frontend routes on slug.
    const bySlug = await request(app).get(`/boards/${board.slug}`);
    expect(bySlug.status).toBe(200);

    const fetched = await request(app).get(`/boards/${board.id}`);
    expect(fetched.status).toBe(200);

    const updated = await request(app)
      .put(`/boards/${board.id}`)
      .send({ title: "Renamed Board" });
    expect(updated.status).toBeLessThan(300);
  });

  it("appends and removes a card on an existing board", async () => {
    const app = makeApp();
    const template = CARD_TEMPLATES[0]!;

    const added = await request(app)
      .post(`/boards/${TEST_SLUG}/cards`)
      .send({ templateId: template.id });
    expect(added.status).toBe(201);
    expect(added.body.cardId).toBeTruthy();
    expect(added.body.board.cards.length).toBe(1);

    const removed = await request(app).delete(
      `/boards/${TEST_SLUG}/cards/${added.body.cardId}`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.cards.length).toBe(0);
  });

  it("rejects an unknown templateId when adding a card", async () => {
    const res = await request(makeApp())
      .post(`/boards/${TEST_SLUG}/cards`)
      .send({ templateId: "no-such-template" });
    expect(res.status).toBe(400);
  });

  it("requires auth to pin", async () => {
    // makeApp() mounts the router without a session, so pinning must 401
    // rather than silently pinning for a null user.
    const res = await request(makeApp()).post(`/boards/${TEST_SLUG}/pin`);
    expect(res.status).toBe(401);
  });

  it("404s for an unknown board", async () => {
    const res = await request(makeApp()).get("/boards/nope-not-real");
    expect(res.status).toBe(404);
  });
});

describe("cards routes", () => {
  it("lists card templates matching CARD_TEMPLATES", async () => {
    const res = await request(makeApp()).get("/cards");
    expect(res.status).toBe(200);
    const cards = res.body.cards ?? res.body;
    expect(Array.isArray(cards)).toBe(true);
    expect(cards.length).toBe(CARD_TEMPLATES.length);
  });
});
