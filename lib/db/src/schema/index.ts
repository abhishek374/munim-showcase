import {
  pgTable,
  text,
  boolean,
  timestamp,
  date,
  integer,
  uuid,
  jsonb,
  index,
  uniqueIndex,
  bigint,
  doublePrecision,
  primaryKey,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ── user_sessions ─────────────────────────────────────────────────────────────
// Backing table for connect-pg-simple (express-session PostgreSQL store).
// Column names are dictated by the connect-pg-simple library — do not rename.
export const userSessions = pgTable("user_sessions", {
  sid: text("sid").primaryKey(),
  sess: text("sess").notNull(),   // stored as JSON text
  expire: timestamp("expire", { precision: 6 }).notNull(),
});

// ── users ─────────────────────────────────────────────────────────────────────
export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  // Brand isolation (dev and prod share this table): the brand a user reads.
  // brand_id is their organisation's brand, written by d2c sign-in;
  // default_brand_id is their own stored default, set by an admin
  // (POST /api/auth/admin/user-brand) and used when brand_id is unset. Both
  // null = the demo. A brand deployment admits only its own brand's users.
  brandId: text("brand_id"),
  defaultBrandId: text("default_brand_id"),
  // Two-tier admin (5-Oct-2026, lib/admin.ts): the role d2c sign-in sent for
  // the user's brand — "admin" | "viewer"; null for a password-only account.
  // A brand "admin" administers its own brand only (drafts, change requests,
  // boards, pulses); deployment-wide rights stay with the super-admin emails.
  brandRole: text("brand_role"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

// ── sso_nonce ─────────────────────────────────────────────────────────────────
// Single-use record of every d2c sign-in token's nonce (GET /api/auth/sso,
// features/auth/sso.ts). A row lives only until its token expires (≤ ~2.5 min)
// and is pruned on the next sign-in. In the database, not memory, so a link
// works once across every API machine and across restarts.
export const ssoNonce = pgTable(
  "sso_nonce",
  {
    nonce: text("nonce").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("sso_nonce_expires_idx").on(t.expiresAt)],
);

// ── whatsapp_connection ──────────────────────────────────────────────────────
// One row per user's own linked WhatsApp number (per-user Baileys session).
// Replaces the single implicit global connection: each teammate scans their
// own QR/pairing code and gets their own row here. `authStatePath` is the
// object-storage key prefix holding that user's Baileys auth blobs (see
// features/whatsapp/auth-store.ts) — the founder's pre-existing row points at
// the legacy fixed prefix so the migration needs no blob copy (see the
// backfill in ensure-schema.ts). `status` is a best-effort mirror of the
// in-memory connection state for admin visibility across restarts; the
// in-memory state (features/whatsapp/state.ts) is authoritative while the
// process is alive.
//
// Doubles, by design, as the phone -> Munim-user identity mapping a future
// inbound WhatsApp DM bot will need (see .agents/specs/CURRENT_STATE.md) —
// that feature is NOT built here, but `wa_own_number` keyed by `user_id` is
// exactly the row it would read.
export const whatsappConnection = pgTable("whatsapp_connection", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  waOwnNumber: text("wa_own_number"), // E.164-ish, set once the socket reports it
  authStatePath: text("auth_state_path").notNull(), // object-storage prefix for this user's auth blobs
  status: text("status").notNull().default("disconnected"),
  linkedAt: timestamp("linked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type WhatsAppConnection = typeof whatsappConnection.$inferSelect;
export type InsertWhatsAppConnection = typeof whatsappConnection.$inferInsert;


// ── channel ───────────────────────────────────────────────────────────────────
// An admin-registered delivery target. Raw WhatsApp groups the bot can see but
// which are not registered here never appear as delivery targets anywhere in
// the product — registration is the entire fix for the 218-group problem.
//
// ownerUserId + visibility (added for per-user WhatsApp): every channel is
// delivered over its OWNER's own linked WhatsApp connection, never a generic
// shared one. `visibility` gates only who can SEE/select it in the UI —
// 'private' (default) means only the owner; 'team' means every teammate.
// Product default, stated explicitly: new channels are private-by-default —
// a teammate's promoted groups are theirs alone unless they opt a channel
// into 'team'. Pre-existing channels (registered before this feature existed)
// are backfilled to the founder's user id, also 'private' — flip to 'team' by
// hand for anything that should now be shared.
export const channel = pgTable("channel", {
  id: uuid("id").defaultRandom().primaryKey(),
  clientId: text("client_id").notNull().default("default"),
  waJid: text("wa_jid").notNull().unique(), // group (xxx@g.us) or individual (xxx@s.whatsapp.net) JID
  displayName: text("display_name").notNull(), // admin-set, not the WhatsApp name
  functionTag: text("function_tag").notNull(), // ops | inventory | sales | finance | leadership
  owner: text("owner").notNull().default("admin"), // display label (name or phone) — not identity-authoritative
  ownerUserId: uuid("owner_user_id").references(() => users.id), // the Munim user this channel sends through
  visibility: text("visibility").notNull().default("private"), // 'private' | 'team'
  memberCount: integer("member_count"), // cached from groupMetadata (null for individuals)
  active: boolean("active").notNull().default(true),
  registeredAt: timestamp("registered_at", { withTimezone: true }).notNull().defaultNow(),
  registeredBy: text("registered_by").notNull().default("admin"),
  // Where live-request notifications go (HANDOFF-pulse-create-step.md §4B,
  // phase 6). At most one channel should have this true — the route that
  // sets it unsets every other one first, rather than a DB constraint,
  // since "at most one" with an easy "move it" UX is simpler as app logic.
  isAdminNotificationChannel: boolean("is_admin_notification_channel").notNull().default(false),
});

export type Channel = typeof channel.$inferSelect;
export type InsertChannel = typeof channel.$inferInsert;

// ── live_request ──────────────────────────────────────────────────────────────
// One row per "make this pulse's data source live" ask (rule 04). Pulse-level,
// not per-user — the question ("can this source be computed on demand") has
// one answer regardless of who asked. Resolving is PATCH /pulses/:id with
// refreshMode:'live', which marks the pending row resolved as a side effect
// (see routes/pulses.ts) rather than a separate approve endpoint.
export const liveRequest = pgTable(
  "live_request",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pulseId: uuid("pulse_id")
      .notNull()
      .references(() => pulse.id, { onDelete: "cascade" }),
    requestedBy: text("requested_by").notNull(),
    status: text("status").notNull().default("pending"), // pending | resolved
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("live_request_pulse_pending_unique")
      .on(t.pulseId)
      .where(sql`status = 'pending'`),
  ],
);

export type LiveRequest = typeof liveRequest.$inferSelect;
export type InsertLiveRequest = typeof liveRequest.$inferInsert;

// ── pulse_subscription ────────────────────────────────────────────────────────
// One row per pulse × channel × scope subscription. The scheduler reads
// enabled, channel-linked rows and dispatches reports on their cron schedule.
// Legacy rows (pre-channel refactor) have channel_id = NULL and are never
// dispatched; they are kept valid for audit history.
//
// This answers "who receives the WhatsApp delivery" — a different question
// from digest_subscription below ("who reads this pulse in the app"). A pulse
// can have one, both, or neither; they are edited independently, though both
// are surfaced together as a single row in Config › Pulses.
export const pulseSubscription = pgTable(
  "pulse_subscription",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    reportType: text("report_type").notNull(), // R1_MORNING | R2_TRADING_ALERT | R4_WEEKLY | R5_STOCK_CASH
    channelId: uuid("channel_id").references(() => channel.id), // registered delivery target (null = legacy row)
    targetJid: text("target_jid").notNull(),   // WhatsApp group JID (xxx-yyy@g.us)
    scope: text("scope").notNull(),            // "network" | "store:<storeId>"
    scheduleCron: text("schedule_cron").notNull(), // cron expression (5-field)
    sendTime: text("send_time"), // local time "HH:MM" (source of truth for channel-linked rows)
    days: text("days"),          // "*" (every day) or comma list of dow numbers, e.g. "1,5"
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    enabled: boolean("enabled").notNull().default(true),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    createdBy: text("created_by").notNull().default("admin"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One subscription per pulse × channel × scope. NULL channel_id rows
    // (legacy) are exempt because Postgres treats NULLs as distinct.
    uniqueIndex("pulse_channel_scope_unique").on(t.reportType, t.channelId, t.scope),
  ],
);

export type PulseSubscription = typeof pulseSubscription.$inferSelect;
export type InsertPulseSubscription = typeof pulseSubscription.$inferInsert;

// ── pulse_delivery_log ────────────────────────────────────────────────────────
// One row per dispatch attempt, doubling as the durable dispatch claim.
// Before sending, the scheduler INSERTs a "sending" claim row; the partial
// unique index below guarantees at most one claim per subscription × slot
// across restarts and concurrent runners. After the send, the claim row is
// updated to "sent" or "failed" ("failed" leaves the index, allowing a retry).
// Rows stuck in "sending" (crash mid-send — outcome uncertain) are marked
// "unknown" on scheduler boot and are never retried automatically.
export const pulseDeliveryLog = pgTable(
  "pulse_delivery_log",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Legacy per-subscription rows set this; pulse-keyed claims leave it NULL
    // so they never collide with the per-subscription claim index below.
    // Backfilled historical rows carry BOTH ids (their pulse resolved from the
    // card→subscription mapping) — they stay under the old index only.
    subscriptionId: uuid("subscription_id").references(() => pulseSubscription.id),
    // Set on the pulse-keyed dispatch path (one combined message per pulse per
    // slot). The pulse-keyed claim index below covers rows where ONLY pulse_id
    // is set — a multi-card pulse's backfilled legacy rows would otherwise be
    // duplicates under (pulse_id, scheduled_for).
    pulseId: uuid("pulse_id").references(() => pulse.id),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    status: text("status").notNull(), // sending | sent | unknown | skipped_stale | skipped_suppressed | skipped_no_metadata | failed
    reason: text("reason"),           // optional detail for skipped / failed / unknown
    messageId: text("message_id"),    // WhatsApp message ID returned by sendImage
    renderMs: integer("render_ms"),   // render duration in milliseconds
    payloadHash: text("payload_hash"), // hash of the rendered image bytes
  },
  (t) => [
    // Durable dispatch claim (per-subscription path): only one
    // sending/sent/unknown row may exist per subscription × scheduled slot.
    // "failed" and "skipped_*" rows are exempt so a later retry within the same
    // slot can claim again.
    uniqueIndex("delivery_claim_unique")
      .on(t.subscriptionId, t.scheduledFor)
      .where(sql`status IN ('sending', 'sent', 'unknown')`),
    // Durable dispatch claim (pulse-keyed path): only one sending/sent/unknown
    // row may exist per pulse × scheduled slot. Covers ONLY pure pulse-keyed
    // claims (subscription_id IS NULL) so it never collides with legacy rows —
    // including backfilled multi-card history, where several per-subscription
    // rows legitimately share (pulse_id, scheduled_for). This is the guard
    // that stops a combined pulse message being sent twice across restarts.
    uniqueIndex("delivery_claim_pulse_unique")
      .on(t.pulseId, t.scheduledFor)
      .where(
        sql`pulse_id IS NOT NULL AND subscription_id IS NULL AND status IN ('sending', 'sent', 'unknown')`,
      ),
  ],
);

export type PulseDeliveryLog = typeof pulseDeliveryLog.$inferSelect;
export type InsertPulseDeliveryLog = typeof pulseDeliveryLog.$inferInsert;

// ── board ─────────────────────────────────────────────────────────────────────
// Boards were an in-memory array in features/boards/routes/boards.ts, so any
// board created at runtime vanished on restart. The v2 design needs boards to
// carry a section (the board browser's team filter), a source (hand-built vs
// generated by Munim), and per-user pinning (the sidebar shows only pinned
// boards) — none of which survive in memory.
//
// `slug` is the stable public identifier: the frontend routes to /boards/:slug
// and the pre-existing boards were keyed by slug-as-id, so lookups accept
// either the uuid or the slug.
export const board = pgTable(
  "board",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    icon: text("icon").notNull().default("LayoutDashboard"),
    description: text("description").notNull().default(""),
    // trading | inventory | product | marketing | people
    section: text("section").notNull().default("trading"),
    // builtin | generated | user  — drives the browser's "hand-built /
    // generated by Munim" label and the Generated filter chip
    source: text("source").notNull().default("user"),
    ownerLabel: text("owner_label").notNull().default("Built in"),
    /** Standing owner guidance injected into every dock ask on this board
     *  ("always compare against target", "weekly grain"). Plain text. */
    instructions: text("instructions").notNull().default(""),
    /** '' (none) | 'drafted' (machine-written, untouched) | 'edited'. */
    instructionsSource: text("instructions_source").notNull().default(""),
    grain: text("grain"),
    isSystem: boolean("is_system").notNull().default(false),
    order: integer("order").notNull().default(0),
    createdBy: text("created_by").notNull().default("admin"),
    /** Optimistic-concurrency token. Bumped by every write that touches the
     *  board row or its card set (see boards/board-write.ts). A client sends
     *  the revision it loaded; a mismatch is a 409, never a silent overwrite. */
    revision: integer("revision").notNull().default(0),
    /** Who may edit (with the admin group). Null only for rows that predate
     *  ownership and were never backfilled — treated as "admins only". */
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    /** public = anyone signed in can see it; private = owner and admins. */
    visibility: text("visibility").notNull().default("public"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("board_client_slug_unique").on(t.clientId, t.slug)],
);

export type Board = typeof board.$inferSelect;
export type InsertBoard = typeof board.$inferInsert;

// ── board_card ────────────────────────────────────────────────────────────────
// One tile on a board. `cardSpec` holds the render spec (metricIds, scope,
// vizType) as JSON so a tile generated from an Ask answer can carry a shape the
// static CARD_TEMPLATES list never anticipated. `templateId` is set when the
// tile came from a template and null when Munim generated it.
export const boardCard = pgTable(
  "board_card",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    boardId: uuid("board_id")
      .notNull()
      .references(() => board.id, { onDelete: "cascade" }),
    templateId: text("template_id"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    cardSpec: jsonb("card_spec").notNull(),
    order: integer("order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("board_card_board_idx").on(t.boardId)],
);

export type BoardCard = typeof boardCard.$inferSelect;
export type InsertBoardCard = typeof boardCard.$inferInsert;

// ── board_version ─────────────────────────────────────────────────────────────
// The board's spec-version log (Board Studio B5): every structural change
// through an approve writes the board's FULL card set here as version N+1, so
// "undo that" is a version move — restore an old snapshot as a NEW version —
// never an in-place mutation. The log is append-only; rolling back loses
// nothing, and the version chip on the board reads MAX(version).
export const boardVersion = pgTable(
  "board_version",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    boardId: uuid("board_id")
      .notNull()
      .references(() => board.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** Ordered array of the board's cards at this version:
     *  { templateId, title, description, cardSpec, order }[] */
    snapshot: jsonb("snapshot").notNull(),
    /** One line of what produced this version ("Replaced 'Top sellers'",
     *  "Rolled back to v3"). Shown in the history. */
    label: text("label").notNull().default(""),
    createdBy: text("created_by").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("board_version_unique").on(t.boardId, t.version)],
);

export type BoardVersion = typeof boardVersion.$inferSelect;
export type InsertBoardVersion = typeof boardVersion.$inferInsert;

// ── board_pin ─────────────────────────────────────────────────────────────────
// Pinning is per user — the sidebar shows "N pinned of M" for whoever is signed
// in, so this cannot live on the board row.
export const boardPin = pgTable(
  "board_pin",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => board.id, { onDelete: "cascade" }),
    order: integer("order").notNull().default(0),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("board_pin_user_board_unique").on(t.userId, t.boardId)],
);

export type BoardPin = typeof boardPin.$inferSelect;
export type InsertBoardPin = typeof boardPin.$inferInsert;

// ── board_actions_mute ────────────────────────────────────────────────────────
// "Actions across boards" is opt-OUT: every board contributes its exceptions to
// that surface, and a row here removes one. Deliberately NOT reusing board_pin
// — pinning is a sidebar-tidiness decision, and letting it decide whether you
// are told a board is broken means quietly unpinning a board also silences it.
//
// Scoped to that surface alone: a muted board still draws its own exception
// tile, and its pulses still send. Per user, for the same reason pinning is.
export const boardActionsMute = pgTable(
  "board_actions_mute",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => board.id, { onDelete: "cascade" }),
    mutedAt: timestamp("muted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("board_actions_mute_user_board_unique").on(t.userId, t.boardId)],
);

export type BoardActionsMute = typeof boardActionsMute.$inferSelect;
export type InsertBoardActionsMute = typeof boardActionsMute.$inferInsert;

// ── conversation ──────────────────────────────────────────────────────────────
// Ask was stateless: POST /ask returned an answer and nothing was kept, so a
// reload lost everything. The v2 design is built on the opposite premise —
// ONE perpetual conversation per user that picks up where it left off, with
// past segments rolled into a history rail.
//
// One row per user. Threads hang off it. The brand is on the THREAD
// (conversation_thread.client_id, schema 43), not here: this row stays one per
// user so the ON CONFLICT ("user_id") create keeps working for a deploy still
// running older code against the shared database. This client_id column is
// legacy and always 'default'; nothing reads it.
export const conversation = pgTable(
  "conversation",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull().default("default"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("conversation_user_unique").on(t.userId)],
);

export type Conversation = typeof conversation.$inferSelect;

// ── conversation_thread ───────────────────────────────────────────────────────
// A segment of the perpetual conversation. Exactly one thread per conversation
// is active; the rest are history.
//
// A thread is created when the user arrives with a context (from a board, tile
// or pulse ask icon) — the handoff is explicit that a context-ask starts a new
// thread rather than appending to the current one.
//
// `summary` holds the rolling summary of everything older than the verbatim
// history window — kept current automatically as messages age out of that
// window (see conversation-memory.ts + routes/ask.ts), not by a deferred
// feature. `POST /api/conversation/summarize` is a separate, user-invoked
// "compact this thread" action (summarize.ts/summarize-core.ts) — both exist
// today; this column isn't waiting on either of them.
export const conversationThread = pgTable(
  "conversation_thread",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    // The brand this thread belongs to (schema 43): 'default' = the demo, else
    // the brand id (lib/brand-context.ts brandClientId). Every history read and
    // write filters on it, so a user who switches brand never sees the other
    // brand's conversations. No default on purpose — the store always names it;
    // a trigger fills it for older code's inserts (ensure-schema.ts, 43).
    clientId: text("client_id").notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    // How many of the thread's messages (oldest-first) are already folded
    // into `summary` — lets the summarizer add only newly-aged-out messages
    // instead of re-summarizing the whole thread every turn.
    summarizedMessageCount: integer("summarized_message_count").notNull().default(0),
    // How many of the thread's messages (oldest-first) have been folded into
    // the user's durable persona (user_memory) — see features/ask/
    // persona-memory.ts. 0 = never. Makes "close this thread into memory"
    // idempotent: leaving the same thread twice (web resume, then leave
    // again) only re-extracts if new messages arrived since.
    memoryFoldedMessageCount: integer("memory_folded_message_count").notNull().default(0),
    contextKind: text("context_kind"), // board | tile | pulse | new-board
    contextRef: text("context_ref"),
    contextLabel: text("context_label"),
    isActive: boolean("is_active").notNull().default(true),
    // Pinned conversations group above the dated ones in the history list.
    pinned: boolean("pinned").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("conversation_thread_conv_idx").on(t.conversationId),
    index("conversation_thread_conv_client_idx").on(t.conversationId, t.clientId),
    // One active (web) thread per conversation per brand.
    uniqueIndex("conversation_thread_one_active_brand")
      .on(t.conversationId, t.clientId)
      .where(sql`${t.isActive}`),
  ],
);

export type ConversationThread = typeof conversationThread.$inferSelect;

// ── user_memory ───────────────────────────────────────────────────────────────
// Durable, cross-thread memory about ONE user — the persona layer the
// WhatsApp plan calls L3 (whatsapp-ask-munim-plan §7.1, D10). Everything else
// Ask remembers is per-thread (history window, rolling summary, active
// context); this is the one row that survives a thread ending, and it is
// rendered into every ask as the `durableMemory` block.
//
// `persona` is jsonb rather than columns because its shape is the extraction
// prompt's output and will evolve with it (role, focus stores/topics, stated
// preferences, a short ring of recent-thread intents — see UserPersona in
// features/ask/persona-memory-core.ts). Written ONCE per closed thread by a
// read-merge-write, never per turn — the founder's "do not bombard the API"
// constraint is the design, not an optimisation.
//
// One row per user PER BRAND (schema 43): what Munim learned about a person
// while they worked on one brand (its stores, its topics) is never carried
// into another brand's answers.
export const userMemory = pgTable(
  "user_memory",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The brand ('default' = the demo) — see conversationThread.clientId. */
    clientId: text("client_id").notNull(),
    persona: jsonb("persona").notNull().default({}),
    /** How many closed threads have been merged in — a cheap "how much does it know" signal. */
    threadsFolded: integer("threads_folded").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("user_memory_user_client_unique").on(t.userId, t.clientId)],
);

