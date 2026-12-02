/**
 * Conversation persistence for Ask Munim.
 *
 * The model the v2 design specifies: ONE perpetual conversation per user,
 * segmented into threads. Opening Ask plain continues the current thread;
 * arriving with a context (from a board/tile/pulse ask icon) starts a NEW
 * thread carrying that context and rolls the previous one into history.
 *
 * Per brand (schema 43): every thread carries the brand it was created under
 * (client_id), and every read and write here is scoped to the REQUEST's brand
 * (lib/brand-context.ts, set by requireAuth or the WhatsApp DM handler). A user
 * who switches brand sees only that brand's history, active thread and
 * by-id lookups; a thread id from the other brand reaches nothing. The
 * conversation row itself stays one per user — see lib/db's schema comment.
 */
import { and, asc, desc, eq, like, ne, or, sql } from "drizzle-orm";
import {
  db,
  conversation,
  conversationThread,
  conversationMessage,
  type ConversationThread,
} from "@workspace/db";
import { brandClientId } from "../../lib/brand-context.js";

export interface MessageContext {
  kind: string;
  ref?: string | null;
  label?: string | null;
}

export interface AttachmentMeta {
  /** Object-storage path (private). */
  objectPath: string;
  /** Original filename. */
  name: string;
  mimeType: string;
  /** Byte size of the original file. */
  size: number;
}

export interface StoredMessage {
  id: string;
  role: string;
  text: string;
  context: MessageContext | null;
  answer: unknown;
  attachments: AttachmentMeta[];
  /** Message this one replies to, if the user used the "Reply" affordance
   *  (web) or a native quoted reply (WhatsApp). Null for an ordinary turn. */
  replyToMessageId: string | null;
  createdAt: string;
}

export interface ThreadSummary {
  id: string;
  title: string;
  summary: string | null;
  context: MessageContext | null;
  isActive: boolean;
  pinned: boolean;
  startedAt: string;
  lastMessageAt: string;
  messageCount: number;
  /** First words of the last message — lets the list be scanned without opening. */
  preview: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string): boolean => UUID_RE.test(v);

/**
 * A database handle: either the pooled `db` or an open transaction `tx`.
 *
 * Conversation reads make several queries in sequence. Run on the bare pool,
 * each query CHECKS OUT ITS OWN CONNECTION, so a read paid the pool's
 * acquisition wait once per query — and `connectionTimeoutMillis` is 10s, so
 * six sequential acquisitions under pool exhaustion produced a ~40s request
 * that still "succeeded". Threading one executor lets a whole read run on a
 * SINGLE connection: the acquisition wait is paid once, not per query.
 *
 * `Tx` is derived from `db.transaction` itself so it always matches the driver.
 */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Executor = typeof db | Tx;

/**
 * Bound each statement so a pathological query cannot hold a connection open
 * indefinitely. SET LOCAL scopes it to this transaction only. Generous (8s):
 * these queries run in well under a second normally, so only a genuinely stuck
 * statement trips it — and when it does it aborts, releasing the connection and
 * surfacing the retryable 503 the routes already classify, instead of a
 * connection pinned for the full request.
 */
async function boundStatements(tx: Tx): Promise<void> {
  await tx.execute(sql`SET LOCAL statement_timeout = 8000`);
}

/**
 * Where a user's threads live for the request's brand: their conversation row
 * and the brand's client_id. Every thread query filters on BOTH (`inScope`).
 */
interface Scope {
  conversationId: string;
  clientId: string;
}

/** The thread predicate for a scope — conversation AND brand. */
function inScope(scope: Scope) {
  return and(
    eq(conversationThread.conversationId, scope.conversationId),
    eq(conversationThread.clientId, scope.clientId),
  )!;
}

/** The scope of an existing thread row (its own conversation and brand). */
function scopeOfThread(t: { conversationId: string; clientId: string }): Scope {
  return { conversationId: t.conversationId, clientId: t.clientId };
}

/** The user's conversation for the REQUEST's brand, created on first use. */
async function getScope(userId: string, exec: Executor = db): Promise<Scope> {
  return { conversationId: await getOrCreateConversation(userId, exec), clientId: brandClientId() };
}

