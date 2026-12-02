# Feature: connections

Connect a source for the signed-in tenant, store its credentials encrypted, and pull
it into raw → canonical, by hand ("Sync now") and on each stream's own schedule. Shopify streams:
orders (with lines, discounts, shipping lines, refunds, returns, customer id), products,
locations, inventory levels, shipping config, customers, sessions (ShopifyQL store visits),
discounts (`read_discounts`) and shop policies (`read_legal_policies`: the return window behind
the settling days). A stream whose scope the store has not granted is skipped, never failed,
with a plain-words `notes.access` that "Needs attention" shows; a scope approved later stops
being a gap after the next sync (coverage returns the scopes that sync saw).

## Pages/routes

- Web: the "Shopify" card on the first engineering page, `/app/engineering` (`ConnectionsCard`): connect form, "Use demo
  store", status, "Sync now", re-auth prompt when the token is rejected.
- API (all behind `requireTenant`):
  - `GET /api/connections`: this tenant's connections (never the secret).
  - `POST /api/connections/shopify` `{shopDomain, clientId, clientSecret}` (or a legacy
    `accessToken`): tests via the data service, then upserts the encrypted connection; the
    secret is never returned. For a store session it is the session's store and a second,
    different store is refused (409). For a person in an organisation (admins only, R5.9;
    no active store needed) the named store joins the organisation through `stores.ts`
    `tenantForOrgShop`, exactly as the Shopify approval does: another organisation's store
    is refused (409 `other_org`), and the session then looks at the store.
  - Changing connections (connect, Sync now) is admin-only for a person; a viewer only reads.
  - `POST /api/connections/:source/sync`: synchronous pull of every stream the data
    service lists (`POST /connectors/{source}/streams`), each with its own cursor in
    `connector_state`; one `sync_runs` row (`stream = 'all'`). Fails when the first
    (core) stream fails; a later stream failing leaves the run `succeeded` with `error`
    naming it. Returns the `SyncRun`.
  - Scheduled: `scheduler.ts` (started in `src/index.ts`; `SYNC_SCHEDULER=off` disables,
    `SYNC_HOUR_LOCAL` moves the first slot) pulls each stream of each `active`/`error`
    connection on its cadence (`everyHours` from the data service: orders and sessions every
    6 hours, the rest daily), slots from 02:00 shop time plus a per-store offset (spread over
    2 hours), all of a store's due streams as one job (`sync(tenant, source, streams)`;
    `sync_runs.stream` = `all` or the names), a failing stream retried after min(3 h, half its
    cadence), one job per store and one store at a time (`concurrency`). Design:
    `docs/architecture/connectors.md` section 11.
  - External clock: `sync-trigger.ts`, `POST /api/internal/sync` starts one scheduler pass
    (unless one runs) and `GET` returns its status (stores by shop domain, never tenant ids); Bearer
    `SYNC_TRIGGER_TOKEN`, 404 while unset. On Fly the API suspends when idle, so the timer is
    off there and prod's `.github/workflows/sync-prod.yml` calls this daily (1-Nov-2026), polling
    every 30 s (the polls keep the machine awake for the pass). Dev has no schedule.
  - Alerting (5-Oct-2026): the status's `last.problems` (`problemsOf`) lists, in plain
    sentences, each store whose sync failed or left a stream unrefreshed, a Munim build that
    failed or never reported (`refreshMunimBoard` now reads the data service's
    `delivered.reload.build`), lapsed Shopify access, and orders older than `STALE_HOURS` (30)
    after the pass. `sync-prod.yml` fails on any of them, or when its previous clock run is over
    30 h old (other runs do not count), and GitHub's failed-workflow email is the alert.
  - Clock (5-Oct-2026): GitHub's schedule was hours late, then dropped runs, so a scheduled Fly
    machine (app `munim-d2c-clock`, `deploy/clock/create-clock.sh`) dispatches `sync-prod` about
    daily with `source=clock`; GitHub's own daily cron is the watchdog that notices a dead clock
    and runs a pass only then. Runs are named `sync-prod (clock|schedule|manual)`.
  - Read-only export (1-Nov-2026): `read-export.ts`, `GET /api/internal/export` streams a tar.gz of
    one brand's files for the daily anomaly brief (`.claude/skills/daily-anomaly-deep-dive`). Bearer
    `READ_EXPORT_TOKEN`; the tenant is `READ_EXPORT_TENANT`, never the request; 404 while either is
    unset. The files are the fixed lists in that file, and customer records are left out.
  - Munim refresh: after a sync that succeeded, a store listed in `MUNIM_BOARDS` gets its
    Sync now (`POST /api/connections/:source/sync`) waits for it before replying (6-Oct-2026):
    the API machine suspends when no request is open, so a background refresh could freeze.
    Munim brand folder re-exported (incremental) and delivered (`features/munim/refresh.ts` →
    data service `POST /internal/munim/refresh`). The scheduler awaits it inside the pass;
    "Sync now" starts it without waiting. A failed refresh is logged and never fails the sync.
    `docs/architecture/munim-export.md` "Refresh".
  - `GET /api/shopify/install?shop=` → 302 to the store's OAuth authorize page (state in a
    10-minute cookie); `GET /api/shopify/callback` verifies Shopify's HMAC + state,
    exchanges the code for the store's access token, stores it via `connectShopify`, and
    redirects to `/?connected=shopify`. Browser navigations, so not in `openapi.yaml`.
    Tokens are expiring offline tokens (`expiring=1`: 1 hour, 90-day rotating refresh token),
    renewed before use (`service.ts` `liveSecret`). A store still holding a bare
    non-expiring token (installed before 1-Oct-2026) is migrated on its next sync by Shopify's
    token exchange (`shopify-token.ts` `migrateOfflineToken`; Shopify revokes the old token).
    A bare token Shopify will not migrate (`invalid_subject_token`: a merchant's own app,
    pasted) is kept as `{kind:"shopify_static"}` and never tried again. The demo fixture
    store is skipped. Public apps must be off non-expiring tokens by 1-Jan-2027.
    `install` takes a store session or a signed-in admin (a viewer gets 403). For a signed-in
    person the callback puts the store in their organisation (`stores.ts`
    `tenantForOrgShop`): their own store reconnects; a store with no organisation yet is
    claimed with its data; another organisation's store is refused and the browser goes
    back to `/app/connectors/shopify?error=other_org`; a new store becomes a new tenant in
    the organisation. The session then looks at that store.
    Needs `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` (the app's own credentials) and the
    callback URL registered on the app version as an allowed redirection URL. The callback
    is `<APP_ORIGIN>/api/shopify/callback`: set `APP_ORIGIN` to where the browser reaches
    the app (local: `http://127.0.0.1:5173`), because behind a proxy the request's Host is
    the API's own address and Shopify rejects it ("redirect_uri is not whitelisted").
    The Shopify app must live in the same organisation as the store (or use custom
    distribution from a Partner account); otherwise Shopify shows "This installation
    link can't be used".
  - `GET /api/shopify/app`: the **App URL** registered on the Shopify app, where Shopify
    sends a merchant after an install and whenever they open the app from their admin.
    **Opening it = signed in, and straight into the board** (founder, 4-Oct). No session
    needed: it checks Shopify's HMAC, then:
    - store reading but its stored granted scopes (`connections.scopes`, read from Shopify's
      access scopes whenever a token is stored) lack a **required** app scope, i.e. one a new
      app version added: the store's own **offline grant** (`.o`, below) with the full
      `SHOPIFY_SCOPES`, whoever opens it. The callback replaces the token on the same tenant
      (same row, new expiring token and refresh token; data untouched), then lands a signed-in
      member straight in, or asks who this is. If that grant still comes back without a
      required scope, `connections.scopes_declined_at` is set and opening the app does not ask
      again for a week (no loop); the Connectors page's "Update" (`/shopify/install`, admins)
      asks any time;
    - signed in here already as someone in the store's organisation, store reading: straight
      to the board (no grant);
    - store connected and reading: a **per-user grant** (`grant_options[]=per-user`), state
      suffix `.p`. The callback exchanges it for an online token whose `associated_user`
      names the staff member; that token is dropped (never stored) and the accounts feature
      (`accounts.md` "Open from Shopify admin") signs the person in and lands them;
    - not connected yet (first install) or its token stopped working: the store's own
      **offline grant** first, state suffix `.o`. The callback stores the offline token on
      the store's tenant (the one holding the store, or a new one named after it), sets no
      session, and goes straight on to the per-user grant above.
    The state cookie carries the CSRF state and that suffix, nothing else; no tenant or person
    rides on it. The offline token every sync uses only ever comes from the offline grant.
    Install from a signed-in admin or a setup link (`/shopify/install`, no suffix) is as
    above. Nothing to configure on the Shopify app for the per-user grant: same scopes, same
    callback URL.
  - **Required against optional scopes** (seen on prod, 6-Oct). The app uses Shopify-managed
    install (`use_legacy_install_flow = false`): the authorization-code grant gives only the app
    version's **required** scopes. An **optional** scope (e.g. `read_legal_policies` in
    munim-intelligence-4) is granted only through Shopify's optional-scopes request (App Bridge
    `scopes.request`, embedded apps), and our app is not embedded, so no grant here can give
    it. List those in `SHOPIFY_OPTIONAL_SCOPES` (a subset of `SHOPIFY_SCOPES`): they are never
    re-asked on open, and `/me` returns them per store as `optionalScopes`, shown on the
    Connectors page as "not available to request from this app", with no button. `newScopes`
    (required ones not granted) is what shows "Shopify asks for a new permission — Update".
    Once a scope is required and the store lacks it, opening the app sends the owner to the
    store's own grant (above), and Shopify's own update prompt should also appear when they
    open the app.
    **Founder decision (6-Oct):** `read_legal_policies` stays parked as optional and shows as
    "not available to request from this app". It becomes a **required** scope in the next app
    version, released alongside the next app change, and only while the owner can open Munim
    Intelligence in PilotStore's Shopify admin and approve within minutes (a released required
    scope may cut API access until approved). In that release, drop it from
    `SHOPIFY_OPTIONAL_SCOPES`. Steps: `.agents/specs/shopify-scope-update-steps.md`.
