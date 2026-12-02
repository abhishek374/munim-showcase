# Refresh control (feature map)

One page to see and run every store's data refreshes: the Shopify sync, the Munim board
delivery, and who did what. Plan: `.agents/specs/refresh-control-page.md`. Built 5-Oct-2026.

## Pages/routes

- `/app/refresh`: one row per store, giving last good sync (age), last run, Munim board (last
  delivery, or failed with the reason on hover), and the problems in plain words (the same
  sentences `sync-prod` alerts on). The top strip shows the last scheduled pass. Refreshes every
  minute. "Refreshes" in the menu, after Sources, for admins and super admins.
- `/app/refresh/<connectionId>`: one store, with:
  - **Controls:** Sync now (every stream, then the Munim board, both awaited), Sync for one
    stream (incremental from its cursor), Re-deliver to Munim (only when the store has a
    board), and Pause or Resume scheduled sync. Each asks once, then shows one sentence.
  - **Tables:** streams (cadence, last success, last attempt, last error), the refresh log
    (below), and who did what.
- API (`apps/api/src/features/refresh`): `GET /api/refresh/stores`,
  `GET /api/refresh/stores/:connectionId`, `GET …/log` (`?limit&before`), and `POST …/sync`
  (`{ stream? }`), `POST …/redeliver`, `POST …/pause` (`{ paused }`).

## Log (added 7-Oct-2026)

One row per refresh, newest first, 25 a page with "Load older" (`before` = the previous page's
`nextBefore`). A row shows when, the trigger (Scheduled, Hourly live, Sync now or Re-deliver,
with who for the manual ones), the streams and rows pulled, the export mode and changed tables,
delivery, Munim build, any error and how long it took; clicking it opens each stream's outcome,
the changed tables with rows rewritten, and the full error.

The three records share no key, so `log.ts` joins them by time:
- a Munim run belongs to the sync that finished at most 15 min before it started (a live run to
  a `live:` sync); one with a `redeliver` audit row up to 60 s before it is a re-delivery;
- a sync with a `sync` / `sync_stream` audit row up to 60 s before it is "Sync now" by that
  person; any other sync is "Scheduled". Sync now on the Sources page
  (`POST /api/connections/:source/sync`) writes the same audit row (detail `from: sources`; a
  store session is recorded as `store:<tenant>` and shown as "store owner link");
- per stream, `sync_runs` keeps only the outcome (parsed from `Not refreshed: …`) and one row
  total for the run, not rows per stream;
- every error passes through `scrub()` (Shopify tokens, Bearer, `token=` / `key=` / signature
  query values, URL credentials).

Paging: sync runs page by `started_at`; Munim runs are read with a 3-hour slack past the page
boundary (data service `GET /internal/munim/runs?before=`) so a delivery stays with its sync.

## Who sees what (two tiers, the same rule as Munim's `lib/admin.ts`)

- **Super admin** (`apps/api/src/lib/admin.ts`): `founder@example.com` and
  `admin@munim.app` always, plus `ADMIN_EMAILS` (comma-separated). Sees and controls every
  store, with an Organisation column, whatever their own role.
- **Organisation admin**: their own organisation's stores only.
- **Viewer**: 403. **Store session** (owner link) or no session: 401.
- The scope is worked out from the session on every request (`refreshScope`). A store outside it
  answers **404** on every route, so it looks the same as a store that doesn't exist.

## Ownership paths

`apps/api/src/features/refresh/`, `apps/api/src/lib/admin.ts`,
`apps/web/src/features/refresh/`, `lib/db` (`connections.sync_paused`, `control_actions`,
migration v8).

## Must not change

- No full re-export button. It rewrites the brand folder, so it stays a documented command.
- Every control, and the Sources page's Sync now, writes a `control_actions` row (who, which organisation they acted from, store,
  action, detail) before it runs.
- Pause only stops the scheduler (`due()` skips the store). Sync now still works, and a paused
  store is not alerted as stale (`problemsOf` skips `paused`).
- No business numbers here: only run status, times and counts.

## Data it reads

`connections`, `connector_state`, `sync_runs`, `control_actions`, `users` (actor email); the
data service's `GET /internal/munim/runs` (`?limit&before`: d2c's export log, with Munim's
build result); the
scheduler's last pass (in memory, so empty after a restart until the next pass).

## Verification

```bash
pnpm run check:refresh
pnpm --filter @workspace/web exec vitest run src/features/refresh/components/RefreshLog.test.tsx
```

Then, in the browser on dev, as an organisation admin: open `/app/refresh`, open a store,
press Sync now, and check that "Last sync" moves and a "Sync now" row with your email tops the
log; open it, then "Load older".
