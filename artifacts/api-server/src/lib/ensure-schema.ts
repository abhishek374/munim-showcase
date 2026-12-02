/**
 * Startup schema guard for the pulse delivery refactor.
 *
 * Production deploys run the built server directly (scripts/start-production.sh)
 * without a drizzle-kit push step, so an existing database upgraded to this
 * release would be missing the channel table, the new pulse_subscription
 * columns, and the dispatch-claim unique index. This module applies that
 * delta idempotently on boot — every statement is IF NOT EXISTS / ADD COLUMN
 * IF NOT EXISTS, so re-running is a no-op and dev databases (already pushed
 * via drizzle-kit) are untouched.
 *
 * Keep this in sync with lib/db/src/schema/index.ts. New DDL added there for
 * the delivery model must be mirrored here until a real migration runner
 * exists.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { DEFAULT_OWNER_EMAIL } from "./admin.js";
import { connectGuarded } from "./db-guard.js";

// 6: adds pulse_retirement (durable pulse deletes).
// 7: digest_card carries card_id/renderer/model and re-keys on the card.
// 8: pulse names unique per client (dedupe, then pulse_client_name_unique).
//    The index shipped at 7 without a bump, so no gated database ever ran it —
//    the register's uniqueness was app-code-only until this.
// 9: pulse.origin_thread_id (ask-origin pulses resume their creating
//    conversation). Shipped at 8 without a bump — the exact mistake the
//    warning below describes, caught live 30-Aug when create-pulse 500d on
//    the missing column. The dev database was patched by hand that day, so
//    its marker may already sit at 9's DDL; ADD COLUMN IF NOT EXISTS makes
//    re-running it harmless everywhere.
// 10: pulse.status ('draft' | 'active') — draft pulses compose in the config
//     without joining the digest; "Create pulse" publishes. Default 'active'
//     keeps every pre-existing pulse exactly as it was.
// 11: user_skill (composer + menu skills, /skillify). Both sides of the
//     board-dock/pulse-status merge had claimed 10; a database already
//     stamped 10 by the pulse deploy still needs this table, hence 11.
// 12: board_version (Board Studio spec-version log — approve writes vN+1,
//     "undo that" restores an old snapshot as a new version).
// 13: board.instructions + instructions_source (standing owner guidance the
//     dock injects into every ask on that board; ⋮ menu, 31-Aug).
// 14: SKIPPED — poisoned on munim-dev. A different, unmerged branch
//     (feat/whatsapp-per-user-connections, commit 2bae8b4, never part of
//     dev's git history) was deployed directly to munim-dev out of band
//     (not via the dev branch / deploy-dev.yml), which ran ITS OWN version-14
//     DDL and stamped app_schema_version to 14 at 2026-09-03T20:42:59Z. The
//     conversation_message.reply_to_message_id migration below was ALSO
//     numbered 14 (added independently, unaware of the collision) and so was
//     silently skipped by every dev deploy since — runStartupSchema saw the
//     marker already at 14 and returned early. Confirmed live via direct
//     query: reply_to_message_id was absent from conversation_message on
//     munim-dev despite the code/types expecting it, breaking GET
//     /api/conversation with a 500. Do not reuse 14 for anything real.
// 15: conversation_message.reply_to_message_id — "Reply to this message"
//     (whatsapp-ask-munim-plan §3.4): a nullable self-reference recording
//     which earlier message in the SAME thread a turn follows up on. Linear
//     thread + reply metadata, not a fork. (Renumbered from the poisoned 14
//     above — same statement, unchanged.)
// 16: action_insight — the actions-across-boards insight ledger
//     (HANDOFF-actions-across-boards.md §17): one row per flagged
//     metric × entity × window, carrying the RCA result (verdict/why/drivers),
//     a lifecycle status and a source tag. Lives beside rca_pattern in
//     ensureRcaSchema (same raw-pool, not-app-domain-schema stance). Live dev
//     marker checked at 15 before choosing this number (4-Sep).
// 17: metric_dictionary_entry + metric_dictionary_changelog (Metric Dictionary
//     governance v1 — the curated, editable, versioned presentation layer over
//     SEMANTIC_LAYER metrics; see schema.ts's resolveDictionaryMetric). Applied
//     by hand against the live database ahead of this guard shipping (same
//     DDL, verified column-for-column) — this guard is what makes the table
//     exist on any OTHER database this app is ever pointed at, not a no-op.
//     Originally authored as "14" before this branch was rebased past the
//     16-bump above — 14 is explicitly poisoned (see that entry's own note),
//     so this was renumbered rather than reused.
// 18: whatsapp_identity — the phone -> Munim-user allowlist the Cloud API DM
//     bot resolves inbound senders against (whatsapp-ask-munim-plan §4, Q1:
//     backend-only, admin-managed, deliberately NOT riding on
//     whatsapp_connection/Baileys pairing). Additive; no backfill — an empty
//     allowlist means the bot answers nobody, which is the safe default.
//     whatsapp_connection (per-user WhatsApp linking) + channel.owner_user_id
//     / channel.visibility ALSO arrive in this same upgrade, by merging
//     feat/whatsapp-per-user-connections (2bae8b4), which originally numbered
//     them 14 — the very DDL that poisoned the marker above. They are NOT
//     given a slot of their own: every guard below runs whenever the
//     database's marker is under the current version, and all of them are
//     idempotent, so folding ensureWhatsappConnectionSchema into the 18
//     upgrade reaches every database that never ran it (prod) and is a
//     harmless no-op on the one that did out of band (munim-dev).
//
// 19: action_insight.review_verdict / reviewed_at / reviewed_by — the human
//     review step on a diagnosis (HANDOFF-actions-across-boards.md §16 item 5,
//     built in §20): "correct" / "incorrect" / null per ledger row, cleared
//     whenever the diagnosis it judged is replaced. Three additive nullable
//     columns via ADD COLUMN IF NOT EXISTS in ensureRcaSchema; no backfill.
//     origin/dev's marker checked at 18 immediately before choosing this
//     number (5-Sep) — re-check at merge time, per the note below.
//
// Bumping is REQUIRED, not cosmetic — runStartupSchema below returns early when
// the database's marker already meets this number, so a new guard added without
// a bump never runs on an existing database and its table is silently never
// created. Stamping a database by hand without shipping the matching DDL has
// the same effect and is worse, because the marker then lies: check the live
// value before choosing this number.
// Exported for the concurrency tests, which must mean "current" by THIS number
// rather than a frozen copy — a hardcoded fixture broke on the 1 -> 7 bumps.
// 18, not 17, not 16: THREE independently-developed branches have now hit this
// same collision in one afternoon — 16 was claimed by both this one's
// whatsapp_identity and feat/actions-phase2-3's action_insight (action_insight
// kept 16, this got bumped to 17); then a completely separate Metric
// Dictionary branch ALSO independently claimed 17 for
// metric_dictionary_entry/metric_dictionary_changelog and merged to dev first.
// This is not a fluke — it is what happens whenever multiple agents/sessions
// work schema changes in parallel worktrees without a shared source of truth
// for "what's the next number." Verify against origin/dev's CURRENT value
// immediately before picking a number, every time, no exceptions.
// 20: user_memory (durable cross-thread persona — whatsapp-ask-munim-plan
//     §7.1 / D10: one jsonb row per user, merged once per CLOSED thread,
//     rendered as the ask's durableMemory block) and
//     conversation_thread.memory_folded_message_count (the per-thread marker
//     that makes that fold idempotent). Additive, no backfill: an absent row
//     means "nothing remembered yet", which is exactly what a new user is.
//     origin/dev was at 18 when this branch started (5-Sep), but a SEPARATE
//     concurrent branch (feat/actions-review-rescan, action_insight review
//     columns) independently reached 19 at the same time — both agents
//     checked origin/dev at 18, correctly, and both still collided, because
//     they ran in parallel against the same starting point. Renumbered to 20
//     by hand once both were compared. This is the inherent limit of
//     "check before you pick a number": it only prevents collisions with
//     branches that already merged, not ones racing you right now.
// 21: board.revision / board.owner_user_id / board.visibility (multi-user
//     boards, 5-Sep-2026 concurrency readout). Additive with a backfill:
//     every board without an owner is assigned to DEFAULT_OWNER_EMAIL's
//     account (user-created boards whose created_by is a real user id go to
//     that user). origin/dev was at 20 when this branch started.
// 22: action_insight.last_sent_signature / last_sent_at — what the "Actions
//     across boards" pulse last SENT for each ledger row (HANDOFF §21.4): the
//     daily WhatsApp send lists only rows that are new, changed (signature
//     moved) or recovered since, and a weekly roll-up sends everything open.
//     Two additive nullable columns via ADD COLUMN IF NOT EXISTS in
//     ensureRcaSchema; no backfill (never sent = new). origin/dev at 21 when
//     this was written (5-Sep, late) — re-check at merge time, per 19/20.
// 23: whatsapp_dm_thread — the per-(owner_user_id, counterpart_jid)
//     conversation bookmark for Baileys 1:1 DMs, so a direct reply to a board
//     tile continues a thread instead of being answered in isolation. Additive,
//     nothing to backfill (an absent row means "no conversation yet", which is
//     what every pair starts as). This branch chose 22 (origin/dev verified at
//     21 both when picked and immediately before pushing) but a SEPARATE
//     concurrent branch (the send-tracking columns above) also reached 22 and
//     merged to dev first — sixth collision on this constant today. Renumbered
//     to 23 at merge time, same resolution as every prior one: the number is a
//     shared ledger across every branch in flight, not a per-branch counter.
// 24: metric_dictionary_changelog.status / resolution_note / last_nudged_at —
//     the change-request queue riding on the existing changelog table
//     (action='change_requested' rows only; null on every other action). Lets
//     a user ask for a metric's formula to change without Ask Munim dead-
//     ending on "that's compiled code" — the ask is logged against the row,
//     shown on the Metric Dictionary's pencil dialog, nudgeable, and closed by
//     an admin with a remark. Three additive nullable columns via ADD COLUMN
//     IF NOT EXISTS; no backfill needed (absent = every pre-existing row is a
//     plain edit, not a request). origin/dev verified at 23 immediately before
//     picking this number (9-Sep) — re-check at merge time, per every entry
//     above.
// 25: ask_llm_usage — the LLM spend ledger (one row per Gemini call an
//     answer made, with env/source/tokens/estimated cents). Additive: a new
//     table plus one index, no backfill (nothing is known about spend
//     before it existed).
//     NUMBERED 28, NOT 25: origin/dev's code said 24, but the LIVE
//     app_schema_version row in the shared Neon database read 27 (applied
//     2026-09-08 15:08Z by a branch that is not in this repository's history —
//     a worktree that deployed against the same database). The gate compares
//     against the ROW, so a 25 here booted as "already verified" on dev and
//     the ledger table was never created (10-Sep). The rule, sharpened: check
//     `SELECT version FROM app_schema_version` on the shared database, not the
//     number in origin/dev, and take max(row, code) + 1. Whoever owns 25–27
//     will have to renumber above this when they merge.
// 29: ask_llm_run (one row per answer attempt: status, retries and why,
//     answer text, timings) + ask_llm_usage.ask_id / thought_summary. Additive.
//     Live row was 28 (this branch's own) when picked, 10-Sep.
// 30: the two ledger tables become RANGE-partitioned by month on created_at
//     (parent + monthly partitions + DEFAULT catch-all + retention), rows
//     migrated in place from the v29 plain tables. Live row was 29 when picked.
// 31: ask_llm_run.trace — one call-trace entry per run_metric/run_investigation/
//     etc. call either Ask engine made (call-trace.ts's CallTraceEntry[]), so
//     the ledger can show WHY a step failed on the workflow engine too, not
//     just the agent engine. Additive, nullable jsonb, no backfill (absent on
//     every row before this column existed). Applied via an unconditional
//     ADD COLUMN IF NOT EXISTS (ask_llm_run is already partitioned in every
//     live environment, so neither the v29→v30 branch below runs again).
//     Live row was 30 when picked, 15-Sep — from a worktree with no DB
//     access; VERIFY THE LIVE `app_schema_version` ROW BEFORE MERGING and
//     renumber this to max(row, 30) + 1 if it has moved.
// 32: ask_llm_usage gains three additive nullable columns for the harness's
//     own bookkeeping — context_sizes (jsonb, per-part prompt character
//     counts), est_input_tokens (integer, promptChars/3.5 estimated before
//     the call), over_budget (boolean, set when that estimate exceeded the
//     node's configured budget) — blueprints C8b/C9. Never read by anything
//     that changes what a call does; log-only. ADD COLUMN IF NOT EXISTS on
//     the partitioned parent, which Postgres applies to every existing and
//     future partition automatically; no backfill (null on every row written
//     before this version). Stacked on 31 (call-trace) on integrate/ask-final, 15-Sep —
//     verify the live app_schema_version row before merging, as 31 says.
// 33: ask_llm_run gains two additive nullable columns — the agent write-tools
//     measurement (.agents/specs/agent-write-tools.md §6): proposal (jsonb:
//     tool, action, attachable, errors — the agent's propose_card or the
//     route's own code-computed proposal) and proposal_accepted (boolean, set
//     true by the approve writes, which carry the askId). ADD COLUMN IF NOT
//     EXISTS on the partitioned parent (every existing and future partition),
//     exactly as v31's trace; no backfill. Picked 15-Sep on feat/propose-card
//     from a worktree with no DB access, when every origin/* branch was at 32 —
//     verify the live app_schema_version row before merging, as 31 says, and
//     renumber if another branch has taken 33 first.
// 34: ask_llm_usage gains one additive nullable column — tier (text: "flex" |
//     "standard" | "priority" | null), the Gemini service tier a call actually
//     ran under (lib/integrations-gemini-ai/src/policy.ts's servedTier stamp,
//     read by llm-usage.ts usageFromResponse). Fixes the ledger pricing every
//     call at the standard list rate regardless of tier, which overstated
//     every Flex-tier call (the eval servers' GEMINI_SERVICE_TIER=flex, and
//     the founder's usual test tier) at roughly DOUBLE its real cost. ADD
//     COLUMN IF NOT EXISTS on the partitioned parent, exactly as v32's trio;
//     no backfill (rows before this version have no tier and are still priced
//     at standard — read a Flex-labelled eval run from before this version at
//     roughly half its recorded cents). Checked every remote branch on
//     16-Sep: none had gone past 33, so no renumbering was needed — re-verify
//     the live app_schema_version row before merging, as every entry above says.
// 35: rawspec_gap + metric_request — the rawSpec promotion queue (T5, 27-Sep;
//     lib/db/src/schema/index.ts, features/ask/rawspec-gap-ledger.ts). Two
//     new plain tables and their indexes, created inside
//     ensureMetricDictionarySchema (they are dictionary governance: the
//     queue of metrics people keep asking for, and the human's request to
//     add one). Additive, idempotent, no backfill (nothing is known about
//     misses before the ledger existed). Picked from a worktree with no DB
//     access — verify the live app_schema_version row before merging, as
//     every entry above says, and renumber if another branch took 35 first.
// 37: sso_nonce — single-use nonces for d2c sign-in (GET /api/auth/sso,
//     features/auth/sso.ts; d2c's munim-brand-contract.md §3). One plain table,
//     no FKs, no backfill; rows live only until their token expires. NOT 36:
//     an uncommitted worktree (fix/auth-rate-limit, rate_limit_counter) already
//     claims 36. Every origin/* branch was at 35 on 2-Oct — verify the live
//     app_schema_version row before merging, as every entry above says. The
//     route also runs ensureSsoSchema once on first use, so a skipped gate
//     cannot break sign-in.
// 38: RESERVED by brand isolation (fix/brand-isolation-hotfix; feat/multi-brand
//     uses the same number for the same DDL): users.brand_id and
//     users.default_brand_id — two additive nullable text columns. brand_id is
//     the user's organisation's brand (d2c sign-in, from the SSO payload);
//     default_brand_id is their own stored default (an admin sets it). Both null
//     = the demo. A brand deployment admits only its own brand's users. No
//     backfill. Created inside ensureSsoSchema (sign-in also runs it on first
//     use). Verify the live app_schema_version row before merging, as every
//     entry above says (read-only: SELECT * FROM app_schema_version; the
//     founder approves running it against the shared database).
//     NOTE: 36 is reserved by the unmerged fix/auth-rate-limit
//     (rate_limit_counter). Once the live row reaches 38, the version gate
//     skips 36 — that branch must renumber to the next free version (39+)
//     before it merges, or its DDL never runs (the 14 lesson above).
// 39: metric_request review columns — reviewed_by, reviewed_at, review_note
//     (draft metrics, 5-Oct; features/ask/rawspec-gap-ledger.ts reviewMetricRequest).
//     A draft metric saved from Ask is approved or rejected by an admin on
//     /metrics; status gains 'approved' / 'rejected' (it is free text, no DDL).
//     Three additive nullable columns via ADD COLUMN IF NOT EXISTS inside
//     ensureMetricDictionarySchema; no backfill. NOT 36: fix/auth-rate-limit
//     still reserves it (see 38's note). Verify the live app_schema_version row
//     before merging, as every entry above says.
// 40: client_id on metric_request and rawspec_gap (5-Oct, draft metrics). One
//     deployment serves the demo and every brand (lib/brand-context.ts), and
//     neither table named its brand — a brand's draft or composed formula
//     would have shown in every other brand's Metric Dictionary. text NOT NULL
//     DEFAULT 'default' (the demo's client id, as every other client_id
//     column), so existing rows — all from before any brand asked — stay the
//     demo's. ADD COLUMN IF NOT EXISTS inside ensureMetricDictionarySchema.
//     Live row was 39 on 5-Oct (this branch applied it).
// 42: users.brand_role (two-tier admin, 5-Oct; lib/admin.ts canAdminBrand) —
//     the role d2c sign-in sends for the user's brand ("admin" | "viewer"),
//     so a brand's own admin can approve that brand's draft metrics and edit
//     its boards and pulses without being a deployment-wide super admin. One
//     additive nullable text column inside ensureSsoSchema (sign-in also runs
//     it on first use); no backfill — the role is written at the next d2c
//     sign-in. NOT 41: feat/brand-ask-history claims it (unmerged on 5-Oct).
//     Verify the live app_schema_version row before merging.

// 43: Ask history and durable memory per brand (feat/brand-ask-history) —
//     ensureBrandScopedAskSchema, run LAST in the gate (it reads users.brand_id
//     from 38 and ask_llm_run for the backfill). conversation_thread gains
//     client_id (the brand, 'default' = the demo) and user_memory gains
//     client_id; every Ask history / memory read and write filters on the
//     request's brand. The conversation row stays ONE per user on purpose:
//     its ON CONFLICT ("user_id") is what the deploy still running pre-43 code
//     uses, and dev and prod share this database. Expand-only for threads
//     (a trigger fills client_id for the old code's inserts); user_memory's
//     unique key moves from (user_id) to (user_id, client_id), so the pre-43
//     code's memory SAVE fails (logged, retried at the next fold) until it
//     is redeployed — reads and history are unaffected. Backfill rule and
//     SQL: brandThreadStatements / BRAND_MEMORY_STATEMENTS below. Written as
//     39, renumbered to 41 after origin/dev took 39 and 40 (draft metrics,
//     5d49f327; 40's client_id is on metric_request / rawspec_gap, different
//     tables), then to 43 after 42 (users.brand_role) shipped to dev and prod
//     on 6-Oct — a 41 would be skipped by the gate on a database already at 42.
//     Verify the live app_schema_version row reads 42 before merging
//     (read-only), as every entry above says; the founder applies it.

// 44: RCA priors per brand (fix/rca-pattern-brand, parity gap 2, 6-Oct-2026) —
//     rca_pattern gains client_id (the brand, 'default' = the demo), and
//     features/ask/rca-patterns.ts writes it and reads only the request
//     brand's patterns, so a demo investigation no longer steers a brand's
//     (and the reverse). Expand-only and NULLABLE on purpose: the deploy still
//     running pre-44 code inserts without it and gets NULL, a row no brand
//     reads — nothing fails, nothing is misattributed. Backfill: rows from
//     before BRAND_CUTOVER (below; only the demo ran then) are 'default'; later
//     rows cannot be attributed and stay NULL (unread priors, nothing lost but
//     a few days of accumulated hints). Verify the live app_schema_version row
//     reads 43 before merging (read-only); the founder applies it.
export const STARTUP_SCHEMA_VERSION = 44;

/**
 * How long an instance that LOST the bootstrap race will wait for the winner
 * to finish before giving up. Generous, because waiting is now cheap: the pool
 * connection is released between polls, so a waiting instance costs nothing
 * but time. Exhausting it throws, which matches the pre-existing "retry on the
 * next boot" contract rather than proceeding on an un-upgraded schema.
 */
