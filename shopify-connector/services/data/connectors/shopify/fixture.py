"""The fixture store: a deterministic stand-in for one Shopify shop.

It answers the same GraphQL documents as the real Admin API (queries.py): paged orders
by `updated_at`, the sized order-details follow-up, bulk operations (start, poll, JSONL
download with `__parentId`), products, inventory, locations, delivery profiles,
free-shipping discounts, all discounts, shop policies and return rules, customers and ShopifyQL `sessions` queries (shopifyql.py). Every non-bulk answer carries
`extensions.cost.requestedQueryCost` from cost.requested_cost, and a query over
Shopify's 1,000-point cap is refused with MAX_COST_EXCEEDED, as Shopify does. So the
whole connector path (test -> pull -> raw -> canonical -> metric) runs offline in the
demo, the tests and the goldens.

The data is SYNTHETIC, generated from a fixed seed and anchored on a fixed date (never
the wall clock), shaped like Admin API 2026-07 responses for an Indian D2C store: INR,
GST-inclusive prices, GoKwik-style `customAttributes` UTMs, some COD, discount codes,
refunds with lines, returns, cancellations, test orders, a catalog with and without
unit costs, two locations and a free-shipping rule. Same code -> same data -> same
numbers.
"""
from __future__ import annotations

import base64
import json
import random
import re
from datetime import date as date_cls, datetime, timedelta, timezone
from functools import lru_cache
from typing import Any, Iterator

from ..base import ConnectorAuthError, ConnectorError, Creds
from .client import query_error
from .cost import MAX_QUERY_COST, requested_cost

FIXTURE_SHOP = "munim-demo.myshopify.com"
FIXTURE_TOKEN = "shpat_fixture_demo_store"   # public: it only unlocks the synthetic fixture store
FIXTURE_TIMEZONE = "Asia/Kolkata"
FIXTURE_AS_OF = datetime(2026, 9, 20, 23, 59, 0, tzinfo=timezone.utc)   # the store's "now"
FIXTURE_DAYS = 120
_IST = timezone(timedelta(hours=5, minutes=30))
_SCOPES = ["read_orders", "read_all_orders", "read_products", "read_inventory", "read_reports", "read_customers",
           "read_returns", "read_fulfillments", "read_locations", "read_discounts", "read_price_rules",
           "read_draft_orders", "read_marketing_events", "read_markets", "read_shipping",
           "read_legal_policies"]
_PRICES = [499, 799, 999, 1299, 1499, 1999, 2499]


def _money(v: float) -> dict:
    return {"shopMoney": {"amount": f"{v:.2f}", "currencyCode": "INR"}}


def _v2(v: float) -> dict:
    return {"amount": f"{v:.2f}", "currencyCode": "INR"}


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _gid(kind: str, n: int) -> str:
    return f"gid://shopify/{kind}/{n}"


# -- catalog ---------------------------------------------------------------------------
# (n, title, productType, options, price, unit cost share or None, inventory policy, status)
_PRODUCTS = [
    (1, "Cotton Kurta", "Kurta", ["S", "M", "L"], 999, 0.38, "DENY", "ACTIVE"),
    (2, "Silk Saree", "Saree", ["Free"], 2499, 0.45, "DENY", "ACTIVE"),
    (3, "Linen Shirt", "Shirt", ["M", "L"], 1299, None, "DENY", "ACTIVE"),          # no cost entered
    (4, "Block Print Dupatta", "Dupatta", ["Free"], 499, 0.30, "DENY", "ACTIVE"),
    (5, "Festive Lehenga", "Lehenga", ["S", "M"], 1999, 0.50, "CONTINUE", "ACTIVE"),  # oversells
    (6, "Handloom Stole", "Stole", ["Free"], 799, 0.35, "DENY", "ACTIVE"),
    (7, "Palazzo Pants", "Bottomwear", ["S", "M", "L"], 1499, None, "DENY", "ACTIVE"),
    (8, "Old Season Kurta", "Kurta", ["M"], 1099, 0.40, "DENY", "ARCHIVED"),
]
# Images: most products have a featured image; Linen Shirt (3) and Old Season Kurta (8) have
# none. Cotton Kurta's (1) sizes each have their own image, and Linen Shirt's M has one
# although its product has none.
_NO_PRODUCT_IMAGE = {3, 8}
_VARIANT_IMAGES = {(1, "S"), (1, "M"), (1, "L"), (3, "M")}
_CDN = "https://cdn.shopify.com/s/files/1/0601/0000/0001/files"
_CREATED = datetime(2025, 11, 2, 10, 0, tzinfo=timezone.utc)
_WAREHOUSE, _STORE = 71_000_000_001, 71_000_000_002


@lru_cache(maxsize=1)
def fixture_products() -> tuple[dict, ...]:
    out = []
    for n, title, ptype, options, price, cost, policy, status in _PRODUCTS:
        handle = title.lower().replace(" ", "-")
        variants = []
        for i, opt in enumerate(options):
            vn = 44_000_000_000 + n * 10 + i
            variants.append({
                "id": _gid("ProductVariant", vn), "legacyResourceId": str(vn),
                "sku": f"GG-{n:02d}-{opt.upper()}", "title": opt, "price": f"{price:.2f}",
                "compareAtPrice": f"{round(price * 1.25):.2f}" if n in (2, 5) else None,
                "inventoryPolicy": policy, "barcode": None, "taxable": True, "position": i + 1,
                "createdAt": _iso(_CREATED + timedelta(days=n)), "updatedAt": _iso(_CREATED + timedelta(days=n + 30)),
                "selectedOptions": [{"name": "Size", "value": opt}],
                "image": {"url": f"{_CDN}/{handle}-{opt.lower()}.jpg"} if (n, opt) in _VARIANT_IMAGES else None,
                "inventoryItem": {
                    "id": _gid("InventoryItem", 46_000_000_000 + n * 10 + i), "legacyResourceId": str(46_000_000_000 + n * 10 + i),
                    "tracked": True, "requiresShipping": True,
                    "unitCost": _v2(round(price * cost, 2)) if cost is not None else None,
                },
            })
        out.append({
            "id": _gid("Product", 8_000_000_000 + n), "legacyResourceId": str(8_000_000_000 + n),
            "title": title, "handle": handle, "productType": ptype, "vendor": "Munim Demo",
            "tags": ["festive"] if n in (2, 5) else [], "status": status,
            "createdAt": _iso(_CREATED + timedelta(days=n)), "updatedAt": _iso(_CREATED + timedelta(days=n + 30)),
            "publishedAt": _iso(_CREATED + timedelta(days=n)) if status == "ACTIVE" else None,
            "featuredMedia": (None if n in _NO_PRODUCT_IMAGE
                              else {"preview": {"image": {"url": f"{_CDN}/{handle}.jpg"}}}),
            "variants": {"nodes": variants},
        })
    return tuple(out)


