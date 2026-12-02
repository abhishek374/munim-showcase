# Multi-brand

One deployment serves the demo (the legacy `data/v3` universe, no
`capabilities.json`, exactly today's Munim) and any number of brand folders at
once. d2c's brand contract §2 (P2): the brand folder is a per-request choice.

## Modes (env, the same on the API server and the data service)

| Mode | Env | Brands | Default brand |
|---|---|---|---|
| legacy | neither | demo | demo |
| single (P1) | `MUNIM_BRAND_DIR=<folder>` | that brand | that brand |
| multi | `MUNIM_BRANDS_ROOT=<root>` (+ `MUNIM_INTERNAL_TOKEN`, required) | demo + every `<root>/<id>/` whose `brand.json` says `brand_id: <id>` | demo |

**'default' is only ever the demo.** A real brand always writes and reads its
own `client_id`; un-namespaced keys are the demo's. A user with no brand is the
demo's — a brand deployment refuses them, it never shows them the brand. Brand
ids are `[A-Za-z0-9_-]`; `default` and `demo` are reserved.

## Which brand a request reads

- **Web:** `requireAuth` (`features/auth/middleware.ts`) resolves the signed-in
  user's brand — `users.brand_id` (their organisation's, written by d2c sign-in)
  else `users.default_brand_id` (their own stored default, set by an admin:
  `POST /api/auth/admin/user-brand {email, defaultBrandId}`, `X-Admin-Token`)
  else the demo — and runs the rest of the request inside
  `runWithBrand` (AsyncLocalStorage, `lib/brand-context.ts`). Never from the
  body, query or headers. A brand the deployment does not hold: 403.
- **d2c sign-in:** the token's `brand_id` must be a brand the deployment holds; it
  becomes `users.brand_id`. An email already bound to another brand is refused.
- **WhatsApp:** a Cloud API DM is answered as the sender's user's brand
  (number → `whatsapp_identity` → user → brand). A Baileys group is answered as
  its registered channel's `client_id`, else the brand of the user whose
  connection received it. No user / no brand on this deployment: one "not
  linked" reply a day that names no brand, and nothing computed
  (`features/whatsapp/brand-routing.ts`).
- **WhatsApp linked from d2c (7-Oct):** a text from a number with no enabled
  identity is relayed to d2c's `POST /api/whatsapp/inbound` (`WHATSAPP_RELAY_URL`
  + `WHATSAPP_RELAY_SECRET`, same environment; both unset = off, today's
  behaviour). When d2c verifies the row it calls `POST /api/whatsapp-cloud/link`
  with a `MUNIM_SSO_SECRET`-signed, single-use, ≤120 s token
  (`features/whatsapp-cloud/link-*.ts`). The number maps to the chosen member's
  Munim user (by verified email, created and bound to the brand as d2c sign-in
  does) or, with no member, to a WhatsApp-only user of that brand
  (`wa-<hash>@whatsapp.munim.invalid`, no password). An enabled number of another
  brand is never re-pointed (409 `number_taken`); unlink disables only this
  brand's identity, never deletes. The "connected" reply goes through the Cloud
  API sender. d2c calls `/link` while the relay of that person's "hi" is in
  flight, so the reply answers their inbound message and is exempt from
  `WHATSAPP_TEST_ALLOWLIST` (8-Oct-2026, `lib/delivery-gate.ts`); with no open
  inbound exchange for the number on that machine it stays fenced.
- **Background:** the board scheduler, startup warming and graph.db builds loop
  over every brand; a pulse, subscription or digest card runs as its row's
  `client_id`; a materialization job runs as the brand in its key
  (`brand:<id>:…`) and descriptor, which must agree.

## Data service

The API server's `fetch` is wrapped once (`installDataServiceBrandHeader`):
every call to `DATA_SERVICE_URL` carries `X-Munim-Brand: <current brand>` and
`X-Munim-Internal-Token`, overwriting any caller's header, and a response that
does not echo the same `X-Munim-Brand` is refused (502). The data service's
`BrandMiddleware` (`main.py`) requires the token on every request (only
`/health` is open; mandatory in multi mode), checks the brand against
`brand.known_brand_ids()` (unknown: 400), binds it to a ContextVar and echoes it;
no header = the demo (a single-brand process: its one brand).

## Per-brand state — the rule

Anything computed from a brand lives in per-brand state, never a bare module
variable:

- TS: `brandScoped(init)`, `brandState(init)`, `brandProxy(init)` for exported
  objects (`SEMANTIC_LAYER`, `COLUMN_VALUES`, `BOARD_SPECS`, `BUSINESS_TARGETS`,
  `VIRTUAL_DIMENSIONS`, `storeNameById`). Prompt text that differs per brand is
  a function, not a `const`.
- Python: `brand.scoped(factory)` for every module cache (`v3._cache`, engine
  schema/view caches, metric_sql probes, web-flow frames, version caches…).
  DuckDB objects are named `v3__b<hex brand id>__<table>` (one-to-one; the
  demo keeps `v3_<table>`).
- Postgres: `client_id` is the brand (`brandClientId()`) on board, pulse,
  pulse_subscription, channel, target, pulse_retirement,
  metric_dictionary_entry and (schema 44) rca_pattern — RCA priors are read
  only from the request's brand; pre-44 rows with no client_id are read by none; digest rows are reached through their pulse.
  Ask history and durable memory too (schema 43): `conversation_thread` and
  `user_memory` carry `client_id`, and every history / memory read and write
  in `conversation-store.ts` and `user-memory-store.ts` filters on the
  request's brand — a user who switches brand never sees, continues, exports,
  clears or folds the other brand's conversations or memory. The
  `conversation` row stays one per user (its `client_id` is legacy, always
  'default'); the brand lives on the thread.
  Every list and by-id read filters on it, and every send checks the channel's
  `client_id` against the pulse's/subscription's. Snapshot and job keys,
  schedule slugs (`refresh_window`, `board_generation`), action-ledger keys and
  `pulse_config` ids carry `brand:<id>:`; the demo's are unchanged. A worker
  claims only jobs in the namespaces of the brands it holds.

`MUNIM_BRAND_AUDIT=1` records every brand read made outside a brand context;
importing the app with it on (`artifacts/api-server/scripts/brand-import-audit.mts`) must report 0.

Refresh: `POST /api/brand/refresh {brandId}` (bearer) reloads that brand only.
Eviction: past `MUNIM_BRAND_CACHE_MAX` brands in use (default 8) the least
recently used brand's state is dropped in both services.

## Checks

`src/lib/multi-brand-isolation.test.ts`,
`src/lib/brand-ask-history.db.test.ts` (local Postgres),
`src/features/whatsapp-cloud/dm-brand-routing.test.ts`,
`src/features/whatsapp-cloud/link.test.ts`, `src/features/whatsapp-cloud/d2c-relay.test.ts`,
`artifacts/data-service/tests/test_multi_brand.py`.
