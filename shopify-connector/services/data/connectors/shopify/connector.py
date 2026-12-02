"""Shopify adapter: test / discover / pull / normalise.

Streams (docs/architecture/canonical-tables.md lists the tables each one feeds):

| stream           | mode         | how it is read                                              |
|------------------|--------------|-------------------------------------------------------------|
| orders           | incremental  | full history by bulk export, then pages by updatedAt        |
| products         | full_refresh | bulk export (products + variants + inventory items)         |
| locations        | full_refresh | pages                                                       |
| inventory_levels | snapshot     | bulk export (inventory items x locations), one per day      |
| shipping_config  | snapshot     | delivery profiles + free-shipping discounts, one per day    |
| customers        | incremental  | ids and order counts only: bulk export, then pages          |
| sessions         | window       | ShopifyQL `sessions` aggregates (shopifyql.py), last 3 days  |
| discounts        | incremental  | every discount (code and automatic), pages by updatedAt      |
| shop_policies    | snapshot     | refund policy text + return rules (2026-10), one per day    |

discounts needs read_discounts and shop_policies read_legal_policies. A store that has not
granted them gets the stream skipped with a plain-words `notes.access` (SCOPE_NOTES), which
"Needs attention" shows; the rest of the sync is unaffected.

Cadence (`every_hours`, read by the API scheduler): orders and sessions every 6 hours (what a
merchant looks at during the day), everything else daily.
"""
from __future__ import annotations

import re
import time
from datetime import datetime, timedelta, timezone
from typing import Iterator, Literal, Mapping
from zoneinfo import ZoneInfo

from ..base import (ConnectorAccessDenied, ConnectorCostError, ConnectorError, ConnectorStreamUnavailable,
                    ConnectorThrottled, Creds, RawBatch, StreamSpec, TestResult)
import settling

from . import bulk, normalise, queries, shopifyql
from .client import HttpTransport, Transport, normalise_shop_domain
from .cost import MAX_QUERY_COST, largest_page, requested_cost
from .fixture import FIXTURE_SHOP, FixtureTransport

REQUIRED_SCOPES = ["read_orders"]
# Without read_all_orders Shopify only returns the last 60 days of orders.
RECOMMENDED_SCOPES = ["read_all_orders"]
# What a missing scope costs, in the merchant's words (sync.py puts it in notes.access).
SCOPE_NOTES = {
    "read_discounts": ("Shopify has not given the app permission to read discounts (read_discounts), so "
                       "discount codes created per day are not tracked. Approving the app's updated "
                       "permissions in Shopify admin starts it."),
    "read_legal_policies": ("Shopify has not given the app permission to read the store's policies "
                            "(read_legal_policies), so the return window cannot be read from the refund policy "
                            "and recent orders use the standard 15-day settling window. Approving the app's "
                            "updated permissions in Shopify admin starts it."),
}

_ORDER_DATES = {"orders": "order_date", "order_lines": "order_date", "order_discounts": "order_date",
                "shipping_lines": "order_date", "refunds": "refund_date", "refund_lines": "refund_date",
                "returns": "return_date", "return_lines": "return_date"}

_DISCOUNT_DATES = {"discounts": "created_date", "discount_codes": "created_date"}
_POLICY_DATES = {"shop_policies": "snapshot_date", "return_rules": "snapshot_date"}

_SESSION_DATES = {"sessions_daily": "day", "sessions_hourly": "day", "sessions_landing_daily": "day",
                  "sessions_channel_daily": "day", "sessions_flags_daily": "day", "search_funnel_daily": "day",
                  "web_vitals_daily": "day", "visitors_windows": "window_end"}

