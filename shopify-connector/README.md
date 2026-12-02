# Shopify connector

The path from a Shopify store to a Munim brand folder: pull the store's data,
land it raw, rebuild canonical tables, export Munim's base tables, and let
Munim build its aggregates and forecast on top.

It ships **not connected**. Munim's default data is still the sample business
in `data/v3/`. This folder is how a store's own data gets into the same shape.

## Try it with the dummy store (no Shopify account needed)

The connector has a built-in fixture store: synthetic orders, products,
customers, inventory and sessions from a fixed seed, answered in the same
shape as Shopify's Admin API. The whole path runs offline against it.

```bash
pip install -r services/data/requirements.txt
python demo_run.py
```

It takes from seconds to a few minutes, depending on the machine, and writes
`data/munim/brands/t_demo/` (git-ignored):

- `brand.json` — the store's identity (name, currency, timezone, stores)
- `capabilities.json` — what this store's data can and cannot feed
  (sessions, customer ids, stock reliability, forecast, targets)
- `v3/` — 46 Parquet tables, two partitioned folders (`sales_line/`,
  `forecast_vintage/`) and `manifest.json`: the base tables from Shopify,
  then Munim's own aggregates and the demand forecast

The fixture run exports 3,934 orders dated 25-May-2026 to 20-Sep-2026.

To open that folder in Munim, start Munim's data service and API with
`MUNIM_BRAND_DIR` set to the `t_demo` folder (single-brand mode,
`docs/features/multi-brand.md` at the repository root). Boards, the metric
dictionary and Ask then read that store instead of the sample business.

## Connecting a real Shopify store

1. In the store's Shopify admin, create a custom app (Settings → Apps and
   sales channels → Develop apps) and give it these Admin API scopes:
   `read_orders`, `read_all_orders`, `read_products`, `read_customers`,
   `read_reports`, `read_analytics`, `read_discounts`, and for the stock
   streams `read_inventory` and `read_locations`.
2. Install the app and copy its Admin API access token.
3. Run the same script with the store's details in the environment:

   ```bash
   SHOPIFY_SHOP=your-store.myshopify.com SHOPIFY_ADMIN_TOKEN=<token> python demo_run.py
   ```

   The brand folder is written to `data/munim/brands/t_mystore/`.
4. Point Munim at it with `MUNIM_BRAND_DIR`, as above.

The token is read from the environment for that one run. It is never written
to the raw files, the logs or the brand folder (`connectors/base.py`, `Creds`).

**Tested here:** the dummy-store run above, and the connector and export test
files in `services/data/tests/`. **Not tested in this snapshot:** a pull from a
real store through `demo_run.py`. The connector itself has run against a live
store in the private project this came from, on Admin API version `2026-07`.

## What is in this folder

| Path | What it is | Runs on its own? |
|---|---|---|
| `services/data/connectors/shopify/` | The connector: paged and bulk GraphQL pulls, ShopifyQL sessions, cost-aware throttling, normalising, and the fixture store | Yes |
| `services/data/sync.py` | Pull → land raw → rebuild canonical → manifest, per stream, incremental after the first pull | Yes |
| `services/data/models/munim/` | The exporter: canonical tables → Munim's base tables, `brand.json`, `capabilities.json`; incremental re-exports | Yes |
| `services/data/munim_context/` | Drafts a store's business context from its own data (needs a Gemini key) | Yes |
| `services/data/tests/` | Tests for all of the above, on the fixture store | Yes |
| `apps/api/src/features/connections/` | Shopify OAuth install, token refresh, scope checks, webhooks, the pull scheduler | **No — reference only** |
| `apps/api/src/features/munim/` | Hands a finished brand folder to a running Munim and signs users in | **No — reference only** |
| `docs/` | The connector design, the canonical tables, the export contract | — |

The two `apps/api` folders are TypeScript taken out of a larger service
(accounts, sessions, a Postgres schema) that is not published. They show how
the hosted flow works — a merchant clicks Install, Shopify redirects back,
pulls are scheduled every few hours — but they do not build here.

## What is still missing for a hosted "connect and go"

- The service around the OAuth code: accounts, the database tables it writes,
  and a public Shopify app registration (`SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`).
- A scheduler process. `demo_run.py` is one pull; re-running it is incremental,
  but nothing here runs it on a timer.
- Other sources. The design in `docs/architecture/connectors.md` lists more
  sources and a generic shipments interface; only Shopify is built.

Store names in comments and docs are replaced with "PilotStore".
