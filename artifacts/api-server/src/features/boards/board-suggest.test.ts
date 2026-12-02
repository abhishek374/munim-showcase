/**
 * POST /api/boards/suggest and suggestBoardTargets — the board picker's
 * ranking (board-picker design §2.2): named in the question › the
 * conversation's origin board › most similar ask-added tiles › pinned › WIP.
 *
 * No database: the board store is mocked with a fixture that applies the REAL
 * access rule (board-access.ts accessFor) per requesting user, so "a private
 * board is hidden from other users" is asserted through the same rule
 * listBoards / getBoardDetail apply in production.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { accessFor } from "./board-access.js";

const mocks = vi.hoisted(() => ({ listBoards: vi.fn(), getBoardDetail: vi.fn() }));

vi.mock("./board-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./board-store.js")>();
  return { ...actual, listBoards: mocks.listBoards, getBoardDetail: mocks.getBoardDetail };
});

import boardsRouter from "./routes/boards.js";
import {
  SIMILAR_CANDIDATE_CAP,
  suggestBoardTargets,
  type BoardTargetDeps,
  type BoardTargetRow,
} from "../ask/card-proposals.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";

function tile(cardId: string, title: string, sourceQuestion: string, columns: string[] = []) {
  return {
    cardId,
    title,
    answer: {
      ...(columns.length ? { tableData: [Object.fromEntries(columns.map((c) => [c, "1"]))] } : {}),
      boardCard: { spec: { sourceQuestion } },
    },
  };
}

/** owner "*" = editable by whoever asks (a shared board the requester owns, for the fixture). */
interface FixtureBoard {
  id: string;
  slug: string;
  title: string;
  owner: string | "*";
  visibility: "public" | "private";
  pinnedBy: string[];
  createdAt: string;
  cards: ReturnType<typeof tile>[];
}

const NET_SALES_Q = "net sales by store last 7 days";

const BOARDS: FixtureBoard[] = [
  { id: "b-wip", slug: "wip", title: "WIP", owner: "*", visibility: "public", pinnedBy: [], createdAt: "2026-01-01", cards: [] },
  {
    id: "b-sales",
    slug: "network-pulse",
    title: "Sales Deep Dive",
    owner: "*",
    visibility: "public",
    pinnedBy: [],
    createdAt: "2026-02-01",
    cards: [tile("c1", "Store sales ranking", NET_SALES_Q, ["Store", "Net Sales"])],
  },
  {
    id: "b-inv",
    slug: "inventory",
    title: "Inventory & Cash",
    owner: "*",
    visibility: "public",
    pinnedBy: [A, B],
    createdAt: "2026-02-02",
    cards: [tile("c2", "Stock cover by category", "stock cover by category", ["Category", "Cover"])],
  },
  {
    id: "b-festive",
    slug: "festive",
    title: "Festive Hampers",
    owner: A,
    visibility: "private",
    pinnedBy: [],
    createdAt: "2026-03-01",
    cards: [
      tile("c3", "Net sales by store", NET_SALES_Q, ["Store", "Net Sales"]),
      tile("c4", "Net sales by store · 7 days", NET_SALES_Q, ["Store", "Net Sales"]),
    ],
  },
  {
    // Shared but read-only for A and B (C owns it): never a target.
    id: "b-corp",
    slug: "corporate",
    title: "Corporate Orders",
    owner: C,
    visibility: "public",
    pinnedBy: [A],
    createdAt: "2026-03-02",
    cards: [tile("c5", "Net sales by store", NET_SALES_Q, ["Store", "Net Sales"])],
  },
  { id: "b-web", slug: "web-flow", title: "Web Flow", owner: "*", visibility: "public", pinnedBy: [], createdAt: "2026-01-15", cards: [] },
];

function rowFor(b: FixtureBoard, userId: string | undefined) {
  return { ownerUserId: b.owner === "*" ? (userId ?? null) : b.owner, visibility: b.visibility };
}

async function fakeListBoards({ userId }: { userId?: string }) {
  const visible = BOARDS.filter((b) => accessFor(rowFor(b, userId), userId, false).canView);
  return {
    boards: visible.map(
      (b, order): BoardTargetRow => ({
        id: b.id,
        slug: b.slug,
        title: b.title,
        isPinned: Boolean(userId && b.pinnedBy.includes(userId)),
        canEdit: accessFor(rowFor(b, userId), userId, false).canEdit,
        cardCount: b.cards.length,
        createdAt: b.createdAt,
        order,
      }),
    ),
    pinnedCount: 0,
    totalCount: visible.length,
  };
}

async function fakeGetBoardDetail(idOrSlug: string, userId?: string) {
  const b = BOARDS.find((x) => x.slug === idOrSlug || x.id === idOrSlug);
  if (!b || !accessFor(rowFor(b, userId), userId, false).canView) return undefined;
  return { id: b.id, slug: b.slug, title: b.title, cards: b.cards };
}

