"""The discounts and shop_policies streams (scopes read_discounts, read_legal_policies) on the
fixture store, the return-window parser, and the policy-derived settling window."""
import json
from datetime import datetime, timedelta, timezone

import duckdb
import pytest

import manifest
import settling
import sync
from connectors.base import Creds
from connectors.shopify import connector as shopify_connector, fixture, queries
from connectors.shopify.connector import ShopifyConnector
from connectors.shopify.cost import MAX_QUERY_COST, requested_cost
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport
from connectors.shopify.policy import window_from_rules, window_from_text
from tenancy import canonical_path, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)


@pytest.fixture()
def transport(monkeypatch):
    t = FixtureTransport()
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    return t


@pytest.fixture()
def no_settings(monkeypatch, tmp_path):
    monkeypatch.setattr(settling, "SETTINGS_FILE", tmp_path / "none.json")
    monkeypatch.delenv("TENANT_SETTINGS", raising=False)


def _q(tenant, table, sql):
    return duckdb.sql(sql.replace("{T}", f"read_parquet('{sql_path(canonical_path(tenant, table))}', hive_partitioning = false)")).fetchall()


# -- cost ------------------------------------------------------------------------------------------
def test_new_documents_fit_the_cost_cap():
    assert requested_cost(queries.DISCOUNTS, {"first": shopify_connector.ALL_DISCOUNTS_PAGE}) <= MAX_QUERY_COST
    assert requested_cost(queries.RETURN_POLICY_PROFILES, {"first": shopify_connector.RETURN_PROFILES_PAGE}) <= MAX_QUERY_COST
    assert requested_cost(queries.SHOP_POLICIES, {}) <= MAX_QUERY_COST
    assert shopify_connector.ALL_DISCOUNTS_PAGE >= 10


# -- discounts -------------------------------------------------------------------------------------
def test_discounts_land_with_kind_status_usage_and_created_day(data_dir, transport):
    out = sync.run_pull("t_demo", "shopify", "discounts", CREDS, None, now=NOW)
    assert out["recordsPulled"] == len(fixture.fixture_all_discounts()) == 13
    rows = {r[0]: r[1:] for r in _q("t_demo", "discounts", """SELECT title, method, discount_type, value_type, status,
        usage_count, codes_count, created_date::VARCHAR FROM {T}""")}
    assert rows["SAVE10"] == ("code", "basic", "percentage", "active", 180, 1, "2026-05-20")
    assert rows["FLAT200"][:4] == ("code", "basic", "fixed_amount", "active")
    assert rows["B2G1 festive"][:2] == ("code", "buy_x_get_y") and rows["B2G1 festive"][3] == "expired"
    assert rows["Loyalty reward"][:2] == ("code", "app")
    assert rows["Influencer codes"][5] == 40                        # codesCount, not the 5 codes read
    assert rows["5% off prepaid"][:2] == ("automatic", "basic") and rows["5% off prepaid"][5] is None
    # codes created per day (what the exporter counts): the 12-Sep burst stands out, in shop time
    per_day = dict(_q("t_demo", "discounts", "SELECT created_date::VARCHAR, count(*) FROM {T} WHERE method = 'code' GROUP BY 1"))
    assert per_day["2026-09-12"] == 5 and max(per_day.values()) == 5
    codes = _q("t_demo", "discount_codes", "SELECT code, usage_count FROM {T} WHERE code LIKE 'INF%' ORDER BY code")
    assert len(codes) == 5 and codes[0] == ("INF000", 5)
    s = manifest.read("t_demo")["streams"]["shopify/discounts"]
    assert s["status"] == "fresh" and s["mode"] == "incremental"