const SCHEMA_LOCK_WAIT_MS = 60_000;
const SCHEMA_LOCK_POLL_MS = 1_000;

const LOCK_KEY = "hashtext('munim-startup-schema')";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Run the production-only schema bootstrap once per database version.
 *
 * Serialised across instances by an advisory lock, but acquired with
 * pg_TRY_advisory_lock rather than the blocking pg_advisory_lock. Autoscale is
 * configured for up to 3 machines, so concurrent boots are real — and the
 * blocking form made a losing instance sit on one of the pool's ten
 * connections for the entire duration of the winner's upgrade, during exactly
 * the cold-start window where connections are scarcest. Now a loser releases
 * its connection and polls the version marker instead, which is the same wait
 * without the held resource.
 *
 * The marker is written only after every schema guard succeeds, so a failed
 * upgrade is retried on the next boot rather than being hidden.
 */
export async function runStartupSchema(
  applySchema: () => Promise<void>,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + SCHEMA_LOCK_WAIT_MS;

  for (;;) {
    const client = await connectGuarded(pool, "ensure-schema");
    let holdsLock = false;

    /**
     * The applied startup-schema version, or null if it cannot be determined.
     * The marker table may genuinely not exist yet when two instances boot
     * into a brand-new database and this one lost the race, so a missing
     * table means "not upgraded", not an error.
     */
    const appliedVersion = async (): Promise<number | null> => {
      try {
        const { rows } = await client.query<{ version: number }>(
          `SELECT "version" FROM "app_schema_version" WHERE "name" = 'startup'`,
        );
        return rows[0]?.version ?? null;
      } catch {
        return null;
      }
    };

    try {
      const { rows } = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked`,
      );
      holdsLock = rows[0]?.locked === true;

      if (holdsLock) {
        await client.query(`
          CREATE TABLE IF NOT EXISTS "app_schema_version" (
            "name" text PRIMARY KEY,
            "version" integer NOT NULL,
            "applied_at" timestamp with time zone NOT NULL DEFAULT now()
          )
        `);

        const version = await appliedVersion();
        if (version !== null && version >= STARTUP_SCHEMA_VERSION) {
          logger.info(
            { version, durationMs: Date.now() - startedAt },
            "Startup schema already verified",
          );
          return;
        }

        logger.info({ version: STARTUP_SCHEMA_VERSION }, "Startup schema upgrade started");
        await applySchema();
        await client.query(
          `INSERT INTO "app_schema_version" ("name", "version")
           VALUES ('startup', $1)
           ON CONFLICT ("name") DO UPDATE
           SET "version" = EXCLUDED."version", "applied_at" = now()`,
          [STARTUP_SCHEMA_VERSION],
        );
        logger.info(
          { version: STARTUP_SCHEMA_VERSION, durationMs: Date.now() - startedAt },
          "Startup schema upgrade completed",
        );
        return;
      }

      // Another instance is mid-upgrade. If it has already published the
      // version we need, there is nothing left to wait for.
      const version = await appliedVersion();
      if (version !== null && version >= STARTUP_SCHEMA_VERSION) {
        logger.info(
          { version, durationMs: Date.now() - startedAt },
          "Startup schema applied by another instance",
        );
        return;
      }
    } catch (err) {
      logger.error(
        { err, durationMs: Date.now() - startedAt },
        "Startup schema upgrade failed; authentication remains available, retrying on next boot",
      );
      throw err;
    } finally {
      if (holdsLock) {
        try {
          await client.query(`SELECT pg_advisory_unlock(${LOCK_KEY})`);
        } catch (err) {
          logger.warn({ err }, "Could not release the startup-schema advisory lock");
        }
      }
      // Released BEFORE the poll sleep — holding it across the wait is the
      // contention this function exists to avoid.
      client.release();
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Startup schema still not at version ${STARTUP_SCHEMA_VERSION} after ` +
          `${SCHEMA_LOCK_WAIT_MS}ms waiting for another instance`,
      );
    }
    await sleep(SCHEMA_LOCK_POLL_MS);
  }
}

