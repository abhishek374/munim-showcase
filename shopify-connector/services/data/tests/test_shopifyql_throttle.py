"""ShopifyQL's own rate budget: waiting a THROTTLED out until `windowResetAt` (never an
immediate retry), a query costing more than the whole budget split into shorter windows,
pacing after a success, and the three failure kinds (throttled, syntax, refused) reported
distinctly. Responses are shaped like Shopify's (shopify.dev ShopifyQL "errors, limits and
performance" and the THROTTLED reports on community.shopify.dev, Feb 2026)."""
from datetime import date, datetime, timezone

import httpx
import pytest

import manifest
import sync
from connectors.base import ConnectorCostError, ConnectorStreamUnavailable, ConnectorThrottled, Creds
from connectors.shopify import fixture, shopifyql
from connectors.shopify.client import MAX_THROTTLE_WAIT, HttpTransport, budgets
from connectors.shopify.connector import ShopifyConnector
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport

SHOP = "real-store.myshopify.com"
CREDS = Creds(SHOP, "shpat_test")
T0 = datetime(2026, 10, 2, 7, 0, 0, tzinfo=timezone.utc).timestamp()
NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def throttled(requested=300, available=0, maximum=1000, reset_in=42.0, now=T0):
    return {"errors": [{"message": "Rate limited. Please retry later.",
                        "extensions": {"code": "THROTTLED", "requestId": "req-1",
                                       "cost": {"requestedQueryCost": requested, "maximumAvailable": maximum,
                                                "currentlyAvailable": available,
                                                "windowResetAt": _iso(now + reset_in)}}}],
            "data": {"shopifyqlQuery": None}}


def ok(requested=300, available=700, reset_in=30.0, now=T0):
    return {"data": {"shopifyqlQuery": {"parseErrors": [], "tableData": {"columns": [{"name": "day"}, {"name": "sessions"}],
                                                                          "rows": [["2026-10-01", 12]]}}},
            "extensions": {"cost": {"requestedQueryCost": 2, "throttleStatus": {"maximumAvailable": 2000, "currentlyAvailable": 1998, "restoreRate": 100}},
                           "shopifyqlCost": {"requestedQueryCost": requested, "maximumAvailable": 1000,
                                             "currentlyAvailable": available, "windowResetAt": _iso(now + reset_in)}}}


class Clock:
    def __init__(self):
        self.t = T0
        self.slept: list[float] = []

    def sleep(self, s):
        self.slept.append(s)
        self.t += s


def _transport(responses):
    clock = Clock()
    calls = []
    seq = iter(responses)

    def handler(req):
        calls.append(clock.t)
        status, body, *headers = next(seq)
        return httpx.Response(status, json=body, headers=headers[0] if headers else None)

    t = HttpTransport(client=httpx.Client(transport=httpx.MockTransport(handler)), sleep=clock.sleep, clock=lambda: clock.t)
    return t, clock, calls


# -- the client ---------------------------------------------------------------------------

def test_throttled_waits_until_the_window_resets_then_succeeds():
    t, clock, calls = _transport([(200, throttled(reset_in=42.0)), (200, ok(now=T0 + 43))])
    body = t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "FROM sessions SHOW sessions"})
    assert body["data"]["shopifyqlQuery"]["tableData"]["rows"]
    assert len(calls) == 2
    assert 42.5 <= clock.slept[0] <= 43.5                         # the window, not an immediate retry
    assert calls[1] - calls[0] >= 42


def test_throttled_without_cost_info_still_backs_off():
    bare = {"errors": [{"message": "Throttled", "extensions": {"code": "THROTTLED"}}]}
    t, clock, _ = _transport([(200, bare), (200, bare), (200, ok(now=T0 + 10))])
    t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert clock.slept[0] >= 2 and clock.slept[1] >= 4           # exponential from 2s


def test_throttled_with_reported_headroom_is_not_retried_immediately():
    # The "THROTTLED despite headroom" case: the leaky bucket says plenty is left.
    body = {"errors": [{"message": "Throttled", "extensions": {"code": "THROTTLED"}}],
            "extensions": {"cost": {"requestedQueryCost": 10, "throttleStatus": {"maximumAvailable": 2000, "currentlyAvailable": 2000, "restoreRate": 100}}}}
    t, clock, _ = _transport([(200, body), (200, ok(now=T0 + 10))])
    t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert clock.slept[0] >= 2