def test_discounts_are_incremental_and_idempotent(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "discounts", CREDS, None, now=NOW)
    before = _q("t_demo", "discounts", "SELECT COLUMNS(* EXCLUDE (tenant_id))::VARCHAR FROM {T} ORDER BY discount_id")
    manifest.update("t_demo", lambda m: m["streams"]["shopify/discounts"].update(version=1))
    transport.calls.clear()
    out = sync.run_pull("t_demo", "shopify", "discounts", CREDS, "2026-09-14T00:00:00Z", now=NOW + timedelta(hours=1))
    assert out["since"] == "2026-09-12T00:00:00Z"                   # cursor minus the 2-day overlap
    assert 0 < out["recordsPulled"] < 13
    assert _q("t_demo", "discounts", "SELECT COLUMNS(* EXCLUDE (tenant_id))::VARCHAR FROM {T} ORDER BY discount_id") == before


def test_without_read_discounts_the_stream_is_skipped_in_plain_words(data_dir, transport, monkeypatch):
    monkeypatch.setattr(fixture, "_SCOPES", [s for s in fixture._SCOPES if s != "read_discounts"])
    out = sync.run_pull("t_demo", "shopify", "discounts", CREDS, None, now=NOW)
    assert out["recordsPulled"] == 0 and "read_discounts" in out["skipped"]
    s = manifest.read("t_demo")["streams"]["shopify/discounts"]
    assert s["status"] == "skipped"
    assert s["notes"]["access"].startswith("Shopify has not given the app permission to read discounts")
    assert s["notes"]["scopes"] == "Not granted: read_discounts"
    assert not canonical_path("t_demo", "discounts").exists()
    assert not any(op == "Discounts" for op, _ in transport.calls)  # never asked


def test_discounts_refused_anyway_are_skipped_not_failed(data_dir, monkeypatch):
    class Refusing(FixtureTransport):
        def execute(self, creds, query, variables, *, version=None):
            if "query Discounts" in query:
                from connectors.shopify.client import query_error
                raise query_error([{"message": "Access denied for discountNodes field.",
                                    "extensions": {"code": "ACCESS_DENIED"}, "path": ["discountNodes"]}])
            return super().execute(creds, query, variables, version=version)
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=Refusing()))
    out = sync.run_pull("t_demo", "shopify", "discounts", CREDS, None, now=NOW)
    assert "read_discounts" in out["skipped"]
    assert manifest.read("t_demo")["streams"]["shopify/discounts"]["notes"]["access"].endswith("Access denied for discountNodes field.")


# -- shop policies -----------------------------------------------------------------------------------
def test_policies_and_structured_return_rules_land_as_a_daily_snapshot(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    assert ("ReturnPolicyProfiles", "2026-10") in transport.versions          # only that document is 2026-10
    assert all(v is None for op, v in transport.versions if op != "ReturnPolicyProfiles")
    pols = _q("t_demo", "shop_policies", "SELECT policy_type, snapshot_date::VARCHAR FROM {T} ORDER BY 1")
    assert pols == [("REFUND_POLICY", "2026-09-21"), ("SHIPPING_POLICY", "2026-09-21")]
    rules = _q("t_demo", "return_rules", "SELECT is_default, rules_on, can_accept_returns, return_window_days FROM {T}")
    assert rules == [(True, True, True, 7)]
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW + timedelta(days=1))
    assert _q("t_demo", "return_rules", "SELECT count(DISTINCT snapshot_date) FROM {T}")[0][0] == 2


def test_without_structured_rules_the_policy_text_is_kept(data_dir, monkeypatch):
    t = FixtureTransport(return_rules_unknown=True)                              # like Admin API 2026-07
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    out = sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    assert "returnPolicyProfiles" in out["notes"]["return_rules"]
    assert manifest.read("t_demo")["streams"]["shopify/shop_policies"]["status"] == "fresh"
    assert _q("t_demo", "return_rules", "SELECT count(*) FROM {T}")[0][0] == 0
    assert _q("t_demo", "shop_policies", "SELECT count(*) FROM {T}")[0][0] == 2


def test_without_read_legal_policies_the_stream_is_skipped_in_plain_words(data_dir, transport, monkeypatch, no_settings):
    monkeypatch.setattr(fixture, "_SCOPES", [s for s in fixture._SCOPES if s != "read_legal_policies"])
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    notes = manifest.read("t_demo")["streams"]["shopify/shop_policies"]["notes"]
    assert "read_legal_policies" in notes["access"] and "15-day" in notes["access"]
    assert settling.orders_settling_days("t_demo") == (15, "default")


