-- Brand isolation — CLEANUP of the shared (dev + prod) database, after
-- audit-shared-db.sql has been run and reviewed.
--
-- NOT RUN. The founder approves before this runs against Neon, and names the
-- rows to move explicitly. It COMMITS ONLY with -v apply=1 (exactly "1");
-- anything else — no apply, apply=0, apply=yes — rolls back.
--
--   psql "$DATABASE_URL" -v brand=t_pilot -v cutover="'2026-10-04 07:00:00+00'" \
--        -v dev_emails="'founder@…','anurag@…'" \
--        -v board_ids="'<uuid>','<uuid>'" -v pulse_ids="'<uuid>'" \
--        -v brand_emails="'anurag@…'" \
--        [-v apply=1] -f scripts/brand-isolation/cleanup-shared-db.sql
--
-- What it does, in one transaction:
--   1. Deletes the CACHES that hold PilotStore figures under the demo's keys:
--      snapshots, jobs and schedule generations (audit sections 2-4) — only
--      rows from on or after the cutover, at a data version seen on PilotStore's
--      keys and NEVER on a demo key before the cutover. Each is recomputed
--      from source on the next read. The insight ledger is NOT touched: its
--      rows carry review history, so audit section 5 lists them for a person.
--   2. Moves the boards and pulses the founder lists (audit sections 6-7) from
--      'default' to the brand — and only rows the audit classes as dev's
--      (owner/creator bound to the brand or in dev_emails, created or changed
--      since the cutover; never a seeded pulse). The subscriptions their cards
--      use move with them; their digest cards are dropped (rebuilt on the next
--      refresh). A listed id that is not dev's is skipped, and counted.
--   3. Binds the listed users to the brand (users.brand_id), unless already
--      bound to another.
-- Every count is printed before the COMMIT/ROLLBACK decision.

\set ON_ERROR_STOP on
\if :{?brand} \else \set brand t_pilot \endif
\if :{?cutover} \else \set cutover '''2026-10-04 07:00:00+00''' \endif
\if :{?dev_emails} \else \set dev_emails 'NULL' \endif
\if :{?board_ids} \else \set board_ids 'NULL' \endif
\if :{?pulse_ids} \else \set pulse_ids 'NULL' \endif
\if :{?brand_emails} \else \set brand_emails 'NULL' \endif
\if :{?apply} \else \set apply 0 \endif

\set gg_versions '(SELECT data_version FROM materialization_snapshot WHERE canonical_key LIKE ''brand:' :brand ':%'' EXCEPT SELECT data_version FROM materialization_snapshot WHERE canonical_key NOT LIKE ''brand:%'' AND computed_at < ' :cutover '::timestamptz)'
\set dev_users '(SELECT id::text FROM users WHERE brand_id = ''' :brand ''' OR default_brand_id = ''' :brand ''' OR lower(email) IN (' :dev_emails '))'

BEGIN;

\echo '== 1. Caches holding the brand''s figures under demo keys (since the cutover; PilotStore-only versions)'
WITH d AS (DELETE FROM materialization_snapshot
           WHERE canonical_key NOT LIKE 'brand:%' AND computed_at >= :cutover::timestamptz
             AND data_version IN :gg_versions
           RETURNING 1) SELECT 'materialization_snapshot' AS deleted_from, count(*) FROM d;
WITH d AS (DELETE FROM materialization_job
           WHERE canonical_key NOT LIKE 'brand:%' AND queued_at >= :cutover::timestamptz
             AND status <> 'running'
             AND data_version IN :gg_versions
           RETURNING 1) SELECT 'materialization_job' AS deleted_from, count(*) FROM d;
WITH d AS (DELETE FROM board_generation
           WHERE board_slug NOT LIKE 'brand:%' AND started_at >= :cutover::timestamptz
             AND data_version IN :gg_versions
           RETURNING 1) SELECT 'board_generation' AS deleted_from, count(*) FROM d;
\echo '-- action_insight: not deleted (audit section 5 lists the rows for manual review)'

\echo '== 2. Listed dev boards and pulses: default -> brand (listed ids that are not dev''s are skipped)'
SELECT 'board listed but NOT dev''s — skipped' AS skipped, b.id
FROM board b
WHERE b.id IN (:board_ids)
  AND NOT (b.client_id = 'default' AND b.source <> 'builtin'
           AND (b.created_at >= :cutover::timestamptz OR b.updated_at >= :cutover::timestamptz)
           AND (b.owner_user_id::text IN :dev_users OR b.created_by IN :dev_users));
WITH m AS (UPDATE board SET client_id = :'brand', updated_at = now()
           WHERE id IN (:board_ids) AND client_id = 'default' AND source <> 'builtin'
             AND (created_at >= :cutover::timestamptz OR updated_at >= :cutover::timestamptz)
             AND (owner_user_id::text IN :dev_users OR created_by IN :dev_users)
           RETURNING 1)
SELECT 'board' AS moved, count(*) FROM m;

CREATE TEMP TABLE move_pulses ON COMMIT DROP AS
  SELECT p.id FROM pulse p
  WHERE p.id IN (:pulse_ids) AND p.client_id = 'default'
    AND p.created_by NOT IN ('system', 'seed', 'admin', 'example')
    AND p.created_by IN :dev_users
    AND (p.created_at >= :cutover::timestamptz OR p.updated_at >= :cutover::timestamptz);
SELECT 'pulse listed but NOT dev''s — skipped' AS skipped, p.id
FROM pulse p WHERE p.id IN (:pulse_ids) AND p.id NOT IN (SELECT id FROM move_pulses);
WITH m AS (UPDATE pulse_subscription SET client_id = :'brand'
           WHERE client_id = 'default'
             AND id IN (SELECT subscription_id FROM pulse_card WHERE pulse_id IN (SELECT id FROM move_pulses) AND subscription_id IS NOT NULL)
           RETURNING 1)
SELECT 'pulse_subscription' AS moved, count(*) FROM m;
WITH d AS (DELETE FROM digest_card WHERE pulse_id IN (SELECT id FROM move_pulses) RETURNING 1)
SELECT 'digest_card (rebuilt on next refresh)' AS deleted_from, count(*) FROM d;
WITH m AS (UPDATE pulse SET client_id = :'brand', updated_at = now()
           WHERE id IN (SELECT id FROM move_pulses) RETURNING 1)
SELECT 'pulse' AS moved, count(*) FROM m;

\echo '== 3. Users bound to the brand'
WITH u AS (UPDATE users SET brand_id = :'brand', updated_at = now()
           WHERE lower(email) IN (:brand_emails) AND (brand_id IS NULL OR brand_id = :'brand')
           RETURNING email) SELECT email AS bound FROM u;

-- Commit only on exactly apply=1.
SELECT (:'apply' = '1') AS do_apply \gset
\if :do_apply
  \echo '-- apply=1: COMMIT'
  COMMIT;
\else
  \echo '-- dry run: ROLLBACK (re-run with -v apply=1 once the counts are approved)'
  ROLLBACK;
\endif
