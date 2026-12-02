/**
 * Per-conversation route contract.
 *
 * The history rework moved export / pin / delete off the history and onto a
 * single conversation. Two things have to hold for that to be safe, and both
 * are easy to regress:
 *
 *  1. Export from a conversation returns THAT conversation. The bug this
 *     guards against is quietly reusing the whole-history exporter, which
 *     hands the user every conversation they have ever had from a control
 *     that promised one.
 *
 *  2. A thread id is not a capability. Every per-conversation route resolves
 *     the thread through the caller's own conversation, so a valid uuid
 *     belonging to someone else is a 404 and not an edit.
 *
 * Uses throwaway users and cleans up after itself.
 */
import { describe, it, expect, afterEach, beforeAll } from "vitest";
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { db, users, conversation, conversationThread } from "@workspace/db";
import {
  appendMessage,
  exportThread,
  getConversation,
  getThreadPage,
  startThread,
} from "./conversation-store.js";
import conversationRouter from "./routes/conversation.js";
import { ensureConversationSchema, ensureSsoSchema, ensureUserMemorySchema } from "../../lib/ensure-schema.js";

const createdUserIds: string[] = [];

// The startup ensures, as boards.test.ts runs its own: users.brand_id (ensureSsoSchema) and the
// conversation columns are added at boot, not by drizzle push, so a database the API has not
// booted against since they landed fails every insert here.
beforeAll(async () => {
  await ensureSsoSchema();
  await ensureConversationSchema();
  await ensureUserMemorySchema();
});

/** A router with a fixed session user, mimicking the auth middleware. */
function makeApp(userId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId };
    next();
  });
  app.use("/conversation", conversationRouter);
  return app;
}

async function makeUser(tag: string): Promise<string> {
  const [row] = await db
    .insert(users)
    .values({
      email: `conv-test-${tag}-${createdUserIds.length}@example.test`,
      passwordHash: "x",
    })
    .returning({ id: users.id });
  createdUserIds.push(row!.id);
  return row!.id;
}

/** A conversation with one question and one answer in it. */
async function seedThread(userId: string, title: string) {
  const t = await startThread(userId, { kind: "board", ref: "network-pulse", label: title });
  await appendMessage(t.id, { role: "user", text: `Question about ${title}` });
  await appendMessage(t.id, { role: "munim", text: `Answer about ${title}` });
  return t;
}

afterEach(async () => {
  if (createdUserIds.length === 0) return;
  // conversation → thread → message all cascade from the user row.
  await db.delete(users).where(inArray(users.id, createdUserIds));
  createdUserIds.length = 0;
});