export type UserMemory = typeof userMemory.$inferSelect;

// ── whatsapp_identity ─────────────────────────────────────────────────────────
// The phone -> Munim-user allowlist for the inbound Cloud API DM bot
// (features/whatsapp-cloud). A message from a number with no enabled row here
// never reaches the LLM.
//
// Deliberately NOT whatsapp_connection, despite that table's comment above
// offering itself for the job (whatsapp-ask-munim-plan §4.1 / Q1, answered
// 2026-09-04). Two reasons, both structural rather than stylistic:
//
//   1. whatsapp_connection is one row per user who has PAIRED A BAILEYS
//      SESSION, and its wa_own_number is only populated once that socket
//      reports it. A teammate who is allowed to DM the bot but never scans a
//      QR code would have no row at all — identity would depend on an
//      unrelated transport's onboarding state.
//   2. The two numbers mean different things. wa_own_number is "the number
//      Munim SENDS pulses THROUGH for this user"; `phone` here is "a number
//      Munim ACCEPTS questions FROM as this user". They can legitimately
//      differ, and conflating them would let a delivery change silently
//      re-point an access grant.
//
// Admin-managed and backend-only by explicit decision: an admin inserts the
// row (POST /api/whatsapp-cloud/allowlist), there is no verification
// ceremony, and self-service linking is deferred. An empty table therefore
// means "the bot answers nobody", which is the correct default for a table
// that grants data access.
//
// activeThreadId is the DM's own conversation pointer, kept HERE rather than
// on conversation_thread.is_active on purpose: is_active is the web's
// single-active-thread pointer, and one shared pointer would mean a WhatsApp
// message silently switching which thread the user's browser tab resumes
// (and vice versa). One pointer per surface; they never contend.
export const whatsappIdentity = pgTable(
  "whatsapp_identity",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Digits only, country code first, no '+' — the shape Meta's `from` uses. */
    phone: text("phone").notNull(),
    /** Admin-set display label ("Abhishek — personal"). Never identity-authoritative. */
    label: text("label"),
    /** false = access revoked without losing the row's history. */
    enabled: boolean("enabled").notNull().default(true),
    /** The DM's current conversation thread. Null until the first message. */
    activeThreadId: uuid("active_thread_id").references(() => conversationThread.id, {
      onDelete: "set null",
    }),
    /** When that thread last saw traffic — drives the idle-timeout new-thread rule. */
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    createdBy: text("created_by").notNull().default("admin"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("whatsapp_identity_phone_unique").on(t.phone)],
);