def _variants_by_price() -> dict[int, list[tuple[dict, dict]]]:
    by: dict[int, list] = {}
    for p in fixture_products():
        if p["status"] != "ACTIVE":
            continue
        for v in p["variants"]["nodes"]:
            by.setdefault(int(float(v["price"])), []).append((p, v))
    return by


_CODE_APP = {"__typename": "DiscountCodeApplication", "index": 0, "allocationMethod": "ACROSS",
             "targetSelection": "ALL", "targetType": "LINE_ITEM",
             "value": {"__typename": "PricingPercentageValue", "percentage": 10.0}, "code": "SAVE10"}


def _split(total: float, weights: list[float]) -> list[float]:
    """Split `total` by weights, rounded to paise, the last part taking the remainder."""
    w = sum(weights) or 1
    parts = [round(total * x / w, 2) for x in weights[:-1]]
    return parts + [round(total - sum(parts), 2)]


@lru_cache(maxsize=1)
def fixture_orders() -> tuple[dict, ...]:
    rng = random.Random(20260920)
    by_price = _variants_by_price()
    orders: list[dict] = []
    order_no = 1000
    first_day = (FIXTURE_AS_OF.astimezone(_IST).date()) - timedelta(days=FIXTURE_DAYS - 1)
    for d in range(FIXTURE_DAYS):
        day = first_day + timedelta(days=d)
        weekend = day.weekday() >= 5
        n = rng.randint(22, 38) + (10 if weekend else 0) + (25 if day.month == 8 and 13 <= day.day <= 15 else 0)
        for _ in range(n):
            order_no += 1
            created = datetime(day.year, day.month, day.day, rng.randint(7, 23), rng.randint(0, 59), rng.randint(0, 59), tzinfo=_IST)
            if created > FIXTURE_AS_OF:
                continue
            # The main sequence stays as it was (one rng call order); per-order detail comes
            # from its own generator so adding detail never reshuffles every later order.
            items = [(rng.choice(_PRICES), rng.randint(1, 2)) for _ in range(rng.randint(1, 3))]
            r2 = random.Random(order_no)
            if r2.random() < 0.01:                                      # a big basket: more lines than one page
                items += [(499, 1)] * 5
            lines_total = sum(p * q for p, q in items)
            discount = round(lines_total * 0.10, 2) if rng.random() < 0.35 else 0.0
            subtotal = round(lines_total - discount, 2)                 # after discounts, GST-inclusive
            tax = round(subtotal - subtotal / 1.18, 2)
            shipping = 0.0 if subtotal >= 999 else 79.0
            cod = rng.random() < 0.3
            is_test = rng.random() < 0.005
            updated = created + timedelta(minutes=rng.randint(1, 90))
            gid = 5_900_000_000_000 + order_no
            order_id = _gid("Order", gid)

            # lines: original, discount allocation, net (incl. tax), tax
            originals = [float(p * q) for p, q in items]
            allocs = _split(discount, originals) if discount else [0.0] * len(items)
            nets = [round(o - a, 2) for o, a in zip(originals, allocs)]
            taxes = [round(x - x / 1.18, 2) for x in nets[:-1]]
            taxes.append(round(tax - sum(taxes), 2))
            lines = []
            for j, ((price, qty), orig, alloc, net, ltax) in enumerate(zip(items, originals, allocs, nets, taxes)):
                prod, var = r2.choice(by_price[price])
                lid = 13_000_000_000_000 + order_no * 100 + j
                lines.append({
                    "id": _gid("LineItem", lid), "sku": var["sku"], "name": f"{prod['title']} - {var['title']}",
                    "title": prod["title"], "vendor": prod["vendor"], "quantity": qty, "currentQuantity": qty,
                    "isGiftCard": False, "requiresShipping": True,
                    "variant": {"id": var["id"]}, "product": {"id": prod["id"]},
                    "originalTotalSet": _money(orig), "discountedTotalSet": _money(orig),
                    "taxLines": [{"rate": 0.18, "title": "IGST", "priceSet": _money(ltax)}],
                    "discountAllocations": [{"allocatedAmountSet": _money(alloc), "discountApplication": _CODE_APP}] if alloc else [],
                    "_net": net, "_tax": ltax,
                })
            ship_id = 21_000_000_000_000 + order_no
            shipping_lines = [{
                "id": _gid("ShippingLine", ship_id), "title": "Standard" if shipping else "Free shipping",
                "code": "Standard" if shipping else "Free", "source": "shopify", "carrierIdentifier": None,
                "isRemoved": False, "originalPriceSet": _money(shipping), "discountedPriceSet": _money(shipping),
                "taxLines": [], "discountAllocations": [],
            }]

            cancelled_at = None
            cancel_reason = None
            refunds: list[dict] = []
            returns: list[dict] = []
            refunded = refunded_shipping = refunded_discount = 0.0
            current_subtotal, current_tax = subtotal, tax
            financial = "PENDING" if cod else "PAID"
            fulfillment = "FULFILLED" if created < FIXTURE_AS_OF - timedelta(days=2) else "UNFULFILLED"

            def refund(at: datetime, which: list[tuple[int, int]], ship: float, restock: str) -> dict:
                rid = 31_000_000_000_000 + order_no * 10 + len(refunds)
                rlines = []
                for k, (j, q) in enumerate(which):
                    ln = lines[j]
                    share = q / ln["quantity"]
                    sub, t = round(ln["_net"] * share, 2), round(ln["_tax"] * share, 2)
                    rlines.append({"id": _gid("RefundLineItem", rid * 10 + k), "quantity": q, "restockType": restock,
                                   "lineItem": {"id": ln["id"]}, "priceSet": _money(round(ln["_net"] / ln["quantity"], 2)),
                                   "subtotalSet": _money(sub), "totalTaxSet": _money(t)})
                    ln["currentQuantity"] -= q
                amt = round(sum(float(x["subtotalSet"]["shopMoney"]["amount"]) for x in rlines) + ship, 2)
                return {"id": _gid("Refund", rid), "legacyResourceId": str(rid), "createdAt": _iso(at), "processedAt": _iso(at),
                        "note": None, "totalRefundedSet": _money(amt), "refundLineItems": {"nodes": rlines}}

            r = rng.random()
            if r < 0.03:                                                # cancelled before dispatch
                cancelled_at = created + timedelta(hours=rng.randint(1, 30))
                if cancelled_at <= FIXTURE_AS_OF:
                    updated = cancelled_at
                    cancel_reason = "CUSTOMER"
                    if not cod:
                        refunds.append(refund(cancelled_at, [(j, ln["quantity"]) for j, ln in enumerate(lines)], shipping, "CANCEL"))
                        refunded, refunded_shipping, refunded_discount = subtotal + shipping, shipping, discount
                    else:
                        for ln in lines:
                            ln["currentQuantity"] = 0
                    current_subtotal, current_tax = 0.0, 0.0
                    financial, fulfillment = ("VOIDED" if cod else "REFUNDED"), "UNFULFILLED"
                else:
                    cancelled_at = None
            elif r < 0.09:                                              # a later refund (full or partial)
                refund_at = created + timedelta(days=rng.randint(2, 20), hours=rng.randint(0, 12))
                if refund_at <= FIXTURE_AS_OF:
                    full = rng.random() < 0.6
                    if full or (len(lines) == 1 and lines[0]["quantity"] == 1):
                        which = [(j, ln["quantity"]) for j, ln in enumerate(lines)]
                    elif len(lines) > 1:
                        which = [(0, lines[0]["quantity"])]
                    else:
                        which = [(0, 1)]
                    rf = refund(refund_at, which, 0.0, "RETURN")
                    refunds.append(rf)
                    refunded = float(rf["totalRefundedSet"]["shopMoney"]["amount"])
                    refunded_discount = round(sum(allocs[j] * q / lines[j]["quantity"] for j, q in which), 2)
                    current_subtotal = round(subtotal - refunded, 2)
                    current_tax = round(current_subtotal - current_subtotal / 1.18, 2)
                    financial = "REFUNDED" if current_subtotal == 0 else "PARTIALLY_REFUNDED"
                    updated = refund_at
                    if r2.random() < 0.5:                               # came back through a return
                        ret_n = 41_000_000_000_000 + order_no
                        returns.append({
                            "id": _gid("Return", ret_n), "name": f"#{order_no}-R1", "status": "CLOSED",
                            "createdAt": _iso(refund_at - timedelta(days=1)), "closedAt": _iso(refund_at),
                            "totalQuantity": sum(q for _, q in which),
                            "returnLineItems": {"nodes": [{
                                "__typename": "ReturnLineItem", "id": _gid("ReturnLineItem", ret_n * 10 + k),
                                "quantity": q, "returnReasonNote": "",
                                "returnReasonDefinition": {"handle": "size-too-small", "name": "Size was too small"},
                                "fulfillmentLineItem": {"lineItem": {"id": lines[j]["id"]}},
                            } for k, (j, q) in enumerate(which)]},
                        })
            if cod and financial == "PENDING" and fulfillment == "FULFILLED":
                financial = "PAID"
            attrs: list[dict] = []
            if rng.random() < 0.72:
                ad = rng.choice(["120211", "120212", "120213", "120214"])
                attrs += [
                    {"key": "utm_source", "value": "facebook"},
                    {"key": "utm_medium", "value": "paid"},
                    {"key": "utm_campaign", "value": rng.choice(["sale", "gifting", "retarget"])},
                    {"key": "utm_content", "value": f"{ad}{rng.randint(10, 19)}"},
                    {"key": "utm_term", "value": f"{ad}0{rng.randint(1, 4)}"},
                ]
            attrs.append({"key": "cart_token", "value": f"c{order_no:06d}"})
            customer_n = rng.randint(1, 2600)
            for ln in lines:
                ln.pop("_net")
                ln.pop("_tax")
            orders.append({
                "id": order_id,
                "legacyResourceId": str(gid),
                "name": f"#{order_no}",
                "createdAt": _iso(created),
                "processedAt": _iso(created),
                "updatedAt": _iso(updated),
                "cancelledAt": _iso(cancelled_at) if cancelled_at else None,
                "cancelReason": cancel_reason,
                "closedAt": None,
                "test": is_test,
                "displayFinancialStatus": financial,
                "displayFulfillmentStatus": fulfillment,
                "currencyCode": "INR",
                "presentmentCurrencyCode": "INR",
                "taxesIncluded": True,
                "sourceName": "web",
                "paymentGatewayNames": ["Cash on Delivery (COD)"] if cod else ["GoKwik UPI"],
                "tags": [],
                "discountCodes": ["SAVE10"] if discount else [],
                "subtotalPriceSet": _money(subtotal),
                "currentSubtotalPriceSet": _money(current_subtotal),
                "totalDiscountsSet": _money(discount),
                "currentTotalDiscountsSet": _money(round(discount - refunded_discount, 2)),
                "totalTaxSet": _money(tax),
                "currentTotalTaxSet": _money(current_tax),
                "totalShippingPriceSet": _money(shipping),
                "currentShippingPriceSet": _money(shipping - refunded_shipping),
                "totalPriceSet": _money(subtotal + shipping),
                "currentTotalPriceSet": _money(round(current_subtotal + shipping - refunded_shipping, 2)),
                "totalRefundedSet": _money(refunded),
                "totalRefundedShippingSet": _money(refunded_shipping),
                "customAttributes": attrs,
                "customer": {"id": _gid("Customer", 7_100_000_000 + customer_n)},
                "lineItems": {"nodes": lines},
                "shippingLines": {"nodes": shipping_lines},
                "refunds": refunds,
                "returns": {"nodes": returns},
            })
    orders.sort(key=lambda o: (o["updatedAt"], o["id"]))
    return tuple(orders)