/** The user's conversation row, created on first use. */
async function getOrCreateConversation(userId: string, exec: Executor = db): Promise<string> {
  // Do not read and then insert: GET /api/conversation and a new-thread
  // action can arrive together on a fresh account. Both requests used to see
  // no row and race on conversation_user_unique, making every later thread
  // action look unreliable even though the database was healthy.
  const [created] = await exec
    .insert(conversation)
    .values({ userId })
    .onConflictDoNothing({ target: conversation.userId })
    .returning({ id: conversation.id });
  if (created) return created.id;

  const existing = await exec
    .select({ id: conversation.id })
    .from(conversation)
    .where(eq(conversation.userId, userId))
    .limit(1);
  if (existing[0]) return existing[0].id;
  throw new Error("Failed to create conversation");
}

function toContext(t: {
  contextKind: string | null;
  contextRef: string | null;
  contextLabel: string | null;
}): MessageContext | null {
  return t.contextKind
    ? { kind: t.contextKind, ref: t.contextRef, label: t.contextLabel }
    : null;
}

/** Title for a new thread — the context label, or the first question asked. */
function threadTitle(ctx: MessageContext | null, firstText?: string): string {
  if (ctx?.label) return ctx.label;
  if (firstText) return firstText.length > 60 ? `${firstText.slice(0, 57)}…` : firstText;
  return "New conversation";
}

/** Escape LIKE's own wildcards so a title containing % or _ is matched literally. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Make `candidate` unique among ONE user's own thread titles by appending
 * " (2)", " (3)", … The rail dropped its preview snippet, so the title is the
 * only thing that tells two conversations apart — most titles are the first
 * question asked, and near-identical questions (often from the same board's
 * ask dock, reused verbatim) are common. Scoped to this one conversation
 * and brand (= this one user's rail); the same title existing for a different
 * user or brand doesn't matter and isn't checked.
 */
async function uniqueThreadTitle(
  exec: Executor,
  scope: Scope,
  candidate: string,
  excludeThreadId?: string,
): Promise<string> {
  const conditions = [
    inScope(scope),
    or(
      eq(conversationThread.title, candidate),
      like(conversationThread.title, `${escapeLike(candidate)} (%`),
    )!,
  ];
  if (excludeThreadId) conditions.push(ne(conversationThread.id, excludeThreadId));

  const rows = await exec
    .select({ title: conversationThread.title })
    .from(conversationThread)
    .where(and(...conditions));
  if (rows.length === 0) return candidate;

  const taken = new Set(rows.map((r) => r.title));
  if (!taken.has(candidate)) return candidate;
  let n = 2;
  while (taken.has(`${candidate} (${n})`)) n++;
  return `${candidate} (${n})`;
}

async function getActiveThread(
  scope: Scope,
  exec: Executor = db,
): Promise<ConversationThread | undefined> {
  const rows = await exec
    .select()
    .from(conversationThread)
    .where(and(inScope(scope), eq(conversationThread.isActive, true)))
    .orderBy(desc(conversationThread.lastMessageAt))
    .limit(1);
  return rows[0];
}

/**
 * Start a new active thread, deactivating whatever was active.
 *
 * An empty active thread is reused rather than left behind — otherwise
 * arriving with a context twice in a row would litter history with blanks.
 *
 * `reuseEmpty: false` always inserts a new thread. The empty active thread is
 * ONE row per account in the shared database, so every caller that wants a
 * thread of its own is handed that same row until someone's first message
 * lands in it — concurrent eval runs on one account (even through different
 * api-servers) each got it and answered on top of each other's turns (15-Sep
 * threeway and postfix runs).
 */
export async function startThread(
  userId: string,
  ctx: MessageContext | null,
  firstText?: string,
  opts: { reuseEmpty?: boolean } = {},
): Promise<ConversationThread> {
  const scope = await getScope(userId);
  // The whole transition runs in ONE transaction. The old separate UPDATEs
  // let two racing requests each deactivate-then-insert, ending with several
  // is_active rows (the "multiple red conversations" bug). A partial unique
  // index on (conversation_id, client_id) WHERE is_active now backs this
  // invariant — one active thread per brand.
  return db.transaction((tx) =>
    startThreadOn(tx, scope, ctx, firstText, opts.reuseEmpty ?? true),
  );
}