export type WhatsAppIdentity = typeof whatsappIdentity.$inferSelect;
export type InsertWhatsAppIdentity = typeof whatsappIdentity.$inferInsert;

// ── conversation_message ──────────────────────────────────────────────────────
// `answer` holds the full answer payload (stats, chart spec, table) so a past
// answer card re-renders exactly as it did when first returned. The design
// requires scrolling back through every previous answer, which is impossible
// if only the text is kept.
export const conversationMessage = pgTable(
  "conversation_message",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => conversationThread.id, { onDelete: "cascade" }),
    role: text("role").notNull(), // user | munim
    text: text("text").notNull(),
    contextKind: text("context_kind"),
    contextRef: text("context_ref"),
    contextLabel: text("context_label"),
    answer: jsonb("answer"),
    /** Array of attachment metadata: { objectPath, name, mimeType, size }. */
    attachments: jsonb("attachments"),
    /**
     * "Reply to this message" (web UI + WhatsApp quoted replies): the earlier
     * message in the SAME thread this one is a follow-up to. Additive,
     * nullable, self-referencing — metadata riding on a linear thread, not a
     * fork. Null for every ordinary turn. onDelete "set null" so deleting the
     * target message (thread reset, export/clear) never blocks deletion.
     */
    replyToMessageId: uuid("reply_to_message_id").references((): AnyPgColumn => conversationMessage.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("conversation_message_thread_idx").on(t.threadId)],
);