@lru_cache(maxsize=1)
def fixture_customers() -> tuple[dict, ...]:
    seen: dict[str, dict] = {}
    for o in sorted(fixture_orders(), key=lambda o: o["createdAt"]):
        cid = o["customer"]["id"]
        c = seen.get(cid)
        if c is None:
            created = datetime.fromisoformat(o["createdAt"].replace("Z", "+00:00")) - timedelta(minutes=5)
            c = seen[cid] = {"id": cid, "legacyResourceId": cid.rsplit("/", 1)[1], "createdAt": _iso(created),
                             "updatedAt": o["createdAt"], "numberOfOrders": "0"}
        c["numberOfOrders"] = str(int(c["numberOfOrders"]) + 1)
        c["updatedAt"] = max(c["updatedAt"], o["createdAt"])
    return tuple(sorted(seen.values(), key=lambda c: (c["updatedAt"], c["id"])))


def fixture_locations() -> list[dict]:
    def loc(n: int, name: str, online: bool, city: str, zip_: str) -> dict:
        return {"id": _gid("Location", n), "legacyResourceId": str(n), "name": name, "isActive": True,
                "fulfillsOnlineOrders": online, "hasActiveInventory": True,
                "createdAt": _iso(_CREATED), "updatedAt": _iso(_CREATED), "deactivatedAt": None,
                "address": {"city": city, "province": "Karnataka", "provinceCode": "KA", "countryCode": "IN", "zip": zip_}}
    return [loc(_WAREHOUSE, "Warehouse Bengaluru", True, "Bengaluru", "560068"),
            loc(_STORE, "Store Indiranagar", False, "Bengaluru", "560038")]