def test_a_query_costing_more_than_the_budget_is_a_cost_error_at_once():
    t, clock, calls = _transport([(200, throttled(requested=1215, maximum=1000))])
    with pytest.raises(ConnectorCostError, match="1215 points, more than the 1000"):
        t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert len(calls) == 1 and clock.slept == []                  # no retries burned on it


def test_persistent_throttling_gives_up_with_the_budget_in_the_message():
    t, clock, calls = _transport([(200, throttled(reset_in=60.0, now=T0 + 70 * i)) for i in range(10)])
    with pytest.raises(ConnectorThrottled) as e:
        t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    msg = str(e.value)
    assert "Rate limited" in msg and "requested 300" in msg and "available 0" in msg and "maximum 1000" in msg
    assert "waited" in msg
    assert sum(clock.slept) <= MAX_THROTTLE_WAIT and all(s >= 1 for s in clock.slept)
    assert len(calls) >= 3


def test_http_429_is_a_throttle_with_retry_after():
    t, clock, _ = _transport([(429, {"errors": "Throttled"}, {"Retry-After": "7"}), (200, ok(now=T0 + 8))])
    t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert clock.slept == [7.0]


def test_http_429_forever_is_reported_as_throttled_not_unavailable():
    t, _, _ = _transport([])
    t._client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(429, json={"errors": "Throttled"})))
    with pytest.raises(ConnectorThrottled):
        t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})


def test_success_paces_when_the_window_cannot_cover_the_next_query():
    t, clock, _ = _transport([(200, ok(requested=400, available=200, reset_in=25.0))])
    t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert len(clock.slept) == 1 and 25.5 <= clock.slept[0] <= 26.5


def test_success_with_room_left_does_not_wait():
    t, clock, _ = _transport([(200, ok(requested=100, available=900))])
    t.execute(CREDS, shopifyql.SHOPIFYQL, {"q": "x"})
    assert clock.slept == []


def test_budgets_reads_all_three_shapes():
    got = budgets({**throttled(), "extensions": ok()["extensions"]})
    assert [b["reset_at"] is not None for b in got] == [True, True, False]
    assert got[2]["restore"] == 100


def test_error_kinds_are_distinct():
    denied = {"errors": [{"message": "Access denied for shopifyqlQuery field. Required access: `read_reports` access scope. "
                                     "Also: Level 2 access to Customer data", "extensions": {"code": "ACCESS_DENIED"},
                          "path": ["shopifyqlQuery"]}], "data": {"shopifyqlQuery": None}}
    syntax = {"data": {"shopifyqlQuery": {"parseErrors": ["Unknown column 'sesions'"], "tableData": None}}}
    too_big = {"errors": [{"message": "Response too large", "extensions": {"code": "RESPONSE_TOO_LARGE"}}]}
    for body, err in ((denied, ConnectorStreamUnavailable), (syntax, shopifyql.ShopifyQLSyntaxError),
                      (too_big, ConnectorCostError), (throttled(requested=2000), ConnectorCostError)):
        t, _, _ = _transport([(200, body)])
        with pytest.raises(err):
            shopifyql.run(t, CREDS, "FROM sessions SHOW sessions")
    assert shopifyql.ParseError is shopifyql.ShopifyQLSyntaxError


# -- chunking -----------------------------------------------------------------------------

class WindowLimited:
    """Fake transport: a ShopifyQL window longer than `max_days` costs more than the budget."""

    def __init__(self, max_days=None, throttle_on=None):
        self.max_days = max_days
        self.throttle_on = throttle_on
        self.windows: list[tuple[str, str]] = []

    def execute(self, creds, query, variables):
        q = variables["q"]
        lo, hi = q.split(" SINCE ")[1].split(" UNTIL ")
        hi = hi.split(" ")[0]
        days = (date.fromisoformat(hi) - date.fromisoformat(lo)).days + 1
        if self.throttle_on and self.throttle_on in q:
            raise ConnectorThrottled("Shopify kept throttling the request")
        if self.max_days is not None and days > self.max_days:
            raise ConnectorCostError(f"Shopify query costs {days * 100} points, more than the 1000")
        self.windows.append((lo, hi))
        return {"data": {"shopifyqlQuery": {"parseErrors": [], "tableData": {"columns": [{"name": "day"}, {"name": "sessions"}], "rows": []}}}}


def _marker_days(pulled):
    return [r["day"] for p in pulled for r in p.records if r.get("_marker")]