const STATEMENTS: string[] = [
  // channel — admin-registered delivery target
  `CREATE TABLE IF NOT EXISTS "channel" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "client_id" text NOT NULL DEFAULT 'default',
    "wa_jid" text NOT NULL UNIQUE,
    "display_name" text NOT NULL,
    "function_tag" text NOT NULL,
    "owner" text NOT NULL DEFAULT 'admin',
    "member_count" integer,
    "active" boolean NOT NULL DEFAULT true,
    "registered_at" timestamp with time zone NOT NULL DEFAULT now(),
    "registered_by" text NOT NULL DEFAULT 'admin'
  )`,

  // pulse_subscription — channel link + schedule source-of-truth columns
  `ALTER TABLE "pulse_subscription" ADD COLUMN IF NOT EXISTS "channel_id" uuid REFERENCES "channel"("id")`,
  `ALTER TABLE "pulse_subscription" ADD COLUMN IF NOT EXISTS "send_time" text`,
  `ALTER TABLE "pulse_subscription" ADD COLUMN IF NOT EXISTS "days" text`,

  // One subscription per pulse × channel × scope (NULL channel_id exempt —
  // Postgres treats NULLs as distinct in unique indexes)
  `CREATE UNIQUE INDEX IF NOT EXISTS "pulse_channel_scope_unique"
    ON "pulse_subscription" ("report_type", "channel_id", "scope")`,

  // Durable dispatch claim: at most one sending/sent/unknown row per
  // subscription × scheduled slot — the restart/concurrency idempotency guard
  `CREATE UNIQUE INDEX IF NOT EXISTS "delivery_claim_unique"
    ON "pulse_delivery_log" ("subscription_id", "scheduled_for")
    WHERE status IN ('sending', 'sent', 'unknown')`,
];

/**
 * Apply the delivery-model schema delta. Throws on failure — the caller must
 * not proceed to seeding/scheduling against a half-upgraded database.
 */
export async function ensureDeliverySchema(): Promise<void> {
  for (const sql of STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Delivery schema verified (channel, subscription columns, claim index)",
  );
}

// ── Board model (v2 redesign) ────────────────────────────────────────────────
// Boards moved out of an in-memory array so they can carry a section, a source
// (hand-built vs generated by Munim) and per-user pins. Same constraint as
// above: production has no drizzle-kit push step, so the DDL lives here too.
const BOARD_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "board" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "client_id" text NOT NULL DEFAULT 'default',
    "slug" text NOT NULL,
    "title" text NOT NULL,
    "icon" text NOT NULL DEFAULT 'LayoutDashboard',
    "description" text NOT NULL DEFAULT '',
    "section" text NOT NULL DEFAULT 'trading',
    "source" text NOT NULL DEFAULT 'user',
    "owner_label" text NOT NULL DEFAULT 'Built in',
    "grain" text,
    "is_system" boolean NOT NULL DEFAULT false,
    "order" integer NOT NULL DEFAULT 0,
    "created_by" text NOT NULL DEFAULT 'admin',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "board_client_slug_unique"
    ON "board" ("client_id", "slug")`,

  `CREATE TABLE IF NOT EXISTS "board_card" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "board_id" uuid NOT NULL REFERENCES "board"("id") ON DELETE CASCADE,
    "template_id" text,
    "title" text NOT NULL,
    "description" text NOT NULL DEFAULT '',
    "card_spec" jsonb NOT NULL,
    "order" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "board_card_board_idx" ON "board_card" ("board_id")`,

  `CREATE TABLE IF NOT EXISTS "board_pin" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "board_id" uuid NOT NULL REFERENCES "board"("id") ON DELETE CASCADE,
    "order" integer NOT NULL DEFAULT 0,
    "pinned_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "board_pin_user_board_unique"
    ON "board_pin" ("user_id", "board_id")`,

  // Opt-out for "Actions across boards" — a row removes that board from the
  // roll-up only. Absence means "contributes", so a new board is included
  // without anyone opting it in.
  `CREATE TABLE IF NOT EXISTS "board_actions_mute" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "board_id" uuid NOT NULL REFERENCES "board"("id") ON DELETE CASCADE,
    "muted_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "board_actions_mute_user_board_unique"
    ON "board_actions_mute" ("user_id", "board_id")`,
];

/**
 * Apply the board-model schema. Idempotent, same as the delivery delta.
 */
export async function ensureBoardSchema(): Promise<void> {
  for (const sql of BOARD_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Board schema verified (board, board_card, board_pin, board_actions_mute)",
  );
}

// ── Conversation model (v2 redesign) ─────────────────────────────────────────
// Ask became stateful: one perpetual conversation per user, segmented into
// threads. Mirrored here for the same no-push-in-production reason.
const CONVERSATION_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "conversation" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "client_id" text NOT NULL DEFAULT 'default',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "conversation_user_unique"
    ON "conversation" ("user_id")`,

  `CREATE TABLE IF NOT EXISTS "conversation_thread" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "conversation_id" uuid NOT NULL REFERENCES "conversation"("id") ON DELETE CASCADE,
    "title" text NOT NULL,
    "summary" text,
    "context_kind" text,
    "context_ref" text,
    "context_label" text,
    "is_active" boolean NOT NULL DEFAULT true,
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_message_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "conversation_thread_conv_idx"
    ON "conversation_thread" ("conversation_id")`,

  `CREATE TABLE IF NOT EXISTS "conversation_message" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "thread_id" uuid NOT NULL REFERENCES "conversation_thread"("id") ON DELETE CASCADE,
    "role" text NOT NULL,
    "text" text NOT NULL,
    "context_kind" text,
    "context_ref" text,
    "context_label" text,
    "answer" jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "conversation_message_thread_idx"
    ON "conversation_message" ("thread_id")`,

  // Pinning arrived with the history-as-conversation-list rework; added as a
  // delta so an existing conversation_thread table picks it up on boot.
  `ALTER TABLE "conversation_thread"
    ADD COLUMN IF NOT EXISTS "pinned" boolean NOT NULL DEFAULT false`,

  // Conversation summarization tracks how many older messages have been
  // folded into the thread summary; added as a delta for upgraded databases.
  `ALTER TABLE "conversation_thread"
    ADD COLUMN IF NOT EXISTS "summarized_message_count" integer NOT NULL DEFAULT 0`,

  // "Exactly one active thread per conversation" (the repair UPDATE and the
  // partial unique index conversation_thread_one_active) moved to
  // ensureBrandScopedAskSchema at 43: it is one active thread per conversation
  // PER BRAND now, and needs conversation_thread.client_id, which that guard
  // adds. Re-creating the old index here would fail the boot as soon as a
  // user had an active thread in two brands.

  // Attachments: stored as a JSONB array on each message so prior files
  // are available when the thread is resumed (Gemini reads them again from
  // object storage on each call that needs them).
  `ALTER TABLE "conversation_message"
    ADD COLUMN IF NOT EXISTS "attachments" jsonb`,

  // "Reply to this message" (whatsapp-ask-munim-plan §3.4): the earlier
  // message in this SAME thread a turn follows up on. Self-referencing,
  // nullable, additive — null for every ordinary turn. "SET NULL" so
  // deleting the target message (thread reset, export/clear) never blocks
  // deletion of either row.
  `ALTER TABLE "conversation_message"
    ADD COLUMN IF NOT EXISTS "reply_to_message_id" uuid
    REFERENCES "conversation_message"("id") ON DELETE SET NULL`,
];

// ── User skills (composer + menu, /skillify) ────────────────────────────────
const USER_SKILL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "user_skill" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" text NOT NULL,
    "name" text NOT NULL,
    "prompt" text NOT NULL,
    "scope" text NOT NULL DEFAULT 'user',
    "source_thread_id" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "user_skill_user_idx" ON "user_skill" ("user_id")`,
];

export async function ensureUserSkillSchema(): Promise<void> {
  for (const sql of USER_SKILL_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("User-skill schema verified (user_skill)");
}

// ── Board spec versions (Board Studio B5) ───────────────────────────────────
const BOARD_VERSION_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "board_version" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "board_id" uuid NOT NULL REFERENCES "board"("id") ON DELETE CASCADE,
    "version" integer NOT NULL,
    "snapshot" jsonb NOT NULL,
    "label" text NOT NULL DEFAULT '',
    "created_by" text NOT NULL DEFAULT '',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "board_version_unique" ON "board_version" ("board_id", "version")`,
];