describe("export is scoped to one conversation", () => {
  it("returns only the requested conversation, not the whole history", async () => {
    const userId = await makeUser("export");
    const first = await seedThread(userId, "Alpha Board");
    const second = await seedThread(userId, "Beta Board");

    const res = await request(makeApp(userId)).get(`/conversation/${second.id}/export`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/markdown");

    // The one asked for is present; the other must not leak in.
    expect(res.text).toContain("Beta Board");
    expect(res.text).toContain("Answer about Beta Board");
    expect(res.text).not.toContain("Alpha Board");
    expect(res.text).not.toContain("Answer about Alpha Board");

    // And the sibling still exists — export is not destructive.
    expect(await exportThread(userId, first.id)).toBeDefined();
  });

  it("names the download after the conversation", async () => {
    const userId = await makeUser("filename");
    const t = await seedThread(userId, "Store Intelligence");

    const res = await request(makeApp(userId)).get(`/conversation/${t.id}/export`);
    expect(res.headers["content-disposition"]).toContain("store-intelligence");
  });
});

describe("a thread id is not a capability", () => {
  it("refuses to export, pin or delete another user's conversation", async () => {
    const owner = await makeUser("owner");
    const stranger = await makeUser("stranger");
    const t = await seedThread(owner, "Private Board");

    const app = makeApp(stranger);

    expect((await request(app).get(`/conversation/${t.id}/export`)).status).toBe(404);
    expect(
      (await request(app).patch(`/conversation/${t.id}/pin`).send({ pinned: true })).status,
    ).toBe(404);
    expect(
      (await request(app).patch(`/conversation/${t.id}/title`).send({ title: "Hijacked" })).status,
    ).toBe(404);
    expect((await request(app).delete(`/conversation/${t.id}`)).status).toBe(404);

    // Untouched: still present, still unpinned, still the owner's title.
    // (seedThread's first message overwrites the ctx-label title with the
    // question text — see the "auto-titling" comment on appendMessage.)
    const [after] = await db
      .select()
      .from(conversationThread)
      .where(eq(conversationThread.id, t.id));
    expect(after).toBeDefined();
    expect(after!.pinned).toBe(false);
    expect(after!.title).toBe("Question about Private Board");
  });

  it("rejects a malformed id with 400 rather than reaching Postgres", async () => {
    const userId = await makeUser("malformed");
    const app = makeApp(userId);

    expect((await request(app).get("/conversation/not-a-uuid/export")).status).toBe(400);
    expect((await request(app).delete("/conversation/not-a-uuid")).status).toBe(400);
    expect(
      (await request(app).patch("/conversation/not-a-uuid/pin").send({ pinned: true })).status,
    ).toBe(400);
    expect(
      (await request(app).patch("/conversation/not-a-uuid/title").send({ title: "New name" })).status,
    ).toBe(400);
  });
});

describe("renaming acts on one conversation", () => {
  it("renames without touching siblings", async () => {
    const userId = await makeUser("rename");
    const a = await seedThread(userId, "Kept Board");
    const b = await seedThread(userId, "Other Board");
    const app = makeApp(userId);

    const res = await request(app).patch(`/conversation/${a.id}/title`).send({ title: "  Renamed  " });
    expect(res.status).toBe(200);

    const state = await getConversation(userId);
    // Trimmed: a pasted title with stray whitespace shouldn't display it.
    expect(state.threads.find((t) => t.id === a.id)?.title).toBe("Renamed");
    expect(state.threads.find((t) => t.id === b.id)?.title).toBe("Question about Other Board");
  });

  it("rejects an empty or overlong title", async () => {
    const userId = await makeUser("rename-validation");
    const t = await seedThread(userId, "Validated Board");
    const app = makeApp(userId);

    expect((await request(app).patch(`/conversation/${t.id}/title`).send({ title: "   " })).status).toBe(400);
    expect(
      (await request(app).patch(`/conversation/${t.id}/title`).send({ title: "x".repeat(201) })).status,
    ).toBe(400);
  });

  it("suffixes a rename that collides with a sibling's title", async () => {
    const userId = await makeUser("rename-collision");
    const a = await seedThread(userId, "First Board");
    const b = await seedThread(userId, "Second Board");
    const app = makeApp(userId);

    const res = await request(app)
      .patch(`/conversation/${b.id}/title`)
      .send({ title: "Question about First Board" });
    expect(res.status).toBe(200);

    const state = await getConversation(userId);
    expect(state.threads.find((t) => t.id === a.id)?.title).toBe("Question about First Board");
    expect(state.threads.find((t) => t.id === b.id)?.title).toBe("Question about First Board (2)");
  });

  it("renaming a thread back to its own current title is a no-op, not a self-collision", async () => {
    const userId = await makeUser("rename-noop");
    const t = await seedThread(userId, "Idempotent Board");
    const app = makeApp(userId);

    const res = await request(app)
      .patch(`/conversation/${t.id}/title`)
      .send({ title: "Question about Idempotent Board" });
    expect(res.status).toBe(200);

    expect(
      (await getConversation(userId)).threads.find((x) => x.id === t.id)?.title,
    ).toBe("Question about Idempotent Board");
  });
});

describe("auto-titling keeps titles unique per account", () => {
  it("suffixes a repeated first-question title rather than colliding", async () => {
    const userId = await makeUser("dedup-auto");
    const a = await seedThread(userId, "Repeated Ask");
    const b = await seedThread(userId, "Repeated Ask");

    const state = await getConversation(userId);
    expect(state.threads.find((t) => t.id === a.id)?.title).toBe("Question about Repeated Ask");
    expect(state.threads.find((t) => t.id === b.id)?.title).toBe("Question about Repeated Ask (2)");
  });

  it("does not dedupe across different accounts", async () => {
    const userA = await makeUser("dedup-scope-a");
    const userB = await makeUser("dedup-scope-b");
    const a = await seedThread(userA, "Shared Phrasing");
    const b = await seedThread(userB, "Shared Phrasing");

    expect(
      (await getConversation(userA)).threads.find((t) => t.id === a.id)?.title,
    ).toBe("Question about Shared Phrasing");
    expect(
      (await getConversation(userB)).threads.find((t) => t.id === b.id)?.title,
    ).toBe("Question about Shared Phrasing");
  });
});

describe("pin and delete act on one conversation", () => {
  it("pins and unpins without touching siblings", async () => {
    const userId = await makeUser("pin");
    const a = await seedThread(userId, "Kept Board");
    const b = await seedThread(userId, "Other Board");
    const app = makeApp(userId);

    const pinned = await request(app).patch(`/conversation/${a.id}/pin`).send({ pinned: true });
    expect(pinned.status).toBe(200);

    const state = await getConversation(userId);
    expect(state.threads.find((t) => t.id === a.id)?.pinned).toBe(true);
    expect(state.threads.find((t) => t.id === b.id)?.pinned).toBe(false);

    const unpinned = await request(app).patch(`/conversation/${a.id}/pin`).send({ pinned: false });
    expect(unpinned.status).toBe(200);
    expect((await getConversation(userId)).threads.find((t) => t.id === a.id)?.pinned).toBe(false);
  });

  it("requires pinned to be a boolean", async () => {
    const userId = await makeUser("pin-validation");
    const t = await seedThread(userId, "Validated Board");

    const res = await request(makeApp(userId)).patch(`/conversation/${t.id}/pin`).send({ pinned: "yes" });
    expect(res.status).toBe(400);
  });

  it("deletes one conversation and leaves the rest", async () => {
    const userId = await makeUser("delete");
    const doomed = await seedThread(userId, "Doomed Board");
    const kept = await seedThread(userId, "Surviving Board");

    const res = await request(makeApp(userId)).delete(`/conversation/${doomed.id}`);
    expect(res.status).toBe(200);

    const ids = (res.body.threads as { id: string }[]).map((t) => t.id);
    expect(ids).not.toContain(doomed.id);
    expect(ids).toContain(kept.id);

    // The conversation row itself survives — only the thread went.
    const rows = await db.select().from(conversation).where(eq(conversation.userId, userId));
    expect(rows).toHaveLength(1);
  });

  it("leaves a usable active conversation after deleting the open one", async () => {
    const userId = await makeUser("delete-active");
    const open = await seedThread(userId, "Open Board");

    const res = await request(makeApp(userId)).delete(`/conversation/${open.id}`);
    expect(res.status).toBe(200);
    // A fresh active thread is created on read, so the page has somewhere to
    // land rather than pointing at a deleted id.
    expect(res.body.activeThreadId).toBeTruthy();
    expect(res.body.activeThreadId).not.toBe(open.id);
  });
});

describe("ordering reflects messages, not views", () => {
  it("opening a conversation does not move it up the list", async () => {
    const userId = await makeUser("reorder");
    const older = await seedThread(userId, "Older Board");
    const newer = await seedThread(userId, "Newer Board");

    const before = (await getConversation(userId)).threads.find((t) => t.id === older.id)!;

    // Merely reading it must not relabel it "just now". Ordering is by
    // lastMessageAt, so bumping on open meant browsing history reordered it.
    const res = await request(makeApp(userId)).post(`/conversation/${older.id}/resume`);
    expect(res.status).toBe(200);

    const after = (await getConversation(userId)).threads.find((t) => t.id === older.id)!;
    expect(after.lastMessageAt).toBe(before.lastMessageAt);

    // And it is still second, behind the genuinely newer conversation.
    // Track by id: the first question claims the display title, so seeded
    // labels are not stable markers.
    const order = (await getConversation(userId)).threads.map((t) => t.id);
    expect(order).toContain(newer.id);
    expect(order).toContain(older.id);
    expect(order.indexOf(newer.id)).toBeLessThan(order.indexOf(older.id));
  });

  it("adding a message does move it up", async () => {
    const userId = await makeUser("reorder-msg");
    const first = await seedThread(userId, "First Board");
    const second = await seedThread(userId, "Second Board");

    await appendMessage(first.id, { role: "user", text: "a genuinely new message" });

    const order = (await getConversation(userId)).threads.map((t) => t.id);
    expect(order).toContain(first.id);
    expect(order).toContain(second.id);
    expect(order.indexOf(first.id)).toBeLessThan(order.indexOf(second.id));
  });
});

describe("history list", () => {
  it("carries pinned state and a preview for scanning", async () => {
    const userId = await makeUser("summary");
    const t = await seedThread(userId, "Preview Board");
    await request(makeApp(userId)).patch(`/conversation/${t.id}/pin`).send({ pinned: true });

    const summary = (await getConversation(userId)).threads.find((x) => x.id === t.id);
    expect(summary).toBeDefined();
    expect(summary!.pinned).toBe(true);
    expect(summary!.messageCount).toBe(2);
    // Preview is the LAST message, which is what makes the row scannable.
    expect(summary!.preview).toContain("Answer about Preview Board");
  });

  it("round-trips chart answers without changing their visual payload", async () => {
    const userId = await makeUser("chart-history");
    const thread = await startThread(userId, null);
    const answer = {
      answer: "Daily sales rose across the week.",
      answerType: "chart",
      chartType: "line",
      chartData: [
        { label: "2026-08-01", value: 1200 },
        { label: "2026-08-02", value: 1450 },
      ],
      tableData: null,
    };

    await appendMessage(thread.id, {
      role: "munim",
      text: answer.answer,
      answer,
    });

    const resumed = await request(makeApp(userId)).post(`/conversation/${thread.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.messages[0].answer).toEqual(answer);
  });
});

describe("starting a thread", () => {
  it("returns the immutable started thread id alongside the active snapshot", async () => {
    const userId = await makeUser("started-thread-id");
    await seedThread(userId, "Existing Thread");

    const res = await request(makeApp(userId)).post("/conversation/threads").send({ context: null });

    expect(res.status).toBe(201);
    expect(res.body.startedThreadId).toBeTruthy();
    // Empty threads are intentionally omitted from the history list; this
    // immutable id is how the client can retain New intent despite that.
    expect(res.body.activeThreadId).toBe(res.body.startedThreadId);
  });

  it("lets the client reassert the started id after a queued resume wins", async () => {
    const userId = await makeUser("started-thread-reassert");
    const existing = await seedThread(userId, "Existing Thread");
    const app = makeApp(userId);

    // This models the endpoint interleaving: New creates N, then a resume
    // already queued behind its transaction makes A active before the client
    // receives or acts on the response.
    const created = await request(app).post("/conversation/threads").send({ context: null });
    const startedThreadId = String(created.body.startedThreadId);
    await request(app).post(`/conversation/${existing.id}/resume`);

    expect((await getConversation(userId)).activeThreadId).toBe(existing.id);

    // The client uses startedThreadId — not the possibly stale active snapshot
    // — to restore its explicit New destination.
    const restored = await request(app).post(`/conversation/${startedThreadId}/resume`);
    expect(restored.status).toBe(200);
    expect(restored.body.activeThreadId).toBe(startedThreadId);
  });
});

/**
 * Race-condition coverage for conversation switching (Task #140).
 *
 * Two scenarios the UI fix addresses:
 *  1. Concurrent A+B resumes: the server's FOR UPDATE lock serialises them;
 *     no constraint violation occurs and a valid thread ends up active.
 *  2. Sequential A→B resumes: B is unambiguously active after both settle —
 *     the server-side last-writer-wins behaviour that the client's
 *     last-selection-wins retry logic mirrors.
 *  3. Resuming an empty thread: the response carries 0 messages, giving the
 *     client the isEmpty=true signal it needs to render starter cards instead
 *     of a blank panel.
 */
describe("resume under concurrent and sequential load", () => {
  it("creates only one conversation when the initial load and new-thread action arrive together", async () => {
    const userId = await makeUser("initial-load-race");

    await Promise.all([
      getConversation(userId),
      startThread(userId, null),
    ]);

    const rows = await db
      .select({ id: conversation.id })
      .from(conversation)
      .where(eq(conversation.userId, userId));
    expect(rows).toHaveLength(1);
  });

  it("two simultaneous resumes leave exactly one thread active with no constraint error", async () => {
    const userId = await makeUser("concurrent-resume");
    const a = await seedThread(userId, "Thread A");
    const b = await seedThread(userId, "Thread B");
    const app = makeApp(userId);

    // Fire both in the same event-loop tick — the DB transaction serialises
    // them via FOR UPDATE on the conversation row.
    const [ra, rb] = await Promise.all([
      request(app).post(`/conversation/${a.id}/resume`),
      request(app).post(`/conversation/${b.id}/resume`),
    ]);

    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);

    // After both settle, exactly one of the two threads is active.
    const after = await getConversation(userId);
    expect([a.id, b.id]).toContain(after.activeThreadId);
  });

  it("sequential A→B resumes: B is active after both complete", async () => {
    const userId = await makeUser("sequential-resume");
    const a = await seedThread(userId, "Thread A");
    const b = await seedThread(userId, "Thread B");
    const app = makeApp(userId);

    // A finishes first, then B — the client's last-selection-wins retry fires
    // in this same order, so the server must honour the final request.
    await request(app).post(`/conversation/${a.id}/resume`);
    const res = await request(app).post(`/conversation/${b.id}/resume`);

    expect(res.status).toBe(200);
    expect(res.body.activeThreadId).toBe(b.id);
  });

  it("resuming an empty thread returns 0 messages so the client renders starter cards", async () => {
    const userId = await makeUser("empty-thread-resume");
    // Seed a populated thread then create a fresh empty one.
    const populated = await seedThread(userId, "Populated Thread");
    const empty = await startThread(userId, null);
    const app = makeApp(userId);

    // Navigate populated → empty (the A→B scenario where B has no content).
    await request(app).post(`/conversation/${populated.id}/resume`);
    const res = await request(app).post(`/conversation/${empty.id}/resume`);

    expect(res.status).toBe(200);
    expect(res.body.activeThreadId).toBe(empty.id);
    // Zero messages: isEmpty = (messages.length === 0 && !askInThisThread && !errInThisThread)
    // will be true, so the EmptyState / starter cards are shown, not a blank panel.
    expect(res.body.messages).toHaveLength(0);
  });
});

describe("history is bounded and searchable", () => {
  /**
   * The list used to be unbounded: every read returned every thread the user
   * had, with a count and preview computed for each. On a real account that had
   * reached 293 threads a single read was ~150 KB and 0.5-1.7s warm, and
   * resumeThread paid it again on every history click. These guard the bound.
   */
  it("returns one page and a cursor, not the whole history", async () => {
    const userId = await makeUser("paged");
    for (let i = 0; i < 5; i++) await seedThread(userId, `Conversation ${i}`);

    const page = await getThreadPage(userId, { limit: 2 });
    expect(page.threads).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeTruthy();
  });

  it("walks every conversation exactly once across pages", async () => {
    const userId = await makeUser("walk");
    for (let i = 0; i < 5; i++) await seedThread(userId, `Conversation ${i}`);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await getThreadPage(userId, { limit: 2, cursor });
      for (const t of page.threads) {
        // A keyset cursor that mis-compares its tiebreak silently repeats or
        // skips rows at page boundaries, which is invisible until someone
        // scrolls. Assert on identity, not just on the count.
        expect(seen.has(t.id)).toBe(false);
        seen.add(t.id);
      }
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);

    expect(seen.size).toBe(5);
  });

  it("keeps pinned conversations on the first page", async () => {
    const userId = await makeUser("pinned");
    const first = await seedThread(userId, "Oldest and pinned");
    for (let i = 0; i < 4; i++) await seedThread(userId, `Newer ${i}`);
    await request(makeApp(userId)).patch(`/conversation/${first.id}/pin`).send({ pinned: true });

    const page = await getThreadPage(userId, { limit: 2 });
    expect(page.threads[0]?.id).toBe(first.id);
  });

  it("searches the whole history, not just the first page", async () => {
    const userId = await makeUser("search");
    await seedThread(userId, "Needle in the stack");
    for (let i = 0; i < 5; i++) await seedThread(userId, `Filler ${i}`);

    // The needle is the OLDEST, so it is off page one by construction.
    const firstPage = await getThreadPage(userId, { limit: 2 });
    expect(firstPage.threads.some((t) => t.title.includes("Needle"))).toBe(false);

    const found = await getThreadPage(userId, { limit: 2, search: "Needle" });
    expect(found.threads).toHaveLength(1);
    expect(found.threads[0]?.title).toContain("Needle");
  });

  it("counts and previews describe the row they are attached to", async () => {
    const userId = await makeUser("counts");
    await seedThread(userId, "Only conversation");

    const page = await getThreadPage(userId, { limit: 10 });
    expect(page.threads[0]?.messageCount).toBe(2);
    expect(page.threads[0]?.preview).toContain("Answer about");
  });

  it("resuming does not re-send the history list", async () => {
    const userId = await makeUser("light");
    const a = await seedThread(userId, "First");
    await seedThread(userId, "Second");

    const res = await request(makeApp(userId)).post(`/conversation/${a.id}/resume`);
    expect(res.status).toBe(200);
    expect(res.body.activeThreadId).toBe(a.id);
    expect(res.body.messages).toHaveLength(2);
    // Absent means "unchanged" — the client keeps the list it already has.
    expect(res.body.threads).toBeUndefined();
  });

  it("rejects a malformed cursor instead of serving the wrong page", async () => {
    const userId = await makeUser("badcursor");
    for (let i = 0; i < 3; i++) await seedThread(userId, `Conversation ${i}`);

    // A cursor that cannot be decoded must fall back to the first page rather
    // than reaching the database with nonsense or throwing a 500 at the rail.
    const res = await request(makeApp(userId)).get("/conversation/threads?cursor=not-a-cursor");
    expect(res.status).toBe(200);
    expect(res.body.threads.length).toBe(3);
  });
});