def fixture_inventory() -> list[dict]:
    """Inventory items x locations. Deterministic quantities, with a sold-out bestseller
    (Silk Saree), an oversold CONTINUE variant (negative available) and an untracked store."""
    rng = random.Random(46)
    out = []
    for p in fixture_products():
        for v in p["variants"]["nodes"]:
            ii = v["inventoryItem"]
            levels = []
            for loc in (_WAREHOUSE, _STORE):
                if loc == _STORE and p["legacyResourceId"].endswith(("3", "7")):
                    continue                                    # not stocked in the store
                on_hand = rng.randint(0, 60)
                committed = rng.randint(0, 5)
                if p["title"] == "Silk Saree" and loc == _WAREHOUSE:
                    on_hand, committed = 0, 0
                if p["title"] == "Festive Lehenga" and loc == _WAREHOUSE:
                    on_hand, committed = -3, 2
                levels.append({
                    "id": _gid("InventoryLevel", int(f"{ii['legacyResourceId'][-6:]}{str(loc)[-1]}")),
                    "updatedAt": _iso(FIXTURE_AS_OF - timedelta(hours=3)),
                    "location": {"id": _gid("Location", loc)},
                    "quantities": [{"name": "available", "quantity": on_hand - committed},
                                   {"name": "on_hand", "quantity": on_hand},
                                   {"name": "committed", "quantity": committed},
                                   {"name": "incoming", "quantity": 10 if on_hand <= 0 else 0}],
                })
            out.append({"id": ii["id"], "legacyResourceId": ii["legacyResourceId"], "sku": v["sku"], "tracked": True,
                        "updatedAt": _iso(FIXTURE_AS_OF - timedelta(hours=3)), "inventoryLevels": {"nodes": levels}})
    return out


def fixture_delivery_profiles() -> list[dict]:
    def method(n: int, name: str, price: float, conds: list[tuple[str, str, float]]) -> dict:
        return {"id": _gid("DeliveryMethodDefinition", n), "name": name, "active": True,
                "rateProvider": {"__typename": "DeliveryRateDefinition", "id": _gid("DeliveryRateDefinition", n), "price": _v2(price)},
                "methodConditions": [{"field": f, "operator": op, "conditionCriteria": {"__typename": "MoneyV2", **_v2(v)}}
                                     for f, op, v in conds]}
    return [{
        "id": _gid("DeliveryProfile", 81_000_000_001), "name": "General profile", "default": True,
        "profileLocationGroups": [{
            "locationGroup": {"id": _gid("DeliveryLocationGroup", 82_000_000_001)},
            "locationGroupZones": {
                "pageInfo": {"hasNextPage": False, "endCursor": None},
                "nodes": [{
                    "zone": {"id": _gid("DeliveryZone", 83_000_000_001), "name": "India"},
                    "methodDefinitions": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": [
                        method(84_000_000_001, "Standard", 79.0, [("TOTAL_PRICE", "LESS_THAN_OR_EQUAL_TO", 998.99)]),
                        method(84_000_000_002, "Free shipping", 0.0, [("TOTAL_PRICE", "GREATER_THAN_OR_EQUAL_TO", 999.0)]),
                    ]},
                }],
            },
        }],
    }]


def fixture_discounts() -> list[dict]:
    return [{
        "id": _gid("DiscountAutomaticNode", 91_000_000_001),
        "discount": {"__typename": "DiscountAutomaticFreeShipping", "title": "Free shipping over Rs 1,499",
                     "status": "ACTIVE", "startsAt": "2026-08-01T00:00:00Z", "endsAt": None,
                     "minimumRequirement": {"__typename": "DiscountMinimumSubtotal", "greaterThanOrEqualToSubtotal": _v2(1499.0)},
                     "maximumShippingPrice": None},
    }]


def _discount(n: int, kind: str, title: str, created: str, updated: str, *, status: str = "ACTIVE",
              used: int = 0, codes: list[tuple[str, int]] | None = None, codes_count: int | None = None,
              value: dict | None = None, usage_limit: int | None = None) -> dict:
    code = kind.startswith("DiscountCode")
    d: dict = {"__typename": kind, "title": title, "status": status, "createdAt": created, "updatedAt": updated,
               "startsAt": created, "endsAt": None, "asyncUsageCount": used, "discountClasses": ["ORDER"]}
    if not kind.endswith("App"):
        d["summary"] = title
    if code:
        cs = codes or []
        d.update(usageLimit=usage_limit, appliesOncePerCustomer=False,
                 codesCount={"count": codes_count if codes_count is not None else len(cs), "precision": "EXACT"},
                 codes={"nodes": [{"code": c, "asyncUsageCount": u} for c, u in cs]})
    if value is not None:
        d["customerGets"] = {"value": value}
    return {"id": _gid("DiscountCodeNode" if code else "DiscountAutomaticNode", n), "discount": d}


def fixture_all_discounts() -> list[dict]:
    """Every discount of the store (the `discounts` stream), sorted by updatedAt like Shopify.
    SAVE10 is the code the fixture orders use; 12-Sep has a burst of five 100%-off codes made
    in one afternoon (what the fraud watch is for)."""
    def pct(x: float) -> dict:
        return {"__typename": "DiscountPercentage", "percentage": x}
    out = [
        _discount(92_000_000_001, "DiscountCodeBasic", "SAVE10", "2026-05-20T06:00:00Z", "2026-09-20T10:00:00Z",
                  used=180, codes=[("SAVE10", 180)], value=pct(0.1)),
        _discount(92_000_000_002, "DiscountCodeBasic", "FLAT200", "2026-08-02T05:30:00Z", "2026-08-02T05:30:00Z",
                  used=12, codes=[("FLAT200", 12)],
                  value={"__typename": "DiscountAmount", "amount": _v2(200.0), "appliesOnEachItem": False}),
        _discount(92_000_000_003, "DiscountCodeBxgy", "B2G1 festive", "2026-09-01T04:00:00Z", "2026-09-05T04:00:00Z",
                  status="EXPIRED", used=9, codes=[("B2G1", 9)]),
        _discount(92_000_000_004, "DiscountCodeFreeShipping", "SHIPFREE", "2026-09-03T08:00:00Z", "2026-09-03T08:00:00Z",
                  used=4, codes=[("SHIPFREE", 4)]),
        _discount(92_000_000_005, "DiscountCodeBasic", "Influencer codes", "2026-09-08T09:00:00Z", "2026-09-08T09:00:00Z",
                  used=31, codes=[(f"INF{i:03d}", 5 - i % 5) for i in range(5)], codes_count=40, value=pct(0.15)),
        _discount(92_000_000_006, "DiscountCodeApp", "Loyalty reward", "2026-09-10T07:00:00Z", "2026-09-10T07:00:00Z",
                  used=3, codes=[("LOYAL50", 3)]),
        _discount(91_000_000_001, "DiscountAutomaticFreeShipping", "Free shipping over Rs 1,499",
                  "2026-08-01T00:00:00Z", "2026-08-01T00:00:00Z", used=410),
        _discount(91_000_000_002, "DiscountAutomaticBasic", "5% off prepaid", "2026-09-15T03:00:00Z",
                  "2026-09-15T03:00:00Z", used=22, value=pct(0.05)),
    ]
    for i in range(5):                                         # the 12-Sep burst
        at = f"2026-09-12T10:{10 + i * 7:02d}:00Z"
        out.append(_discount(92_000_000_100 + i, "DiscountCodeBasic", f"STAFF100-{i + 1}", at, at,
                             used=1 if i < 3 else 0, codes=[(f"STAFF100-{i + 1}", 1 if i < 3 else 0)],
                             value=pct(1.0), usage_limit=1))
    return sorted(out, key=lambda x: (x["discount"]["updatedAt"], x["id"]))


