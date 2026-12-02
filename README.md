# Munim

Munim is a retail intelligence workspace for multi-store operators. It turns
transaction and inventory data into a practical daily operating view: what is
selling, where performance is moving, which cash is stuck in stock, and what
deserves an owner's attention next.

The product is designed around a simple idea: a retail owner should be able to
open one workspace, ask a business question in plain language, review the
important boards, and receive the same operating brief through scheduled
channels such as WhatsApp.

**Live demo, no sign-in:** https://munim-intelligence.fly.dev/demo — pulse
cards, the Ask agent and boards on a sample gifting business.

> **About this repository.** This is a public snapshot of a private working
> repository. All data under `data/v3/` is synthetic (built by the generators
> in `scripts/gen_*.py`). The design partner's name is replaced with
> "PilotStore" (tenant id `t_pilot`); figures quoted about that store in
> comments and docs are real observations, left unattributed. The sample
> data's web addresses and some product names are modelled on that store's
> public site. Deployment workflows, internal planning notes and the
> partner's own fixtures and logo were left out, and contact details are
> placeholders, so a few comments point at files that are not here
> (`.agents/…`, `docs/strategy/…`). Running it needs your own Postgres,
> object storage and Gemini key; `.env.example` lists the names.

## Can I connect my own Shopify store?

Yes, by hand today; not yet as a one-click install. Munim is the **analytics
engine, the Ask agent and the BI workspace**, and it starts on sample data.
The Shopify connector is in [`shopify-connector/`](shopify-connector/README.md),
shipped not connected:

- **Dummy store, offline:** `cd shopify-connector && python demo_run.py` runs
  the real connector against a built-in synthetic Shopify store and writes a
  brand folder Munim can serve. No Shopify account needed.
- **Your own store:** the same script with your store's domain and an Admin
  API token. The walkthrough is in that folder's README.
- **Hosted "click Install":** the OAuth, webhook and scheduler code is
  included as reference, but the service around it is not published.

**What is here and works**

| Piece | Where |
|---|---|
| Sample business end to end (11 stores + web, synthetic) | `data/v3/`, generators in `scripts/gen_*.py` |
| Metric registry: ~78 metrics, DuckDB over Parquet | `artifacts/data-service/metric_registry.py` |
| Ask agent: plain-language question to answer, table or chart, with root-cause analysis | `artifacts/api-server/src/features/ask/` |
| Boards, Actions, Pulse report cards, metric dictionary | `artifacts/web/src/features/` |
| Several brands on one deployment, each with its own data, wording and capabilities | `docs/features/multi-brand.md` |
| Brand install: takes a store's base tables, builds the derived tables and forecast, swaps them in | `artifacts/data-service/brand_install.py`, `brand_build.py` |
| Shopify-shaped metrics (orders, sessions, refunds, web funnel) | `artifacts/api-server/src/features/ask/semantic-layer/shopify-metrics.ts` |

**What is missing for "connect Shopify and go"**

1. **A hosted Shopify install.** The connector and exporter are here and run
   from the command line (`shopify-connector/`), but there is no deployed
   OAuth app, and nothing runs the pull on a timer. A store's data reaches
   Munim as a brand folder: `brand.json`, `capabilities.json`, optional
   `semantic_overlay.json` and `business_context.md`, and a `v3/` folder of
   Parquet tables.
2. **Self-serve sign-up.** Brand users sign in through the onboarding
   service's single sign-on (`MUNIM_SSO_SECRET`); there is no public
   registration page tied to a store.
3. **One-command setup.** There are Dockerfiles for the API and the data
   service and Fly configs, but no `docker-compose` and no seeded local
   database script.
4. **A licence.** None is granted, so this is for reading and evaluation.

**What you need to run it yourself on the sample data**

- Node 24 with pnpm, and Python 3.13 (`artifacts/data-service/requirements.txt`).
- A Postgres database (`DATABASE_URL`) and a `SESSION_SECRET`. The schema is
  created at API startup.
- A Gemini API key (`GEMINI_API_KEY`) for Ask. Boards work without it.
- S3-compatible object storage (`PRIVATE_OBJECT_DIR`, `S3_*`) for Ask
  attachments and durable board snapshots. Optional for a first local run:
  without it, snapshots are kept in memory.
- Optional: WhatsApp Cloud API credentials for report delivery and chat.
- `.env.example` lists the main variables with comments; the Fly configs
  (`fly.*.toml`) show the non-secret settings production runs with.

## What to read first

- `AGENTS.md` — the working map: how the numbers stay consistent, the Ask
  pipeline, the rules that must not break.
- `artifacts/api-server/src/features/ask/` — Ask Munim: a LangGraph pipeline
  over a semantic layer, with a metric composer, validator and root-cause
  analysis.
- `artifacts/data-service/` — the metric registry (DuckDB over Parquet) every
  board, answer and report reads from.