export async function ensureBoardVersionSchema(): Promise<void> {
  for (const sql of BOARD_VERSION_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Board-version schema verified (board_version)");
}

// ── Board instructions (Board Studio ⋮ menu) ───────────────────────────────────────
const BOARD_INSTRUCTIONS_STATEMENTS: string[] = [
  `ALTER TABLE "board" ADD COLUMN IF NOT EXISTS "instructions" text NOT NULL DEFAULT ''`,
  `ALTER TABLE "board" ADD COLUMN IF NOT EXISTS "instructions_source" text NOT NULL DEFAULT ''`,
];

export async function ensureBoardInstructionsSchema(): Promise<void> {
  for (const sql of BOARD_INSTRUCTIONS_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Board-instructions schema verified (board.instructions)");
}

// ── Board ownership + optimistic concurrency ─────────────────────────────────
// revision: bumped on every board/card write inside the per-board write
// transaction (boards/board-write.ts); clients send what they loaded and a
// mismatch is a 409. owner_user_id + visibility: who may edit / who may see.
const BOARD_OWNERSHIP_STATEMENTS: string[] = [
  `ALTER TABLE "board" ADD COLUMN IF NOT EXISTS "revision" integer NOT NULL DEFAULT 0`,
  `ALTER TABLE "board" ADD COLUMN IF NOT EXISTS "owner_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL`,
  `ALTER TABLE "board" ADD COLUMN IF NOT EXISTS "visibility" text NOT NULL DEFAULT 'public'`,
  `CREATE INDEX IF NOT EXISTS "board_owner_idx" ON "board" ("owner_user_id")`,
];

export async function ensureBoardOwnershipSchema(): Promise<void> {
  for (const sql of BOARD_OWNERSHIP_STATEMENTS) {
    await pool.query(sql);
  }
  // Backfill, idempotent: a board created through the API carries its
  // creator's user id in created_by — that person owns it. Everything else
  // (seeded system boards, 'admin'/'seed' creators) goes to the default owner.
  await pool.query(
    `UPDATE "board" b SET "owner_user_id" = u."id"
       FROM "users" u
      WHERE b."owner_user_id" IS NULL
        AND b."created_by" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND u."id" = b."created_by"::uuid`,
  );
  await pool.query(
    `UPDATE "board" b SET "owner_user_id" = u."id"
       FROM "users" u
      WHERE b."owner_user_id" IS NULL AND lower(u."email") = $1`,
    [DEFAULT_OWNER_EMAIL],
  );
  logger.info("Board-ownership schema verified (board.revision/owner_user_id/visibility)");
}

export async function ensureConversationSchema(): Promise<void> {
  for (const sql of CONVERSATION_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Conversation schema verified (conversation, thread, message)");
}

// ── Target model (v2 redesign) ───────────────────────────────────────────────
// Targets moved out of an in-memory Map so edits survive restart, and widened
// from store-only to metric × grain.
const TARGET_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "target" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "client_id" text NOT NULL DEFAULT 'default',
    "metric" text NOT NULL,
    "grain" text NOT NULL DEFAULT 'store',
    "entity_id" text NOT NULL,
    "entity_label" text NOT NULL,
    "period" text NOT NULL,
    "value" integer NOT NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_by" text NOT NULL DEFAULT 'admin'
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "target_unique"
    ON "target" ("client_id", "metric", "grain", "entity_id", "period")`,
];

export async function ensureTargetSchema(): Promise<void> {
  for (const sql of TARGET_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Target schema verified (target)");
}

// ── Pulse entity (v2 redesign) ───────────────────────────────────────────────
// The composition layer above pulse_subscription. Delivery still runs off
// subscriptions — see features/pulse/pulse-store.ts for why.
const PULSE_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "pulse" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "client_id" text NOT NULL DEFAULT 'default',
    "name" text NOT NULL,
    "source_kind" text NOT NULL DEFAULT 'builtin',
    "source_ref" text,
    "source_label" text NOT NULL DEFAULT 'Built in',
    "cadence" text NOT NULL DEFAULT 'daily',
    "send_time" text NOT NULL DEFAULT '07:30',
    "days" text NOT NULL DEFAULT '*',
    "timezone" text NOT NULL DEFAULT 'Asia/Kolkata',
    "enabled" boolean NOT NULL DEFAULT true,
    "last_sent_at" timestamp with time zone,
    "created_by" text NOT NULL DEFAULT 'admin',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "pulse_client_idx" ON "pulse" ("client_id")`,
  // Existing duplicates make the unique index below THROW, and a throw here is
  // not a failed feature but a failed boot: runStartupSchema propagates, the
  // marker is never written, and app.ts's catch skips every seeder and both
  // schedulers — the whole pulse system stays down. The 2026-08-25 backup shows
  // prod holding 3x "Morning Brief", 3x "Last 7 days", 2x "New pulse", 2x
  // "Unknown Board", so this is the expected case, not a theoretical one.
  //
  // Dedupe first: the earliest-created row keeps its name, later ones get
  // " (2)", " (3)" by age. Run twice, because the first pass can itself create
  // a duplicate — a renamed "Morning Brief (2)" can land on a pulse that was
  // already called that — and the second pass renames the collision it made.
  // Rename rather than delete: which duplicate to THROW AWAY is the owner's
  // call, which one keeps the NAME only needs to be deterministic.
  `UPDATE "pulse" p SET "name" = p."name" || ' (' || d.rn || ')'
     FROM (SELECT id, row_number() OVER (
             PARTITION BY "client_id", lower(btrim("name"))
             ORDER BY "created_at", id) AS rn
           FROM "pulse") d
   WHERE d.id = p.id AND d.rn > 1`,
  `UPDATE "pulse" p SET "name" = p."name" || ' (' || d.rn || ')'
     FROM (SELECT id, row_number() OVER (
             PARTITION BY "client_id", lower(btrim("name"))
             ORDER BY "created_at", id) AS rn
           FROM "pulse") d
   WHERE d.id = p.id AND d.rn > 1`,
  // Pulse names identify a report in the Config register. Normalise only for
  // comparison, so "New pulse", " new PULSE " and "NEW PULSE" cannot create
  // indistinguishable entries while preserving the creator's display casing.
  `CREATE UNIQUE INDEX IF NOT EXISTS "pulse_client_name_unique"
    ON "pulse" ("client_id", lower(btrim("name")))`,

  `CREATE TABLE IF NOT EXISTS "pulse_card" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "pulse_id" uuid NOT NULL REFERENCES "pulse"("id") ON DELETE CASCADE,
    "kind" text NOT NULL DEFAULT 'report',
    "title" text NOT NULL,
    "report_type" text,
    "card_spec" jsonb,
    "subscription_id" uuid REFERENCES "pulse_subscription"("id"),
    "order" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "pulse_card_pulse_idx" ON "pulse_card" ("pulse_id")`,

  `CREATE TABLE IF NOT EXISTS "pulse_recipient" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "pulse_id" uuid NOT NULL REFERENCES "pulse"("id") ON DELETE CASCADE,
    "channel_id" uuid NOT NULL REFERENCES "channel"("id") ON DELETE CASCADE
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "pulse_recipient_unique"
    ON "pulse_recipient" ("pulse_id", "channel_id")`,
];

export async function ensurePulseEntitySchema(): Promise<void> {
  for (const sql of PULSE_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Pulse entity schema verified (pulse, pulse_card, pulse_recipient)",
  );
}

// ── Pulse retirement (durable deletes) ───────────────────────────────────────
// Tombstones for deleted pulses. Every catalogue seeder decides whether to
// recreate a pulse by checking whether it currently exists, so a successful
// delete looks identical to "never seeded" and the pulse comes back on the
// next boot. This table is the difference. See the schema comment on
// pulse_retirement in lib/db/src/schema/index.ts for why it is keyed three
// different ways.
//
// No FK to pulse: the row it refers to is deliberately gone.
const PULSE_RETIREMENT_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "pulse_retirement" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "client_id" text NOT NULL DEFAULT 'default',
    "key_kind" text NOT NULL,
    "key" text NOT NULL,
    "pulse_name" text,
    "retired_by" text,
    "retired_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "pulse_retirement_unique"
    ON "pulse_retirement" ("client_id", "key_kind", "key")`,
];

export async function ensurePulseRetirementSchema(): Promise<void> {
  for (const sql of PULSE_RETIREMENT_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Pulse retirement schema verified (pulse_retirement)");
}

// ── Pulse refresh model (create-step redesign) ───────────────────────────────
// Decouples "when the digest card recomputes" (refresh_mode) from "when
// WhatsApp sends" (cadence/send_time/days, unchanged). See
// .agents/HANDOFF-pulse-create-step.md §4B. Existing rows default to 'daily',
// matching their current once-a-day-ish digest behaviour — no data migration.
const PULSE_REFRESH_MODEL_STATEMENTS: string[] = [
  `ALTER TABLE "pulse" ADD COLUMN IF NOT EXISTS "refresh_mode" text NOT NULL DEFAULT 'daily'`,
  // The Ask thread an ask-origin pulse was created from — follow-up/back
  // links resume it (30-Aug). Nullable; board/config pulses have none.
  `ALTER TABLE "pulse" ADD COLUMN IF NOT EXISTS "origin_thread_id" text`,
  `ALTER TABLE "pulse" ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'active'`,
];

export async function ensurePulseRefreshModelSchema(): Promise<void> {
  for (const sql of PULSE_REFRESH_MODEL_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Pulse refresh-model schema verified (refresh_mode column)");
}

// ── Pulse WhatsApp layout (create-step phase 4 — board-origin WA adaptation) ─
// Which layout WhatsApp sends: 'digest' (as-built) or 'wa' (the phone-fit
// variant stored per-card in pulse_card.card_spec.waVariant, no new column
// needed there since card_spec is already jsonb). See §4D.
const PULSE_WA_LAYOUT_STATEMENTS: string[] = [
  `ALTER TABLE "pulse" ADD COLUMN IF NOT EXISTS "wa_layout" text NOT NULL DEFAULT 'digest'`,
];

export async function ensurePulseWaLayoutSchema(): Promise<void> {
  for (const sql of PULSE_WA_LAYOUT_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Pulse WA-layout schema verified (wa_layout column)");
}

// ── Live-request flow (create-step phase 6) ──────────────────────────────────
// live_request: one row per "make this pulse's data source live" ask (rule
// 04), pulse-level not per-user. channel.is_admin_notification_channel:
// where the request notification goes — at most one true at a time,
// enforced by the route that sets it (unsets every other row first), not a
// DB constraint. Runs after ensurePulseEntitySchema (FKs into "pulse").
const LIVE_REQUEST_STATEMENTS: string[] = [
  `ALTER TABLE "channel" ADD COLUMN IF NOT EXISTS "is_admin_notification_channel" boolean NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS "live_request" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "pulse_id" uuid NOT NULL REFERENCES "pulse"("id") ON DELETE CASCADE,
    "requested_by" text NOT NULL,
    "status" text NOT NULL DEFAULT 'pending',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "resolved_at" timestamp with time zone
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "live_request_pulse_pending_unique"
    ON "live_request" ("pulse_id") WHERE status = 'pending'`,
];

export async function ensureLiveRequestSchema(): Promise<void> {
  for (const sql of LIVE_REQUEST_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Live-request schema verified (live_request table, channel notification flag)",
  );
}

// ── Pulse-keyed dispatch claim (scheduler re-key) ────────────────────────────
// The scheduler is being re-keyed from subscription → pulse so a pulse's cards
// arrive as ONE combined WhatsApp message. pulse_delivery_log gains a pulse_id
// and a second partial unique claim index on (pulse_id, scheduled_for). The
// old (subscription_id, scheduled_for) index stays in place so flipping the
// cutover flag back restores the per-subscription path with no migration.
//
// Runs AFTER ensurePulseEntitySchema — the pulse table must exist before the
// FK column and the backfill. Idempotent like every other guard here.
const PULSE_DELIVERY_KEY_STATEMENTS: string[] = [
  `ALTER TABLE "pulse_delivery_log" ADD COLUMN IF NOT EXISTS "pulse_id" uuid REFERENCES "pulse"("id")`,

  // Pulse-keyed claim rows are keyed on pulse_id alone and leave
  // subscription_id NULL (that's what keeps them out of the legacy
  // per-subscription claim index). The column therefore drops NOT NULL.
  `ALTER TABLE "pulse_delivery_log" ALTER COLUMN "subscription_id" DROP NOT NULL`,

  // Backfill pulse_id on existing rows from the card→subscription mapping:
  // each pulse_card records the subscription it backs, so a delivery-log row's
  // subscription resolves to its owning pulse. Only touches rows still missing
  // a pulse_id, so re-running adds nothing.
  `UPDATE "pulse_delivery_log" dl
     SET "pulse_id" = pc."pulse_id"
     FROM "pulse_card" pc
    WHERE pc."subscription_id" = dl."subscription_id"
      AND dl."pulse_id" IS NULL`,

  // Guard against a half-applied older shape of this index (broader predicate
  // without the subscription_id IS NULL clause) — drop before recreating.
  // DROP INDEX IF EXISTS + CREATE INDEX IF NOT EXISTS keeps this idempotent.
  `DO $$ BEGIN
     IF EXISTS (
       SELECT 1 FROM pg_indexes
        WHERE indexname = 'delivery_claim_pulse_unique'
          AND indexdef NOT LIKE '%subscription_id IS NULL%'
     ) THEN
       DROP INDEX "delivery_claim_pulse_unique";
     END IF;
   END $$`,

  // Pulse-keyed claim index — covers ONLY pure pulse-keyed claims
  // (subscription_id IS NULL) so it never collides with legacy rows,
  // including backfilled multi-card history where several per-subscription
  // rows legitimately share (pulse_id, scheduled_for).
  `CREATE UNIQUE INDEX IF NOT EXISTS "delivery_claim_pulse_unique"
     ON "pulse_delivery_log" ("pulse_id", "scheduled_for")
     WHERE pulse_id IS NOT NULL AND subscription_id IS NULL AND status IN ('sending', 'sent', 'unknown')`,
];

export async function ensurePulseDeliveryKeySchema(): Promise<void> {
  // DDL steps: ADD COLUMN IF NOT EXISTS and DROP NOT NULL are fast and
  // idempotent — run them unconditionally.
  await pool.query(PULSE_DELIVERY_KEY_STATEMENTS[0]!); // ADD COLUMN IF NOT EXISTS
  await pool.query(PULSE_DELIVERY_KEY_STATEMENTS[1]!); // DROP NOT NULL

  // Backfill: only touch rows that still have pulse_id IS NULL. On a
  // freshly migrated database this is a no-op, but on the first deploy it
  // scans the full delivery log. Skip entirely when there are no NULL rows
  // to avoid the full-table scan on every subsequent boot.
  const { rows: needsBackfill } = await pool.query(
    `SELECT 1 FROM "pulse_delivery_log" WHERE "pulse_id" IS NULL LIMIT 1`,
  );
  if (needsBackfill.length > 0) {
    await pool.query(PULSE_DELIVERY_KEY_STATEMENTS[2]!); // UPDATE … SET pulse_id
  }

  // Index maintenance: drop the old shape if present, then CREATE IF NOT EXISTS.
  // Both statements are fast PL/pgSQL / DDL — no scan involved.
  await pool.query(PULSE_DELIVERY_KEY_STATEMENTS[3]!); // DO $$ drop old index $$
  await pool.query(PULSE_DELIVERY_KEY_STATEMENTS[4]!); // CREATE UNIQUE INDEX IF NOT EXISTS

  logger.info(
    "Pulse-keyed delivery claim verified (pulse_id column, backfill, claim index)",
  );
}

// ── Pulse Digest ──────────────────────────────────────────────────────────
// digest_subscription (who reads a pulse — different from pulse_subscription,
// who receives its WhatsApp delivery), digest_card (one row per card ×
// business date, never per-user), digest_disposition (per-user
// read/flag/snooze state, unique per card × user).
const DIGEST_STATEMENTS: string[] = [
  `ALTER TABLE "pulse" ADD COLUMN IF NOT EXISTS "source_board_slug" text`,

  `CREATE TABLE IF NOT EXISTS "digest_subscription" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "pulse_id" uuid NOT NULL REFERENCES "pulse"("id") ON DELETE CASCADE,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "digest_subscription_user_pulse_unique"
    ON "digest_subscription" ("user_id", "pulse_id")`,

  `CREATE TABLE IF NOT EXISTS "digest_card" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "pulse_id" uuid NOT NULL REFERENCES "pulse"("id") ON DELETE CASCADE,
    "run_at" timestamp with time zone NOT NULL,
    "business_date" date NOT NULL,
    "severity" text NOT NULL,
    "title" text NOT NULL,
    "value" text NOT NULL,
    "delta_prior" text,
    "delta_target" text,
    "delta_prior_direction" integer NOT NULL DEFAULT 0,
    "delta_target_direction" integer NOT NULL DEFAULT 0,
    "comparison_note" text,
    "driver_summary" text,
    "why" text,
    "drivers" jsonb,
    "spark_series" jsonb,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "digest_card_business_date_idx" ON "digest_card" ("business_date")`,

  `CREATE TABLE IF NOT EXISTS "digest_disposition" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "card_id" uuid NOT NULL REFERENCES "digest_card"("id") ON DELETE CASCADE,
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "state" text NOT NULL DEFAULT 'unread',
    "note" text,
    "snooze_until" date,
    "resolved_at" timestamp with time zone,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "digest_disposition_card_user_unique"
    ON "digest_disposition" ("card_id", "user_id")`,
];

export async function ensureDigestSchema(): Promise<void> {
  for (const sql of DIGEST_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Digest schema verified (digest_subscription, digest_card, digest_disposition)",
  );
}

// ── Digest as a card log ─────────────────────────────────────────────────────
// The digest stored ONE headline per pulse per day: a severity, a value, two
// deltas, drivers, a sparkline. The registry's cards are tables, and a table
// does not reduce to a headline without becoming a different card — which is
// the substitution features/pulse/pulse-registry.ts exists to prevent.
//
// So a digest row now carries either shape: the headline columns as before, or
// `renderer` + `model`, which the client draws with the same React component
// the pulse editor uses. Exactly one is populated. severity/value lose NOT NULL
// because a table card has neither, and inventing "—" to satisfy a constraint
// would put a fabricated value in a column readers trust.
//
// The unique key moves from (pulse_id, business_date) to (card_id,
// business_date). That is what lifts the one-card-per-pulse-per-day cap: a
// pulse carrying six cards now writes six rows.
//
// ADDITIVE ON PURPOSE. Existing rows may predate card models. Keeping the
// headline columns preserves those historical records while new registry cards
// write renderer-backed models.
const DIGEST_CARD_LOG_STATEMENTS: string[] = [
  `ALTER TABLE "digest_card" ADD COLUMN IF NOT EXISTS "card_id" uuid
     REFERENCES "pulse_card"("id") ON DELETE CASCADE`,
  `ALTER TABLE "digest_card" ADD COLUMN IF NOT EXISTS "renderer" text`,
  `ALTER TABLE "digest_card" ADD COLUMN IF NOT EXISTS "model" jsonb`,
  `ALTER TABLE "digest_card" ALTER COLUMN "severity" DROP NOT NULL`,
  `ALTER TABLE "digest_card" ALTER COLUMN "value" DROP NOT NULL`,

  // Existing rows predate card_id. One row per pulse per day is exactly what
  // "the pulse's first card" meant, so point each at that card rather than
  // leaving it null — a null would read as "belongs to no card" and drop the
  // row out of every card-keyed query below.
  `UPDATE "digest_card" SET "card_id" = (
     SELECT "id" FROM "pulse_card"
     WHERE "pulse_card"."pulse_id" = "digest_card"."pulse_id"
     ORDER BY "order" ASC LIMIT 1
   ) WHERE "card_id" IS NULL`,

  // Replaced, not supplemented: the old index actively forbids the many-cards
  // -per-pulse rows this whole change is for.
  `DROP INDEX IF EXISTS "digest_card_pulse_business_date_unique"`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "digest_card_card_business_date_unique"
     ON "digest_card" ("card_id", "business_date")`,
  `CREATE INDEX IF NOT EXISTS "digest_card_card_idx" ON "digest_card" ("card_id")`,
];

export async function ensureDigestCardLogSchema(): Promise<void> {
  for (const sql of DIGEST_CARD_LOG_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Digest card-log schema verified (card_id, renderer, model)");
}

// ── RCA diagnostic patterns ──────────────────────────────────────────────────
// Root-cause investigations persist what proved material and what was a dead
// end — DELIBERATELY separate from the canonical semantic layer: prior
// knowledge for future investigations, never an automatic edit to the data
// model. Same no-push-step constraint as everything above.
const RCA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "rca_pattern" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "question" text NOT NULL,
    "primary_metric" text NOT NULL,
    "material_dimensions" jsonb NOT NULL DEFAULT '[]',
    "dead_ends" jsonb NOT NULL DEFAULT '[]',
    "outcome" text NOT NULL DEFAULT 'inconclusive',
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS "rca_pattern_metric_idx" ON "rca_pattern" ("primary_metric")`,
  // Version 44 — per brand (see STARTUP_SCHEMA_VERSION). Nullable: pre-44
  // code's inserts land NULL and are read by no brand. The backfill is
  // rcaPatternBackfill() below (it needs BRAND_CUTOVER, declared further down).
  `ALTER TABLE "rca_pattern" ADD COLUMN IF NOT EXISTS "client_id" text`,
  `CREATE INDEX IF NOT EXISTS "rca_pattern_client_metric_idx" ON "rca_pattern" ("client_id", "primary_metric")`,
  // Insight ledger (version 16) — features/actions/insight-ledger.ts. One row
  // per ledger_key = metric × entity × window (or, for an item with no
  // investigable metric, the item itself); item_refs lists every
  // BoardActionItem that maps onto it, which is how two flagged items on the
  // same entity share ONE investigation instead of producing two rows.
  `CREATE TABLE IF NOT EXISTS "action_insight" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "ledger_key" text NOT NULL UNIQUE,
    "source" text NOT NULL DEFAULT 'declarative-scan',
    "status" text NOT NULL DEFAULT 'new',
    "metric" text,
    "entity" text,
    "window_days" integer,
    "target" jsonb,
    "signature" text,
    "item_refs" jsonb NOT NULL DEFAULT '[]',
    "severity" text,
    "impact_inr" double precision,
    "title" text,
    "body" text,
    "action" text,
    "context_line" text,
    "verdict" text,
    "why" text,
    "drivers" jsonb,
    "investigation" jsonb,
    "related_keys" jsonb NOT NULL DEFAULT '[]',
    "data_version" text,
    "investigation_ms" integer,
    "first_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
    "investigated_at" timestamp with time zone,
    "recovered_at" timestamp with time zone,
    "resolved_at" timestamp with time zone
  )`,
  `CREATE INDEX IF NOT EXISTS "action_insight_refs_idx" ON "action_insight" USING gin ("item_refs" jsonb_path_ops)`,
  `CREATE INDEX IF NOT EXISTS "action_insight_status_idx" ON "action_insight" ("status")`,
  // Version 19 — the human review of a diagnosis (HANDOFF §16 item 5). Additive
  // and nullable, so a database created at 16–18 upgrades in place; a database
  // created fresh gets them from these same statements after the CREATE above.
  `ALTER TABLE "action_insight" ADD COLUMN IF NOT EXISTS "review_verdict" text`,
  `ALTER TABLE "action_insight" ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp with time zone`,
  `ALTER TABLE "action_insight" ADD COLUMN IF NOT EXISTS "reviewed_by" text`,
  // Version 22 — what the actions pulse last sent per row (HANDOFF §21.4).
  `ALTER TABLE "action_insight" ADD COLUMN IF NOT EXISTS "last_sent_signature" text`,
  `ALTER TABLE "action_insight" ADD COLUMN IF NOT EXISTS "last_sent_at" timestamp with time zone`,
];

/** 44: rca_pattern rows from before any brand ran are the demo's; later unattributed rows stay NULL (read by no brand). */
export function rcaPatternBackfill(): string {
  return `UPDATE "rca_pattern" SET "client_id" = 'default'
     WHERE "client_id" IS NULL AND "created_at" < '${BRAND_CUTOVER}'`;
}

export async function ensureRcaSchema(): Promise<void> {
  for (const sql of RCA_STATEMENTS) {
    await pool.query(sql);
  }
  await pool.query(rcaPatternBackfill());
  logger.info("RCA pattern schema verified (rca_pattern + client_id, action_insight)");
}

// ── Metric Dictionary governance ─────────────────────────────────────────────
// The curated, editable, versioned presentation layer over SEMANTIC_LAYER
// metrics (schema.ts's resolveDictionaryMetric). Owns label/description/
// domain/owner/visibility only — never the executable spec, which stays
// compiled TypeScript. See lib/db/src/schema/index.ts for the annotated
// column-by-column rationale; kept in sync here per this file's own rule.
const METRIC_DICTIONARY_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "metric_dictionary_entry" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "client_id" text DEFAULT 'default' NOT NULL,
    "metric_table" text NOT NULL,
    "metric_name" text NOT NULL,
    "label" text NOT NULL,
    "description_override" text,
    "grain" text,
    "domain" text DEFAULT 'uncategorized' NOT NULL,
    "owner_user_id" uuid REFERENCES "users"("id"),
    "owner_label" text,
    "source" text DEFAULT 'curated' NOT NULL,
    "status" text DEFAULT 'active' NOT NULL,
    "candidate_reason" text,
    "updated_by" uuid REFERENCES "users"("id"),
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "metric_dictionary_entry_unique"
     ON "metric_dictionary_entry" ("client_id", "metric_table", "metric_name")`,
  `CREATE TABLE IF NOT EXISTS "metric_dictionary_changelog" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "entry_id" uuid NOT NULL REFERENCES "metric_dictionary_entry"("id") ON DELETE CASCADE,
    "action" text NOT NULL,
    "before" jsonb,
    "after" jsonb NOT NULL,
    "changed_by" uuid REFERENCES "users"("id"),
    "note" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "metric_dictionary_changelog_entry_idx"
     ON "metric_dictionary_changelog" ("entry_id", "created_at")`,
  // Change-request queue (version 24) — see lib/db/src/schema/index.ts's
  // metricDictionaryChangelog comment for the reuse rationale.
  `ALTER TABLE "metric_dictionary_changelog" ADD COLUMN IF NOT EXISTS "status" text`,
  `ALTER TABLE "metric_dictionary_changelog" ADD COLUMN IF NOT EXISTS "resolution_note" text`,
  `ALTER TABLE "metric_dictionary_changelog" ADD COLUMN IF NOT EXISTS "last_nudged_at" timestamp with time zone`,
  // The rawSpec promotion queue (version 35) — see rawspecGap / metricRequest
  // in lib/db/src/schema/index.ts. rawspec_gap is the ledger of dictionary-
  // miss formulas Ask composed (one row per use, keyed on the formula shape,
  // question kept only as a hash + 200-char head); metric_request is a
  // human's request for a metric that does not exist yet, optionally tied to
  // the gap key it was drafted from. Plain tables: misses are rare (tens a
  // day), and retention is a DELETE past ASK_RAWSPEC_GAP_RETENTION_DAYS
  // (rawspec-gap-ledger.ts pruneRawSpecGaps), not a partition drop.
  `CREATE TABLE IF NOT EXISTS "rawspec_gap" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "key" text NOT NULL,
    "real_table" text NOT NULL,
    "aggregation" text NOT NULL,
    "column_name" text NOT NULL,
    "spec" jsonb NOT NULL,
    "question_hash" text,
    "question_head" text,
    "user_id" uuid,
    "source" text DEFAULT 'workflow' NOT NULL,
    "at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "rawspec_gap_key_at_idx" ON "rawspec_gap" ("key", "at")`,
  `CREATE INDEX IF NOT EXISTS "rawspec_gap_at_idx" ON "rawspec_gap" ("at")`,
  `CREATE TABLE IF NOT EXISTS "metric_request" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
    "metric_name" text NOT NULL,
    "table_name" text NOT NULL,
    "request_type" text DEFAULT 'add_metric' NOT NULL,
    "description" text NOT NULL,
    "source_gap_key" text,
    "draft" jsonb,
    "submitted_by" uuid REFERENCES "users"("id"),
    "status" text DEFAULT 'pending' NOT NULL,
    "submitted_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "metric_request_gap_key_idx" ON "metric_request" ("source_gap_key")`,
  // Draft-metric review (version 39): who approved / rejected a request, when, why.
  `ALTER TABLE "metric_request" ADD COLUMN IF NOT EXISTS "reviewed_by" uuid REFERENCES "users"("id")`,
  `ALTER TABLE "metric_request" ADD COLUMN IF NOT EXISTS "reviewed_at" timestamp with time zone`,
  `ALTER TABLE "metric_request" ADD COLUMN IF NOT EXISTS "review_note" text`,
  // Brand scoping (version 40): drafts and composed formulas never cross brands.
  `ALTER TABLE "metric_request" ADD COLUMN IF NOT EXISTS "client_id" text DEFAULT 'default' NOT NULL`,
  `ALTER TABLE "rawspec_gap" ADD COLUMN IF NOT EXISTS "client_id" text DEFAULT 'default' NOT NULL`,
];

