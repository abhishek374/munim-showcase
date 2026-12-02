# Munim — agent instructions

Munim (मुनीम, the merchant's bookkeeper) is a retail intelligence workspace for
multi-store operators. It turns POS and web data into a daily operating view —
what sold, what is stuck in stock, and why — delivered as boards, a
plain-language Ask, and scheduled WhatsApp pulses.

The **product is Munim.** "PilotStore" stands in for the design partner and
first tenant, a multi-store gifting chain, whose name is replaced throughout
this public snapshot. The client's brand, not Munim's, appears in the logo block
(`artifacts/web/src/components/MunimLogo.tsx`: Munim is the agent, the client
is the brand).
Do not treat PilotStore as the product name in copy, docs or new code.

Read `README.md` for the layman's overview and `docs/features/<feature>.md`
before touching a feature. This file is the working map for agents.

## Run and operate

pnpm workspaces, Node 24, TypeScript 5.9. Python 3.13 for the data service.

```bash
pnpm install
pnpm run typecheck            # libs + every artifact
pnpm run build                # typecheck + build
pnpm run test                 # every package's vitest

# Data Service (FastAPI, port 8099)
cd artifacts/data-service && .venv/bin/python3 -m uvicorn main:app --host 0.0.0.0 --port 8099 --reload
cd artifacts/data-service && .venv/bin/python3 -m pytest

# API server (Express 5, port 8080, proxied at /api)
pnpm --filter @workspace/api-server run dev

# Web app (React + Vite)
pnpm --filter @workspace/web run dev

# Mockup sandbox (isolated component preview)
pnpm --filter @workspace/mockup-sandbox run dev

# After any OpenAPI change
pnpm --filter @workspace/api-spec run codegen
```

Focused checks — run the one for the feature you changed, plus `pnpm run
typecheck`, before committing:

```bash
pnpm run check:ask | check:boards | check:pulse | check:whatsapp
pnpm run check:analytics | check:auth | check:materializations
```

Deployed on Fly (`fly.data-{dev,prod}.toml`, `fly.intelligence-{dev,prod}.toml`)
with Neon Postgres and Tigris object storage for snapshot payloads. Dev
data service auto-suspends when idle. Secrets live in Fly secrets and
env, never in the repo (`.env.example` lists the names).

### Reaching the data services (private since 28-Sep-2026)

`munim-data` and `munim-data-dev` have **no public address**:
`https://munim-data.fly.dev` and `https://munim-data-dev.fly.dev` no longer
resolve, and any script or note that names them is out of date. The API apps
reach them on Fly's private network (`http://munim-data.flycast`,
`http://munim-data-dev.flycast`). The data service has no login of its own, so
the private network IS its protection — never add a public address back to
test something.

From a laptop or an agent session, in order of preference:

1. **A local data service** from your own checkout (the default for tests and
   evals): `cd artifacts/data-service && python -m uvicorn main:app --host
   127.0.0.1 --port 8097`, then `DATA_SERVICE_URL=http://127.0.0.1:8097`.
2. **A tunnel to the deployed one** — needs `flyctl` logged in on the machine.
   Start it in the background on a free port, then use the local address:

   ```bash
   flyctl proxy 18097:80 munim-data-dev.flycast -a munim-data-dev
   ```

   `DATA_SERVICE_URL=http://127.0.0.1:18097`. Prod is the same with
   `munim-data.flycast -a munim-data`; read only, never register or delete
   anything on prod without being asked. To pin one machine (a check that must
   prove both machines behave), send the header `fly-force-instance-id:
   <machine id>` (`flyctl machine list -a <app>`). The first request to dev can
   take several seconds: it wakes a suspended machine.
3. **Inside the app's container**, for a check that needs the bucket
   credentials or must run as the app runs: `flyctl ssh console -a munim-dev -C
   "sh -c '…'"` (send the script as base64; the container has the repo,
   `node_modules` and `tsx` under `/app`). Print statuses, never a signed link
   or a credential, and delete what the check created.

A deployed app answering `fetch failed` or `ENOTFOUND` on a data call means its
`DATA_SERVICE_URL` still names a public address.

## Repository layout