export type ConversationMessage = typeof conversationMessage.$inferSelect;

// ── target ────────────────────────────────────────────────────────────────────
// Targets were an in-memory Map seeded at boot, so every edit was lost on
// restart. They also only covered revenue/bills/avgBill at store grain, while
// the v2 design makes them any metric × any grain.
//
// This table is on the hot path: getRevenueTarget feeds MTD pace on Network
// Pulse and every board KPI, so reads go through an in-process cache (see
// features/analytics/data/targets.ts) rather than hitting Postgres per store.
export const target = pgTable(
  "target",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    metric: text("metric").notNull(), // revenue | bills | avgBill | sellThrough | attachRate
    grain: text("grain").notNull().default("store"), // store | category | region | network
    entityId: text("entity_id").notNull(), // store id, category name, zone, or "network"
    entityLabel: text("entity_label").notNull(),
    period: text("period").notNull(), // YYYY-MM
    value: integer("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").notNull().default("admin"),
  },
  (t) => [
    uniqueIndex("target_unique").on(t.clientId, t.metric, t.grain, t.entityId, t.period),
  ],
);

export type Target = typeof target.$inferSelect;
export type InsertTarget = typeof target.$inferInsert;

// ── pulse ─────────────────────────────────────────────────────────────────────
// A named, user-facing scheduled report that carries one or more cards
// delivered together. This is the v2 composition layer.
//
// It sits above pulse_subscription rather than replacing it. The scheduler
// (features/pulse/scheduler.ts, ~800 lines) is keyed on subscription id
// throughout, including the durable dispatch claim that stops a report being
// sent twice to a real WhatsApp group. Re-keying that is a separate change
// that has to be verified against live Baileys on a deployed app, so each pulse keeps
// a 1:1 subscription per card and writes through to it. Cutting the cron loop
// over to read pulses directly is the follow-up.
export const pulse = pgTable(
  "pulse",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    name: text("name").notNull(),
    // builtin | board | tile | question — where the pulse came from
    sourceKind: text("source_kind").notNull().default("builtin"),
    sourceRef: text("source_ref"),
    sourceLabel: text("source_label").notNull().default("Built in"),
    // The board this pulse was created from, if any. Feeds the digest card's
    // "Open board" action and lets the digest derive a function label from
    // board.section instead of storing a second, competing taxonomy on pulse.
    sourceBoardSlug: text("source_board_slug"),
    // The Ask conversation this pulse was created FROM (ask-origin only).
    // "Ask Munim for a follow-up" and "Back to the Ask Munim chat" resume
    // THIS thread — before this column they fell back to whichever thread
    // was last active in the tab, which is only right immediately after
    // creation (Abhishek, 30-Aug). Null for board/config-origin pulses.
    originThreadId: text("origin_thread_id"),
    // 'draft' | 'active' (30-Aug). A draft is a REAL pulse being composed —
    // it renders, refines and test-sends, but joins no digest, registers no
    // digest cron and is not offered for subscription until published
    // ("Create pulse" = publish-to-digest). Everything pre-dating the column
    // is active.
    status: text("status").notNull().default("active"),
    // Digest refresh cadence — daily | live. Independent of cadence/sendTime/days
    // below, which now govern the WhatsApp send schedule only (pulse create-step
    // redesign, see .agents/HANDOFF-pulse-create-step.md §4B).
    refreshMode: text("refresh_mode").notNull().default("daily"),
    // Which layout WhatsApp sends: the as-built digest layout, or the
    // phone-fit variant stored per-card in pulse_card.card_spec.waVariant
    // (§4D, phase 4 — board-origin pulses only; ask-origin never needs this).
    waLayout: text("wa_layout").notNull().default("digest"),
    cadence: text("cadence").notNull().default("daily"),
    sendTime: text("send_time").notNull().default("07:30"),
    days: text("days").notNull().default("*"),
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    enabled: boolean("enabled").notNull().default(true),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    createdBy: text("created_by").notNull().default("admin"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pulse_client_idx").on(t.clientId),
    uniqueIndex("pulse_client_name_unique").on(
      t.clientId,
      sql`lower(btrim(${t.name}))`,
    ),
  ],
);