def test_an_over_budget_window_is_halved_until_it_fits():
    p = shopifyql.Partition("daily", max_days=365, chunk_days=31, timeseries="day")
    t = WindowLimited(max_days=10)
    pulled = list(shopifyql.pull_partition(t, CREDS, p, date(2026, 1, 1), date(2026, 3, 31)))
    days = _marker_days(pulled)
    assert len(days) == len(set(days)) == 90                    # every day exactly once
    assert all((date.fromisoformat(h) - date.fromisoformat(l)).days + 1 <= 10 for l, h in t.windows)


def test_windows_are_read_newest_first():
    p = shopifyql.Partition("hourly", max_days=35, chunk_days=7, timeseries="hour")
    t = WindowLimited()
    list(shopifyql.pull_partition(t, CREDS, p, date(2026, 8, 1), date(2026, 9, 30)))
    assert t.windows[0] == ("2026-09-24", "2026-09-30")
    assert [w[0] for w in t.windows] == sorted((w[0] for w in t.windows), reverse=True)
    assert t.windows[-1][0] == "2026-08-27"                      # 35 days of hours, no more


def test_a_single_day_over_budget_fails():
    p = shopifyql.Partition("landing", max_days=35, chunk_days=1, dims=("utm_source",))
    with pytest.raises(ConnectorCostError):
        list(shopifyql.pull_partition(WindowLimited(max_days=0), CREDS, p, date(2026, 9, 1), date(2026, 9, 2)))


def test_the_time_budget_stops_new_queries():
    p = shopifyql.Partition("landing", max_days=35, chunk_days=1, dims=("utm_source",))
    ticks = iter(range(100))
    t = WindowLimited()
    with pytest.raises(shopifyql.ShopifyQLTimeBudgetSpent, match="time budget"):
        for _ in shopifyql.pull_partition(t, CREDS, p, date(2026, 9, 1), date(2026, 9, 30), deadline=3, clock=lambda: next(ticks)):
            pass
    assert [w[0] for w in t.windows] == ["2026-09-30", "2026-09-29", "2026-09-28", "2026-09-27"]


# -- the pipeline ---------------------------------------------------------------------------

def _use(monkeypatch):
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=FixtureTransport()))


def test_a_throttled_breakdown_keeps_the_day_totals_and_says_so(data_dir, monkeypatch):
    _use(monkeypatch)
    real = fixture.answer_shopifyql

    def landing_throttled(q, unknown=frozenset()):
        if "GROUP BY landing_page_type" in q:
            raise ConnectorThrottled("Shopify kept throttling the request; budget: requested 400, available 0")
        return real(q, unknown)

    monkeypatch.setattr(fixture, "answer_shopifyql", landing_throttled)
    out = sync.run_pull("t_demo", "shopify", "sessions", Creds(FIXTURE_SHOP, FIXTURE_TOKEN), None, now=NOW)
    assert "ShopifyQL throttled" in out["notes"]["sessions.landing"]
    assert "ShopifyQL throttled" in out["notes"]["sessions.channel"]     # not started after a throttle
    assert out["tables"]["sessions_daily"]["minDate"] == "2025-09-22"
    s = manifest.read("t_demo")["streams"]["shopify/sessions"]
    assert s["status"] == "fresh" and s["lastError"] is None


def test_throttled_day_totals_mark_the_stream_stale_with_the_kind_and_message(data_dir, monkeypatch):
    _use(monkeypatch)

    def always(q, unknown=frozenset()):
        raise ConnectorThrottled("Shopify kept throttling the request; budget: requested 400, available 0")

    monkeypatch.setattr(fixture, "answer_shopifyql", always)
    with pytest.raises(ConnectorThrottled):
        sync.run_pull("t_demo", "shopify", "sessions", Creds(FIXTURE_SHOP, FIXTURE_TOKEN), None, now=NOW)
    s = manifest.read("t_demo")["streams"]["shopify/sessions"]
    assert s["status"] == "stale" and s["lastError"] == "ConnectorThrottled"
    assert "requested 400" in s["lastErrorMessage"]


def test_a_syntax_error_in_the_day_totals_is_named_as_such(data_dir, monkeypatch):
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(
        fixture=FixtureTransport(shopifyql_unknown=frozenset({"sessions_with_cart_additions"}))))
    with pytest.raises(shopifyql.ShopifyQLSyntaxError):
        sync.run_pull("t_demo", "shopify", "sessions", Creds(FIXTURE_SHOP, FIXTURE_TOKEN), None, now=NOW)
    s = manifest.read("t_demo")["streams"]["shopify/sessions"]
    assert s["lastError"] == "ShopifyQLSyntaxError" and "ShopifyQL rejected the query" in s["lastErrorMessage"]