/**
 * Start a thread WITHOUT touching the conversation's active pointer.
 *
 * For surfaces that hold their own pointer rather than sharing the web's one
 * `is_active` row — today that is the WhatsApp Cloud DM bot, which tracks its
 * current thread on whatsapp_identity.active_thread_id.
 *
 * Using startThread for that would be a real bug, not a style choice: it
 * deactivates whatever was active, so a WhatsApp message arriving while the
 * founder had a browser tab open would silently move the web's pointer, and
 * his next web question would land in the DM thread. One pointer per surface;
 * this is the constructor that lets a second surface have one.
 *
 * No empty-thread reuse and no FOR UPDATE serialisation: neither applies when
 * nothing is being deactivated, and the caller owns exactly one pointer to
 * this row.
 */
export async function startBackgroundThread(
  userId: string,
  ctx: MessageContext | null,
  firstText?: string,
): Promise<ConversationThread> {
  const scope = await getScope(userId);
  const [created] = await db
    .insert(conversationThread)
    .values({
      conversationId: scope.conversationId,
      clientId: scope.clientId,
      title: threadTitle(ctx, firstText),
      contextKind: ctx?.kind ?? null,
      contextRef: ctx?.ref ?? null,
      contextLabel: ctx?.label ?? null,
      isActive: false,
    })
    .returning();
  if (!created) throw new Error("Failed to create background thread");
  return created;
}

/**
 * The thread-transition body, run on an already-open transaction. Factored out
 * so that a conversation read which finds no active thread can create one on
 * the SAME connection it is already holding, rather than opening a second.
 */
async function startThreadOn(
  tx: Tx,
  scope: Scope,
  ctx: MessageContext | null,
  firstText?: string,
  reuseEmpty = true,
): Promise<ConversationThread> {
  {
    // Serialize transitions per conversation: the partial unique index makes
    // racing deactivate+insert pairs fail with a constraint violation, so the
    // loser must WAIT here instead and see the winner's committed state.
    await tx.execute(
      sql`SELECT "id" FROM "conversation" WHERE "id" = ${scope.conversationId} FOR UPDATE`,
    );
    const [current] = await tx
      .select()
      .from(conversationThread)
      .where(and(inScope(scope), eq(conversationThread.isActive, true)))
      .orderBy(desc(conversationThread.lastMessageAt))
      .limit(1);

    if (current && reuseEmpty) {
      const existing = await tx
        .select({ id: conversationMessage.id })
        .from(conversationMessage)
        .where(eq(conversationMessage.threadId, current.id))
        .limit(1);

      if (existing.length === 0) {
        const [reused] = await tx
          .update(conversationThread)
          .set({
            title: threadTitle(ctx, firstText),
            contextKind: ctx?.kind ?? null,
            contextRef: ctx?.ref ?? null,
            contextLabel: ctx?.label ?? null,
          })
          .where(eq(conversationThread.id, current.id))
          .returning();
        if (reused) return reused;
      }
    }

    // Deactivate EVERY active row of this brand (not just the one read above)
    // so the insert below can never violate the unique-active index. Another
    // brand's active thread is that brand's pointer and is left alone.
    await tx
      .update(conversationThread)
      .set({ isActive: false })
      .where(and(inScope(scope), eq(conversationThread.isActive, true)));

    const [created] = await tx
      .insert(conversationThread)
      .values({
        conversationId: scope.conversationId,
        clientId: scope.clientId,
        title: threadTitle(ctx, firstText),
        contextKind: ctx?.kind ?? null,
        contextRef: ctx?.ref ?? null,
        contextLabel: ctx?.label ?? null,
        isActive: true,
      })
      .returning();
    if (!created) throw new Error("Failed to create thread");
    return created;
  }
}

/**
 * The active thread, created on demand — on an already-open transaction.
 * Callers holding a connection (conversation reads) use this so the whole read
 * stays on one connection.
 */
async function ensureActiveThreadOn(
  tx: Tx,
  scope: Scope,
): Promise<ConversationThread> {
  const current = await getActiveThread(scope, tx);
  if (current) return current;
  return startThreadOn(tx, scope, null);
}

/**
 * The web's currently-active thread id WITHOUT creating one. Read by the
 * thread transitions (new thread, resume) just before they move the pointer,
 * so the thread being left behind can be folded into durable memory
 * (persona-memory.ts). Null when the conversation has no active thread.
 */
export async function peekActiveThreadId(userId: string): Promise<string | null> {
  const current = await getActiveThread(await getScope(userId));
  return current?.id ?? null;
}

/** The active thread, created on demand. */
export async function ensureActiveThread(userId: string): Promise<ConversationThread> {
  return db.transaction(async (tx) => ensureActiveThreadOn(tx, await getScope(userId, tx)));
}