export type Pulse = typeof pulse.$inferSelect;
export type InsertPulse = typeof pulse.$inferInsert;

// ── pulse_card ────────────────────────────────────────────────────────────────
// One card inside a pulse. `reportType` links to the R1–R7 renderer that
// actually produces the image; `subscriptionId` is the row the scheduler
// dispatches, kept in sync so delivery behaviour is unchanged.
export const pulseCard = pgTable(
  "pulse_card",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pulseId: uuid("pulse_id")
      .notNull()
      .references(() => pulse.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("report"), // report | answer
    title: text("title").notNull(),
    reportType: text("report_type"),
    cardSpec: jsonb("card_spec"),
    subscriptionId: uuid("subscription_id").references(() => pulseSubscription.id),
    order: integer("order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pulse_card_pulse_idx").on(t.pulseId)],
);

export type PulseCard = typeof pulseCard.$inferSelect;

// ── pulse_recipient ───────────────────────────────────────────────────────────
// Who receives the pulse. Recipients are channels — a WhatsApp group is only
// selectable once it has been promoted to a channel, which the channel table
// already models (registration is promotion).
export const pulseRecipient = pgTable(
  "pulse_recipient",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pulseId: uuid("pulse_id")
      .notNull()
      .references(() => pulse.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("pulse_recipient_unique").on(t.pulseId, t.channelId)],
);

export type PulseRecipient = typeof pulseRecipient.$inferSelect;

// ── pulse_retirement ─────────────────────────────────────────────────────────
// A durable record that the owner deleted a pulse, so the boot-time seeders
// don't put it back.
//
// Deleting a pulse removes the row, which is exactly what the seeders test for
// before recreating one. Without a tombstone every catalogue seeder treats a
// deliberate delete as a gap to fill, and the pulse returns on the next
// restart — for the digest catalogue, returning *enabled*.
//
// Keyed by how each recreator identifies a pulse, because they don't agree:
//
//   name        — seedDigestPulses and seedExamplePulses match on pulse.name
//   source_ref  — seedPulses matches on `registry:<id>`, so it survives a rename
//   subscription— migrateSubscriptionsToPulses matches on "is this
//                 pulse_subscription claimed by any pulse_card?". Deleting a
//                 pulse cascades its cards, unclaiming the subscription, so
//                 the migration re-wraps it into a brand new pulse. A
//                 name-only tombstone does NOT stop this one.
//
// A key is retired, not the pulse id: the id is gone, and the whole point is to
// recognise the *next* attempt to recreate the same thing.
// A saved composer skill — a named instruction the user replays from the
// Ask composer's + menu (mirrors the M365 add-in's Skills). scope "user" =
// creator-only; "global" = visible to every account (seeded/promoted, never
// created through the public route). /skillify writes source_thread_id so a
// skill can point back at the conversation it was distilled from.
export const userSkill = pgTable("user_skill", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  scope: text("scope").notNull().default("user"),
  sourceThreadId: text("source_thread_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pulseRetirement = pgTable(
  "pulse_retirement",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    // name | source_ref | subscription
    keyKind: text("key_kind").notNull(),
    key: text("key").notNull(),
    // Kept for the audit trail only — `key` is what the seeders match on.
    pulseName: text("pulse_name"),
    retiredBy: text("retired_by"),
    retiredAt: timestamp("retired_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pulse_retirement_unique").on(t.clientId, t.keyKind, t.key)],
);

export type PulseRetirement = typeof pulseRetirement.$inferSelect;

// ── digest_subscription ──────────────────────────────────────────────────────
// Who reads a pulse in the Pulse Digest. This is a *different* question from
// pulse_subscription (who receives the WhatsApp delivery) — self-serve,
// per-user, no admin approval, editable independently. A pulse can have
// digest subscribers with no WhatsApp recipients at all, and vice versa.
export const digestSubscription = pgTable(
  "digest_subscription",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pulseId: uuid("pulse_id")
      .notNull()
      .references(() => pulse.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("digest_subscription_user_pulse_unique").on(t.userId, t.pulseId)],
);

export type DigestSubscription = typeof digestSubscription.$inferSelect;
export type InsertDigestSubscription = typeof digestSubscription.$inferInsert;

// ── digest_card ───────────────────────────────────────────────────────────────
// Card content is user-independent — same metric, same number, same why — so
// this is keyed on (pulse_id, business_date), NOT (pulse_id, user_id). Keying
// by user would duplicate every card across every subscriber and defeat the
// "one card, rewritten every run" rule. Every run of a pulse on a given
// business day UPSERTs the same row; a new business_date gets a new row,
// which is what makes the seven-day tail and the expired-unread group
// possible. Per-user read/flag/snooze state lives in digest_disposition, not
// here — visibility comes from digest_subscription. business_date is
// computed in Asia/Kolkata (see digest-service), not UTC.
export const digestCard = pgTable(
  "digest_card",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pulseId: uuid("pulse_id")
      .notNull()
      .references(() => pulse.id, { onDelete: "cascade" }),
    // The card this row is an instance of. Null only on rows written before
    // the card-log migration whose pulse had no cards to point at.
    cardId: uuid("card_id").references(() => pulseCard.id, { onDelete: "cascade" }),
    runAt: timestamp("run_at", { withTimezone: true }).notNull(),
    businessDate: date("business_date").notNull(),
    // ── Headline shape: the D_* catalogue. Null on renderer-backed rows. ──
    severity: text("severity"), // act_today | needs_look | worth_knowing | on_track
    title: text("title").notNull(),
    value: text("value"),
    deltaPrior: text("delta_prior"),
    deltaTarget: text("delta_target"),
    deltaPriorDirection: integer("delta_prior_direction").notNull().default(0), // -1 | 0 | 1
    deltaTargetDirection: integer("delta_target_direction").notNull().default(0), // -1 | 0 | 1
    comparisonNote: text("comparison_note"),
    driverSummary: text("driver_summary"),
    why: text("why"),
    drivers: jsonb("drivers"), // { label, value, delta }[] — 4 rows
    sparkSeries: jsonb("spark_series"), // number[] — 14 points, most recent last
    // ── Card shape: a registry renderer key plus the model it draws. ──────
    // The model is stored, not recomputed on read: the digest is a LOG, and a
    // card must still show the numbers it showed on the day it ran. Re-deriving
    // would silently rewrite history every time the underlying data moved.
    renderer: text("renderer"),
    model: jsonb("model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Keyed on the CARD, not the pulse — a pulse carrying six cards writes six
    // rows a day. The old (pulse_id, business_date) key forbade exactly that.
    uniqueIndex("digest_card_card_business_date_unique").on(t.cardId, t.businessDate),
    index("digest_card_business_date_idx").on(t.businessDate),
    index("digest_card_card_idx").on(t.cardId),
  ],
);

export type DigestCard = typeof digestCard.$inferSelect;
export type InsertDigestCard = typeof digestCard.$inferInsert;