function makeApp(userId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId };
    next();
  });
  app.use("/boards", boardsRouter);
  return app;
}

const CARD = { title: "Net sales by store · 7 days", sourceQuestion: "Net sales by store, last 7 days", tableData: [{ Store: "A", "Net Sales": "1" }] };

beforeEach(() => {
  mocks.listBoards.mockReset().mockImplementation(fakeListBoards);
  mocks.getBoardDetail.mockReset().mockImplementation(fakeGetBoardDetail);
});

describe("POST /boards/suggest", () => {
  it("400s without a card title", async () => {
    const res = await request(makeApp(A)).post("/boards/suggest").send({ cardSpec: {} });
    expect(res.status).toBe(400);
  });

  it("ranks the boards holding similar tiles above a pinned board with none, then pinned, then WIP — each once", async () => {
    const res = await request(makeApp(A)).post("/boards/suggest").send({ cardSpec: CARD, question: CARD.sourceQuestion });
    expect(res.status).toBe(200);
    const s = res.body.suggestions as { slug: string; reasonKind: string; reason: string; score: number }[];
    const slugs = s.map((x) => x.slug);
    expect(slugs.slice(0, 2)).toEqual(["festive", "network-pulse"]);
    expect(s[0]).toMatchObject({ reasonKind: "similar", reason: "2 similar tiles" });
    expect(s[1]).toMatchObject({ reasonKind: "similar", reason: 'close to "Store sales ranking"' });
    expect(s.find((x) => x.slug === "inventory")).toMatchObject({ reasonKind: "pinned", reason: "pinned" });
    expect(slugs.indexOf("inventory")).toBeGreaterThan(1);
    expect(s.at(-1)).toMatchObject({ slug: "wip", reasonKind: "wip", reason: "your working board" });
    expect(new Set(slugs).size).toBe(slugs.length);
    // Read-only shared board: similar and pinned, still never a target.
    expect(slugs).not.toContain("corporate");
    // The route asks the store AS the requesting user.
    expect(mocks.listBoards).toHaveBeenCalledWith({ userId: A });
    expect(mocks.getBoardDetail.mock.calls.every((c) => c[1] === A)).toBe(true);
  });

  it("hides a private board from every user but its owner", async () => {
    const res = await request(makeApp(B)).post("/boards/suggest").send({ cardSpec: CARD, question: CARD.sourceQuestion });
    expect(res.status).toBe(200);
    const slugs = (res.body.suggestions as { slug: string }[]).map((x) => x.slug);
    expect(slugs).not.toContain("festive");
    expect(slugs[0]).toBe("network-pulse");
    expect(mocks.getBoardDetail.mock.calls.some((c) => c[0] === "festive")).toBe(false);
  });

  it("puts the board named in the question first, then the conversation's origin board", async () => {
    const res = await request(makeApp(A))
      .post("/boards/suggest")
      .send({ cardSpec: CARD, question: "add this to Inventory & Cash", context: { kind: "tile", ref: "web-flow:5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e" } });
    const s = res.body.suggestions as { slug: string; reasonKind: string; reason: string }[];
    expect(s[0]).toMatchObject({ slug: "inventory", reasonKind: "named", reason: "named in your question" });
    expect(s[1]).toMatchObject({ slug: "web-flow", reasonKind: "origin", reason: "you came from this board" });
    // The on-demand path still scores similarity below them.
    expect(s[2]).toMatchObject({ slug: "festive", reasonKind: "similar" });
  });
});

describe("suggestBoardTargets — cost guards", () => {
  const deps = (): BoardTargetDeps => ({ listBoards: fakeListBoards, getBoardDetail: mocks.getBoardDetail });

  it("at answer time, a named board decides rank 1 and no board is read for similarity", async () => {
    const out = await suggestBoardTargets(
      { userId: A, spec: CARD, question: "put this on Sales Deep Dive", scoreSimilar: "unless-decided" },
      deps(),
    );
    expect(out[0]).toMatchObject({ slug: "network-pulse", reasonKind: "named" });
    expect(mocks.getBoardDetail).not.toHaveBeenCalled();
  });

  it(`reads at most ${SIMILAR_CANDIDATE_CAP} boards however many hold tiles`, async () => {
    const many: BoardTargetRow[] = Array.from({ length: 30 }, (_, i) => ({
      id: `m${i}`,
      slug: `m${i}`,
      title: `Board ${i}`,
      isPinned: false,
      canEdit: true,
      cardCount: 1,
      createdAt: `2026-04-${String((i % 28) + 1).padStart(2, "0")}`,
      order: i,
    }));
    const detail = vi.fn(async () => ({ cards: [] }));
    await suggestBoardTargets(
      { userId: A, spec: CARD, question: CARD.sourceQuestion },
      { listBoards: async () => ({ boards: many }), getBoardDetail: detail as unknown as BoardTargetDeps["getBoardDetail"] },
    );
    expect(detail.mock.calls.length).toBe(SIMILAR_CANDIDATE_CAP);
  });
});