REFUND_POLICY_HTML = ("<h2>Returns &amp; refunds</h2><p>We accept returns within <strong>7 days</strong> of delivery. "
                      "Items must be unused, with tags.</p><p>Refunds reach the original payment method within "
                      "5-7 business days of the return reaching us.</p>")


def fixture_shop_policies() -> list[dict]:
    def pol(n: int, kind: str, title: str, body: str) -> dict:
        return {"id": _gid("ShopPolicy", n), "type": kind, "title": title, "body": body,
                "url": f"https://{FIXTURE_SHOP}/policies/{n}", "createdAt": "2026-04-01T00:00:00Z",
                "updatedAt": "2026-08-15T00:00:00Z"}
    return [pol(93_000_000_001, "REFUND_POLICY", "Refund policy", REFUND_POLICY_HTML),
            pol(93_000_000_002, "SHIPPING_POLICY", "Shipping policy", "<p>Orders ship in 1-2 days.</p>")]


def fixture_return_profiles() -> list[dict]:
    """Admin API 2026-10 return rules: the default profile accepts returns for 7 days."""
    return [{"id": _gid("ReturnPolicyProfile", 94_000_000_001), "name": None, "default": True,
             "updatedAt": "2026-08-15T00:00:00Z",
             "returnRules": {"canAcceptReturns": True, "returnWindowDays": 7, "returnWindowStartingFrom": "DELIVERY"}}]


# -- store visits (ShopifyQL sessions) -------------------------------------------------------
# Shaped after the audit of a GoKwik store: ~1% of human sessions order, ~9% add to cart,
# Shopify's "completed checkout" only sees a sliver of orders (GoKwik takes the checkout),
# a few percent of bots every day and one scraper week in August.
_LANDINGS = [("home", "/", 30), ("product", "/products/silk-saree", 22), ("product", "/products/cotton-kurta", 14),
             ("collection", "/collections/festive", 12), ("product", "/products/festive-lehenga", 9),
             ("other", "/pages/gifting", 3)]
_UTMS = [(("facebook", "paid", "sale", "12021115", "1202110"), 40), (("facebook", "paid", "gifting", "12021213", "1202120"), 18),
         (("ig", "social", "link_in_bio", None, None), 12), (("google", "product_sync", None, None, None), 10),
         ((None, None, None, None, None), 20)]
_CHANNELS = [(("social", "instagram.com", "facebook", "paid"), 45), (("social", "facebook.com", "facebook", "paid"), 13),
             (("social", "instagram.com", "ig", "social"), 12), (("search", "google.com", "google", "product_sync"), 10),
             (("direct", None, None, None), 18), (("email", None, None, None), 2)]
_DEVICES = [("mobile", 88), ("desktop", 12)]
_HOUR_W = [1, 1, 1, 1, 1, 1, 2, 3, 4, 5, 6, 6, 6, 6, 6, 6, 6, 7, 8, 9, 10, 9, 6, 3]


def _apportion(total: int, weights: list[float]) -> list[int]:
    """Split an integer total by weights (largest remainder): the parts add up exactly."""
    w = sum(weights) or 1
    raw = [total * x / w for x in weights]
    out = [int(r) for r in raw]
    for i in sorted(range(len(raw)), key=lambda i: (out[i] - raw[i], i))[:total - sum(out)]:
        out[i] += 1
    return out


@lru_cache(maxsize=1)
def fixture_sessions() -> dict[str, dict]:
    """Per shop-local day: the human funnel, bots, and its hourly / landing / channel splits."""
    orders_by_day: dict[str, int] = {}
    for o in fixture_orders():
        d = datetime.fromisoformat(o["createdAt"].replace("Z", "+00:00")).astimezone(_IST).date().isoformat()
        orders_by_day[d] = orders_by_day.get(d, 0) + 1
    out: dict[str, dict] = {}
    for d, n_orders in sorted(orders_by_day.items()):
        rng = random.Random(f"sessions-{d}")
        sessions = round(n_orders / rng.uniform(0.009, 0.013))
        carts = round(sessions * rng.uniform(0.08, 0.10))
        checkout = round(carts * rng.uniform(0.45, 0.55))
        completed = round(n_orders * 0.03)                       # GoKwik: Shopify sees ~3% of orders
        day = date_cls.fromisoformat(d)
        bots = round(sessions * 0.03) + (20000 if day.month == 8 and 3 <= day.day <= 9 else 0)
        funnel = [sessions, carts, checkout, completed]
        rec = {"funnel": funnel, "pageviews": round(sessions * rng.uniform(2.2, 3.0)),
               "bounce_rate": round(rng.uniform(0.38, 0.5), 4), "all_sessions": sessions + bots}
        # Hours: a session crossing an hour counts in both, so the hours add up to ~4% more.
        rec["hourly"] = [list(x) for x in zip(*[_apportion(round(v * 1.04), _HOUR_W) for v in funnel])]
        combos = [((lt, lp) + utm, lw * uw) for lt, lp, lw in _LANDINGS for utm, uw in _UTMS]
        rec["landing"] = [(k, list(v)) for k, v in zip([c for c, _ in combos],
                          zip(*[_apportion(x, [w for _, w in combos]) for x in funnel]))]
        chans = [(ch + (dev,), cw * dw) for ch, cw in _CHANNELS for dev, dw in _DEVICES]
        rec["channel"] = [(k, list(v)) for k, v in zip([c for c, _ in chans],
                          zip(*[_apportion(x, [w for _, w in chans]) for x in funnel]))]
        out[d] = rec
    return out


_SQL_FUNNEL = ["sessions", "sessions_with_cart_additions", "sessions_that_reached_checkout", "sessions_that_completed_checkout"]
_SQL_COLUMNS = set(_SQL_FUNNEL) | {"pageviews", "bounce_rate", "online_store_visitors"}
_SQL_FLAGS = ["session_viewed_product", "session_viewed_collection", "session_searched",
              "session_added_product_to_cart", "session_started_checkout", "session_completed_checkout"]


def _visitors(rec: "dict | None") -> int:
    return round(rec["funnel"][0] * 0.9) if rec else 0