// ── digest_disposition ───────────────────────────────────────────────────────
// Per-user, per-card state. States are mutually exclusive — setting one
// clears the others for that card (enforce this in one place, server-side;
// a card appearing in two tabs at once was a real bug once and the counts
// stopped adding up). resolved_at on a flagged card moves it to Read; it does
// not delete the row, so the note survives.
export const digestDisposition = pgTable(
  "digest_disposition",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    cardId: uuid("card_id")
      .notNull()
      .references(() => digestCard.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: text("state").notNull().default("unread"), // unread | read | flagged | snoozed
    note: text("note"), // flagged only
    snoozeUntil: date("snooze_until"), // snoozed only
    resolvedAt: timestamp("resolved_at", { withTimezone: true }), // flagged only
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("digest_disposition_card_user_unique").on(t.cardId, t.userId)],
);

export type DigestDisposition = typeof digestDisposition.$inferSelect;
export type InsertDigestDisposition = typeof digestDisposition.$inferInsert;

// ── materialization_snapshot ──────────────────────────────────────────────────
// One immutable row per canonical key × data version. Once published, the row
// is never updated — a new version produces a new row. Payload bytes live in
// Object Storage at objectPath; only metadata lives here.
//
// freshnessClass: "live" (requested freshness), "stale" (served while refresh
// runs), "warming" (background prefetch that has not yet been requested).
export const materializationSnapshot = pgTable(
  "materialization_snapshot",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Stable, deterministic key derived from (endpoint path + sorted query).
    // Example: "v3:trading/day?grain=network"
    canonicalKey: text("canonical_key").notNull(),
    // Opaque hash of source file stats — changes whenever data files change.
    dataVersion: text("data_version").notNull(),
    // Business date cheaply derived from the data (YYYY-MM-DD), or null.
    businessDate: date("business_date"),
    // Schema version of this snapshot row format (monotone integer).
    schemaVersion: integer("schema_version").notNull().default(1),
    // MIME type stored: "application/json" or "application/octet-stream"
    contentType: text("content_type").notNull(),
    // Object Storage path: "/<bucket>/<...>"
    objectPath: text("object_path").notNull(),
    // SHA-256 hex of the payload bytes (verified on read).
    contentHash: text("content_hash").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
    // "live" | "stale" | "warming"
    freshnessClass: text("freshness_class").notNull().default("live"),
  },
  (t) => [
    // At most one snapshot per canonical key × data version (the current good one).
    uniqueIndex("mat_snapshot_key_version_unique").on(t.canonicalKey, t.dataVersion),
    index("mat_snapshot_key_idx").on(t.canonicalKey),
    index("mat_snapshot_version_idx").on(t.dataVersion),
  ],
);

export type MaterializationSnapshot = typeof materializationSnapshot.$inferSelect;
export type InsertMaterializationSnapshot = typeof materializationSnapshot.$inferInsert;

// ── materialization_job ────────────────────────────────────────────────────────
// Durable queue of compute jobs. A job is created on cache miss, claimed by a
// worker, and completed by publishing a snapshot. Only one queued/running job
// per canonical key × data version is allowed (partial unique index). Failed
// jobs stay for retry inspection; completed jobs can be pruned.
//
// status: "queued" | "running" | "succeeded" | "failed"
// kind:   "v3-endpoint" (board API proxy) — extensible for Pulse/Digest later
export const materializationJob = pgTable(
  "materialization_job",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Handler kind — maps to a registered handler function.
    kind: text("kind").notNull(),
    canonicalKey: text("canonical_key").notNull(),
    dataVersion: text("data_version").notNull(),
    // Arbitrary handler-specific payload (endpoint path, query params, etc.)
    descriptor: jsonb("descriptor").notNull(),
    // Lower number = higher priority (0 = urgent, 10 = background warming)
    priority: integer("priority").notNull().default(5),
    // "queued" | "running" | "succeeded" | "failed"
    status: text("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    // Earliest time this job may be claimed (for backoff after failure).
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    // Set by the worker that claimed the job.
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    // Last error message (failed jobs).
    lastError: text("last_error"),
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    // Only one active (queued or running) job per canonical key + data version.
    uniqueIndex("mat_job_key_version_active_unique")
      .on(t.canonicalKey, t.dataVersion)
      .where(sql`status IN ('queued', 'running')`),
    index("mat_job_status_available_idx").on(t.status, t.availableAt),
    index("mat_job_key_idx").on(t.canonicalKey),
  ],
);

export type MaterializationJob = typeof materializationJob.$inferSelect;
export type InsertMaterializationJob = typeof materializationJob.$inferInsert;

// ── board_generation ────────────────────────────────────────────────────────
// One row per (board, dataVersion, windowKey) refresh attempt. A generation is
// "complete" only once every one of its requiredKeys has a published snapshot
// at dataVersion (materializations/generations.ts tryCompleteGeneration).
//
// cadence: "daily" | "hourly" | "adhoc"
// status:  "building" | "complete" | "failed"
export const boardGeneration = pgTable(
  "board_generation",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    boardSlug: text("board_slug").notNull(),
    dataVersion: text("data_version").notNull(),
    // e.g. "2026-08-24" (daily), "2026-08-24T07" (hourly), "adhoc:<ts>"
    windowKey: text("window_key").notNull(),
    cadence: text("cadence").notNull(),
    // Array of canonicalKey strings this generation must publish to complete.
    requiredKeys: jsonb("required_keys").notNull(),
    status: text("status").notNull().default("building"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("board_generation_slug_version_window_unique").on(
      t.boardSlug,
      t.dataVersion,
      t.windowKey,
    ),
    index("board_generation_slug_status_completed_idx").on(
      t.boardSlug,
      t.status,
      t.completedAt,
    ),
  ],
);

export type BoardGeneration = typeof boardGeneration.$inferSelect;
export type InsertBoardGeneration = typeof boardGeneration.$inferInsert;

// ── refresh_window ────────────────────────────────────────────────────────────
// The DB-claimed schedule authority for board refreshes. One row per (board,
// cadence, windowKey), created only once via INSERT ... ON CONFLICT DO
// NOTHING — whichever process/replica wins the race owns driving that
// window's refresh. This is what makes the schedule safe across Autoscale's
// scale-to-zero / multi-replica behavior; node-cron alone cannot coordinate
// that.
//
// outcome: "unchanged" | "refreshed" | "failed" (null while unsatisfied)
export const refreshWindow = pgTable(
  "refresh_window",
  {
    boardSlug: text("board_slug").notNull(),
    cadence: text("cadence").notNull(),
    windowKey: text("window_key").notNull(),
    claimedBy: text("claimed_by").notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
    satisfiedAt: timestamp("satisfied_at", { withTimezone: true }),
    outcome: text("outcome"),
  },
  (t) => [
    primaryKey({ columns: [t.boardSlug, t.cadence, t.windowKey] }),
  ],
);

export type RefreshWindow = typeof refreshWindow.$inferSelect;
export type InsertRefreshWindow = typeof refreshWindow.$inferInsert;