STREAMS = [
    # settling_days labels figures as "still settling"; overlap_days is what a pull re-reads.
    # orders settle 15 days by default (settling.py: per-tenant config > return policy > this);
    # pulled by updated_at, so a change after the window still lands
    StreamSpec(name="orders", primary_key=["id"], cursor_field="updated_at",
               settling_days=settling.DEFAULTS["shopify/orders"],
               canonical=list(_ORDER_DATES), date_columns=_ORDER_DATES, mode="incremental",
               overlap_days=2, backfill_days=None, version=2, scopes=("read_orders",), every_hours=6),
    StreamSpec(name="products", primary_key=["id"], cursor_field="pulled_at", settling_days=0,
               canonical=["products", "variants"], mode="full_refresh", scopes=("read_products",)),
    StreamSpec(name="locations", primary_key=["id"], cursor_field="pulled_at", settling_days=0,
               canonical=["locations"], mode="full_refresh", scopes=("read_locations",)),
    StreamSpec(name="inventory_levels", primary_key=["id"], cursor_field="pulled_at", settling_days=0,
               canonical=["inventory_level_snapshot"], date_columns={"inventory_level_snapshot": "snapshot_date"},
               mode="snapshot", scopes=("read_inventory",)),
    StreamSpec(name="shipping_config", primary_key=["id"], cursor_field="pulled_at", settling_days=0,
               canonical=["shipping_rules"], date_columns={"shipping_rules": "snapshot_date"},
               mode="snapshot", scopes=("read_shipping",)),
    StreamSpec(name="customers", primary_key=["id"], cursor_field="updated_at", settling_days=0,
               canonical=["customers"], date_columns={"customers": "created_date"}, mode="incremental",
               overlap_days=2, backfill_days=None, scopes=("read_customers",)),
    # Store visits: Shopify restates recent days (late events, bot reclassification), so every
    # pull re-reads the last 3 whole days and today; settling labels those days provisional.
    StreamSpec(name="sessions", primary_key=["key"], cursor_field="day", settling_days=3,
               canonical=list(_SESSION_DATES), date_columns=_SESSION_DATES, mode="window",
               overlap_days=3, backfill_days=365, scopes=("read_reports",), every_hours=6),
    # Discounts change after creation (status, usage, edits): pulled by updatedAt. Usage counts
    # are as of the discount's last update (Shopify may not bump updatedAt on a use); codes used
    # per day come from orders (order_discounts), not from here.
    StreamSpec(name="discounts", primary_key=["id"], cursor_field="updated_at", settling_days=0,
               canonical=list(_DISCOUNT_DATES), date_columns=_DISCOUNT_DATES, mode="incremental",
               overlap_days=2, backfill_days=None, scopes=("read_discounts",)),
    # The store's own policies, one snapshot a day: settling.py reads its return window.
    StreamSpec(name="shop_policies", primary_key=["id"], cursor_field="pulled_at", settling_days=0,
               canonical=list(_POLICY_DATES), date_columns=_POLICY_DATES, mode="snapshot",
               scopes=("read_legal_policies",)),
]

# A window longer than this is read by bulk export rather than pages.
BULK_AFTER_DAYS = 30
BATCH = 250                      # records per RawBatch handed to the pipeline
DETAIL_BUDGET = 900              # requested-cost budget of one order_details query
MAX_DETAIL_ALIASES = 25
# Seconds a sessions pull may spend on the partitions after the day totals (the API waits
# 45 minutes for a pull, and an OAuth access token lives an hour).
SESSIONS_TIME_BUDGET = 20 * 60

_TZ = re.compile(r"^[A-Za-z_]+(?:/[A-Za-z0-9_+-]+){0,2}$|^UTC$")
CUSTOMER_DENIED = ("Shopify did not share customer ids (protected customer data is not approved for "
                   "this app): orders are kept without a customer id, so repeat purchase cannot be computed")