export async function appendMessage(
  threadId: string,
  msg: {
    role: "user" | "munim";
    text: string;
    context?: MessageContext | null;
    answer?: unknown;
    attachments?: AttachmentMeta[];
    /** Set on the user's turn when it was sent via the "Reply" affordance (or a WhatsApp quoted reply). */
    replyToMessageId?: string | null;
  },
): Promise<StoredMessage> {
  const [row] = await db
    .insert(conversationMessage)
    .values({
      threadId,
      role: msg.role,
      text: msg.text,
      contextKind: msg.context?.kind ?? null,
      contextRef: msg.context?.ref ?? null,
      contextLabel: msg.context?.label ?? null,
      answer: msg.answer ?? null,
      attachments: msg.attachments?.length ? msg.attachments : null,
      replyToMessageId: msg.replyToMessageId ?? null,
    })
    .returning();
  if (!row) throw new Error("Failed to append message");

  await db
    .update(conversationThread)
    .set({ lastMessageAt: new Date() })
    .where(eq(conversationThread.id, threadId));

  // The first question always becomes the thread title. Creation-time titles
  // are placeholders at best — "New conversation" for bare threads, a context
  // label like "New pulse" / "New board" for context arrivals — and a rail
  // full of identical labels identifies nothing. The context itself survives
  // on the thread row (contextKind/Ref/Label) for the chip and the model;
  // only the display title is claimed by the question.
  if (msg.role === "user") {
    const userMessages = await db
      .select({ id: conversationMessage.id })
      .from(conversationMessage)
      .where(and(eq(conversationMessage.threadId, threadId), eq(conversationMessage.role, "user")))
      .limit(2);
    if (userMessages.length === 1) {
      const [threadRow] = await db
        .select({ conversationId: conversationThread.conversationId, clientId: conversationThread.clientId })
        .from(conversationThread)
        .where(eq(conversationThread.id, threadId))
        .limit(1);
      const candidate = threadTitle(null, msg.text);
      const title = threadRow
        ? await uniqueThreadTitle(db, scopeOfThread(threadRow), candidate, threadId)
        : candidate;
      await db
        .update(conversationThread)
        .set({ title })
        .where(eq(conversationThread.id, threadId));
    }
  }

  return {
    id: row.id,
    role: row.role,
    text: row.text,
    context: toContext(row),
    answer: row.answer,
    attachments: toAttachments(row.attachments),
    replyToMessageId: row.replyToMessageId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Defensive parse of the persisted jsonb attachments array. */
function toAttachments(raw: unknown): AttachmentMeta[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (a): a is AttachmentMeta =>
      a !== null &&
      typeof a === "object" &&
      typeof (a as AttachmentMeta).objectPath === "string" &&
      typeof (a as AttachmentMeta).name === "string" &&
      typeof (a as AttachmentMeta).mimeType === "string",
  );
}

export async function getMessages(
  threadId: string,
  exec: Executor = db,
): Promise<StoredMessage[]> {
  const rows = await exec
    .select()
    .from(conversationMessage)
    .where(eq(conversationMessage.threadId, threadId))
    .orderBy(asc(conversationMessage.createdAt));

  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    text: r.text,
    context: toContext(r),
    answer: r.answer,
    attachments: toAttachments(r.attachments),
    replyToMessageId: r.replyToMessageId ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Active thread with its messages, plus every past thread for the history rail.
 *
 * `viewThreadId` (per-tab conversations): when the client names one of the
 * user's own threads, the returned `activeThreadId`/`activeContext`/`messages`
 * describe THAT thread instead of the account-wide active pointer — so two
 * browser tabs of one login can each hold a separate live conversation. The
 * server-side pointer is not moved (New/Resume still move it). An unknown or
 * foreign id falls back to the active thread, which the client adopts.
 */
/**
 * How many history rows one page of the rail carries.
 *
 * The list used to be unbounded: every conversation read returned EVERY thread
 * the user had ever had, with a count and a preview computed for each. Measured
 * on a real account that had accumulated 293 threads, a single read was ~150 KB
 * and 0.5-1.7s against a warm connection, and `resumeThread` paid it a SECOND
 * time on every history click. That is unbounded work on the hot path, holding
 * a pooled connection for its whole duration, growing with usage — which is how
 * a busy deployment turned conversation reads into 16-19 second timeouts.
 */
export const HISTORY_PAGE_SIZE = 40;

export interface ThreadPage {
  threads: ThreadSummary[];
  /** True when more rows exist past this page. */
  hasMore: boolean;
  /** Opaque keyset cursor for the next page; null when the list is exhausted. */
  nextCursor: string | null;
}

/** Keyset cursor: pinned-ness, then recency, then id as the tiebreak. */
function encodeCursor(t: { pinned: boolean; lastMessageAt: Date; id: string }): string {
  return Buffer.from(
    JSON.stringify({ p: t.pinned, l: t.lastMessageAt.toISOString(), i: t.id }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(cursor: string): { p: boolean; l: string; i: string } | null {
  try {
    const raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const c = raw as { p?: unknown; l?: unknown; i?: unknown };
    if (typeof c.p !== "boolean" || typeof c.l !== "string" || typeof c.i !== "string") return null;
    if (Number.isNaN(Date.parse(c.l)) || !isUuid(c.i)) return null;
    return { p: c.p, l: c.l, i: c.i };
  } catch {
    return null;
  }
}

/**
 * One page of history, newest first, pinned rows ahead of the rest.
 *
 * Ordering is (pinned DESC, lastMessageAt DESC, id DESC) so that pinned
 * conversations are always reachable on the first page rather than stranded
 * behind an arbitrary number of unpinned ones.
 *
 * Counts and previews are computed for THE PAGE ONLY. Previously they were two
 * aggregates across every message in the conversation, so the cost of showing
 * forty rows scaled with the user's entire history.
 *
 * Empty threads are excluded in SQL rather than filtered out afterwards: doing
 * it in JS meant a page of forty could arrive holding fewer than forty usable
 * rows, and an abandoned context-arrival would silently shrink the page.
 *
 * WhatsApp DM threads are excluded for the same reason and by the same SQL
 * predicate (whatsapp-ask-munim-plan Q7, answered 2026-09-04). A DM thread is
 * one perpetual per-phone conversation that grows for as long as the number is
 * on the allowlist — months, with no natural end — so rendering it in a rail
 * built for bounded web threads is a cost problem rather than a feature. The
 * rows are kept server-side and reachable by id; only the rail hides them.
 */
export const HIDDEN_FROM_RAIL_CONTEXT_KINDS = ["whatsapp-dm"] as const;
export async function listThreads(
  scope: Scope,
  opts: { limit?: number; cursor?: string | null; search?: string | null; ref?: string | null } = {},
  exec: Executor = db,
): Promise<ThreadPage> {
  const limit = Math.min(Math.max(opts.limit ?? HISTORY_PAGE_SIZE, 1), 100);
  const cursor = opts.cursor ? decodeCursor(opts.cursor) : null;
  const search = opts.search?.trim() ?? "";
  // Scope to one context ref — the board dock's history: a board's threads
  // carry context_ref = <slug> (board ctx) or <slug>:<cardId> (tile ctx).
  const ref = opts.ref?.trim() ?? "";

  // Fetch one extra row to learn whether another page exists without a
  // second COUNT(*) over the whole history.
  const rows = await exec.execute<{
    id: string;
    title: string;
    summary: string | null;
    context_kind: string | null;
    context_ref: string | null;
    context_label: string | null;
    is_active: boolean;
    pinned: boolean;
    started_at: Date;
    last_message_at: Date;
    message_count: number;
    preview: string | null;
  }>(sql`
    SELECT
      t."id", t."title", t."summary",
      t."context_kind", t."context_ref", t."context_label",
      t."is_active", t."pinned", t."started_at", t."last_message_at",
      c."n"::int AS message_count,
      LEFT(p."text", 120) AS preview
    FROM "conversation_thread" t
    JOIN LATERAL (
      SELECT count(*) AS n FROM "conversation_message" m WHERE m."thread_id" = t."id"
    ) c ON TRUE
    LEFT JOIN LATERAL (
      SELECT m."text" FROM "conversation_message" m
      WHERE m."thread_id" = t."id"
      ORDER BY m."created_at" DESC, m."id" DESC
      LIMIT 1
    ) p ON TRUE
    WHERE t."conversation_id" = ${scope.conversationId}
      AND t."client_id" = ${scope.clientId}
      AND c."n" > 0
      AND (t."context_kind" IS NULL OR t."context_kind" <> 'whatsapp-dm')
      ${
        search
          ? sql`AND (t."title" ILIKE ${"%" + search + "%"} OR coalesce(t."summary", '') ILIKE ${"%" + search + "%"})`
          : sql``
      }
      ${
        ref
          ? sql`AND (t."context_ref" = ${ref} OR t."context_ref" LIKE ${ref + ":%"})`
          : sql``
      }
      ${
        cursor
          ? // Every cursor value is cast explicitly. A JS boolean arrives as the
            // text "false", which Postgres refuses to cast to int, and an
            // untyped timestamp/uuid comparison is equally fragile.
            sql`AND (
              (t."pinned")::int < ${cursor.p ? 1 : 0}
              OR ((t."pinned")::int = ${cursor.p ? 1 : 0} AND t."last_message_at" < ${cursor.l}::timestamptz)
              OR ((t."pinned")::int = ${cursor.p ? 1 : 0} AND t."last_message_at" = ${cursor.l}::timestamptz AND t."id" < ${cursor.i}::uuid)
            )`
          : sql``
      }
    ORDER BY t."pinned" DESC, t."last_message_at" DESC, t."id" DESC
    LIMIT ${limit + 1}
  `);

  const page = rows.rows.slice(0, limit);
  const hasMore = rows.rows.length > limit;
  const last = page[page.length - 1];

  return {
    threads: page.map((t) => ({
      id: t.id,
      title: t.title,
      summary: t.summary,
      context: toContext({
        contextKind: t.context_kind,
        contextRef: t.context_ref,
        contextLabel: t.context_label,
      }),
      isActive: t.is_active,
      pinned: t.pinned,
      startedAt: new Date(t.started_at).toISOString(),
      lastMessageAt: new Date(t.last_message_at).toISOString(),
      messageCount: t.message_count,
      preview: t.preview,
    })),
    hasMore,
    nextCursor:
      hasMore && last
        ? encodeCursor({
            pinned: last.pinned,
            lastMessageAt: new Date(last.last_message_at),
            id: last.id,
          })
        : null,
  };
}

/** One page of history for the caller's own conversation. */
export async function getThreadPage(
  userId: string,
  opts: { limit?: number; cursor?: string | null; search?: string | null; ref?: string | null } = {},
): Promise<ThreadPage> {
  // One connection for both queries — see the Executor note above.
  return db.transaction(async (tx) => {
    await boundStatements(tx);
    return listThreads(await getScope(userId, tx), opts, tx);
  });
}

export async function getConversation(userId: string, viewThreadId?: string | null) {
  // Everything below runs on ONE pooled connection. Previously this made
  // ~6 sequential acquisitions (getOrCreateConversation, then again inside
  // ensureActiveThread, then getActiveThread, listThreads, getMessages, plus
  // the owned lookup), each able to wait 10s for the pool — the shape behind
  // the 42s production read.
  return db.transaction(async (tx) => {
    await boundStatements(tx);
    const scope = await getScope(userId, tx);
    const active = await ensureActiveThreadOn(tx, scope);

    // The viewed thread is resolved with a targeted lookup rather than by
    // scanning every thread the user owns. Restricting it to this user's own
    // conversation keeps a guessed uuid from reaching another account's thread.
    let view = active;
    if (viewThreadId && viewThreadId !== active.id) {
      const owned = await tx
        .select()
        .from(conversationThread)
        .where(and(eq(conversationThread.id, viewThreadId), inScope(scope)))
        .limit(1);
      if (owned[0]) view = owned[0];
    }

    const page = await listThreads(scope, {}, tx);

    return {
      conversationId: scope.conversationId,
      activeThreadId: view.id,
      activeContext: toContext(view),
      messages: await getMessages(view.id, tx),
      threads: page.threads,
      threadsHasMore: page.hasMore,
      threadsCursor: page.nextCursor,
    };
  });
}

/**
 * The open conversation WITHOUT the history list.
 *
 * Opening a past conversation does not change the history rows themselves —
 * resume deliberately leaves lastMessageAt alone, and no message is added — so
 * re-sending the whole list on every click was pure waste. The client keeps the
 * list it already has and merges this in. Rail selection is derived from the
 * viewed thread rather than from each row's isActive flag, so the retained
 * rows do not go stale in any way the user can see.
 */
export async function getOpenConversation(userId: string, viewThreadId?: string | null) {
  // One connection for the whole read — see getConversation.
  return db.transaction(async (tx) => {
    await boundStatements(tx);
    const scope = await getScope(userId, tx);
    const active = await ensureActiveThreadOn(tx, scope);

    let view = active;
    if (viewThreadId && viewThreadId !== active.id) {
      const owned = await tx
        .select()
        .from(conversationThread)
        .where(and(eq(conversationThread.id, viewThreadId), inScope(scope)))
        .limit(1);
      if (owned[0]) view = owned[0];
    }

    return {
      conversationId: scope.conversationId,
      activeThreadId: view.id,
      activeContext: toContext(view),
      messages: await getMessages(view.id, tx),
    };
  });
}

/** Load a past thread's messages into a fresh active thread ("Continue this thread"). */
export async function resumeThread(userId: string, threadId: string) {
  const scope = await getScope(userId);

  const rows = await db
    .select()
    .from(conversationThread)
    .where(and(eq(conversationThread.id, threadId), inScope(scope)))
    .limit(1);
  const target = rows[0];
  if (!target) return undefined;

  // Opening a conversation must NOT touch lastMessageAt. The list is ordered by
  // it, so bumping it here meant merely clicking a conversation relabelled it
  // "just now" and threw it to the top — reading reordered the history. A
  // conversation rises only when something is actually added to it, which
  // appendMessage already handles.
  //
  // One transaction: deactivate everything, then activate the target — the
  // partial unique index (one active per conversation) makes the old split
  // UPDATEs a constraint violation under racing requests.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT "id" FROM "conversation" WHERE "id" = ${scope.conversationId} FOR UPDATE`,
    );
    await tx
      .update(conversationThread)
      .set({ isActive: false })
      .where(and(inScope(scope), eq(conversationThread.isActive, true)));
    await tx
      .update(conversationThread)
      .set({ isActive: true })
      .where(eq(conversationThread.id, target.id));
  });

  // The history list is unchanged by opening a conversation, so it is not
  // re-sent. See getOpenConversation.
  return getOpenConversation(userId);
}

/** Clear this brand's history, keeping the conversation row and every other brand's threads. */
export async function clearHistory(userId: string): Promise<void> {
  // Messages cascade from threads.
  await db.delete(conversationThread).where(inScope(await getScope(userId)));
}

/**
 * Look a thread up within the caller's own conversation AND the request's brand.
 *
 * Every per-thread operation goes through this rather than querying by id
 * alone — a thread id is not a capability, and one user must not be able to
 * pin, export or delete another's conversation by guessing a uuid, nor reach
 * (read, continue, fold into memory) their own thread from another brand.
 */
async function ownedThread(
  userId: string,
  threadId: string,
): Promise<ConversationThread | undefined> {
  const scope = await getScope(userId);
  const rows = await db
    .select()
    .from(conversationThread)
    .where(and(eq(conversationThread.id, threadId), inScope(scope)))
    .limit(1);
  return rows[0];
}

/**
 * Ownership-validated lookup, for callers outside this module (the /api/ask
 * route) that need to resolve a client-supplied threadId directly instead of
 * going through ensureActiveThread's "whichever thread is currently marked
 * active" inference — see getMessages/markThreadActive below for why that
 * inference is unsafe under concurrent requests.
 */
export async function getOwnedThread(
  userId: string,
  threadId: string,
): Promise<ConversationThread | undefined> {
  return ownedThread(userId, threadId);
}

/**
 * Route a message to a SPECIFIC thread the client already knows about,
 * instead of the server inferring "the active thread" from a single mutable
 * pointer per account.
 *
 * That pointer (isActive) is what caused concurrent conversations for the
 * same account to collide: two /api/ask calls racing on
 * ensureActiveThread/startThread could both land in whichever thread most
 * recently won the race, silently mixing two unrelated exchanges into one
 * history. Once the client passes threadId explicitly, message routing no
 * longer reads isActive at all — this function only flips it afterward, for
 * "which conversation reopens by default," which is cosmetic and safe to
 * race (worst case under heavy concurrent multi-tab use is the sidebar
 * highlighting a stale-but-still-correct thread, never wrong content).
 */
/**
 * Detach a thread's context — the ✕ on the chip. The context already rode
 * into the thread's earlier messages, so clearing it only stops it attaching
 * to FUTURE turns; the conversation continues in place. (30-Aug: the old ✕
 * abandoned the whole thread and started a new one, which read as data loss.)
 */
export async function detachThreadContext(userId: string, threadId: string): Promise<boolean> {
  const target = await ownedThread(userId, threadId);
  if (!target) return false;
  await db
    .update(conversationThread)
    .set({ contextKind: null, contextRef: null, contextLabel: null })
    .where(eq(conversationThread.id, threadId));
  return true;
}

export async function markThreadActive(
  userId: string,
  threadId: string,
): Promise<ConversationThread | undefined> {
  const target = await ownedThread(userId, threadId);
  if (!target) return undefined;
  if (target.isActive) return target;

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT "id" FROM "conversation" WHERE "id" = ${target.conversationId} FOR UPDATE`,
    );
    await tx
      .update(conversationThread)
      .set({ isActive: false })
      .where(and(inScope(scopeOfThread(target)), eq(conversationThread.isActive, true)));
    const [updated] = await tx
      .update(conversationThread)
      .set({ isActive: true })
      .where(eq(conversationThread.id, threadId))
      .returning();
    return updated ?? target;
  });
}

/**
 * Persist a refreshed rolling summary plus how many of the thread's messages
 * it now covers — the count is what lets the caller do incremental
 * summarization (fold in only the messages that aged out of the verbatim
 * window since the last summary) instead of re-summarizing the whole thread
 * every turn.
 */
export async function updateThreadSummary(
  threadId: string,
  summary: string,
  summarizedMessageCount: number,
): Promise<void> {
  await db
    .update(conversationThread)
    .set({ summary, summarizedMessageCount })
    .where(eq(conversationThread.id, threadId));
}

/** Pin or unpin one conversation. Returns false when it isn't the caller's. */
export async function setThreadPinned(
  userId: string,
  threadId: string,
  pinned: boolean,
): Promise<boolean> {
  if (!(await ownedThread(userId, threadId))) return false;
  await db
    .update(conversationThread)
    .set({ pinned })
    .where(eq(conversationThread.id, threadId));
  return true;
}

/** Rename one conversation. Returns false when it isn't the caller's. */
export async function setThreadTitle(
  userId: string,
  threadId: string,
  title: string,
): Promise<boolean> {
  const thread = await ownedThread(userId, threadId);
  if (!thread) return false;
  const unique = await uniqueThreadTitle(db, scopeOfThread(thread), title, threadId);
  await db
    .update(conversationThread)
    .set({ title: unique })
    .where(eq(conversationThread.id, threadId));
  return true;
}

/**
 * Delete one conversation (messages cascade).
 *
 * Deleting the active thread leaves the conversation with no active row;
 * ensureActiveThread creates a fresh one on the next read, so the user lands
 * on an empty composer rather than a broken page.
 */
export async function deleteThread(userId: string, threadId: string): Promise<boolean> {
  if (!(await ownedThread(userId, threadId))) return false;
  await db.delete(conversationThread).where(eq(conversationThread.id, threadId));
  return true;
}

function renderThread(title: string, startedAt: Date, messages: StoredMessage[]): string {
  const out: string[] = [`# ${title}`, "", `_Exported from Ask Munim · started ${startedAt.toISOString()}_`, ""];
  for (const m of messages) {
    out.push(`**${m.role === "user" ? "You" : "Munim"}:** ${m.text}`, "");
  }
  return out.join("\n");
}

/**
 * One conversation as markdown.
 *
 * The export action sits on a conversation, so it exports that conversation
 * only — downloading the entire history from a per-conversation control would
 * hand over far more than was asked for.
 */
export async function exportThread(
  userId: string,
  threadId: string,
): Promise<{ title: string; markdown: string } | undefined> {
  const t = await ownedThread(userId, threadId);
  if (!t) return undefined;
  return { title: t.title, markdown: renderThread(t.title, t.startedAt, await getMessages(t.id)) };
}

/** This brand's whole history as plain text, for a full-history export. */
export async function exportConversation(userId: string): Promise<string> {
  const threads = await db
    .select()
    .from(conversationThread)
    .where(inScope(await getScope(userId)))
    .orderBy(asc(conversationThread.startedAt));

  const out: string[] = ["# Ask Munim — conversation export", ""];
  for (const t of threads) {
    out.push(`## ${t.title}`, `_${t.startedAt.toISOString()}_`, "");
    for (const m of await getMessages(t.id)) {
      out.push(`**${m.role === "user" ? "You" : "Munim"}:** ${m.text}`, "");
    }
  }
  return out.join("\n");
}