def fixture_flags(rec: "dict | None") -> list[tuple[tuple[bool, ...], int]]:
    """A day's sessions by the steps they took (the flags partition), consistent with its funnel:
    cart sessions, checkout sessions and completed sessions add up to the day's funnel."""
    if not rec:
        return []
    s, c, k, m = rec["funnel"]
    browse = s - c
    searched = round(browse * 0.08)
    viewed = round(browse * 0.6) - searched
    T, F = True, False
    out = [((T, F, F, T, T, T), m), ((T, F, F, T, T, F), k - m), ((T, T, F, T, F, F), c - k),
           ((T, F, T, F, F, F), searched), ((T, F, F, F, F, F), viewed),
           ((F, F, F, F, F, F), browse - searched - viewed)]
    return [(f, n) for f, n in out if n > 0]


_SEARCH_COLUMNS = ["sessions_with_searches", "search_sessions_with_clicks", "search_sessions_with_cart_additions",
                   "search_sessions_that_completed_checkout"]
_VITALS_COLUMNS = ["page_loads", "lcp_p50_ms", "lcp_p75_ms", "lcp_p90_ms", "inp_p50_ms", "inp_p75_ms", "inp_p90_ms"]
_OTHER = re.compile(r"^FROM (?P<ds>search_conversions|web_performance) SHOW (?P<show>[\w, ]+?)(?: GROUP BY (?P<group>[\w, ]+?))?"
                    r" TIMESERIES day SINCE (?P<since>\d{4}-\d{2}-\d{2}) UNTIL (?P<until>\d{4}-\d{2}-\d{2})$")


def _answer_other(q: str, unknown: frozenset) -> "dict | None":
    """search_conversions by day, web_performance by day x device_type (the fixture's numbers
    are derived from the day's sessions, deterministic)."""
    m = _OTHER.match(q.strip())
    if not m:
        return None
    show = [c.strip() for c in m["show"].split(",")]
    group = [c.strip() for c in (m["group"] or "").split(",") if c.strip()]
    known = _SEARCH_COLUMNS if m["ds"] == "search_conversions" else _VITALS_COLUMNS
    bad = [c for c in show if c not in known or c in unknown]
    if bad or (m["ds"] == "web_performance" and group != ["device_type"]) or (m["ds"] == "search_conversions" and group):
        return {"parseErrors": [f"Column '{(bad or group)[0]}' is not supported in dataset '{m['ds']}'"], "tableData": None}
    lo, hi = date_cls.fromisoformat(m["since"]), date_cls.fromisoformat(m["until"])
    hi = min(hi, FIXTURE_AS_OF.astimezone(_IST).date())
    data = fixture_sessions()
    rows: list[dict] = []
    d = lo
    while d <= hi:
        rec = data.get(d.isoformat())
        if m["ds"] == "search_conversions":
            w = round(rec["funnel"][0] * 0.08) if rec else 0
            v = dict(zip(_SEARCH_COLUMNS, [w, round(w * 0.6), round(w * 0.15), 0]))
            rows.append({"day": d.isoformat(), **{c: v[c] for c in show}})
        elif rec:
            for dev, share, lcp, inp in (("Mobile", 0.9, 800, 80), ("Desktop", 0.1, 650, 30)):
                v = dict(zip(_VITALS_COLUMNS, [round(rec["pageviews"] * share), lcp, round(lcp * 1.7), round(lcp * 2.8),
                                                inp, inp * 2, round(inp * 3.6)]))
                rows.append({"day": d.isoformat(), "device_type": dev, **{c: v[c] for c in show}})
        d += timedelta(days=1)
    names = ["day"] + group + show
    return {"parseErrors": [], "tableData": {"columns": [{"name": n, "dataType": "INTEGER"} for n in names], "rows": rows}}
