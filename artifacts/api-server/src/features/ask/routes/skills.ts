/**
 * User skills — the composer + menu's Skills list.
 *
 * A skill is a saved, named instruction ({name, prompt}) the user replays
 * from the Ask composer. Two scopes: "user" (the creator's own) and "global"
 * (visible to every account — seeded/admin-promoted; creation from this
 * route is always scope "user"). /skillify turns the current thread's asks
 * into a draft via one LLM call, saves it, and returns it.
 */
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { and, eq, or, desc } from "drizzle-orm";
import { db, userSkill } from "@workspace/db";
import { getMessages, getOwnedThread } from "../conversation-store.js";
import { skillFromTurns } from "../skillify.js";

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userIdOf(req: Request): string | undefined {
  const id = req.session?.userId;
  return id && UUID_RE.test(id) ? id : undefined;
}

/** The user's own skills plus the global set, newest first. */
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  try {
    const rows = await db
      .select()
      .from(userSkill)
      .where(or(eq(userSkill.userId, userId), eq(userSkill.scope, "global")))
      .orderBy(desc(userSkill.createdAt));
    return res.json({
      skills: rows.map((r) => ({
        id: r.id,
        name: r.name,
        prompt: r.prompt,
        scope: r.scope,
        own: r.userId === userId,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

/** Save a skill by hand (the + menu's manual path). Always scope "user". */
router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim().slice(0, 2000) : "";
  if (!name || !prompt) return res.status(400).json({ error: "name and prompt are required" });
  try {
    const [row] = await db
      .insert(userSkill)
      .values({ userId, name, prompt, scope: "user" })
      .returning();
    return res.status(201).json({ id: row!.id, name: row!.name, prompt: row!.prompt, scope: row!.scope, own: true });
  } catch (err) {
    return next(err);
  }
});

/**
 * /skillify: compress the thread's asks into a skill and save it. 422 when
 * the thread has nothing worth saving — never an invented skill.
 */
router.post("/skillify", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  const threadId = typeof req.body?.threadId === "string" ? req.body.threadId : "";
  if (!UUID_RE.test(threadId)) return res.status(400).json({ error: "threadId required" });
  const nameOverride = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
  try {
    const thread = await getOwnedThread(userId, threadId);
    if (!thread) return res.status(404).json({ error: "Thread not found" });
    const messages = await getMessages(threadId);
    const draft = await skillFromTurns(messages, nameOverride || undefined);
    if (!draft) {
      return res.status(422).json({ error: "Nothing in this conversation to turn into a skill yet — ask for something first." });
    }
    const [row] = await db
      .insert(userSkill)
      .values({ userId, name: draft.name, prompt: draft.prompt, scope: "user", sourceThreadId: threadId })
      .returning();
    return res.status(201).json({ id: row!.id, name: row!.name, prompt: row!.prompt, scope: row!.scope, own: true });
  } catch (err) {
    return next(err);
  }
});

/** Delete your own skill. Global skills are not deletable from here. */
router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  const userId = userIdOf(req);
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  const id = String(req.params["id"] ?? "");
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid skill id" });
  try {
    const deleted = await db
      .delete(userSkill)
      .where(and(eq(userSkill.id, id), eq(userSkill.userId, userId), eq(userSkill.scope, "user")))
      .returning({ id: userSkill.id });
    if (!deleted.length) return res.status(404).json({ error: "Skill not found" });
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

export default router;