def _ts(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _search(since: datetime | None, until: datetime) -> str:
    s = f"updated_at:<='{_ts(until)}'"
    return f"updated_at:>='{_ts(since)}' AND {s}" if since else s


def _mentions_customer(e: ConnectorAccessDenied) -> bool:
    return any("customer" in str(part).lower() for path in e.paths for part in path) or "customer" in str(e).lower()


def _chunks(items: list, n: int) -> Iterator[list]:
    for i in range(0, len(items), n):
        yield items[i:i + n]


ORDERS_PAGE = largest_page(queries.orders(True), {})
LOCATIONS_PAGE = largest_page(queries.LOCATIONS, {})
PROFILES_PAGE = 25
DISCOUNTS_PAGE = largest_page(queries.FREE_SHIPPING_DISCOUNTS, {})
CUSTOMERS_PAGE = largest_page(queries.CUSTOMERS, {})
ALL_DISCOUNTS_PAGE = largest_page(queries.DISCOUNTS, {})
RETURN_PROFILES_PAGE = largest_page(queries.RETURN_POLICY_PROFILES, {}, cap=50)


class ShopifyConnector:
    source = "shopify"
    auth_kind: Literal["oauth", "api_key"] = "api_key"   # custom-app token for v1; OAuth writes the same Creds
    SCOPE_NOTES = SCOPE_NOTES                             # read by sync.py when a stream's scope is missing

    def __init__(self, transport: Transport | None = None, fixture: Transport | None = None):
        self._http = transport or HttpTransport()
        self._fixture = fixture or FixtureTransport()

    def _transport(self, creds: Creds) -> Transport:
        return self._fixture if creds.account_ref == FIXTURE_SHOP else self._http

    def _creds(self, creds: Creds) -> Creds:
        return Creds(account_ref=normalise_shop_domain(creds.account_ref), secret=creds.secret)

    # -- test ------------------------------------------------------------------
    def test(self, creds: Creds) -> TestResult:
        creds = self._creds(creds)
        body = self._transport(creds).execute(creds, queries.SHOP, {})
        data = body.get("data") or {}
        shop = data.get("shop") or {}
        scopes = sorted(s["handle"] for s in ((data.get("currentAppInstallation") or {}).get("accessScopes") or []))
        missing = [s for s in REQUIRED_SCOPES if s not in scopes]
        return TestResult(
            ok=not missing,
            account_name=shop.get("name"),
            account_ref=shop.get("myshopifyDomain") or creds.account_ref,
            timezone=shop.get("ianaTimezone"),
            currency=shop.get("currencyCode"),
            scopes=scopes,
            missing_scopes=missing + [s for s in RECOMMENDED_SCOPES if s not in scopes],
            # read_orders alone only returns orders created in the last 60 days.
            history_days=None if "read_all_orders" in scopes else 60,
            error=None if not missing else f"The app token is missing scope(s): {', '.join(missing)}",
        )

    # -- discover --------------------------------------------------------------
    def discover(self, creds: Creds) -> list[StreamSpec]:
        return list(STREAMS)

    # -- pull ------------------------------------------------------------------
    def pull(self, creds: Creds, stream: str, since: datetime | None, until: datetime,
             windows_read: Mapping[str, str] | None = None) -> Iterator[RawBatch]:
        creds = self._creds(creds)
        t = self._transport(creds)
        if stream == "orders":
            return self._orders(creds, t, since, until)
        if stream == "products":
            return self._bulk_stream(creds, t, queries.BULK_PRODUCTS, {"gid://shopify/ProductVariant/": "variants"})
        if stream == "inventory_levels":
            return self._bulk_stream(creds, t, queries.BULK_INVENTORY, {"gid://shopify/InventoryLevel/": "inventoryLevels"})
        if stream == "locations":
            return self._paged(creds, t, queries.LOCATIONS, "locations", LOCATIONS_PAGE, {})
        if stream == "shipping_config":
            return self._shipping(creds, t)
        if stream == "customers":
            return self._customers(creds, t, since, until)
        if stream == "sessions":
            return self._sessions(creds, t, since, until, windows_read)
        if stream == "discounts":
            return self._discounts(creds, t, since, until)
        if stream == "shop_policies":
            return self._policies(creds, t)
        raise ConnectorError(f"unknown stream {stream!r}")

    # Generic paging over one root connection; shrinks the page on MAX_COST_EXCEEDED.
    def _pages(self, creds: Creds, t: Transport, doc: str, root: str, first: int, variables: dict) -> Iterator[list[dict]]:
        after = None
        while True:
            try:
                body = t.execute(creds, doc, {**variables, "first": first, "after": after})
            except ConnectorCostError:
                if first == 1:
                    raise
                first = max(1, first // 2)
                continue
            conn = (body.get("data") or {}).get(root) or {}
            nodes = conn.get("nodes") or []
            if nodes:
                yield nodes
            page = conn.get("pageInfo") or {}
            if not page.get("hasNextPage"):
                return
            after = page.get("endCursor")

    def _paged(self, creds, t, doc, root, first, variables) -> Iterator[RawBatch]:
        for nodes in self._pages(creds, t, doc, root, first, variables):
            yield RawBatch(records=nodes, keys=[(n["id"], n.get("updatedAt") or "") for n in nodes])

    def _bulk_stream(self, creds, t, doc, children) -> Iterator[RawBatch]:
        batch: list[dict] = []
        for rec in bulk.nest(bulk.run(t, creds, doc), children):
            batch.append(rec)
            if len(batch) >= BATCH:
                yield RawBatch(records=batch, keys=[(r["id"], r.get("updatedAt") or "") for r in batch])
                batch = []
        if batch:
            yield RawBatch(records=batch, keys=[(r["id"], r.get("updatedAt") or "") for r in batch])

    # -- orders ------------------------------------------------------------------
    def _orders(self, creds: Creds, t: Transport, since: datetime | None, until: datetime) -> Iterator[RawBatch]:
        notes: dict[str, str] = {}
        customer = True
        use_bulk = since is None or (until - since) > timedelta(days=BULK_AFTER_DAYS)
        search = _search(since, until)
        if use_bulk:
            while True:
                try:
                    objs = bulk.run(t, creds, queries.bulk_orders(search, customer))
                    first = next(objs, None)     # starts the export; raises before anything is yielded
                    break
                except ConnectorAccessDenied:
                    # A failed export does not say which field was refused; the only
                    # protected field asked for is the customer id, so retry without it
                    # once (a second refusal is a real error).
                    if not customer:
                        raise
                    customer = False
                    notes["customer_id"] = CUSTOMER_DENIED
            stream = ([first] if first is not None else [])

            def _all():
                yield from stream
                yield from objs

            batch: list[dict] = []
            for rec in bulk.nest(_all(), {"gid://shopify/LineItem/": "lineItems", "gid://shopify/Return/": "returns"}):
                batch.append(rec)
                if len(batch) >= BATCH:
                    yield self._order_batch(creds, t, batch, notes)
                    batch = []
            if batch:
                yield self._order_batch(creds, t, batch, notes)
            return

        after = None
        first = ORDERS_PAGE
        while True:
            try:
                body = t.execute(creds, queries.orders(customer), {"first": first, "after": after, "query": search})
            except ConnectorAccessDenied as e:
                if not customer or not _mentions_customer(e):
                    raise
                customer = False
                notes["customer_id"] = CUSTOMER_DENIED
                continue
            except ConnectorCostError:
                if first == 1:
                    raise
                first = max(1, first // 2)
                continue
            conn = (body.get("data") or {}).get("orders") or {}
            nodes = conn.get("nodes") or []
            if nodes:
                yield self._order_batch(creds, t, nodes, notes)
            page = conn.get("pageInfo") or {}
            if not page.get("hasNextPage"):
                return
            after = page.get("endCursor")

    def _order_batch(self, creds: Creds, t: Transport, records: list[dict], notes: dict) -> RawBatch:
        records = self._complete_orders(creds, t, records)
        return RawBatch(records=records, keys=[(r["id"], r["updatedAt"]) for r in records], notes=dict(notes))

    def _complete_orders(self, creds: Creds, t: Transport, records: list[dict]) -> list[dict]:
        """Bring bulk and paged records to one shape, then fetch what the main query
        could not carry: refund lines, returns with their lines, and line items past
        the first page. One sized `order_details` query covers many orders."""
        need: list[tuple[dict, str | None]] = []   # (record, line cursor when truncated)
        for r in records:
            if "shippingLine" in r:                      # bulk: the shipping summary
                sl = r.pop("shippingLine")
                r["shippingLines"] = {"nodes": [sl] if sl else []}
            r.setdefault("shippingLines", {"nodes": []})
            r.setdefault("returns", {"nodes": []})
            r.setdefault("refunds", [])
            li = r.setdefault("lineItems", {"nodes": []})
            page = li.pop("pageInfo", None) or {}
            cursor = page.get("endCursor") if page.get("hasNextPage") else None
            if r["refunds"] or r["returns"]["nodes"] or cursor:
                need.append((r, cursor))

        # Pass 1: the rest of any truncated line list (so pass 2 knows every order's
        # line count, which bounds its refund and return lines).
        self._run_details(creds, t, [
            (queries.order_detail_alias(f"o{i}", r["id"], refunds=0, returns=0, lines=50, line_cursor=c), r)
            for i, (r, c) in enumerate(n for n in need if n[1])])
        # Pass 2: refunds with their lines, returns with their lines, sized per order.
        blocks = []
        for i, (r, _) in enumerate(n for n in need if n[0]["refunds"] or n[0]["returns"]["nodes"]):
            n_ref, n_ret = len(r["refunds"]), len(r["returns"]["nodes"])
            blocks.append((queries.order_detail_alias(
                f"o{i}", r["id"],
                refunds=n_ref if n_ref < queries.REFUNDS_PER_ORDER else 50,
                returns=n_ret if n_ret < queries.RETURNS_PER_ORDER else 25,
                lines=len(r["lineItems"]["nodes"])), r))
        self._run_details(creds, t, blocks)
        return records

    def _run_details(self, creds: Creds, t: Transport, blocks: list[tuple[str, dict]]) -> None:
        """Send aliased order blocks, as many per query as the cost budget allows."""
        group: list[tuple[str, dict]] = []
        for item in blocks:
            trial = group + [item]
            if group and (len(trial) > MAX_DETAIL_ALIASES or requested_cost(queries.order_details([b for b, _ in trial])) > DETAIL_BUDGET):
                self._fetch_details(creds, t, group)
                group = [item]
            else:
                group = trial
        if group:
            self._fetch_details(creds, t, group)

    def _fetch_details(self, creds: Creds, t: Transport, group: list[tuple[str, dict]]) -> None:
        doc = queries.order_details([b for b, _ in group])
        if requested_cost(doc) > MAX_QUERY_COST:
            raise ConnectorError("An order has too many refunds or returns to read in one request")
        data = t.execute(creds, doc, {}).get("data") or {}
        for block, r in group:
            alias = block.split(":", 1)[0]
            d = data.get(alias)
            if d is None:
                continue                                  # deleted since the main query
            if "refunds" in d:
                r["refunds"] = d["refunds"]
            if "returns" in d:
                r["returns"] = {"nodes": (d["returns"] or {}).get("nodes") or []}
            if "lineItems" in d:
                li = d["lineItems"] or {}
                r["lineItems"]["nodes"].extend(li.get("nodes") or [])
                page = li.get("pageInfo") or {}
                while page.get("hasNextPage"):          # past 55 lines: one order at a time
                    more = queries.order_details([queries.order_detail_alias(
                        "o0", r["id"], refunds=0, returns=0, lines=50, line_cursor=page.get("endCursor"))])
                    li = ((t.execute(creds, more, {}).get("data") or {}).get("o0") or {}).get("lineItems") or {}
                    r["lineItems"]["nodes"].extend(li.get("nodes") or [])
                    page = li.get("pageInfo") or {}

    # -- shipping config ------------------------------------------------------------
    def _shipping(self, creds: Creds, t: Transport) -> Iterator[RawBatch]:
        notes: dict[str, str] = {}
        records: list[dict] = []
        try:
            for nodes in self._pages(creds, t, queries.DELIVERY_PROFILES, "deliveryProfiles", PROFILES_PAGE, {}):
                for prof in nodes:
                    full = (t.execute(creds, queries.DELIVERY_PROFILE, {"id": prof["id"]}).get("data") or {}).get("deliveryProfile")
                    if not full:
                        continue
                    for g in full.get("profileLocationGroups") or []:
                        z = g.get("locationGroupZones") or {}
                        if (z.get("pageInfo") or {}).get("hasNextPage") or any(
                                ((n.get("methodDefinitions") or {}).get("pageInfo") or {}).get("hasNextPage") for n in z.get("nodes") or []):
                            notes["delivery_profiles"] = (f"Only the first {queries.ZONES_PER_GROUP} zones and "
                                                          f"{queries.METHODS_PER_ZONE} rates per zone are read")
                    records.append(full)
        except ConnectorAccessDenied as e:
            notes["delivery_profiles"] = f"Shopify refused delivery profiles: {e}"
        try:
            for nodes in self._pages(creds, t, queries.FREE_SHIPPING_DISCOUNTS, "discountNodes", DISCOUNTS_PAGE, {}):
                records.extend(nodes)
        except ConnectorAccessDenied as e:
            notes["free_shipping_discounts"] = f"Shopify refused discounts (read_discounts): {e}"
        yield RawBatch(records=records, keys=[(r["id"], "") for r in records], notes=notes)

    # -- customers ----------------------------------------------------------------
    def _customers(self, creds: Creds, t: Transport, since: datetime | None, until: datetime) -> Iterator[RawBatch]:
        search = _search(since, until)
        try:
            if since is None or (until - since) > timedelta(days=BULK_AFTER_DAYS):
                yield from self._bulk_stream(creds, t, queries.bulk_customers(search), {})
            else:
                yield from self._paged(creds, t, queries.CUSTOMERS, "customers", CUSTOMERS_PAGE, {"query": search})
        except ConnectorAccessDenied:
            yield RawBatch(records=[], keys=[], notes={"customers": CUSTOMER_DENIED})

    # -- discounts ------------------------------------------------------------------------
    def _discounts(self, creds: Creds, t: Transport, since: datetime | None, until: datetime) -> Iterator[RawBatch]:
        try:
            for nodes in self._pages(creds, t, queries.DISCOUNTS, "discountNodes", ALL_DISCOUNTS_PAGE,
                                     {"query": _search(since, until)}):
                yield RawBatch(records=nodes, keys=[(n["id"], (n.get("discount") or {}).get("updatedAt") or "")
                                                    for n in nodes])
        except ConnectorAccessDenied as e:
            raise ConnectorStreamUnavailable(f"{SCOPE_NOTES['read_discounts']} Shopify said: {e}") from None

    # -- shop policies ----------------------------------------------------------------------
    def _policies(self, creds: Creds, t: Transport) -> Iterator[RawBatch]:
        notes: dict[str, str] = {}
        try:
            shop = (t.execute(creds, queries.SHOP_POLICIES, {}).get("data") or {}).get("shop") or {}
        except ConnectorAccessDenied as e:
            raise ConnectorStreamUnavailable(f"{SCOPE_NOTES['read_legal_policies']} Shopify said: {e}") from None
        records: list[dict] = list(shop.get("shopPolicies") or [])
        # Structured return rules: a newer API version than the rest of the connector. Any
        # refusal or error here costs only the structured window (the policy text stays).
        try:
            after = None
            while True:
                body = t.execute(creds, queries.RETURN_POLICY_PROFILES, {"first": RETURN_PROFILES_PAGE, "after": after},
                                 version=queries.RETURN_RULES_VERSION)
                conn = (body.get("data") or {}).get("returnPolicyProfiles") or {}
                records.extend(conn.get("nodes") or [])
                page = conn.get("pageInfo") or {}
                if not page.get("hasNextPage"):
                    break
                after = page.get("endCursor")
        except (ConnectorAccessDenied, ConnectorCostError) as e:
            notes["return_rules"] = f"Return rules not read: {e}"
        except ConnectorError as e:
            if isinstance(e, ConnectorThrottled):
                raise
            notes["return_rules"] = f"Return rules not read (Admin API {queries.RETURN_RULES_VERSION}): {e}"
        yield RawBatch(records=records, keys=[(r["id"], r.get("updatedAt") or "") for r in records], notes=notes)

    # -- sessions (ShopifyQL) ---------------------------------------------------------
    def _sessions(self, creds: Creds, t: Transport, since: datetime | None, until: datetime,
                  windows_read: Mapping[str, str] | None = None) -> Iterator[RawBatch]:
        tz = ZoneInfo(self.test(creds).timezone or "UTC")
        last = until.astimezone(tz).date()
        full = (until - timedelta(days=spec("sessions").backfill_days or 365)).astimezone(tz).date()
        first = (since or until - timedelta(days=spec("sessions").backfill_days or 365)).astimezone(tz).date()
        # ShopifyQL has its own small budget (about 1,000 points per minute), so a first
        # backfill is paced and can take a while. The day totals always finish; the other
        # partitions stop starting queries after SESSIONS_TIME_BUDGET, so the call returns
        # well inside the API's timeout instead of failing the whole stream every run.
        deadline = time.monotonic() + SESSIONS_TIME_BUDGET
        out_of_budget: str | None = None
        for p in shopifyql.PARTITIONS:
            if out_of_budget and not p.core:
                yield RawBatch(records=[], keys=[], notes={f"sessions.{p.name}": out_of_budget})
                continue
            try:
                # a partition added after this tenant's first backfill (never read, or read only
                # from a later day than its own depth reaches) reads its full depth once
                # (p.max_days), not just the re-read days
                depth_start = (last - timedelta(days=p.max_days - 1)).isoformat()
                earliest = None if windows_read is None else windows_read.get(p.name)
                short = windows_read is not None and (earliest is None or earliest[:10] > depth_start)
                p_first = full if short else first
                for got in shopifyql.pull_partition(t, creds, p, p_first, last, deadline=None if p.core else deadline,
                                                    tz=tz):
                    yield RawBatch(records=got.records, keys=got.keys, notes=got.notes)
            except shopifyql.ShopifyQLSyntaxError as e:
                if p.core:
                    raise
                # A breakdown Shopify will not run (an unknown dimension, say) must not cost
                # the day totals: skip it and say so.
                yield RawBatch(records=[], keys=[], notes={f"sessions.{p.name}": f"Not read (ShopifyQL syntax): {e}"})
            except (ConnectorThrottled, ConnectorCostError, shopifyql.ShopifyQLTimeBudgetSpent) as e:
                if p.core:
                    raise
                # Budget, not access: what landed stays, the rest is read by the next run.
                kind = "time budget spent" if isinstance(e, shopifyql.ShopifyQLTimeBudgetSpent) else (
                    "ShopifyQL throttled" if isinstance(e, ConnectorThrottled) else "ShopifyQL query too costly")
                out_of_budget = f"Not read this run ({kind}): {e}"
                yield RawBatch(records=[], keys=[], notes={f"sessions.{p.name}": out_of_budget})
        # Distinct visitors over trailing windows ending yesterday (the last whole day): a
        # distinct count, so read whole rather than summed from days.
        if out_of_budget:
            yield RawBatch(records=[], keys=[], notes={"sessions.visitors": out_of_budget})
            return
        try:
            got = shopifyql.pull_visitors(t, creds, last - timedelta(days=1))
            yield RawBatch(records=got.records, keys=got.keys, notes=got.notes)
        except (ConnectorThrottled, ConnectorCostError, shopifyql.ShopifyQLSyntaxError) as e:
            yield RawBatch(records=[], keys=[], notes={"sessions.visitors": f"Not read this run: {e}"})

    # -- normalise -------------------------------------------------------------
    def normalise(self, stream: str, *, tenant_id: str, timezone: str) -> dict[str, str]:
        """SQL over the `raw_<stream>` view: {canonical table: SELECT}. tenant_id is
        validated by tenancy.check_tenant before it reaches here."""
        fn = normalise.NORMALISERS.get(stream)
        if fn is None:
            raise ConnectorError(f"unknown stream {stream!r}")
        if not _TZ.match(timezone or ""):
            raise ConnectorError("invalid shop timezone")
        return fn(tenant_id, timezone)


def spec(stream: str) -> StreamSpec:
    for s in STREAMS:
        if s.name == stream:
            return s
    raise ConnectorError(f"unknown stream {stream!r}")


