/**
 * Conversation API — the persistence layer behind Ask Munim's history rail.
 *
 * GET    /api/conversation            — open conversation + messages + first page of the list
 * GET    /api/conversation/threads    — one more page of the list, or a search
 * POST   /api/conversation/threads    — start a new conversation (optionally with context)
 * POST   /api/conversation/:id/resume — open a past conversation
 * PATCH  /api/conversation/:id/pin    — pin/unpin ONE conversation
 * PATCH  /api/conversation/:id/title  — rename ONE conversation
 * DELETE /api/conversation/:id        — delete ONE conversation
 * GET    /api/conversation/:id/export — ONE conversation as markdown
 * DELETE /api/conversation/history    — clear the whole history
 * GET    /api/conversation/export     — whole history as markdown
 * POST   /api/conversation/summarize  — boundary designed, body deferred
 * GET    /api/conversation/memory     — what Munim remembers about the user (durable persona)
 * PUT    /api/conversation/memory     — edit it
 * DELETE /api/conversation/memory     — forget it
 *
 * The per-conversation routes exist because the actions belong to a
 * conversation, not to the history: exporting from a conversation's own menu
 * must produce that conversation, not every conversation the user has ever
 * had. Each one resolves the thread through the caller's conversation, so a
 * guessed uuid reaches nothing.
 *
 * Literal paths are registered before /:id so "history" and "export" are never
 * parsed as ids.
 */
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import {
  appendMessage,
  clearHistory,
  deleteThread,
  exportConversation,
  exportThread,
  getConversation,
  getMessages,
  getOwnedThread,
  getThreadPage,
  isUuid,
  peekActiveThreadId,
  resumeThread,
  setThreadPinned,
  setThreadTitle,
  detachThreadContext,
  startThread,
  type MessageContext,
} from "../conversation-store.js";
import { summarizeTurns } from "../summarize.js";
import { scheduleThreadMemoryFold } from "../persona-memory.js";
import { emptyPersona, normalizePersona, renderPersonaForUser } from "../persona-memory-core.js";
import { clearUserMemory, getUserMemory, saveUserMemory } from "../user-memory-store.js";
import { serviceUnavailableFor } from "../../../lib/service-unavailable.js";

const router = Router();

/** Session user id, or undefined when it isn't a usable uuid. */
function userIdOf(req: Request): string | undefined {
  const id = req.session?.userId;
  return id && isUuid(id) ? id : undefined;
}

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  // ?threadId= — this tab's conversation (per-tab threads); see getConversation.
  const viewThreadId = typeof req.query["threadId"] === "string" && isUuid(req.query["threadId"]) ? req.query["threadId"] : null;
  try {
    return res.json(await getConversation(userId, viewThreadId));
  } catch (err) {
    // Reads are classified exactly like the write above: a database reconnect
    // becomes a retryable 503 the client already knows to retry, and anything
    // unexpected reaches the central handler. Interpolating the raw error into
    // the response turned every transient outage into an opaque 500 carrying
    // driver internals to the browser, which is what left history stuck.
    return next(serviceUnavailableFor("conversation load", err));
  }
});

/**
 * One page of conversation history.
 *
 * The rail loads its first page with the conversation itself and calls this for
 * "load more". `search` is handled HERE rather than by filtering in the browser:
 * with the list paginated, a client-side filter would only ever search the rows
 * that happened to be loaded, which silently turns a whole-history search into a
 * search of the most recent forty conversations.
 */
router.get("/threads", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const cursor = typeof req.query["cursor"] === "string" ? req.query["cursor"] : null;
  const search = typeof req.query["search"] === "string" ? req.query["search"] : null;
  // ?ref=<slug> — only threads whose context is that board (or a tile on it);
  // the board dock's per-board history.
  const ref = typeof req.query["ref"] === "string" ? req.query["ref"] : null;
  const limitRaw = Number(req.query["limit"]);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;

  try {
    return res.json(await getThreadPage(userId, { cursor, search, limit, ref }));
  } catch (err) {
    return next(serviceUnavailableFor("conversation history page", err));
  }
});

