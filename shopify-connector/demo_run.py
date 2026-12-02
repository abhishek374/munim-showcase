"""Dummy Shopify store -> Munim brand folder, offline, in one command.

    cd shopify-connector
    python demo_run.py

It runs the real connector path against the built-in fixture store
(services/data/connectors/shopify/fixture.py: synthetic, fixed seed, shaped like
Shopify Admin API responses), so no Shopify account, token or network is needed:

    pull each stream -> land raw -> rebuild canonical tables
    -> export Munim's base tables -> Munim's own build_derived.py (aggregates, forecast)
    -> a brand folder Munim can serve

Output: shopify-connector/data/munim/brands/t_demo/  (git-ignored).
To open it in Munim, start Munim's data service and API with
MUNIM_BRAND_DIR pointing at that folder (docs/features/multi-brand.md, "single" mode).

To use a real store instead, set SHOPIFY_SHOP and SHOPIFY_ADMIN_TOKEN (README.md,
"Connecting a real Shopify store").
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "services" / "data"))

import sync  # noqa: E402
import tenancy  # noqa: E402
from connectors.base import Creds  # noqa: E402
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN  # noqa: E402
from models.munim import export  # noqa: E402

TENANT = "t_demo"
STREAMS = ["orders", "products", "locations", "inventory_levels", "customers", "sessions"]
# The fixture store is anchored on a fixed date, never the wall clock: same run, same numbers.
NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)

# A real store: set SHOPIFY_SHOP (your-store.myshopify.com) and SHOPIFY_ADMIN_TOKEN (an Admin API
# access token with the scopes in README.md). The pull then goes to Shopify and uses today's date.
if os.environ.get("SHOPIFY_SHOP") and os.environ.get("SHOPIFY_ADMIN_TOKEN"):
    TENANT = os.environ.get("MUNIM_TENANT", "t_mystore")
    CREDS = Creds(account_ref=os.environ["SHOPIFY_SHOP"], secret=os.environ["SHOPIFY_ADMIN_TOKEN"])
    NOW = None


def main() -> int:
    tenancy.DATA_DIR = HERE / "data"
    tenancy.DATA_DIR.mkdir(exist_ok=True)
    for stream in STREAMS:
        sync.run_pull(TENANT, "shopify", stream, CREDS, None, now=NOW)
        print(f"pulled {stream}")
    out = export.export_brand(TENANT, tenancy.DATA_DIR / "munim" / "brands", now=NOW)
    folder = Path(out["path"])
    tables = sorted(p.name for p in (folder / "v3").iterdir() if not p.name.startswith("."))
    flags = json.loads((folder / "capabilities.json").read_text(encoding="utf-8")).get("flags", {})
    print(f"\nbrand folder: {folder}")
    print(f"{len(tables)} entries in v3/: {', '.join(tables[:6])}, ...")
    print("capabilities: " + ", ".join(f"{k}={v}" for k, v in flags.items() if isinstance(v, bool)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
