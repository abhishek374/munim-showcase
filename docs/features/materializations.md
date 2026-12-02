# Materializations feature

**Owner:** `artifacts/api-server/src/features/materializations/`

## Purpose

Provides durable versioned snapshot materialization for board, Pulse, and Digest data. Instead of recomputing Data Service responses on every reader or scheduler instance, payloads are cached as immutable snapshots keyed by canonical source + current data version.

## Architecture

```
Browser → /api/v3/<endpoint>
            ↓
         read-through.ts (durable read-through)
            ↓  hit              miss/stale
         snapshot             enqueueJob → worker → Data Service → publishSnapshot
            ↓                                                             ↓
         X-Data-Version     stale snap served immediately         Object Storage
         X-Snapshot-Stale   + background refresh
```

**Postgres** stores:
- `materialization_snapshot` — one row per (canonical_key, data_version). Immutable once published.
- `materialization_job` — durable queue. One active job per (canonical_key, data_version) enforced by partial unique index.

**Object Storage** (an S3-compatible bucket; Tigris in production) stores the immutable payload bytes.

## Data flow

1. Request arrives at `GET /api/v3/<endpoint>`.
2. `readThrough()` fetches the current `dataVersion` from `GET /data/version` on the Data Service (cheap file-stat hash, 10-second cache).
3. Postgres lookup for `(canonicalKey, dataVersion)`:
   - **Hit**: serve payload with `X-Snapshot-Stale: false`.
   - **Stale** (snapshot exists but wrong version): serve stale payload with `X-Snapshot-Stale: true` + enqueue background refresh job.
   - **Cold miss**: enqueue one durable job; the winning reader or background worker claims it, all other readers wait for its atomic publish.
4. Background workers claim jobs via `FOR UPDATE SKIP LOCKED`. Completion is fenced by lease owner + attempt generation; only a current lease may atomically publish, project any mutable read model, and finish.
5. Workers send `X-Data-Version` to the Data Service. The service checks the source hash before and after computation and returns `409` if files changed mid-read.

## Files

| File | Purpose |
|------|---------|
| `schema.ts` | Idempotent DDL for `materialization_snapshot` + `materialization_job` |
| `store.ts` | Postgres CRUD: `getSnapshot`, `publishSnapshot`, `enqueueJob`, `claimNextJob`, `failJob`, `recoverExpiredLeases` |
| `object-store.ts` | Object Storage adapter + `InMemoryPayloadStore` for tests |
| `data-version.ts` | `fetchDataVersion()` — cached board reads plus forced fresh reads for scheduled work |
| `version-context.ts` | Pins one source version across every input read in a Pulse/Digest build |
| `board-catalog.ts` | Canonical endpoint lists for all built-in v3 boards; `enqueueWarmingJobs` |
| `worker.ts` | Poll loop, lease recovery, handler registry, warming |
| `read-through.ts` | Coalesced cold-miss logic |
| `routes.ts` | Express Router: `/snapshot-status` + `/*splat` wildcard proxy |
| `index.ts` | Public surface |
| `materializations.test.ts` | Focused tests |

## Response headers (v3 proxy)

| Header | Value |
|--------|-------|
| `X-Data-Version` | Opaque hash of source file stats |
| `X-Data-As-Of` | Business date (YYYY-MM-DD) if available |
| `X-Snapshot-Computed-At` | ISO-8601 timestamp when this snapshot was computed |
| `X-Snapshot-Stale` | `"true"` if snapshot is from a prior data version |

## Routes

- `GET /api/v3/snapshot-status?board=<slug>` — aggregate status across board defaults and every one-level warmed filter view. Protected by `requireAuth`.
- `POST /api/v3/snapshot-refresh` with `{ "board": "<slug>" }` — force-check source metadata and enqueue missing default/filter snapshots. Unchanged source data remains on its immutable current snapshot.
- `GET /api/v3/*` — read-through caching proxy (unchanged URL paths and response bodies).

## Worker

- Bounded concurrency: `MATERIALIZATION_CONCURRENCY` env var (default 2).
- `DB_BACKGROUND_TIMERS=off` (set in both Fly configs since 2-Oct-2026) is the
  soft-off for every timer that touches Postgres while nobody uses the app: the
  worker's 2s poll and 60s lease recovery, the 60s refresh ticker, and the
  session store's 15-minute prune. Any one of them keeps Neon from suspending.
  The worker then drains the queue whenever this process enqueues a job (lease
  recovery runs at the start of each drain), so board opens still compute. A job
  requeued with a retry delay waits for the next enqueue. Default `on`.
- Lease duration: 10 minutes; expired leases recovered at startup and every 60 seconds.
- Lease fencing: owner + attempt generation must still match at publish/fail time; late workers cannot complete a reclaimed job.
- Max attempts: 5; exponential backoff up to 5 minutes.
- Unknown handler kind → explicitly failed (never silently dropped).
- Demo warming runs once at API startup. It enqueues defaults plus every one-level server-side filter value exposed by the boards: Sales Deep Dive customer windows, store-specific product status, inventory cover/dead stock, stockout sections, and inventory sales windows.
- Product-board filters switch among panes already embedded in one endpoint payload, so one snapshot covers all of their current filter values.
- The one-shot startup warm retries metadata discovery briefly and logs a prominent error rather than blocking the API worker or schedulers.
- There is no recurring warming timer in demo mode. Production scheduling is intentionally deferred until the live data cadence is known.

## Invariants

- A published snapshot is never replaced (INSERT … ON CONFLICT DO NOTHING).
- Failed/partial computation cannot overwrite the latest good snapshot.
- At most one active (queued/running) job per (canonical_key, data_version) — enforced by partial unique index.
- A Data Service response is accepted only if the same source hash was current before and after endpoint computation.
- Data Service frame caches reload immediately when a backing file's size or nanosecond mtime changes. See `docs/features/metric-frame-caching.md` for when/how a board's own derived-frame builders should be memoised so a materialization burst shares one computation instead of paying for it once per endpoint.
- Pulse and Digest builders pin one forced-current source version across all of their reads.
- Object Storage is required in production; startup fails explicitly if `PRIVATE_OBJECT_DIR` is unset.

## Integration points

- **Pulse**: its typed Data Service adapter reads freshness-critical current-version snapshots, and delivery claims are acquired before rendering.
- **Digest**: every cadence slot (including each hourly run) gets its own durable job and immutable card payload. The mutable Digest row is projected inside the same fenced transaction as snapshot publication, so failed or expired attempts cannot change visible cards; snapshot metadata retains the source business date.
- **app.ts**: `ensureMaterializationSchema` runs in parallel with other schema guards (Group A); `startMaterializationWorker` runs after all seeds.

## Verification

```sh
pnpm run check:materializations
```

Runs API server typecheck + the focused test file.