# -- settling: config > policy > default ---------------------------------------------------------------
def test_the_return_window_sets_orders_settling_below_config(data_dir, transport, monkeypatch, no_settings):
    assert settling.orders_settling_days("t_demo") == (15, "default")           # nothing read yet
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    assert settling.return_window("t_demo") == (7, "rules")
    assert settling.orders_settling_days("t_demo") == (7 + settling.DELIVERY_ALLOWANCE_DAYS, "policy")
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    assert out["recordsPulled"] > 0
    s = manifest.read("t_demo")["streams"]["shopify/orders"]
    assert (s["settlingDays"], s["settlingSource"]) == (14, "policy")
    monkeypatch.setenv("TENANT_SETTINGS", json.dumps({"t_demo": {"settling_days": {"shopify/orders": 30}}}))
    assert settling.orders_settling_days("t_demo") == (30, "config")             # config still wins
    assert settling.settling_days("t_demo", "shopify/sessions", 3) == (3, "default")
    assert settling.orders_settling_days("t_other") == (15, "default")           # per tenant


def test_the_policy_text_is_the_fallback_when_rules_are_off_or_unread(data_dir, monkeypatch, no_settings):
    t = FixtureTransport(return_rules_unknown=True)
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    assert settling.return_window("t_demo") == (7, "policy_text")
    assert settling.orders_settling_days("t_demo") == (14, "policy")
    # an ambiguous policy text: no window, the default applies
    monkeypatch.setattr(fixture, "REFUND_POLICY_HTML", "<p>Return within 7 days. Sale items can be returned within 14 days.</p>")
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW + timedelta(days=1))
    assert settling.return_window("t_demo") == (None, "policy_text")
    assert settling.orders_settling_days("t_demo") == (15, "default")


def test_rules_off_or_unlimited_fall_back(data_dir, monkeypatch, no_settings):
    t = FixtureTransport()
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    monkeypatch.setattr(fixture, "fixture_return_profiles", lambda: [
        {"id": "gid://shopify/ReturnPolicyProfile/1", "name": None, "default": True, "updatedAt": None, "returnRules": None}])
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW)
    assert settling.return_window("t_demo") == (7, "policy_text")               # rules off: the text decides
    monkeypatch.setattr(fixture, "fixture_return_profiles", lambda: [
        {"id": "gid://shopify/ReturnPolicyProfile/1", "name": None, "default": True, "updatedAt": None,
         "returnRules": {"canAcceptReturns": True, "returnWindowDays": -1, "returnWindowStartingFrom": "DELIVERY"}}])
    sync.run_pull("t_demo", "shopify", "shop_policies", CREDS, None, now=NOW + timedelta(days=1))
    assert settling.orders_settling_days("t_demo") == (15, "default")           # unlimited: no window to use


@pytest.mark.parametrize("text, days", [
    ("We accept returns within <b>7 days</b> of delivery. Refunds take 5-7 business days.", 7),
    ("Return within seven (7) days of delivery.", 7),
    ("Enjoy 15-day easy returns on all orders.", 15),
    ("You have 30 days to return an item.", 30),
    ("Within 10 days of delivery you can request a return.", 10),
    ("Returns accepted within 7-10 days.", None),                              # a range
    ("Return within 7 days. Sale items: return within 14 days.", None),         # two windows
    ("We do not accept returns.", None),
    ("Refunds are processed in 5-7 business days.", None),                     # not a return window
    ("", None),
])
def test_return_window_is_read_from_text_only_when_unambiguous(text, days):
    assert window_from_text(text) == days


def test_return_window_from_rules():
    assert window_from_rules([7]) == 7
    assert window_from_rules([7, 30]) == 30                                    # the longest profile
    assert window_from_rules([7, -1]) is None                                  # unlimited somewhere
    assert window_from_rules([]) is None and window_from_rules([0]) is None