- Data service: `POST /connectors/{source}/test`, `POST /connectors/{source}/streams`,
  `POST /connectors/{source}/pull`, `POST /connectors/{source}/coverage` `{tenantId}` (each
  stream's manifest status and notes; the API turns skipped streams into a store's `gaps`,
  `features/connections/gaps.ts`, with a 1.5 s limit so `/me` never waits on it).
- Uninstall (`docs/features/privacy.md`): our OAuth app's `app/uninstalled` webhook is
  subscribed through the Admin API right after the install callback and, for a store installed
  earlier, after its next successful sync (`ensureUninstallWebhook`, `shopify-webhooks.ts`;
  `connections.webhooks_subscribed_at` records it). Not for a merchant's own Dev Dashboard app
  or a pasted token: their webhooks would be signed with a secret we do not hold. When it
  arrives the connection becomes `disconnected`: the stored token is dropped, the scheduler
  skips it (it only takes `active`/`error`), `Sync now` answers 409 `disconnected`, and the
  card asks for the store again. Connecting the store again makes it `active` and cancels the
  pending uninstall deletion.

## Ownership paths

- `apps/web/src/features/connections/`
- `apps/api/src/features/connections/` (incl. `stores.ts`: which organisation a store belongs to), `apps/api/src/lib/credentials.ts`, `apps/api/src/lib/data-service.ts`
- `services/data/connectors/`, `services/data/sync.py`, `services/data/manifest.py`, `services/data/tenancy.py`
- `lib/db/src/schema.ts` tables `connections`, `connector_state`, `sync_runs`