// ── metric_dictionary_entry ──────────────────────────────────────────────────
// The curated, human-editable presentation layer over a metric already defined
// in SEMANTIC_LAYER (api-server/features/ask/semantic-layer/schema.ts). This
// table owns label / description override / domain / owner / visibility ONLY
// — never the executable spec (table, column, aggregation, or registry fn),
// which stays compiled TypeScript so a board and Ask Munim can never compute
// the same metric two different ways. `metricTable` + `metricName` point at
// the live SEMANTIC_LAYER entry; definition/formula/unit are resolved from
// there at read time, not stored here.
export const metricDictionaryEntry = pgTable(
  "metric_dictionary_entry",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientId: text("client_id").notNull().default("default"),
    metricTable: text("metric_table").notNull(), // SEMANTIC_LAYER table key
    metricName: text("metric_name").notNull(), // SEMANTIC_LAYER metric name
    label: text("label").notNull(),
    descriptionOverride: text("description_override"), // null = fall back to the metric's own formulaDescription
    grain: text("grain"),
    // product | inventory | sales | website | marketing | ops | uncategorized
    domain: text("domain").notNull().default("uncategorized"),
    ownerUserId: uuid("owner_user_id").references(() => users.id),
    ownerLabel: text("owner_label"), // free-text fallback when the owner has no app account
    source: text("source").notNull().default("curated"), // curated | candidate (candidate = v2 auto-sync)
    status: text("status").notNull().default("active"), // active | hidden | archived
    candidateReason: text("candidate_reason"), // set only when source = 'candidate'
    updatedBy: uuid("updated_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("metric_dictionary_entry_unique").on(t.clientId, t.metricTable, t.metricName),
  ],
);

export type MetricDictionaryEntry = typeof metricDictionaryEntry.$inferSelect;
export type InsertMetricDictionaryEntry = typeof metricDictionaryEntry.$inferInsert;

// ── metric_dictionary_changelog ──────────────────────────────────────────────
// Append-only audit log, same shape as board_version: one row per change with
// a full before/after snapshot of the entry, so "who changed this and when"
// is a read, never a guess. Written in the same transaction as the entry
// update it records.
//
// Also doubles as the change-REQUEST queue (9-Sep): a metric's formula stays
// compiled code (never editable from this row), so "please change this" is
// logged here as action='change_requested' with before/after both set to the
// entry's CURRENT snapshot (nothing changed yet) and status='open'. status/
// resolutionNote/lastNudgedAt are meaningless on every other action (always
// null there) — one table serves both the audit trail and the request queue
// so a metric's row has a single "here's everything that ever happened to
// it" log, per the metric-dictionary-governance table's own reuse-over-new
// convention.
export const metricDictionaryChangelog = pgTable(
  "metric_dictionary_changelog",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => metricDictionaryEntry.id, { onDelete: "cascade" }),
    action: text("action").notNull(), // created | edited | hidden | unhidden | archived | change_requested
    before: jsonb("before"), // full entry snapshot pre-change; null on 'created'
    after: jsonb("after").notNull(), // full entry snapshot post-change (== before, unchanged, on 'change_requested')
    changedBy: uuid("changed_by").references(() => users.id),
    note: text("note"),
    // Request lifecycle — set only on action='change_requested', else null.
    status: text("status"), // open | in_progress | resolved | no_action
    resolutionNote: text("resolution_note"), // admin's remark on close, if any
    lastNudgedAt: timestamp("last_nudged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("metric_dictionary_changelog_entry_idx").on(t.entryId, t.createdAt)],
);

export type MetricDictionaryChangelog = typeof metricDictionaryChangelog.$inferSelect;
export type InsertMetricDictionaryChangelog = typeof metricDictionaryChangelog.$inferInsert;

// ── ask_llm_usage ─────────────────────────────────────────────────────────────
// The LLM spend ledger: one row per Gemini call an Ask Munim answer made
// (plan / answer / revise / design-review / deep-dive), with its tokens and an
// indicative cost, stamped with the ENVIRONMENT it ran in — dev and prod share
// this database, so `env` is what keeps their meters apart. Written fire-and-
// forget by features/ask/llm-usage-ledger.ts; read by GET /api/ask/llm-usage.
// Until 10-Sep-2026 this block lived only inside the answer JSON and was
// forgotten on arrival, which is how two days of testing cost ₹2,500 with no
// breakdown.
// PARTITIONED by month on created_at since v30 (ensure-schema.ts owns the
// DDL: parent + monthly partitions + a DEFAULT catch-all + retention). That
// is why the primary keys below are composite — Postgres requires the
// partition key in every unique constraint. Inserts and reads address the
// parent table name; nothing else in the code knows about partitions.
export const askLlmUsage = pgTable(
  "ask_llm_usage",
  {
    id: uuid("id").defaultRandom().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** "prod" | "dev" | "local" — lib/runtime-env.ts */
    env: text("env").notNull(),
    /** Who asked: "app" | "board-tile" | "whatsapp" | "eval" | … */
    source: text("source").notNull(),
    userId: uuid("user_id"),
    threadId: uuid("thread_id"),
    question: text("question").notNull(),
    /** "graph" | "legacy" */
    engine: text("engine"),
    /** Pipeline call: plan / replan / answer / revise / design-review / deep-dive */
    node: text("node").notNull(),
    model: text("model").notNull(),
    /**
     * The Gemini service tier this call actually ran under — "flex" |
     * "standard" | "priority" (lib/integrations-gemini-ai/src/policy.ts's
     * `servedTier` stamp, read by llm-usage.ts usageFromResponse). Null when
     * no tier was sent (today's live-traffic default) and on every row
     * written before v34 — both were, and still are, priced at the standard
     * rates. Flex-labelled eval runs from before v34 are recorded at roughly
     * DOUBLE their real cost; read them at ~half.
     */
    tier: text("tier"),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    thoughtTokens: integer("thought_tokens").notNull().default(0),
    /** US cents at the list prices in llm-usage.ts — an estimate, not a bill. */
    estimatedCostCents: doublePrecision("estimated_cost_cents").notNull().default(0),
    /** Whole-answer wall clock, repeated on each of its rows. */
    totalMs: integer("total_ms"),
    /** Links the call to its answer attempt in ask_llm_run (null on rows from before v29). */
    askId: uuid("ask_id"),
    /** The model's thought summary for this call, when it requested one (truncated). */
    thoughtSummary: text("thought_summary"),
    /**
     * Character length of each per-question prompt part, keyed by a stable
     * name (e.g. planner: semanticIndex/memory/retryFeedback/history/question;
     * answer/revise: dataSnapshot/semanticContext/gathered/memory/summary/
     * activeContext/contextBlock/plannerBlock/question/tablesInPlan). Flat
     * {part: number}, characters not tokens — no extra API call to count
     * tokens. Null on rows written before v32 and on zero-token rows (e.g.
     * plan-cache hits, which send no prompt). See features/ask/config.ts and
     * llm-usage.ts for how it's built (blueprint C8b).
     */
    contextSizes: jsonb("context_sizes"),
    /**
     * promptChars / 3.5 (see CHARS_PER_TOKEN_ESTIMATE in config.ts), computed
     * BEFORE the call so a budget can be logged without waiting on the
     * response. Compare against promptTokens (from the real usageMetadata,
     * once the call returns) to calibrate the ratio later. Null on rows
     * written before v32.
     */
    estInputTokens: integer("est_input_tokens"),
    /**
     * True when estInputTokens exceeded that node's ASK_NODE_INPUT_BUDGET at
     * call time. Log-only (blueprint C9): nothing is trimmed or blocked
     * because of this flag today — see ASK_BUDGET_TRIM in config.ts. Null on
     * rows written before v32 or where no budget check ran.
     */
    overBudget: boolean("over_budget"),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index("ask_llm_usage_env_created_idx").on(t.env, t.createdAt),
  ],
);

