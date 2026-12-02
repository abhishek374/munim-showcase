"""Join bank J3 / J8 / J9 straight through the derived-query compiler — no
planner, no LLM — against a brand folder, compared with a truth file.

    python artifacts/data-service/scripts/join_bank_compiler_check.py \
        --brand C:/munim-brands-ggfix/t_pilot --truth <join-bank-truth.json>

The queries are written the way a composer is meant to write them with the
entity graph (docs/features/entity-graph.md): entity paths instead of joins,
`pairs` for products bought together. Prints Munim's figures beside the
truth's; exits 0 (it reports, it does not judge definitional differences).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

_SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SERVICE))

J3 = {"steps": [
    # one row per (customer, distinct product in the first order)
    {"name": "first_products", "from": "customer_facts",
     "paths": [{"path": "customer.first_order.product_title", "as": "product_title"}],
     "where": [{"column": "product_title", "op": "is_not_null"}]},
    {"name": "by_product", "from": "first_products", "groupBy": ["product_title"],
     "measures": [{"name": "customers", "agg": "COUNT"},
                  {"name": "repeaters", "agg": "COUNT", "where": [{"column": "orders_count", "op": "gte", "value": 2}]}],
     "having": [{"column": "customers", "op": "gte", "value": 30}],
     "select": [{"name": "repeat_pct", "expr": {"fn": "round", "args": [
         {"op": "*", "args": [{"op": "/", "args": ["repeaters", "customers"]}, 100]}, 2]}}],
     "orderBy": [{"column": "repeat_pct", "direction": "desc"}, {"column": "customers", "direction": "desc"}]},
]}

J8 = {"steps": [
    {"name": "order_products", "from": "sales_line", "paths": ["sku.product_title"],
     "groupBy": ["txn_id", "product_title"]},
    {"name": "pairs", "from": "order_products", "pairs": {"group": "txn_id", "item": "product_title"},
     "groupBy": ["item_a", "item_b"],
     "measures": [{"name": "orders", "agg": "COUNT_DISTINCT", "column": "txn_id"}],
     "orderBy": [{"column": "orders", "direction": "desc"}, "item_a", "item_b"], "limit": 10},
]}

J9 = {"steps": [
    {"name": "order_categories", "from": "sales_line", "paths": ["sku.category"],
     "compute": [{"name": "cat", "expr": {"fn": "lower", "args": [{"fn": "coalesce", "args": ["category", {"value": "(no type)"}]}]}}],
     "groupBy": ["txn_id", "cat"]},
    {"name": "orders", "from": "order_categories", "groupBy": ["txn_id"],
     "measures": [{"name": "socks", "agg": "COUNT", "where": [{"column": "cat", "op": "eq", "value": "socks"}]},
                  {"name": "diy", "agg": "COUNT", "where": [{"column": "cat", "op": "eq", "value": "diy kit"}]},
                  {"name": "others", "agg": "COUNT", "where": [{"column": "cat", "op": "ne", "value": "socks"}]}],
     "having": [{"column": "socks", "op": "gte", "value": 1}]},
    {"name": "uplift", "from": "orders",
     "joins": [{"to": "order_facts", "on": ["txn_id=order_id"], "select": ["net_sales_inr"]}],
     "measures": [{"name": "socks_diy_orders", "agg": "COUNT", "where": [{"column": "diy", "op": "gte", "value": 1}]},
                  {"name": "socks_diy_aov", "agg": "AVG", "column": "net_sales_inr", "where": [{"column": "diy", "op": "gte", "value": 1}]},
                  {"name": "socks_only_orders", "agg": "COUNT", "where": [{"column": "others", "op": "eq", "value": 0}]},
                  {"name": "socks_only_aov", "agg": "AVG", "column": "net_sales_inr", "where": [{"column": "others", "op": "eq", "value": 0}]}],
     "select": [{"name": "uplift_inr", "expr": {"op": "-", "args": ["socks_diy_aov", "socks_only_aov"]}},
                {"name": "uplift_pct", "expr": {"op": "*", "args": [{"op": "/", "args": [
                    {"op": "-", "args": ["socks_diy_aov", "socks_only_aov"]}, "socks_only_aov"]}, 100]}}]},
]}

QUERIES = {"J3": J3, "J8": J8, "J9": J9}


def run(brand: Path) -> dict:
    os.environ["MUNIM_BRAND_DIR"] = str(brand)
    os.environ["DATA_V3_DIR"] = str(brand / "v3")
    import derived_query as dq
    import engine

    cat = dq.v3_catalog()
    out = {}
    for k, q in QUERIES.items():
        out[k] = dq.execute(q, cat, engine.run_sql)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brand", type=Path, required=True)
    ap.add_argument("--truth", type=Path)
    ap.add_argument("--json", type=Path, help="write the raw results here")
    a = ap.parse_args()
    res = run(a.brand.resolve())
    truth = json.loads(a.truth.read_text(encoding="utf-8")) if a.truth else {}
    if a.json:
        a.json.write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")

    print("== J3 repeat rate by first-order product (lifetime, >= 30 customers)")
    rows = res["J3"]["series"]
    t3 = {r["product_title"]: r for r in (truth.get("J3") or {}).get("lifetime", [])}
    print(f"   Munim {len(rows)} products; truth {len(t3)} products")
    exact = sum(1 for r in rows if (t := t3.get(r["product_title"])) and (t["customers"], t["repeaters"]) == (r["customers"], r["repeaters"]))
    print(f"   exact (customers, repeaters) on {exact} of {len(rows)}")
    for r in rows[:12]:
        t = t3.get(r["product_title"]) or {}
        print(f"   {r['product_title'][:48]:48s} {r['repeaters']:>3}/{r['customers']:<5} {r['repeat_pct']:>6}%   truth "
              f"{t.get('repeaters', '-')}/{t.get('customers', '-')} {t.get('repeat_pct', '-')}%")
    print("   fanOut:", res["J3"]["meta"].get("fanOut"))

    print("== J8 product pairs (all time)")
    t8 = (truth.get("J8") or {}).get("all_time", [])
    for i, r in enumerate(res["J8"]["series"]):
        t = t8[i] if i < len(t8) else {}
        print(f"   {r['item_a'][:34]:34s} + {r['item_b'][:34]:34s} {r['orders']:>4}   truth {t.get('p1', '')[:20]} + {t.get('p2', '')[:20]} {t.get('orders', '')}")

    print("== J9 Socks + DIY kit vs Socks only (net AOV)")
    v = res["J9"]["series"][0] if "series" in res["J9"] else res["J9"]
    t9 = truth.get("J9") or {}
    so = next((x for x in t9.get("aov", []) if x["grp"] == "socks_only"), {})
    sd = t9.get("socks_plus_diy_kit_aov", {})
    print(f"   Munim socks+DIY {v['socks_diy_orders']} orders AOV {v['socks_diy_aov']}; socks only {v['socks_only_orders']} "
          f"AOV {v['socks_only_aov']}; uplift {v['uplift_inr']} ({v['uplift_pct']}%)")
    if so and sd:
        print(f"   truth socks+DIY {sd['orders']} orders AOV {sd['aov_net']}; socks only {so['orders']} AOV {so['aov_net']}; "
              f"uplift {round(sd['aov_net'] - so['aov_net'], 2)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
