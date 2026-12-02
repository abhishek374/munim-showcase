-- Brand isolation — READ-ONLY audit of the shared (dev + prod) database.
--
-- NOT RUN. The founder approves before this runs against Neon.
--
-- Background: from the dev brand-mode cutover (commit 0956161f, 4-Oct-2026
-- 12:43 IST, deployed shortly after) until fix/brand-isolation-hotfix, munim-dev
-- served PilotStore while writing its Postgres rows as client_id 'default' (the
-- demo's) and computing some un-namespaced jobs (digest-card:…) and insight-
-- ledger rows with PilotStore's data. Prod (the demo) reads and writes the same
-- tables, so every section SEPARATES dev's writes from prod's own demo work —
-- nobody should pick a demo row to move or delete.
--
-- Usage (psql; nothing is written — READ ONLY transaction, rolled back):
--   psql "$DATABASE_URL" -v brand=t_pilot -v cutover="'2026-10-04 07:00:00+00'" \
--        -v dev_emails="'founder@…','anurag@…'" \
--        -f scripts/brand-isolation/audit-shared-db.sql
-- `cutover`: the time munim-dev first ran with MUNIM_BRAND_DIR.
-- `dev_emails` (lower-case): people who used dev (PilotStore) in the window — a
-- row they created counts as dev's. Users already bound to the brand count too.

\set ON_ERROR_STOP on
\if :{?brand} \else \set brand t_pilot \endif
\if :{?cutover} \else \set cutover '''2026-10-04 07:00:00+00''' \endif
\if :{?dev_emails} \else \set dev_emails 'NULL' \endif

-- PilotStore's data versions: versions seen on brand-namespaced snapshots, MINUS
-- any version demo keys already had before the cutover (a coincidence there
-- must never mark a demo row as PilotStore's).
\set gg_versions '(SELECT data_version FROM materialization_snapshot WHERE canonical_key LIKE ''brand:' :brand ':%'' EXCEPT SELECT data_version FROM materialization_snapshot WHERE canonical_key NOT LIKE ''brand:%'' AND computed_at < ' :cutover '::timestamptz)'
-- Who counts as a dev (PilotStore) writer: bound to the brand, or named.
\set dev_users '(SELECT id::text FROM users WHERE brand_id = ''' :brand ''' OR default_brand_id = ''' :brand ''' OR lower(email) IN (' :dev_emails '))'

BEGIN TRANSACTION READ ONLY;

\echo '== 1. PilotStore-only data versions (seen on brand keys, never on pre-cutover demo keys)'
SELECT data_version FROM :gg_versions v ORDER BY 1;

\echo '== 2. Demo-keyed snapshots computed from PilotStore data since the cutover (cleanup deletes these: caches, recomputed)'
SELECT s.id, s.canonical_key, s.data_version, s.computed_at
FROM materialization_snapshot s
WHERE s.canonical_key NOT LIKE 'brand:%' AND s.computed_at >= :cutover::timestamptz
  AND s.data_version IN :gg_versions
ORDER BY s.computed_at;

\echo '== 3. Demo-keyed jobs at a PilotStore data version since the cutover (cleanup deletes these)'
SELECT j.id, j.kind, j.canonical_key, j.data_version, j.status, j.queued_at
FROM materialization_job j
WHERE j.canonical_key NOT LIKE 'brand:%' AND j.queued_at >= :cutover::timestamptz
  AND j.data_version IN :gg_versions
ORDER BY j.queued_at;

\echo '== 4. Demo schedule rows (board_generation) at a PilotStore data version since the cutover (cleanup deletes these)'
SELECT g.id, g.board_slug, g.data_version, g.window_key, g.status, g.started_at
FROM board_generation g
WHERE g.board_slug NOT LIKE 'brand:%' AND g.started_at >= :cutover::timestamptz
  AND g.data_version IN :gg_versions
ORDER BY g.started_at;

\echo '== 5. Insight-ledger rows at a PilotStore data version since the cutover — MANUAL REVIEW ONLY (never bulk-deleted)'
SELECT a.id, a.ledger_key, a.source, a.status, a.title, a.data_version, a.first_seen_at, a.last_seen_at, a.review_verdict
FROM action_insight a
WHERE a.ledger_key NOT LIKE 'brand:%' AND a.last_seen_at >= :cutover::timestamptz
  AND a.data_version IN :gg_versions
ORDER BY a.first_seen_at;

\echo '== 6. ''default'' boards created or changed since the cutover, by writer (move only writer = dev)'
SELECT CASE WHEN b.owner_user_id::text IN :dev_users OR b.created_by IN :dev_users THEN 'dev'
            ELSE 'demo (prod) — do not move' END AS writer,
       b.id, b.slug, b.title, b.source, b.created_by, u.email AS owner_email, b.created_at, b.updated_at
FROM board b
LEFT JOIN users u ON u.id = b.owner_user_id
WHERE b.client_id = 'default' AND b.source <> 'builtin'
  AND (b.created_at >= :cutover::timestamptz OR b.updated_at >= :cutover::timestamptz)
ORDER BY writer, b.created_at;

\echo '== 7. ''default'' pulses created or changed since the cutover, by writer (seeded pulses are shared: never moved)'
SELECT CASE WHEN p.created_by IN ('system', 'seed', 'admin', 'example') THEN 'seed (shared) — do not move'
            WHEN p.created_by IN :dev_users THEN 'dev'
            ELSE 'demo (prod) — do not move' END AS writer,
       p.id, p.name, p.source_kind, p.source_ref, p.status, p.enabled, p.created_by, p.created_at, p.updated_at
FROM pulse p
WHERE p.client_id = 'default' AND (p.created_at >= :cutover::timestamptz OR p.updated_at >= :cutover::timestamptz)
ORDER BY writer, p.created_at;

\echo '== 8. Digest cards built since the cutover for ''default'' pulses, by the pulse''s writer'
SELECT CASE WHEN p.created_by IN :dev_users THEN 'dev pulse (PilotStore figures)'
            ELSE 'demo pulse — dev may have rebuilt it; rebuilt on the next refresh' END AS writer,
       d.id, d.pulse_id, p.name AS pulse, d.title, d.value, d.run_at, d.created_at
FROM digest_card d
JOIN pulse p ON p.id = d.pulse_id
WHERE p.client_id = 'default' AND d.created_at >= :cutover::timestamptz
ORDER BY writer, d.created_at;

\echo '== 9. Channels and subscriptions written as ''default'' since the cutover, by writer'
SELECT CASE WHEN c.owner_user_id::text IN :dev_users THEN 'dev' ELSE 'demo (prod)' END AS writer,
       'channel' AS tbl, c.id::text, c.display_name AS what, c.registered_at AS at
FROM channel c
WHERE c.client_id = 'default' AND c.registered_at >= :cutover::timestamptz
UNION ALL
SELECT CASE WHEN c.owner_user_id::text IN :dev_users THEN 'dev' ELSE 'demo (prod)' END,
       'pulse_subscription', s.id::text, s.report_type, s.created_at
FROM pulse_subscription s
LEFT JOIN channel c ON c.id = s.channel_id
WHERE s.client_id = 'default' AND s.created_at >= :cutover::timestamptz
ORDER BY 1, 5;

\echo '== 10. Users created since the cutover, and whether they are bound to a brand'
SELECT id, email, brand_id, default_brand_id, created_at FROM users
WHERE created_at >= :cutover::timestamptz ORDER BY created_at;

ROLLBACK;