export type AskLlmUsageRow = typeof askLlmUsage.$inferSelect;

// ── ask_llm_run ───────────────────────────────────────────────────────────────
// ONE row per answer attempt — the unit a person thinks in ("that question
// cost 9¢ and went round twice"). A thread's turns are its runs in created_at
// order; the run's Gemini calls are the ask_llm_usage rows sharing ask_id.
// Written by features/ask/llm-usage-ledger.ts together with the call rows,
// including attempts that threw before producing an answer (status "error").
export const askLlmRun = pgTable(
  "ask_llm_run",
  {
    askId: uuid("ask_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    env: text("env").notNull(),
    source: text("source").notNull(),
    userId: uuid("user_id"),
    threadId: uuid("thread_id"),
    /** The graph engine's run id (AskResult.runId), when the graph ran. */
    runId: text("run_id"),
    engine: text("engine"),
    question: text("question").notNull(),
    /** The answer text, truncated; null when the attempt threw. */
    answer: text("answer"),
    /** "ok" | "failed" (the pipeline answered that it could not) | "error" (it threw) */
    status: text("status").notNull().default("ok"),
    failureReason: text("failure_reason"),
    planAttempts: integer("plan_attempts"),
    passes: integer("passes"),
    replans: integer("replans").notNull().default(0),
    revises: integer("revises").notNull().default(0),
    designReviews: integer("design_reviews").notNull().default(0),
    deepDives: integer("deep_dives").notNull().default(0),
    planCached: boolean("plan_cached").notNull().default(false),
    /** Why it went round again: the validator's findings before the revision … */
    validatorFindings: jsonb("validator_findings").notNull().default([]),
    /** … the ones still standing after it … */
    residualFindings: jsonb("residual_findings").notNull().default([]),
    /** … and the design review's. */
    designFindings: jsonb("design_findings").notNull().default([]),
    calls: integer("calls").notNull().default(0),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    thoughtTokens: integer("thought_tokens").notNull().default(0),
    estimatedCostCents: doublePrecision("estimated_cost_cents").notNull().default(0),
    totalMs: integer("total_ms"),
    /** AskResult.timing.stages — ms per pipeline stage. */
    stages: jsonb("stages").notNull().default({}),
    /**
     * AskResult.trace — one entry per run_metric/run_investigation/etc. call
     * either engine made (call-trace.ts's CallTraceEntry[]), with the reason
     * text on a failed call. Nullable: absent on rows written before this
     * column existed (v31) and on an attempt that threw before a trace was
     * ever built.
     */
    trace: jsonb("trace"),
    /**
     * What the answer proposed (agent write-tools spec §6): { tool, action,
     * attachable, errors } — tool "propose_card" (the agent engine) or
     * "route" (the route's own code-computed proposal). Null when there was
     * none, and on rows written before v33.
     */
    proposal: jsonb("proposal"),
    /** Set true by the approve write that carried this run's askId. Null = not (yet) accepted. */
    proposalAccepted: boolean("proposal_accepted"),
  },
  (t) => [
    primaryKey({ columns: [t.askId, t.createdAt] }),
    index("ask_llm_run_env_created_idx").on(t.env, t.createdAt),
    index("ask_llm_run_thread_idx").on(t.threadId, t.createdAt),
  ],
);

export type AskLlmRunRow = typeof askLlmRun.$inferSelect;

// ── rawspec_gap ───────────────────────────────────────────────────────────────
// The rawSpec promotion queue's ledger (T5, 27-Sep-2026). One row per
// dictionary-miss rawSpec Ask executed — the formula the planner composed
// because no named metric fit — keyed on the FORMULA SHAPE only (real table,
// aggregation, column, preAggregate shape, divideBy, latestOnly; never filter
// values, dates or dimension), so two questions that differ only in "which
// store" land on one key. Written fire-and-forget by
// features/ask/rawspec-gap-ledger.ts beside metric-tool.ts's dictionary-miss
// warn; read by GET /api/semantic-layer/metric-requests/suggested, which
// ranks keys by distinct questions and renders each as a DRAFT definition.
// Privacy: only a sha256 of the question and its first 200 characters are
// kept. Retention: rows older than 90 days may be pruned (pruneRawSpecGaps).
export const rawspecGap = pgTable(
  "rawspec_gap",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** The readable formula key — rawspec-gap.ts gapKeyOf. */
    key: text("key").notNull(),
    /** Real Parquet table (sales_sku_day, inventory_snapshot, …). */
    table: text("real_table").notNull(),
    aggregation: text("aggregation").notNull(),
    column: text("column_name").notNull(),
    /** The formula shape (RawSpecShape) — no filter values. */
    spec: jsonb("spec").notNull(),
    questionHash: text("question_hash"),
    /** First 200 characters of the question, for the example shown to the reviewer. */
    questionHead: text("question_head"),
    userId: uuid("user_id"),
    /** "workflow" | "agent" | "tile" */
    source: text("source").notNull().default("workflow"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** The brand the question was asked in — brandClientId(); 'default' = the demo (version 40). */
    clientId: text("client_id").notNull().default("default"),
  },
  (t) => [index("rawspec_gap_key_at_idx").on(t.key, t.at), index("rawspec_gap_at_idx").on(t.at)],
);

export type RawspecGapRow = typeof rawspecGap.$inferSelect;
export type InsertRawspecGapRow = typeof rawspecGap.$inferInsert;

// ── metric_request ────────────────────────────────────────────────────────────
// A request for a metric that does NOT exist yet (the OpenAPI MetricRequest
// contract: POST /api/semantic-layer/metric-requests). A change to an
// EXISTING metric stays on that metric's own changelog row
// (metric_dictionary_changelog, action='change_requested') — a new metric
// has no entry to hang a changelog on, hence this table. `source_gap_key`
// ties a request back to the rawspec_gap key it was drafted from, so the
// suggestions list can say "already requested". Approve-first: a row here
// is a human's ask; the metric itself is still added by hand via the
// munim-add-metric skill.
export const metricRequest = pgTable(
  "metric_request",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    metricName: text("metric_name").notNull(),
    tableName: text("table_name").notNull(),
    /** formula_change | add_metric | rename | other */
    requestType: text("request_type").notNull().default("add_metric"),
    description: text("description").notNull(),
    sourceGapKey: text("source_gap_key"),
    /** The DraftMetric at request time, when drafted from a gap. */
    draft: jsonb("draft"),
    submittedBy: uuid("submitted_by").references(() => users.id),
    /** pending | acknowledged | approved | rejected. A draft metric saved
     *  from Ask stays pending until an admin approves or rejects it on
     *  /metrics; approved ones are merged into schema.ts by the daily job. */
    status: text("status").notNull().default("pending"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    /** Who approved / rejected it, when, and why (version 39). */
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNote: text("review_note"),
    /** The brand it belongs to — brandClientId(); 'default' = the demo. One
     *  deployment serves the demo and every brand, so drafts never cross
     *  brands (version 40). */
    clientId: text("client_id").notNull().default("default"),
  },
  (t) => [index("metric_request_gap_key_idx").on(t.sourceGapKey)],
);

export type MetricRequestRow = typeof metricRequest.$inferSelect;
export type InsertMetricRequestRow = typeof metricRequest.$inferInsert;