```
artifacts/web/        React + Vite web app (feature modules under src/features/)
artifacts/api-server/      Express 5 API (feature modules under src/features/)
artifacts/data-service/    FastAPI data service — the typed data boundary
artifacts/mockup-sandbox/  isolated Vite preview for prototyping components
lib/db/                    shared Drizzle schema + Postgres client
lib/api-spec/              openapi.yaml — source of truth for every API contract
lib/api-client-react/      generated React Query hooks (never hand-edit src/generated/)
lib/api-zod/               generated Zod schemas
lib/board-grammar/         board/tile spec grammar shared by web and API
lib/pulse-web-flow-text/   pulse card prose helpers
data/v3/                   the ONE data universe — Parquet star schema + manifest.json
docs/features/             per-feature map: pages, ownership paths, do-not-change rules, checks
docs/design/               architecture reviews (read data-architecture-2026-09.md first)
docs/strategy/             GTM plan (customer, problem, sale) and parity plan (competitive gaps, backlog)
docs/*-GUIDELINES.md       how a board / a pulse card / an action item reads
eval/ask-munim/            Ask eval bank: JSONL question sets, ledger.json, judges, latency ledger
eval/actions-alert-policy/ alert-policy eval
scripts/                   data generators (gen_*.py), board builders, ops scripts
.agents/                   specs, handoffs, memory notes, sync script (agent skills live in .claude/skills/)
SEMANTIC.md                the semantic layer, in prose — tables, metrics, dimensions
```

Both app packages are organised **by feature**: `actions`, `analytics`, `ask`,
`auth`, `boards`, `config`, `digest`, `onboarding` (product tour), `pulse`,
`whatsapp` on the web; `actions`, `analytics`, `ask`, `auth`, `boards`,
`digest`, `materializations`, `pulse`, `whatsapp`, `whatsapp-cloud` on the
API. Read `.claude/skills/feature-modules/SKILL.md` before adding or moving
anything. `src/pages/*` on the web are thin re-export shims.

## Product surfaces (web routes, `artifacts/web/src/App.tsx`)

| Route | Surface |
|---|---|
| `/` | Home board |
| `/boards/new`, `/boards/:id` | Board creation and detail. Built-in boards: Sales Deep Dive, Sales Live Tracking, Product Catalogue, Inventory & Cash |
| `/boards/actions` | Actions — "what needs you today" across boards |
| `/ask` | Ask Munim — question → semantic-layer-grounded answer as prose, table or chart; save answers as cards |
| `/pulse`, `/pulse/new` | Pulse — build, preview, configure and schedule WhatsApp report cards |
| `/digest`, `/digest/pulses` | Pulse Digest — subscriptions, recent cards, delivery preferences |
| `/channels`, `/subscriptions`, `/whatsapp-setup` | WhatsApp delivery: connection status, registered channels (groups/individuals), subscriptions, delivery log |
| `/metrics` | Metric dictionary — every metric with its definition, dimensions and change requests |
| `/targets` | Business targets |
| `/config`, `/config/delivery-log` | Analytics and delivery configuration |
| `/network` | Network view |
| `/login` | Session auth |

`/pulse-preview` and `/pulse-config` are client-side redirects to `/pulse`.
A first-run product tour lives in `features/onboarding` (`TourRoot`,
`tour-engine`).

## API mounts (`artifacts/api-server/src/routes/index.ts` — single registration point; paths and order must not change)

`/auth` · `/ask` · `/conversation` · `/skills` · `/pulses` (subscriptions,
models, pulses) · `/digest` · `/pulse-config` · `/pulse-agent` · `/whatsapp` ·
`/whatsapp/subscriptions` · `/whatsapp-cloud` (+ unauthenticated `/webhook`) ·
`/channels` · `/targets` · `/v3` (read-through proxy to the data service,
wrapped by the materializations cache) · `/v3/schedule/tick` (unauthenticated
scheduler ticks, registered before the auth-wrapped `/v3`) · `/boards` ·
`/cards` · `/semantic-layer` · `/actions`.

## How the numbers work — the rules that must not break

- **One data universe.** `data/v3/` is the only data directory. Parquet star
  schema (`dim_*`, `fact_*`, `agg_*`, forecasts, targets), described by
  `data/v3/manifest.json` — the version vector: per-table bytes, sha256, rows,
  date range, `settlingDays`, and `source`. `docs/features/data-manifest.md`.
- **Every table is still `source: "synthetic"`.** No live source has landed.
  Generators are `scripts/gen_*.py`; they are generators, not loaders. Never
  run one into `data/v3` directly — follow the `munim-regenerate-data` skill
  (`scripts/regenerate_universe.py`: scratch build, compare, publish named
  tables only). The
  architecture review (`docs/design/data-architecture-2026-09.md` §0) decided:
  data leaves git into a bucket with daily `dt=` partitions; the first real
  source is an **emailed report attachment** parsed into a raw partition;
  Shopify webhooks / `dlt` come after. Read §0 before proposing ingestion work.