## Must not change

- The tenant comes from the session cookie, never the body or query.
- `connections.secret_ciphertext` is AES-256-GCM with `tenant\0source` as AAD. It is
  never selected into a response, logged, or written to raw.
- The cursor (`connector_state`) advances only after the data service returns success,
  i.e. raw has landed and the manifest is written.
- Updates are incremental: an incremental stream's pull re-reads `[cursor − overlap_days, now]`
  (Shopify: 2 days), never a full dump. Its first pull is full history (bulk export).
  `settling_days` only labels figures "still settling".
- The scheduler runs on one API machine; two machines would need a database lock. Stream
  cadence belongs to the connector (`StreamSpec.every_hours`), never to the scheduler.
- A 401 from the source marks the connection `needs_reauth`. It never shows a silent zero.

## Data it reads / writes

- Raw: `data/raw/tenant=<id>/source=shopify/stream=<stream>/dt=<date>/run=<run_id>[-<part>].parquet`
  (`dt` = updated date for incremental streams, the shop-local pull date otherwise).
- Canonical: `data/canonical/tenant=<id>/<table>.parquet`, rebuilt from all raw on every
  sync of its stream. Every table, its grain, keys and columns: `docs/architecture/canonical-tables.md`.
- Manifest: `data/manifest/tenant=<id>.json` (rows, min/max date, coverageStart, status).

## Verification

- `pnpm run check:connections`: API tests (in-memory PGlite, stub data service). Covers
  isolation, encryption, cursor discipline, needs_reauth, the second-store refusal,
  the daily scheduler (`scheduler.test.ts`) and connecting with an admin's own app's Client
  ID (`client-id.test.ts`: joins the organisation, secret encrypted and never returned,
  another organisation's store refused, viewer 403).
- `pnpm run check:data`: pipeline tests on the fixture store (idempotent re-pull,
  tenant isolation, goldens, bulk = paged, query cost, refused customer ids, snapshots).
- Smoke: sign in → "Use demo store" → the page shows ₹33,58,264 for 22 Aug – 20 Sep.