export async function ensureMetricDictionarySchema(): Promise<void> {
  for (const sql of METRIC_DICTIONARY_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("Metric dictionary schema verified (metric_dictionary_entry, metric_dictionary_changelog, rawspec_gap, metric_request)");
}

// ── Per-user WhatsApp connections ────────────────────────────────────────────
// Replaces the single implicit global Baileys connection. Each user gets a
// whatsapp_connection row (their own auth-state prefix in object storage) and
// channels gain owner_user_id + visibility so delivery always routes through
// the right person's socket.
//
// Backward compatibility (production-critical — see the handoff notes): the
// founder's WhatsApp session is LIVE today and must not need to re-pair.
// Object storage already holds his Baileys auth blobs under the fixed prefix
// `whatsapp-auth/<production|development>` (see the old AUTH_PREFIX in
// state.ts). Rather than copying those blobs to a new per-user path — real
// risk for zero benefit — this backfill inserts ONE whatsapp_connection row
// that points AT that exact legacy prefix, so his connection keeps reading
// and writing the same object-storage keys it always has. Zero data movement.
//
// "Which user is the founder?" — this product had exactly one user (the
// founder) until per-user accounts existed at all, so the EARLIEST-created
// row in `users` is definitionally him in every database this migration will
// ever run against. Every pre-existing channel is backfilled to that same
// user id. New users created after this migration get a fresh per-user
// prefix the first time they start a QR/pairing flow (see
// features/whatsapp/registry.ts) — no backfill needed for them.
const LEGACY_WHATSAPP_AUTH_PREFIX =
  process.env["NODE_ENV"] === "production" ? "whatsapp-auth/production" : "whatsapp-auth/development";

const WHATSAPP_CONNECTION_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "whatsapp_connection" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE,
    "wa_own_number" text,
    "auth_state_path" text NOT NULL,
    "status" text NOT NULL DEFAULT 'disconnected',
    "linked_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `ALTER TABLE "channel" ADD COLUMN IF NOT EXISTS "owner_user_id" uuid REFERENCES "users"("id")`,
  `ALTER TABLE "channel" ADD COLUMN IF NOT EXISTS "visibility" text NOT NULL DEFAULT 'private'`,
];