- **One computation.** Boards, Ask, pulses, digest and RCA all read the same
  metric registry (`artifacts/data-service/metric_registry.py`, ~78 metrics;
  `artifacts/data-service/METRICS.md`; `SEMANTIC.md`). Never compute a business
  number in the API server or the browser that the data service could compute.
  Never introduce randomness — same inputs, same figures.
- **Engine is DuckDB over Parquet** (`engine.py`, `METRIC_ENGINE=duckdb`; the
  pandas path was retired 8-Sep-2026 after the parity run in
  `docs/features/duckdb-parity-2026-09-08.md`). Goldens pin the registry:
  `artifacts/data-service/scripts/goldens.py`, `tests/test_goldens.py`.
- **Date windows resolve in one place** — `artifacts/data-service/date_window.py`,
  anchored on the tenant's latest data day (a table that merely had nothing
  to record on its last few days is moved forward to it), never the wall
  clock. Grammar
  (`lastNDays`, `offsetDays`, `offsetPeriods`, `start/end`, `mtd`) is in
  `docs/features/ask.md`.
- **A metric is a number; anything categorical is a dimension.** New
  classifications are virtual dimensions (`artifacts/data-service/virtual_dims/`,
  declared in `semantic-layer/virtual-dimensions.ts`), never metric-local logic.
- **Materializations.** Board / pulse / digest payloads are cached as immutable
  snapshots keyed by canonical source + data version — metadata in Postgres,
  payload files in object storage (`docs/features/materializations.md`). The
  browser's React Query cache is an optimisation only.

## Ask Munim — the rules

- `askQuestion()` (`artifacts/api-server/src/features/ask/ask-service.ts`) is
  the single entry point for HTTP `/api/ask`, WhatsApp inbound and board tile
  refresh. Keep its signature and result shape stable.
- The sole orchestrator is the **LangGraph graph** (`graph.ts`: loadContext →
  planQuestion → executeMetrics → rca | answer → validate → deepDive /
  designReview / finalize), whose nodes call the step functions in
  `pipeline-steps.ts`. Gemini-backed (`GEMINI_MODEL`).
- **The semantic layer is the source of truth; custom metrics are built on
  top of it.** Registered metrics come first: the router judges whether one
  fits (exact / near / none, `router-roles.ts`). On a near or no fit, the
  metric composer (`composer.ts`) builds a custom metric on the fly (filters,
  windows, joins resolved by the entity graph and never guessed, product pairs
  via the `pairs` primitive), the executor runs it, and the answer labels it
  "custom formula, not a verified metric" and files it to the proposed-metric
  flow. The LLM never does the arithmetic; the executor does. Never describe
  Munim as limited to defined metrics. Answers degrade chart → table → prose.
- Card-, board- and pulse-scoped asks carry the rendered card numbers as
  grounded context (`card-numbers.ts`); the validator treats those as
  traceable. See `docs/features/ask.md` for context kinds and the pulse-card
  shape standard (a pulse card is exactly one visual; table by default).
- Measure before and after any prompt, model or dictionary change with the
  eval bank: `eval/ask-munim/` and the `munim-ask-eval` skill
  (`.claude/skills/munim-ask-eval`).

## Pulse and WhatsApp — the rules

- Delivery is **pulse × channel × subscription**. Registered channels
  (`channel` table) are the only delivery targets. Nothing sends without an
  enabled, channel-linked subscription. `docs/features/pulse.md`.
- With `PULSE_KEYED_DISPATCH=true` (current default) the pulse owns cadence,
  recipients and enable state. Deleting a subscription-backed pulse requires
  `confirmScheduleDelete: true`.
- Two WhatsApp paths: the shared Baileys sender (`features/whatsapp`, QR /
  pairing-code linking, `docs/features/whatsapp.md`) and the Cloud API
  (`features/whatsapp-cloud`, webhook + admin routes). One shared Munim
  connection today, not one account per app user.
- Cards render to PNG; the founder test recipient is seeded as channel
  "Founder · test" at startup.

## Conventions and gotchas