_SQL_DIMS = {"landing": ["landing_page_type", "landing_page_path", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"],
             "channel": ["referrer_source", "referrer_domain", "utm_source", "utm_medium", "session_device_type"]}
_SQL = re.compile(r"^FROM sessions SHOW (?P<show>[\w, ]+?)(?: WHERE (?P<where>.+?))?(?: GROUP BY (?P<group>[\w, ]+?))?"
                  r"(?: TIMESERIES (?P<ts>day|hour))? SINCE (?P<since>\d{4}-\d{2}-\d{2}) UNTIL (?P<until>\d{4}-\d{2}-\d{2})"
                  r"(?: ORDER BY sessions DESC)?(?: LIMIT (?P<limit>\d+))?$")


def answer_shopifyql(q: str, unknown: frozenset = frozenset()) -> dict:
    """The fixture's ShopifyQL engine: just enough of the language for shopifyql.py."""
    other = _answer_other(q, unknown)
    if other is not None:
        return other
    m = _SQL.match(q.strip())
    if not m:
        return {"parseErrors": [f"Syntax error near: {q[:60]}"], "tableData": None}
    show = [c.strip() for c in m["show"].split(",")]
    group = [c.strip() for c in (m["group"] or "").split(",") if c.strip()]
    bad = [c for c in show if c not in _SQL_COLUMNS or c in unknown] + [g for g in group if g in unknown]
    if bad:
        return {"parseErrors": [f"Column '{bad[0]}' does not exist in dataset 'sessions'"], "tableData": None}
    human = m["where"] == "human_or_bot_session = 'human'"
    if m["where"] and not human:
        return {"parseErrors": ["Unsupported WHERE in the fixture"], "tableData": None}
    lo, hi = date_cls.fromisoformat(m["since"]), date_cls.fromisoformat(m["until"])
    hi = min(hi, FIXTURE_AS_OF.astimezone(_IST).date())          # the store's "today": no rows after it
    data = fixture_sessions()
    rows: list[dict] = []

    def pick(funnel: list[int]) -> dict:
        return {c: x for c, x in zip(_SQL_FUNNEL, funnel) if c in show}

    d = lo
    while d <= hi:
        rec = data.get(d.isoformat())
        if m["ts"] == "day" and group == _SQL_FLAGS:
            for flags, n in fixture_flags(rec):
                rows.append({"day": d.isoformat(), **dict(zip(group, flags)), "sessions": n})
        elif not m["ts"] and not group and show == ["online_store_visitors"]:
            pass                                                   # a window's visitors: one row, below
        elif m["ts"] == "day" and not group:                         # TIMESERIES fills empty days with zeros
            v = pick(rec["funnel"] if rec else [0, 0, 0, 0])
            if not human and "sessions" in show:
                v["sessions"] = rec["all_sessions"] if rec else 0
            if "pageviews" in show:
                v["pageviews"] = rec["pageviews"] if rec else 0
            if "bounce_rate" in show:
                v["bounce_rate"] = rec["bounce_rate"] if rec else 0.0
            if "online_store_visitors" in show:
                v["online_store_visitors"] = _visitors(rec)
            rows.append({"day": d.isoformat(), **v})
        elif m["ts"] == "hour" and not group:
            # like Shopify (PilotStore, 9-Oct-2026): a shop-local hour is labelled by its UTC
            # instant, so an IST day's first hours carry the day before's date
            for h in range(24):
                at = datetime(d.year, d.month, d.day, h, tzinfo=_IST).astimezone(timezone.utc)
                rows.append({"hour": at.strftime("%Y-%m-%dT%H:%M:%SZ"),
                             **pick(rec["hourly"][h] if rec else [0, 0, 0, 0])})
        elif group and not m["ts"] and rec:
            kind = "landing" if group == _SQL_DIMS["landing"] else "channel" if group == _SQL_DIMS["channel"] else None
            if kind is None:
                return {"parseErrors": ["Unsupported GROUP BY in the fixture"], "tableData": None}
            for key, funnel in rec[kind]:
                if funnel[0]:
                    rows.append({**dict(zip(group, key)), **pick(funnel)})
        d += timedelta(days=1)
    if not m["ts"] and not group and show == ["online_store_visitors"]:
        # distinct visitors over the window: fewer than the days' sum (a visitor returns)
        total = sum(_visitors(data.get((lo + timedelta(days=i)).isoformat())) for i in range((hi - lo).days + 1))
        rows = [{"online_store_visitors": round(total * 0.8)}]
    if group and not m["ts"]:
        rows.sort(key=lambda r: -r["sessions"])
        rows = rows[:int(m["limit"] or 1000)]
    names = ([m["ts"]] if m["ts"] else []) + group + show
    return {"parseErrors": [], "tableData": {
        "columns": [{"name": n, "dataType": "INTEGER"} for n in names], "rows": rows}}


# -- the transport ---------------------------------------------------------------------
_RANGE = re.compile(r"updated_at:(>=|<=)'([^']+)'")
_OP = re.compile(r"^\s*(query|mutation)\s+(\w+)", re.M)
_ALIAS = re.compile(r'(\w+): order\(id: "([^"]+)"\) \{')


def _window(search: str | None) -> tuple[str, str]:
    lo, hi = "", "9999"
    for op, value in _RANGE.findall(search or ""):
        if op == ">=":
            lo = value
        else:
            hi = value
    return lo, hi


def _cursor(n: int) -> str:
    return base64.b64encode(str(n).encode()).decode()


def _offset(after: str | None) -> int:
    return int(base64.b64decode(after).decode()) if after else 0


def _page(items: list, first: int, after: str | None) -> dict:
    start = _offset(after)
    page = items[start:start + first]
    end = start + len(page)
    return {"pageInfo": {"hasNextPage": end < len(items), "endCursor": _cursor(end) if page else None}, "nodes": page}


def _strip(o: dict) -> dict:
    return json.loads(json.dumps(o))


class FixtureTransport:
    """Answers queries.py's documents from the fixture data. `deny_customer` makes it
    behave like a store whose app is not approved for protected customer data."""

    def __init__(self, deny_customer: bool = False, deny_shopifyql: bool = False,
                 shopifyql_unknown: frozenset = frozenset(), return_rules_unknown: bool = False):
        self.deny_customer = deny_customer
        # Like Admin API 2026-07: `returnPolicyProfiles` is not a field yet.
        self.return_rules_unknown = return_rules_unknown
        self.versions: list[tuple[str, str | None]] = []       # (operation, version override)
        # Like munim-rehearsal on 1-Oct-2026: read_reports granted, protected data level 2 not.
        self.deny_shopifyql = deny_shopifyql
        # Column / dimension names this "Shopify" does not know (parse errors).
        self.shopifyql_unknown = frozenset(shopifyql_unknown)
        self.shopifyql: list[str] = []                    # every ShopifyQL text asked
        self.calls: list[tuple[str, int]] = []        # (operation, requested cost)
        self._bulk: dict[str, list[str] | None] = {}
        self._bulk_status: dict[str, dict] = {}

    def sleep(self, seconds: float) -> None:
        self.calls.append(("sleep", 0))

    def download(self, url: str) -> Iterator[str]:
        lines = self._bulk.get(url.rsplit("/", 1)[-1])
        if lines is None:
            raise ConnectorError("Could not download Shopify's bulk export (HTTP 404)")
        yield from lines

    def execute(self, creds: Creds, query: str, variables: dict[str, Any], *, version: str | None = None) -> dict[str, Any]:
        if creds.account_ref != FIXTURE_SHOP:
            raise ConnectorError("Store not found — check the myshopify.com domain")
        if creds.secret != FIXTURE_TOKEN:
            raise ConnectorAuthError("Shopify rejected the access token")
        m = _OP.search(query)
        op = m.group(2) if m else "anonymous"
        cost = requested_cost(query, variables)
        self.calls.append((op, cost))
        self.versions.append((op, version))
        if cost > MAX_QUERY_COST:
            raise query_error([{"message": f"Query cost is {cost}, which exceeds the single query max cost limit ({MAX_QUERY_COST}).",
                                "extensions": {"code": "MAX_COST_EXCEEDED", "cost": cost, "maxCost": MAX_QUERY_COST}}])
        data = self._answer(op, query, variables, version)
        return {"data": data, "extensions": {"cost": {
            "requestedQueryCost": cost, "actualQueryCost": cost,
            "throttleStatus": {"maximumAvailable": 2000.0, "currentlyAvailable": 2000.0, "restoreRate": 100.0}}}}

    def _deny(self, path: list) -> None:
        raise query_error([{"message": "This app is not approved to access the Customer object. See "
                                       "https://shopify.dev/docs/apps/launch/protected-customer-data for more details.",
                            "extensions": {"code": "ACCESS_DENIED"}, "path": path}])

    def _answer(self, op: str, query: str, variables: dict[str, Any], version: str | None = None) -> Any:
        first = int(variables.get("first") or 50)
        after = variables.get("after")
        if op == "Shop":
            return {"shop": {"name": "Munim Demo Store", "myshopifyDomain": FIXTURE_SHOP,
                             "ianaTimezone": FIXTURE_TIMEZONE, "currencyCode": "INR"},
                    "currentAppInstallation": {"accessScopes": [{"handle": s} for s in _SCOPES]}}
        if op == "Orders":
            with_customer = "customer {" in query
            if with_customer and self.deny_customer:
                self._deny(["orders", "nodes", 0, "customer"])
            lo, hi = _window(variables.get("query"))
            matched = [o for o in fixture_orders() if lo <= o["updatedAt"] <= hi]
            page = _page(matched, first, after)
            page["nodes"] = [self._paged_order(o, with_customer) for o in page["nodes"]]
            return {"orders": page}
        if op == "OrderDetails":
            by_id = {o["id"]: o for o in fixture_orders()}
            out = {}
            for alias, oid in _ALIAS.findall(query):
                o = by_id.get(oid)
                if o is None:
                    out[alias] = None
                    continue
                block = query.split(f"{alias}: order(", 1)[1].split(f'order(id:', 1)[0]
                d: dict = {"id": oid}
                if "refunds(first:" in block:
                    d["refunds"] = _strip(o["refunds"])
                if "returns(first:" in block:
                    d["returns"] = {"nodes": _strip(o["returns"]["nodes"])}
                lm = re.search(r'lineItems\(first: (\d+), after: "([^"]+)"\)', block)
                if lm:
                    d["lineItems"] = _page(_strip(o["lineItems"]["nodes"]), int(lm.group(1)), lm.group(2))
                out[alias] = d
            return out
        if op == "BulkRun":
            return self._bulk_run(variables["query"])
        if op == "BulkStatus":
            return {"bulkOperation": self._bulk_status[variables["id"]]}
        if op == "Locations":
            return {"locations": _page(fixture_locations(), first, after)}
        if op == "DeliveryProfiles":
            return {"deliveryProfiles": _page([{"id": p["id"], "name": p["name"], "default": p["default"]}
                                               for p in fixture_delivery_profiles()], first, after)}
        if op == "DeliveryProfile":
            return {"deliveryProfile": next((p for p in fixture_delivery_profiles() if p["id"] == variables["id"]), None)}
        if op == "FreeShippingDiscounts":
            return {"discountNodes": _page(fixture_discounts(), first, after)}
        if op == "Discounts":
            lo, hi = _window(variables.get("query"))
            return {"discountNodes": _page([d for d in fixture_all_discounts() if lo <= d["discount"]["updatedAt"] <= hi],
                                           first, after)}
        if op == "ShopPolicies":
            return {"shop": {"shopPolicies": fixture_shop_policies()}}
        if op == "ReturnPolicyProfiles":
            if self.return_rules_unknown or version != "2026-10":
                raise query_error([{"message": "Field 'returnPolicyProfiles' doesn't exist on type 'QueryRoot'",
                                    "extensions": {"code": "undefinedField", "typeName": "QueryRoot",
                                                   "fieldName": "returnPolicyProfiles"}}])
            return {"returnPolicyProfiles": _page(fixture_return_profiles(), first, after)}
        if op == "Customers":
            if self.deny_customer:
                self._deny(["customers"])
            lo, hi = _window(variables.get("query"))
            return {"customers": _page([c for c in fixture_customers() if lo <= c["updatedAt"] <= hi], first, after)}
        if op == "ShopifyQL":
            if self.deny_shopifyql:
                raise query_error([{
                    "message": "Access denied for shopifyqlQuery field. Required access: `read_reports` access scope. "
                               "Also: Level 2 access to Customer data including name, address, phone, and email fields. "
                               "Please refer to protected customer data [requirements](https://shopify.dev/docs/apps/launch/protected-customer-data).",
                    "extensions": {"code": "ACCESS_DENIED"}, "path": ["shopifyqlQuery"]}])
            self.shopifyql.append(variables["q"])
            # like Shopify: the session-step dimensions exist from API 2026-10 only
            unknown = self.shopifyql_unknown
            if (version or "2026-07") < "2026-10":
                unknown = unknown | frozenset(_SQL_FLAGS)
            return {"shopifyqlQuery": answer_shopifyql(variables["q"], unknown)}
        raise ConnectorError("fixture store: unsupported query")

    @staticmethod
    def _paged_order(o: dict, with_customer: bool) -> dict:
        from . import queries
        o = _strip(o)
        if not with_customer:
            o.pop("customer", None)
        o["lineItems"] = _page(o["lineItems"]["nodes"], queries.LINES_PER_ORDER, None)
        o["shippingLines"] = {"nodes": o["shippingLines"]["nodes"][:queries.SHIPPING_LINES_PER_ORDER]}
        o["refunds"] = [{k: v for k, v in r.items() if k != "refundLineItems"} for r in o["refunds"][:queries.REFUNDS_PER_ORDER]]
        o["returns"] = {"nodes": [{"id": r["id"]} for r in o["returns"]["nodes"][:queries.RETURNS_PER_ORDER]]}
        return o

    def _bulk_run(self, inner: str) -> dict:
        op_id = f"gid://shopify/BulkOperation/{len(self._bulk) + 1}"
        key = op_id.rsplit("/", 1)[-1]
        q = re.search(r'\(query: "([^"]*)"\)', inner)
        lo, hi = _window(q.group(1) if q else None)
        lines: list[dict] = []
        status = {"id": op_id, "status": "COMPLETED", "errorCode": None, "objectCount": "0",
                  "url": f"fixture://bulk/{key}", "partialDataUrl": None}
        root = re.search(r"\{\s*(\w+)", inner).group(1)
        if root == "orders":
            if "customer {" in inner and self.deny_customer:
                status.update(status="FAILED", errorCode="ACCESS_DENIED", url=None)
            else:
                for o in sorted((o for o in fixture_orders() if lo <= o["updatedAt"] <= hi), key=lambda o: o["id"]):
                    o = _strip(o)
                    head = {k: v for k, v in o.items() if k not in ("lineItems", "shippingLines", "returns")}
                    if "customer {" not in inner:
                        head.pop("customer", None)
                    head["shippingLine"] = (o["shippingLines"]["nodes"] or [None])[0]
                    head["refunds"] = [{k: v for k, v in r.items() if k != "refundLineItems"} for r in o["refunds"]]
                    lines.append(head)
                    lines += [{**li, "__parentId": o["id"]} for li in o["lineItems"]["nodes"]]
                    lines += [{"id": r["id"], "__parentId": o["id"]} for r in o["returns"]["nodes"]]
        elif root == "products":
            for p in fixture_products():
                p = _strip(p)
                vs = p.pop("variants")["nodes"]
                lines.append(p)
                lines += [{**v, "__parentId": p["id"]} for v in vs]
        elif root == "inventoryItems":
            for it in fixture_inventory():
                levels = it.pop("inventoryLevels")["nodes"]
                lines.append(it)
                lines += [{**lv, "__parentId": it["id"]} for lv in levels]
        elif root == "customers":
            if self.deny_customer:
                status.update(status="FAILED", errorCode="ACCESS_DENIED", url=None)
            else:
                lines = [_strip(c) for c in fixture_customers() if lo <= c["updatedAt"] <= hi]
        else:
            raise ConnectorError("fixture store: unsupported bulk query")
        status["objectCount"] = str(len(lines))
        if not lines and status["status"] == "COMPLETED":
            status["url"] = None
        self._bulk[key] = [json.dumps(x) for x in lines]
        self._bulk_status[op_id] = status
        return {"bulkOperationRunQuery": {"bulkOperation": {"id": op_id, "status": "CREATED"}, "userErrors": []}}