- `eval/ask-munim/` — the eval bank used to measure every prompt or model change.
- `SEMANTIC.md` — the semantic layer in prose.

## What the app includes


### Retail Analytics


The main web application for authenticated retail operators.

- **Ask Munim** — ask questions about sales, inventory, customers, cash, and
  store performance; save useful answers as board cards.
- **Boards** — shared operating views including:
  - Sales Deep Dive
  - Sales Live Tracking
  - Product Catalogue
  - Inventory & Cash
- **Pulse Digest** — subscribe to recurring business reports, review recent
  cards, and manage delivery preferences.
- **WhatsApp Channels** — connect Munim's shared WhatsApp sender, register
  recipient groups, and manage pulse delivery targets.
- **Targets and analytics configuration** — inspect the metric dictionary,
  targets, delivery logs, and report configuration.

### API Server

The Express/TypeScript backend provides the product's authenticated API and
business workflows:

- session-based authentication and user accounts
- board, card, pin, and metric-request APIs
- Ask Munim conversations and attachment handling
- pulse catalogue, subscriptions, scheduling, and delivery logs
- WhatsApp connection and channel management
- durable materialization jobs for fast board reads

### Data Service

The Python/FastAPI service is the typed data boundary for retail analytics. It
serves the versioned source data and the V3 analytics endpoints used by boards,
Ask Munim, pulse reports, forecasts, categories, products, stores, targets, and
customer segments.

### Durable board materializations

Board payloads are cached in two durable layers:

1. snapshot metadata and job state in PostgreSQL
2. immutable payload files in S3-compatible object storage

The browser also keeps a short-lived React Query cache for navigation speed, but
that browser cache is only an optimization. Republished processes reconnect to
the durable database and object storage rather than rebuilding every dashboard
from scratch.

### Mockup Sandbox

The mockup sandbox is an isolated Vite preview environment for prototyping and
reviewing components without changing the production web application.

## Architecture at a glance

```text
Munim web app   
        │
        ▼
Authenticated API Server ───────► PostgreSQL
        │                              │
        ├── Ask Munim                  ├── users, boards, cards
        ├── Boards and materializations├── pulses and subscriptions
        ├── Pulse delivery             ├── conversations and sessions
        └── WhatsApp                   └── materialization metadata
        │
        ├────────────────────────────► Object storage    
        │                                immutable snapshot payloads
        │
        └────────────────────────────► Data Service
                                         versioned retail analytics data
```

## Repository layout

```text
artifacts/
  web/               React + Vite web application
  api-server/        Express + TypeScript API
  data-service/      Python/FastAPI retail data service
  mockup-sandbox/    isolated component preview server
lib/
  db/                shared PostgreSQL schema and database client
  api-client-react/  generated/shared API client packages
data/v3/             the Data Service's one data universe (Parquet star schema)
docs/features/       feature ownership and behavior notes
eval/                evaluation and semantic checks
scripts/             build, data, and operational scripts
shopify-connector/   Shopify connector and Munim exporter (not connected by default)
```

## Running locally

This repository uses pnpm workspaces.

```bash
pnpm install
pnpm run typecheck
pnpm run build
```

The four services start like this:

```bash
# Data Service
cd artifacts/data-service
.venv/bin/python3 -m uvicorn main:app --host 0.0.0.0 --port 8099 --reload

# API Server
pnpm --filter @workspace/api-server run dev

# Web app
pnpm --filter @workspace/web run dev

# Mockup Sandbox
pnpm --filter @workspace/mockup-sandbox run dev
```

The API and web app require the workspace's managed environment variables and
database configuration. Do not commit secrets or local `.env` files; use
environment variables or your host's secret store for credentials and integrations.

## Focused checks

Feature-specific checks are available from the repository root:

```bash
pnpm run check:auth
pnpm run check:boards
pnpm run check:analytics
pnpm run check:ask
pnpm run check:pulse
pnpm run check:whatsapp
pnpm run check:materializations
```

## Current product boundaries

- Built-in boards are available to authenticated users; pins are per user.
- The app currently uses one shared Munim WhatsApp connection, not one
  WhatsApp account per application user.
- The Data Service remains the source of truth for board and pulse figures.
- Ask Munim supports image and spreadsheet attachments through object storage;
  PDF and DOCX attachments are not currently part of the supported contract.
- Some product flows are still evolving from demo data and seeded catalogues
  toward live POS integrations.

## Documentation

- [Feature documentation](docs/features/)
- [Web application](artifacts/web/)
- [API server](artifacts/api-server/)
- [Materialization design](docs/features/materializations.md)
- [WhatsApp behavior](docs/features/whatsapp.md)
- [Ask Munim behavior](docs/features/ask.md)
- [Board behavior](docs/features/boards.md)

## License

No licence is granted. The code is published for reading and evaluation only;
all rights are reserved by the author.