- **Never run a `SET` through `DATABASE_URL`.** It is Neon's POOLED address,
  and dev and prod share the one database. A session-level setting outlives
  the client that issued it: the pooler keeps the server connection and hands
  it to the apps. On 28-Sep-2026 one connection carried
  `default_transaction_read_only = on` for an hour, and on both prod and dev
  Ask answers were computed and then not saved, conversations failed to load
  4 times in 10, and board refresh jobs failed (`cannot execute … in a
  read-only transaction`). To read prod data safely, wrap the reads in ONE
  transaction — `BEGIN READ ONLY; …; COMMIT;` — or use `SET LOCAL` inside a
  transaction; both end with it. The shell hook refuses the session forms.
  If it happens again: a connection is retired after an hour by the pooler;
  `RESET default_transaction_read_only` on every pooled connection, or a
  restart of the Neon compute, clears it sooner — a change to the shared
  database, so the founder runs or approves it.
- **API contract first.** Change `lib/api-spec/openapi.yaml`, run codegen, then
  touch the frontend. Never hand-edit `lib/api-client-react/src/generated/`.
- Do not use `type: integer` in the OpenAPI spec — Orval emits `zod.int()`,
  which Zod v3 lacks. Use `type: number`.
- Express: register static routes before `/:id` param routes (the pulse
  subscription routes `/matrix`, `/suggestions`, `/activate`, `/deactivate`,
  `/for-pulse` depend on this).
- Boards, tiles, pulse cards and action items each have a house style —
  `docs/BOARD-DESIGN-GUIDELINES.md`, `docs/PULSE-GUIDELINES.md`,
  `docs/ACTIONS-RENDERING-GUIDELINES.md`. A tile persists its executable plan
  (metric calls), never its rendered results.
- Onboarding a new client or domain follows the `business-intelligence-onboarding`
  skill: business as an economic system → management questions → metric tree →
  metric definitions with the computability gate → data model and schema gaps →
  semantic layer → boards → pulses → business context. Every metric is
  computable-with-spec or `not_computable`-with-unblocker; there is no third
  state.
- `.agents/specs/` holds design specs and handoffs; `.agents/memory/` holds
  hard-won operational notes (cold starts, pool recovery, pairing codes,
  squash divergence). Check both before re-deriving a decision.

## Git and collaboration

- Do not commit or push unless asked. Prefer a non-`main` working branch and
  leave changes uncommitted until asked.
- The repo is worked from two sides — hosted agent tasks merge as squashed commits
  locally, external agents push to GitHub — so a blind `git pull` or `git
  rebase` produces mass self-conflicts. After a merged task, push main with
  `.agents/scripts/sync-github.sh` (fetch → superset check → `merge -s ours`
  → push). Full procedure: `.agents/memory/git-squash-divergence.md`.
- **Never force-push main. Never `git pull` or `git rebase` when ahead/behind.**
- **Edit before you add; eval run output stays local.** Prefer changing an
  existing file to creating one, and put the new / edited file counts in the PR
  description. From `eval/*/runs/` only a run's Markdown readout is committed —
  transcripts, verdicts and summaries are gitignored and the shell hook refuses
  `git add -f` on them (`eval/ask-munim/README.md`).
- When proposing a task, give a short estimate — difficulty, active time,
  elapsed time, confidence, main risks — and a priority prefix on the title
  (`P0:` user-designated current priority; `P1:` important planned; `P2:`
  chosen medium; `P3:` default for new proposals). Never assign P0 unless the
  user moves it up.
- Claude Code, other coding agents and direct edits are complementary; the
  user picks the tool per change.

## Product boundaries (current)

- Built-in boards are available to authenticated users; pins are per user.
- Boards and their cards persist in Postgres (`POST /api/boards` writes the board
  row, `board-store.ts`); a board may be private to its owner, so board reads
  that act for a user pass that user (`getBoardDetail(idOrSlug, userId)`).
- Ask supports image and spreadsheet attachments via object storage; PDF and
  DOCX are not part of the contract. The browser uploads the file STRAIGHT to
  the bucket, so the bucket (`munim-storage`, shared by dev and prod) carries a
  browser-upload (CORS) rule that lives on the bucket, not in this repo: `PUT`
  from `https://munim-intelligence.fly.dev` and `https://munim-dev.fly.dev`,
  any header, added 28-Sep-2026. Until then every browser upload was refused
  and nobody could attach a file. A new app address or a new bucket needs the
  rule again (`PutBucketCorsCommand`, run inside the app container, which
  holds the credentials); a local dev server is not in the rule.
- Retail only. Metric and schema coverage grows inside retail.
- Task tracking lives in a private tracker (not part of this snapshot).