router.post("/threads", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const { context, fresh } = req.body as { context?: MessageContext | null; fresh?: unknown };
  // fresh: true — a thread no other caller can be handed, even while the
  // current one is still empty (see startThread). The eval harnesses send it;
  // the web app's New keeps reusing a blank thread rather than littering history.
  const wantsFresh = fresh === true;
  try {
    // The thread being left behind is closed as far as durable memory goes:
    // fold it into the persona in the background (persona-memory.ts) — the
    // one moment per thread that extraction runs.
    const leaving = await peekActiveThreadId(userId);
    const started = await startThread(userId, context ?? null, undefined, { reuseEmpty: !wantsFresh });
    if (leaving && leaving !== started.id) scheduleThreadMemoryFold(userId, leaving);
    // The active snapshot is read after the transition lock is released, so a
    // queued resume may legitimately win before this read. Return the immutable
    // created/reused id as well, letting the client preserve its explicit New
    // intent and reassert it if the snapshot is already stale.
    return res.status(201).json({
      ...(await getConversation(userId)),
      startedThreadId: started.id,
      // Echoed only when honoured, so a harness can tell a server that
      // predates `fresh` (and may still hand out a shared blank thread).
      ...(wantsFresh ? { startedThreadFresh: true } : {}),
    });
  } catch (err) {
    // Let the shared API error boundary classify database reconnects as a safe
    // 503 and log the operation stage instead of turning a transient outage
    // into an opaque 500.
    return next(serviceUnavailableFor("conversation thread start", err));
  }
});

// ── Durable memory: visibility and editing (whatsapp-ask-munim-plan §7.1) ──
// "What do you remember about me?" — the stored persona, both as data (for
// an editor) and rendered (for a plain display). Literal path, so it sits
// above /:id like the others.
router.get("/memory", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  try {
    const stored = await getUserMemory(userId);
    const persona = stored?.persona ?? emptyPersona();
    return res.json({
      persona,
      threadsFolded: stored?.threadsFolded ?? 0,
      updatedAt: stored?.updatedAt ?? null,
      rendered: renderPersonaForUser(persona),
    });
  } catch (err) {
    return next(serviceUnavailableFor("memory load", err));
  }
});

/** Replace the persona with an edited one. Lists are cleaned and capped the
 *  same way a model-produced one is; recentIntents are editable too (a user
 *  may well want to drop "was building a pulse for HSR"). */
router.put("/memory", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  const body = (req.body ?? {}) as { persona?: unknown };
  if (!body.persona || typeof body.persona !== "object") {
    return res.status(400).json({ error: "persona object required" });
  }
  try {
    const persona = normalizePersona(body.persona);
    await saveUserMemory(userId, persona, false);
    return res.json({ persona, rendered: renderPersonaForUser(persona) });
  } catch (err) {
    return next(serviceUnavailableFor("memory save", err));
  }
});

router.delete("/memory", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  try {
    await clearUserMemory(userId);
    return res.json({ persona: emptyPersona(), rendered: renderPersonaForUser(emptyPersona()) });
  } catch (err) {
    return next(serviceUnavailableFor("memory clear", err));
  }
});

// Registered before /:id/resume would be reachable — no literal path collides
// here, but keeping the specific routes above the parameterised one matches
// the ordering discipline the pulse routes already enforce.
router.delete("/history", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  try {
    await clearHistory(userId);
    return res.json(await getConversation(userId));
  } catch (err) {
    return res.status(500).json({ error: `Failed to clear history: ${String(err)}` });
  }
});

router.get("/export", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  try {
    const md = await exportConversation(userId);
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="munim-conversation.md"');
    return res.send(md);
  } catch (err) {
    return res.status(500).json({ error: `Failed to export: ${String(err)}` });
  }
});

/**
 * Summarize & continue (Board Studio ⋮, 31-Aug — fills the boundary the
 * 30-Aug handoff designed): fold the given thread into a short summary and
 * start a FRESH thread (same context) seeded with it as a Munim message. The
 * old thread stays in history untouched — this is "clear context but keep
 * what matters", not deletion. Numbers are deliberately absent from the
 * summary (see summarize-core.ts); the new thread recomputes.
 */