export async function ensureWhatsappConnectionSchema(): Promise<void> {
  for (const sql of WHATSAPP_CONNECTION_STATEMENTS) {
    await pool.query(sql);
  }

  // Backfill: earliest-created user is the founder (see rationale above).
  // Skip entirely on a database with no users yet — nothing to attribute.
  const { rows: earliest } = await pool.query<{ id: string }>(
    `SELECT "id" FROM "users" ORDER BY "created_at" ASC, "id" ASC LIMIT 1`,
  );
  const founderId = earliest[0]?.id;
  if (!founderId) {
    logger.info("WhatsApp-connection schema verified (no users yet — backfill skipped)");
    return;
  }

  await pool.query(
    `INSERT INTO "whatsapp_connection" ("user_id", "auth_state_path", "linked_at")
     VALUES ($1, $2, now())
     ON CONFLICT ("user_id") DO NOTHING`,
    [founderId, LEGACY_WHATSAPP_AUTH_PREFIX],
  );

  const { rowCount } = await pool.query(
    `UPDATE "channel" SET "owner_user_id" = $1 WHERE "owner_user_id" IS NULL`,
    [founderId],
  );

  logger.info(
    { founderId, authStatePath: LEGACY_WHATSAPP_AUTH_PREFIX, channelsBackfilled: rowCount },
    "WhatsApp-connection schema verified (whatsapp_connection, channel ownership backfilled)",
  );
}

// ── WhatsApp Cloud API DM identity (allowlist) ───────────────────────────────
// The phone -> Munim-user mapping the inbound Cloud API DM bot resolves every
// sender against (features/whatsapp-cloud). See the schema comment on
// whatsappIdentity in lib/db/src/schema/index.ts for why this is NOT folded
// into whatsapp_connection.
//
// DELIBERATELY NO BACKFILL. Every other guard in this file backfills so an
// upgraded database keeps working; this one must not, because a row here
// grants a phone number the data access of a Munim user. Seeding the
// founder's number automatically would mean inferring an access grant from
// "was the earliest user", which is a guess this table cannot afford to make.
// An empty table means the bot answers nobody — the correct, safe state until
// an admin explicitly adds a number.
//
// FK into conversation_thread, so this runs after ensureConversationSchema.
const WHATSAPP_IDENTITY_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "whatsapp_identity" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "phone" text NOT NULL,
    "label" text,
    "enabled" boolean NOT NULL DEFAULT true,
    "active_thread_id" uuid REFERENCES "conversation_thread"("id") ON DELETE SET NULL,
    "last_message_at" timestamp with time zone,
    "created_by" text NOT NULL DEFAULT 'admin',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  // Unique, not merely indexed: two rows for one number would make "which
  // Munim user is this?" ambiguous, and the resolver would silently answer as
  // whichever row Postgres returned first.
  `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_identity_phone_unique"
     ON "whatsapp_identity" ("phone")`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_identity_user_idx"
     ON "whatsapp_identity" ("user_id")`,
];

export async function ensureWhatsappIdentitySchema(): Promise<void> {
  for (const sql of WHATSAPP_IDENTITY_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("WhatsApp Cloud DM identity schema verified (whatsapp_identity)");
}

// ── whatsapp_dm_thread (Baileys 1:1 DM thread pointer) ───────────────────────
// The per-(owner, counterpart) conversation bookmark for direct messages
// arriving over the BAILEYS transport, where every Munim user has paired their
// own number (features/whatsapp/dm-thread-store.ts).
//
// NOT a reuse of whatsapp_identity, and the difference is not cosmetic: that
// table is UNIQUE on `phone` globally and its rows are ACCESS GRANTS the Cloud
// API's resolveIdentity() reads. This one is keyed on the PAIR
// (owner_user_id, counterpart_jid) and grants nothing at all. See the long
// comment on whatsappDmThread in lib/db/src/schema/index.ts.
//
// No backfill, and unlike whatsapp_identity that is merely because there is
// nothing to backfill: an absent row means "no conversation in progress", and
// the store creates one on the first message. Nothing is being withheld.
//
// FK into conversation_thread, so this runs after ensureConversationSchema —
// same slot as whatsapp_identity.
const WHATSAPP_DM_THREAD_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "whatsapp_dm_thread" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "owner_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "counterpart_jid" text NOT NULL,
    "active_thread_id" uuid REFERENCES "conversation_thread"("id") ON DELETE SET NULL,
    "last_message_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  // Unique on the PAIR, not on either column alone. One owner holds many
  // conversations, and one counterpart may talk to many owners; only the pair
  // identifies a conversation. It is also what the store's upsert conflicts
  // on, so without it two concurrent messages would create two rows and split
  // one conversation across them.
  `CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_dm_thread_owner_counterpart_unique"
     ON "whatsapp_dm_thread" ("owner_user_id", "counterpart_jid")`,
  `CREATE INDEX IF NOT EXISTS "whatsapp_dm_thread_owner_idx"
     ON "whatsapp_dm_thread" ("owner_user_id")`,
];

export async function ensureWhatsappDmThreadSchema(): Promise<void> {
  for (const sql of WHATSAPP_DM_THREAD_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("WhatsApp Baileys DM thread schema verified (whatsapp_dm_thread)");
}

// ── Durable user memory (persona, plan §7.1 / D10) ───────────────────────────
// One jsonb persona per user, merged once per closed conversation thread
// (features/ask/persona-memory.ts), plus the per-thread fold marker on
// conversation_thread that makes the merge idempotent. See the schema comment
// on userMemory in lib/db/src/schema/index.ts.
//
// No backfill: nothing is remembered about anyone until a real thread of
// theirs closes. ALTERs conversation_thread, so this runs after
// ensureConversationSchema (Group A) — same slot as whatsapp_identity.
const USER_MEMORY_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "user_memory" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "persona" jsonb NOT NULL DEFAULT '{}',
    "threads_folded" integer NOT NULL DEFAULT 0,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,
  // The unique key is (user_id, client_id) since 43 — see
  // ensureBrandScopedAskSchema, which creates it and drops the old
  // "user_memory_user_unique" (user_id). Re-creating that one here would fail
  // the boot once a user has memory in two brands.
  `ALTER TABLE "conversation_thread"
    ADD COLUMN IF NOT EXISTS "memory_folded_message_count" integer NOT NULL DEFAULT 0`,
];

// The LLM spend ledger — schema v28/v29/v30. See askLlmRun / askLlmUsage in
// lib/db/src/schema/index.ts and features/ask/llm-usage-ledger.ts.
//
// v30: both tables are RANGE-partitioned by month on created_at. The ledger
// writes ~4 rows per answer, and a call row carries the model's thought
// summary (up to 4KB), so at real traffic this is the fastest-growing table
// in the database; a month per partition keeps every index small, makes
// "last 7 days" a two-partition scan, and turns retention into DROP TABLE
// instead of a million-row DELETE. Layout, per table:
//   <table>                  the partitioned parent — every insert/select uses THIS name
//   <table>_yYYYYmMM         one partition per month, created MONTHS_AHEAD months ahead on boot
//   <table>_default          the DEFAULT partition: a row for a month nobody created a
//                            partition for (a machine that ran for a quarter with no deploy)
//                            lands here instead of failing the insert. On boot any rows in it
//                            are moved into their month partitions.
// Retention: partitions whose month is older than LLM_LEDGER_RETENTION_MONTHS
// (default 12) are dropped on boot. The month totals a person will still want
// are cheap to keep in a summary later; the thought summaries are not.
//
// Migration from the v28/v29 plain tables happens in place on the first v30
// boot: rename the plain table aside, create the partitioned parent, copy the
// rows in, drop the old one. Idempotent — a partitioned table is recognised by
// pg_class.relkind = 'p' and left alone.
//
// No foreign keys on purpose (unchanged since v28): a row must survive the user
// or thread being deleted, and the write path must never wait on a check.
const LLM_LEDGER_MONTHS_AHEAD = 3;
const LLM_LEDGER_RETENTION_MONTHS = Math.max(1, Number(process.env.LLM_LEDGER_RETENTION_MONTHS ?? 12) || 12);

const ASK_LLM_USAGE_COLUMNS = `
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "env" text NOT NULL,
    "source" text NOT NULL,
    "user_id" uuid,
    "thread_id" uuid,
    "question" text NOT NULL,
    "engine" text,
    "node" text NOT NULL,
    "model" text NOT NULL,
    "prompt_tokens" integer NOT NULL DEFAULT 0,
    "cached_tokens" integer NOT NULL DEFAULT 0,
    "output_tokens" integer NOT NULL DEFAULT 0,
    "thought_tokens" integer NOT NULL DEFAULT 0,
    "estimated_cost_cents" double precision NOT NULL DEFAULT 0,
    "total_ms" integer,
    "ask_id" uuid,
    "thought_summary" text,
    "context_sizes" jsonb,
    "est_input_tokens" integer,
    "over_budget" boolean,
    "tier" text,
    PRIMARY KEY ("id", "created_at")`;

const ASK_LLM_RUN_COLUMNS = `
    "ask_id" uuid NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "env" text NOT NULL,
    "source" text NOT NULL,
    "user_id" uuid,
    "thread_id" uuid,
    "run_id" text,
    "engine" text,
    "question" text NOT NULL,
    "answer" text,
    "status" text NOT NULL DEFAULT 'ok',
    "failure_reason" text,
    "plan_attempts" integer,
    "passes" integer,
    "replans" integer NOT NULL DEFAULT 0,
    "revises" integer NOT NULL DEFAULT 0,
    "design_reviews" integer NOT NULL DEFAULT 0,
    "deep_dives" integer NOT NULL DEFAULT 0,
    "plan_cached" boolean NOT NULL DEFAULT false,
    "validator_findings" jsonb NOT NULL DEFAULT '[]',
    "residual_findings" jsonb NOT NULL DEFAULT '[]',
    "design_findings" jsonb NOT NULL DEFAULT '[]',
    "calls" integer NOT NULL DEFAULT 0,
    "prompt_tokens" integer NOT NULL DEFAULT 0,
    "cached_tokens" integer NOT NULL DEFAULT 0,
    "output_tokens" integer NOT NULL DEFAULT 0,
    "thought_tokens" integer NOT NULL DEFAULT 0,
    "estimated_cost_cents" double precision NOT NULL DEFAULT 0,
    "total_ms" integer,
    "stages" jsonb NOT NULL DEFAULT '{}',
    "trace" jsonb,
    "proposal" jsonb,
    "proposal_accepted" boolean,
    PRIMARY KEY ("ask_id", "created_at")`;

// The columns the v28/v29 plain tables were created with, in order, so the
// copy into the partitioned parent names them explicitly (the parent's column
// order is the same, but a positional INSERT … SELECT * is a trap the day
// either side gains a column).
const ASK_LLM_USAGE_COLUMN_LIST = `"id","created_at","env","source","user_id","thread_id","question","engine","node","model",
  "prompt_tokens","cached_tokens","output_tokens","thought_tokens","estimated_cost_cents","total_ms","ask_id","thought_summary"`;
// The columns the v28/v29 PLAIN table actually had — this is what the "r"
// branch below copies FROM (the never-migrated-to-v30 legacy table), so it
// must never gain a column added after v30 (that copy is a straight `SELECT
// <list> FROM legacy`, and the legacy table simply doesn't have one).
const ASK_LLM_RUN_V29_COLUMN_LIST = `"ask_id","created_at","env","source","user_id","thread_id","run_id","engine","question","answer",
  "status","failure_reason","plan_attempts","passes","replans","revises","design_reviews","deep_dives","plan_cached",
  "validator_findings","residual_findings","design_findings","calls","prompt_tokens","cached_tokens","output_tokens",
  "thought_tokens","estimated_cost_cents","total_ms","stages"`;
