"""python -m munim_context --tenant <t> --out <brand folder> [options]

Drafts business_context.md, semantic_overlay.json and profile_prefill.json for one brand.
Run from services/data. One LLM run per brand: later runs re-merge the owner's answers from
the cached research at no cost; --refresh buys a new research run.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import envfile

envfile.load()

from munim_context import builder, facts as facts_mod, llm as llm_mod, web  # noqa: E402
from tenancy import DATA_DIR, check_tenant  # noqa: E402


def _has_key() -> bool:
    return bool(llm_mod.api_key())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m munim_context", description=__doc__)
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--out", help="brand folder (default $MUNIM_BRANDS_ROOT/<tenant> or <DATA_DIR>/munim/brands/<tenant>)")
    ap.add_argument("--name", help="brand name, when the shop name is not the brand (or there is no data yet)")
    ap.add_argument("--domain", help="public storefront domain, e.g. pilotstore.example (default: brand.json or the myshopify domain)")
    ap.add_argument("--no-web", action="store_true", help="no storefront fetch and no web search (e.g. the fixture store)")
    ap.add_argument("--no-llm", action="store_true", help="rule-based draft from the data only, no LLM cost")
    ap.add_argument("--dry-run", action="store_true", help="gather facts and pages, write the prompt, print the estimate; no LLM call")
    ap.add_argument("--no-data", action="store_true", help="ignore the tenant's store data (e.g. before its first sync); the draft says so")
    ap.add_argument("--refresh", action="store_true", help="run the LLM research again even if it is cached")
    a = ap.parse_args(argv)

    tenant = check_tenant(a.tenant)
    root = os.environ.get("MUNIM_BRANDS_ROOT")
    out = Path(a.out) if a.out else (Path(root) if root else DATA_DIR / "munim" / "brands") / tenant
    brand_json = builder._read_json(out / "brand.json") or {}
    facts = {"shop": {}, "available": False, "label": "Store data deliberately not used (--no-data)."} if a.no_data else facts_mod.gather(tenant)
    shop = facts.get("shop") or {}
    brand = {"name": a.name or brand_json.get("display_name") or shop.get("name") or tenant,
             "domain": a.domain or brand_json.get("website") or brand_json.get("shop_domain") or shop.get("shop_domain")}

    sf = web.Storefront(base_url=None) if a.no_web else web.fetch_storefront(brand["domain"])
    if sf.errors:
        print(f"[business-context] storefront: {'; '.join(sf.errors)}")
    cached = (out / builder.CACHE_DIR / "research.json").exists() and not a.refresh
    llm = None
    if not a.no_llm and not cached:
        if not _has_key() and not a.dry_run:
            print("[business-context] no GEMINI_API_KEY: stopping before the LLM call. "
                  "Re-run with --dry-run to see the prompt and estimate, or --no-llm for a rule-based draft.")
            return 2
        llm = llm_mod.gemini_llm
    try:
        res = builder.build(tenant_id=tenant, out=out, facts=facts, storefront=sf, brand=brand, llm=llm,
                            web=not a.no_web, refresh=a.refresh, dry_run=a.dry_run)
    except llm_mod.LLMSetupError as e:
        # Raised only by the LLM call itself (builder.build): key, credit or quota refused before
        # the model ran, so nothing was spent (exit 4, like exit 2 for no key). Any other error,
        # even one whose text looks like a setup error, ran after a billed call: exit 3.
        print(f"[business-context] Gemini refused the call (setup, not the brand): {str(e)[:200]}")
        return 4
    except Exception as e:  # noqa: BLE001 - the ledger already has the failed call
        print(f"[business-context] build failed: {type(e).__name__}: {str(e)[:200]}")
        return 3
    print(json.dumps({"written": res.written, "cost_usd": res.cost_usd, "estimated_usd": res.estimated_usd,
                      "used_llm": res.used_llm, "cached_research": res.cached, "notes": res.notes}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