router.post("/summarize", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const threadId = String((req.body as { threadId?: unknown })?.threadId ?? "");
  if (!isUuid(threadId)) return res.status(400).json({ error: "threadId required" });

  try {
    const thread = await getOwnedThread(userId, threadId);
    if (!thread) return res.status(404).json({ error: "Conversation not found" });

    const turns = await getMessages(threadId);
    const summary = await summarizeTurns(turns);
    if (!summary) {
      return res.status(422).json({ error: "Nothing to summarize in this conversation yet" });
    }

    const ctx: MessageContext | null = thread.contextKind
      ? { kind: thread.contextKind, ref: thread.contextRef, label: thread.contextLabel }
      : null;
    const started = await startThread(userId, ctx);
    const seed = `Where we left off (summary of the previous conversation):\n${summary}`;
    await appendMessage(started.id, { role: "munim", text: seed });

    return res.json({ threadId: started.id, summary: seed });
  } catch (err) {
    return next(serviceUnavailableFor("conversation summarize", err));
  }
});

/** Filename-safe slug for the Content-Disposition of a single-conversation export. */
function slugify(title: string): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return s || "conversation";
}

/**
 * ONE conversation as markdown. Distinct from /export, which is the whole
 * history — the download action lives on a conversation, so it must hand back
 * that conversation and nothing else.
 */
router.get("/:id/export", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  try {
    const result = await exportThread(userId, id);
    if (!result) return res.status(404).json({ error: "Conversation not found" });
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="munim-${slugify(result.title)}.md"`,
    );
    return res.send(result.markdown);
  } catch (err) {
    return res.status(500).json({ error: `Failed to export conversation: ${String(err)}` });
  }
});

router.patch("/:id/pin", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  const { pinned } = req.body as { pinned?: unknown };
  if (typeof pinned !== "boolean") {
    return res.status(400).json({ error: "pinned must be a boolean" });
  }

  try {
    if (!(await setThreadPinned(userId, id, pinned))) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    return res.json(await getConversation(userId));
  } catch (err) {
    return res.status(500).json({ error: `Failed to pin conversation: ${String(err)}` });
  }
});

router.patch("/:id/title", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  const { title } = req.body as { title?: unknown };
  const trimmed = typeof title === "string" ? title.trim() : "";
  if (!trimmed) return res.status(400).json({ error: "title must not be empty" });
  if (trimmed.length > 200) return res.status(400).json({ error: "title is too long" });

  try {
    if (!(await setThreadTitle(userId, id, trimmed))) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    return res.json(await getConversation(userId));
  } catch (err) {
    return res.status(500).json({ error: `Failed to rename conversation: ${String(err)}` });
  }
});

/** Detach the thread's context chip. The conversation continues — only
 *  future turns stop carrying the context; history keeps what it had. */
router.delete("/:id/context", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  try {
    if (!(await detachThreadContext(userId, id))) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    return res.json(await getConversation(userId, id));
  } catch (err) {
    return res.status(500).json({ error: `Failed to detach context: ${String(err)}` });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  try {
    if (!(await deleteThread(userId, id))) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    // Re-read rather than echo: deleting the active thread means the next
    // read creates a fresh one, and the client needs that id.
    return res.json(await getConversation(userId));
  } catch (err) {
    return res.status(500).json({ error: `Failed to delete conversation: ${String(err)}` });
  }
});

router.post("/:id/resume", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });

  const id = String(req.params.id);
  if (!isUuid(id)) return res.status(400).json({ error: "invalid thread id" });

  try {
    // Opening a past conversation leaves the current one behind — fold it
    // (background, once; a no-op if it already was). Skipped when the user
    // re-opens the thread they are already on.
    const leaving = await peekActiveThreadId(userId);
    const result = await resumeThread(userId, id);
    if (!result) return res.status(404).json({ error: "Thread not found" });
    if (leaving && leaving !== id) scheduleThreadMemoryFold(userId, leaving);
    return res.json(result);
  } catch (err) {
    // Opening a past conversation is the path the incident hit. Same
    // classification as the read above so the client can retry a transient
    // database failure instead of treating it as a permanent error.
    return next(serviceUnavailableFor("conversation resume", err));
  }
});

export default router;