// The CURRENT live list — used by drainDefaultPartition (the parent table
// already has every column below by the time that ever runs, thanks to
// ASK_LLM_RUN_COLUMNS on a fresh create and the `alters` ADD COLUMN on an
// existing one). Add a new additive column here AND to `alters`, never here alone.
const ASK_LLM_RUN_COLUMN_LIST = `${ASK_LLM_RUN_V29_COLUMN_LIST},"trace","proposal","proposal_accepted"`;

const LLM_LEDGER_TABLES: {
  table: string;
  columns: string;
  columnList: string;
  /** Only for the v29-plain-table migration branch — see ASK_LLM_RUN_V29_COLUMN_LIST. Defaults to columnList. */
  legacyColumnList?: string;
  indexes: string[];
  alters?: string[];
}[] = [
  {
    table: "ask_llm_usage",
    columns: ASK_LLM_USAGE_COLUMNS,
    columnList: ASK_LLM_USAGE_COLUMN_LIST,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "ask_llm_usage_env_created_idx" ON "ask_llm_usage" ("env", "created_at")`,
      `CREATE INDEX IF NOT EXISTS "ask_llm_usage_ask_idx" ON "ask_llm_usage" ("ask_id")`,
      `CREATE INDEX IF NOT EXISTS "ask_llm_usage_thread_idx" ON "ask_llm_usage" ("thread_id", "created_at")`,
    ],
  },
  {
    table: "ask_llm_run",
    columns: ASK_LLM_RUN_COLUMNS,
    columnList: ASK_LLM_RUN_COLUMN_LIST,
    legacyColumnList: ASK_LLM_RUN_V29_COLUMN_LIST,
    indexes: [
      `CREATE INDEX IF NOT EXISTS "ask_llm_run_env_created_idx" ON "ask_llm_run" ("env", "created_at")`,
      `CREATE INDEX IF NOT EXISTS "ask_llm_run_thread_idx" ON "ask_llm_run" ("thread_id", "created_at")`,
    ],
    // v31, additive: the live table is already partitioned (kind "p") in
    // every real environment, so neither the v29→v30 recreate-from-scratch
    // branch nor the fresh-CREATE branch below runs again to pick up
    // ASK_LLM_RUN_COLUMNS' new "trace" column — this ALTER is what actually
    // adds it there. Idempotent and harmless on a table freshly created with
    // the column already, or on the legacy-migration branch (which rebuilds
    // from ASK_LLM_RUN_COLUMNS anyway). Must run before drainDefaultPartition
    // below, which INSERTs using columnList (now including "trace").
    // v33, additive (same reasoning as v31's trace): the proposal columns.
    alters: [
      `ALTER TABLE "ask_llm_run" ADD COLUMN IF NOT EXISTS "trace" jsonb`,
      `ALTER TABLE "ask_llm_run" ADD COLUMN IF NOT EXISTS "proposal" jsonb`,
      `ALTER TABLE "ask_llm_run" ADD COLUMN IF NOT EXISTS "proposal_accepted" boolean`,
    ],
  },
];

// v32: additive nullable columns on ask_llm_usage only (never ask_llm_run) —
// see the STARTUP_SCHEMA_VERSION comment above. ADD COLUMN IF NOT EXISTS on
// the partitioned PARENT propagates to every existing partition immediately
// (metadata-only: no default, no rewrite) and to every future one via its
// CREATE TABLE … PARTITION OF. Run every boot, unconditionally — cheap and
// idempotent, so a fresh v32+ install and an upgrading pre-v32 install
// converge on the same schema either way.
const ASK_LLM_USAGE_V32_STATEMENTS: string[] = [
  `ALTER TABLE "ask_llm_usage" ADD COLUMN IF NOT EXISTS "context_sizes" jsonb`,
  `ALTER TABLE "ask_llm_usage" ADD COLUMN IF NOT EXISTS "est_input_tokens" integer`,
  `ALTER TABLE "ask_llm_usage" ADD COLUMN IF NOT EXISTS "over_budget" boolean`,
];

// v34: additive nullable "tier" column on ask_llm_usage only — see the
// STARTUP_SCHEMA_VERSION comment above. Same reasoning and same idempotent
// unconditional-every-boot treatment as v32's trio: ADD COLUMN IF NOT EXISTS
// on the partitioned PARENT propagates to every existing and future
// partition, no default, no rewrite, no backfill (rows before this version
// have no tier and are priced at the standard rates — see llm-usage.ts and
// docs/features/ask.md's LLM spend ledger section).
const ASK_LLM_USAGE_V34_STATEMENTS: string[] = [`ALTER TABLE "ask_llm_usage" ADD COLUMN IF NOT EXISTS "tier" text`];

function monthStart(d: Date, offsetMonths: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offsetMonths, 1));
}
function monthPartitionName(table: string, m: Date): string {
  return `${table}_y${m.getUTCFullYear()}m${String(m.getUTCMonth() + 1).padStart(2, "0")}`;
}
function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function relkind(table: string): Promise<string | null> {
  const { rows } = await pool.query<{ relkind: string }>(
    `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = $1`,
    [table],
  );
  return rows[0]?.relkind ?? null;
}

/** CREATE … PARTITION OF for [from, to) months, idempotent. */
async function ensureMonthPartitions(table: string, from: Date, monthsAhead: number): Promise<void> {
  for (let i = 0; i <= monthsAhead; i++) {
    const lo = monthStart(from, i);
    const hi = monthStart(from, i + 1);
    await pool.query(
      `CREATE TABLE IF NOT EXISTS "${monthPartitionName(table, lo)}" PARTITION OF "${table}"
         FOR VALUES FROM ('${isoDay(lo)}') TO ('${isoDay(hi)}')`,
    );
  }
}

/**
 * Rows that landed in the DEFAULT partition belong to months that had no
 * partition at the time. Move them: detach the default, create the missing
 * month partitions (creating one while the default still holds matching rows
 * is an error), re-insert through the parent, re-attach an empty default.
 */
async function drainDefaultPartition(table: string, columnList: string): Promise<void> {
  const dflt = `${table}_default`;
  const { rows } = await pool.query<{ n: string; lo: Date | null; hi: Date | null }>(
    `SELECT count(*)::text AS n, min(created_at) AS lo, max(created_at) AS hi FROM "${dflt}"`,
  );
  const n = Number(rows[0]?.n ?? 0);
  if (!n || !rows[0]?.lo || !rows[0]?.hi) return;
  const lo = new Date(rows[0].lo);
  const hi = new Date(rows[0].hi);
  const months = (hi.getUTCFullYear() - lo.getUTCFullYear()) * 12 + (hi.getUTCMonth() - lo.getUTCMonth());
  await pool.query(`ALTER TABLE "${table}" DETACH PARTITION "${dflt}"`);
  await ensureMonthPartitions(table, monthStart(lo, 0), months);
  await pool.query(`INSERT INTO "${table}" (${columnList}) SELECT ${columnList} FROM "${dflt}"`);
  await pool.query(`TRUNCATE "${dflt}"`);
  await pool.query(`ALTER TABLE "${table}" ATTACH PARTITION "${dflt}" DEFAULT`);
  logger.info({ table, moved: n }, "LLM ledger: moved rows from the default partition into month partitions");
}

/** Drop month partitions older than the retention window. Never the default. */
async function dropExpiredPartitions(table: string): Promise<void> {
  const cutoff = monthStart(new Date(), -LLM_LEDGER_RETENTION_MONTHS);
  const { rows } = await pool.query<{ relname: string }>(
    `SELECT c.relname FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = $1 AND c.relname ~ ('^' || $1 || '_y[0-9]{4}m[0-9]{2}$')`,
    [table],
  );
  for (const { relname } of rows) {
    const m = /_y(\d{4})m(\d{2})$/.exec(relname);
    if (!m) continue;
    const part = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
    if (part < cutoff) {
      await pool.query(`DROP TABLE IF EXISTS "${relname}"`);
      logger.info({ table, partition: relname }, "LLM ledger: dropped a partition past retention");
    }
  }
}

export async function ensureAskLlmUsageSchema(): Promise<void> {
  const now = new Date();
  for (const t of LLM_LEDGER_TABLES) {
    const kind = await relkind(t.table);
    if (kind === "r") {
      // v28/v29 plain table → partitioned parent, rows carried over. Rename
      // aside (the old constraints/indexes go with it, so the new parent can
      // reuse the names), build the new layout, copy, drop.
      const legacy = `${t.table}_legacy_v29`;
      await pool.query(`ALTER TABLE "${t.table}" RENAME TO "${legacy}"`);
      for (const idx of ["env_created_idx", "thread_idx", "ask_idx"]) {
        await pool.query(`ALTER INDEX IF EXISTS "${t.table}_${idx}" RENAME TO "${legacy}_${idx}"`);
      }
      await pool.query(`ALTER TABLE "${legacy}" RENAME CONSTRAINT "${t.table}_pkey" TO "${legacy}_pkey"`).catch(() => undefined);
      await pool.query(`CREATE TABLE "${t.table}" (${t.columns}) PARTITION BY RANGE ("created_at")`);
      await pool.query(`CREATE TABLE IF NOT EXISTS "${t.table}_default" PARTITION OF "${t.table}" DEFAULT`);
      const { rows } = await pool.query<{ lo: Date | null }>(`SELECT min(created_at) AS lo FROM "${legacy}"`);
      const first = rows[0]?.lo ? monthStart(new Date(rows[0].lo), 0) : monthStart(now, 0);
      const span = (now.getUTCFullYear() - first.getUTCFullYear()) * 12 + (now.getUTCMonth() - first.getUTCMonth());
      await ensureMonthPartitions(t.table, first, span + LLM_LEDGER_MONTHS_AHEAD);
      // The legacy table is the v29 plain schema exactly — a column added
      // since (like ask_llm_run.trace) doesn't exist there to SELECT.
      const copyList = t.legacyColumnList ?? t.columnList;
      await pool.query(`INSERT INTO "${t.table}" (${copyList}) SELECT ${copyList} FROM "${legacy}"`);
      await pool.query(`DROP TABLE "${legacy}"`);
      logger.info({ table: t.table }, "LLM ledger: migrated the plain table to monthly partitions");
    } else if (kind === null) {
      await pool.query(`CREATE TABLE "${t.table}" (${t.columns}) PARTITION BY RANGE ("created_at")`);
      await pool.query(`CREATE TABLE IF NOT EXISTS "${t.table}_default" PARTITION OF "${t.table}" DEFAULT`);
    }
    // Additive columns on an already-partitioned live table (ADD COLUMN on a
    // partitioned parent cascades to every existing and future partition) —
    // must run before drainDefaultPartition, which INSERTs using columnList.
    for (const alter of t.alters ?? []) {
      await pool.query(alter);
    }
    // Every boot: partitions ahead, the default drained, retention applied, indexes present.
    await drainDefaultPartition(t.table, t.columnList);
    await ensureMonthPartitions(t.table, monthStart(now, 0), LLM_LEDGER_MONTHS_AHEAD);
    await dropExpiredPartitions(t.table);
    for (const sql of t.indexes) {
      await pool.query(sql);
    }
    if (t.table === "ask_llm_usage") {
      for (const sql of [...ASK_LLM_USAGE_V32_STATEMENTS, ...ASK_LLM_USAGE_V34_STATEMENTS]) {
        await pool.query(sql);
      }
    }
  }
  logger.info(
    { retentionMonths: LLM_LEDGER_RETENTION_MONTHS, monthsAhead: LLM_LEDGER_MONTHS_AHEAD },
    "LLM spend ledger schema verified (ask_llm_run, ask_llm_usage — monthly partitions)",
  );
}

export async function ensureUserMemorySchema(): Promise<void> {
  for (const sql of USER_MEMORY_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("User-memory schema verified (user_memory, conversation_thread.memory_folded_message_count)");
}

// ── d2c sign-in nonces (features/auth/sso.ts) ──────────────────────────────────
const SSO_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS "sso_nonce" (
    "nonce" text PRIMARY KEY,
    "expires_at" timestamp with time zone NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "sso_nonce_expires_idx" ON "sso_nonce" ("expires_at")`,
  // 38: the user's brand (brand isolation).
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "brand_id" text`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "default_brand_id" text`,
  // Two-tier admin (version 42): the brand role d2c sign-in sent.
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "brand_role" text`,
];

export async function ensureSsoSchema(): Promise<void> {
  for (const sql of SSO_STATEMENTS) {
    await pool.query(sql);
  }
  logger.info("SSO schema verified (sso_nonce, users.brand_id, users.default_brand_id, users.brand_role)");
}

// ── Ask history and durable memory per brand (43) ────────────────────────────
// A user who switches brand (users.default_brand_id, or a d2c sign-in) must
// never see the other brand's Ask conversations or memories. client_id is the
// brand exactly as on board/pulse/target ('default' = the demo, else the
// brand id — lib/brand-context.ts brandClientId).
//
// Threads, not conversations, carry the brand. The conversation row stays ONE
// per user: the code still deployed against this shared database (pre-43) creates
// it with ON CONFLICT ("user_id"), which needs conversation_user_unique to stay
// exactly as it is. Threads hang off that row, and every thread read and write
// now filters on (conversation_id, client_id) — so the brand is the scope of
// the rail, the active thread, by-id lookups, clear-history and export.
//
// Backfill — the brand a thread was CREATED under:
//   1. started before BRAND_CUTOVER: 'default'. No deployment on this database
//      ran any brand but the demo before munim-dev's single-brand deploy
//      (0956161f, MUNIM_BRAND_DIR=t_pilot).
//   2. its FIRST ask in the LLM ledger (ask_llm_run) ran on munim-dev (env
//      'dev') before DEV_SINGLE_END: 't_pilot'. Single-brand munim-dev
//      answered every user as t_pilot until it switched to multi-brand
//      (370ad680).
//   3. otherwise: the brand the user's requests run as today — users.brand_id,
//      else users.default_brand_id, else the demo (features/auth/user-brand.ts).
//      Prod ran only the demo until its multi-brand switch, and a user with a
//      brand could not use it before then (403), so this is also right for
//      every prod thread.
// A memory row goes to the brand of the user's most recently active thread
// that was folded into it (memory_folded_message_count > 0), else the demo.
// One persona is never copied into two brands.
//
// Backward compatible for the deploy still running pre-43 code (dev and prod share
// this database): client_id has no default, and a BEFORE INSERT trigger fills
// it from the thread's user's brand when an old insert leaves it out — so a
// thread the old code creates lands in the brand that user is running as.
// The old code's single active-thread pointer still works (the per-brand
// partial unique index is looser than the old one). The one thing the old code
// cannot do is SAVE memory: its ON CONFLICT ("user_id") has no matching unique
// index once user_memory is keyed on (user_id, client_id) — the fold logs a
// warning and is retried at that thread's next fold, PUT /memory answers 503.
// Contract step for a later version, once no pre-43 code runs: drop the trigger and
// the two functions.
//
// Each table's change runs in ONE transaction: ADD COLUMN takes the table's
// ACCESS EXCLUSIVE lock and holds it to COMMIT, so no insert can slip a NULL in
// between the backfill and SET NOT NULL. Both tables are small (one row per
// thread / per user); lock_timeout makes a busy table fail this boot's upgrade
// (retried on the next boot) rather than queue behind it. Idempotent: every
// step is IF [NOT] EXISTS, OR REPLACE, or WHERE client_id IS NULL.
export const BRAND_CUTOVER = "2026-10-03 21:06:16+00";
export const DEV_SINGLE_END = "2026-10-04 13:56:52+00";
/** The only brand a single-brand deployment ever ran on this database. */
const DEV_SINGLE_BRAND = "t_pilot";

export function brandThreadStatements(withLedger: boolean): string[] {
  const ledgerRule = withLedger
    ? `WHEN (SELECT r."env" = 'dev' AND r."created_at" < '${DEV_SINGLE_END}'
               FROM "ask_llm_run" r WHERE r."thread_id" = t."id"
              ORDER BY r."created_at" LIMIT 1) THEN '${DEV_SINGLE_BRAND}'`
    : "";
  return [
    `ALTER TABLE "conversation_thread" ADD COLUMN IF NOT EXISTS "client_id" text`,
    // The brand a user's requests run as, as a client_id (user-brand.ts +
    // brandForUser + brandClientId). NULL when there is no such user.
    `CREATE OR REPLACE FUNCTION "munim_user_client_id"(p_user uuid) RETURNS text
       LANGUAGE sql STABLE AS $fn$
         SELECT CASE WHEN s.b IS NULL OR s.b = '' OR s.b = 'demo' THEN 'default' ELSE s.b END
           FROM (SELECT btrim(coalesce(u."brand_id", u."default_brand_id")) AS b
                   FROM "users" u WHERE u."id" = p_user) s
       $fn$`,
    `CREATE OR REPLACE FUNCTION "conversation_thread_fill_client_id"() RETURNS trigger
       LANGUAGE plpgsql AS $fn$
       BEGIN
         IF NEW."client_id" IS NULL THEN
           NEW."client_id" := coalesce(
             (SELECT "munim_user_client_id"(c."user_id") FROM "conversation" c
               WHERE c."id" = NEW."conversation_id"),
             'default');
         END IF;
         RETURN NEW;
       END
       $fn$`,
    `CREATE OR REPLACE TRIGGER "conversation_thread_fill_client_id"
       BEFORE INSERT ON "conversation_thread"
       FOR EACH ROW EXECUTE FUNCTION "conversation_thread_fill_client_id"()`,
    `UPDATE "conversation_thread" t SET "client_id" = CASE
         WHEN t."started_at" < '${BRAND_CUTOVER}' THEN 'default'
         ${ledgerRule}
         ELSE coalesce("munim_user_client_id"(c."user_id"), 'default')
       END
       FROM "conversation" c
      WHERE c."id" = t."conversation_id" AND t."client_id" IS NULL`,
    // A thread without its conversation row cannot exist (FK), but SET NOT
    // NULL must never be the statement that finds out.
    `UPDATE "conversation_thread" SET "client_id" = 'default' WHERE "client_id" IS NULL`,
    `ALTER TABLE "conversation_thread" ALTER COLUMN "client_id" SET NOT NULL`,
    // One active thread per conversation PER BRAND (the web's pointer, one per
    // brand). Repair first, then the index, then drop the brand-blind one.
    `UPDATE "conversation_thread" SET "is_active" = false
      WHERE "is_active" AND "id" NOT IN (
        SELECT DISTINCT ON ("conversation_id", "client_id") "id" FROM "conversation_thread"
         WHERE "is_active"
         ORDER BY "conversation_id", "client_id", "last_message_at" DESC, "started_at" DESC, "id" DESC
      )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "conversation_thread_one_active_brand"
       ON "conversation_thread" ("conversation_id", "client_id") WHERE "is_active"`,
    `DROP INDEX IF EXISTS "conversation_thread_one_active"`,
    `CREATE INDEX IF NOT EXISTS "conversation_thread_conv_client_idx"
       ON "conversation_thread" ("conversation_id", "client_id")`,
  ];
}

export const BRAND_MEMORY_STATEMENTS: string[] = [
  `ALTER TABLE "user_memory" ADD COLUMN IF NOT EXISTS "client_id" text`,
  `UPDATE "user_memory" m SET "client_id" = coalesce(
       (SELECT t."client_id" FROM "conversation_thread" t
          JOIN "conversation" c ON c."id" = t."conversation_id"
         WHERE c."user_id" = m."user_id" AND t."memory_folded_message_count" > 0
         ORDER BY t."last_message_at" DESC, t."id" DESC LIMIT 1),
       'default')
    WHERE m."client_id" IS NULL`,
  `ALTER TABLE "user_memory" ALTER COLUMN "client_id" SET NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "user_memory_user_client_unique"
     ON "user_memory" ("user_id", "client_id")`,
  `DROP INDEX IF EXISTS "user_memory_user_unique"`,
];

async function inOneTransaction(statements: string[]): Promise<void> {
  const client = await connectGuarded(pool, "ensure-schema-brand-ask");
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    for (const sql of statements) await client.query(sql);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 43: Ask history (conversation_thread) and durable memory (user_memory) per
 * brand. Runs LAST in the gate: it needs users.brand_id (ensureSsoSchema),
 * conversation_thread (ensureConversationSchema), user_memory
 * (ensureUserMemorySchema) and, for the backfill, ask_llm_run when it exists.
 */
export async function ensureBrandScopedAskSchema(): Promise<void> {
  const { rows } = await pool.query<{ ledger: string | null }>(`SELECT to_regclass('ask_llm_run')::text AS ledger`);
  await inOneTransaction(brandThreadStatements(Boolean(rows[0]?.ledger)));
  await inOneTransaction(BRAND_MEMORY_STATEMENTS);
  logger.info("Brand-scoped Ask schema verified (conversation_thread.client_id, user_memory.client_id)");
}
