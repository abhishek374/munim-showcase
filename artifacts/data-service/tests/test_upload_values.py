"""GET /data/v3/values/search over a session upload (T11 follow-up,
27-Sep-2026): the Ask agent's `distinct_values` on an `upload_` table. The
route takes `owner`, resolves the upload only for that owner (the metric
path's 400 "unknown upload table … — attach the file again" otherwise), and
value_search.search runs the same ranked query over the upload's column that
it runs over a universe column. A universe table ignores `owner`.

Real DuckDB, real data/v3 for the universe control, nothing written anywhere.

Run from artifacts/data-service:
    .venv/bin/python3 -m pytest tests/test_upload_values.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import main  # noqa: E402
import uploads  # noqa: E402
import value_search  # noqa: E402

SHEET = {
    "owner": "u1", "name": "targets.csv", "hash": "sha-values",
    "columns": ["Store", "Target"],
    "rows": [["Koramangala", 6100000], ["Indiranagar", 4900000], ["HSR Layout", 2400000], ["Jayanagar", 3300000]],
}


@pytest.fixture(scope="module")
def client():
    from fastapi.testclient import TestClient  # noqa: PLC0415

    return TestClient(main.app)


@pytest.fixture(autouse=True)
def _clean_registry():
    uploads._reset_for_tests()
    yield
    uploads._reset_for_tests()


def _register(client, **over):
    r = client.post("/data/v3/uploads", json={**SHEET, **over})
    assert r.status_code == 201, r.text
    return r.json()["table"]


def test_search_on_an_upload_column_returns_its_values_for_the_owner(client):
    t = _register(client)
    r = client.get("/data/v3/values/search", params={"table": t, "column": "Store", "query": "Koramangla", "owner": "u1"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["table"] == t and body["column"] == "Store"
    assert body["idColumn"] is None and body["isCurrentOnly"] is False
    assert body["candidates"][0]["value"] == "Koramangala"
    assert body["candidates"][0]["score"] > 0.9
    assert "id" not in body["candidates"][0]
    # a partial match ranks the substring hit first, an exact one scores 1.0
    r = client.get("/data/v3/values/search", params={"table": t, "column": "Store", "query": "HSR", "owner": "u1"})
    assert r.json()["candidates"][0]["value"] == "HSR Layout"
    r = client.get("/data/v3/values/search", params={"table": t, "column": "Store", "query": "Jayanagar", "owner": "u1"})
    assert r.json()["candidates"][0] == {"value": "Jayanagar", "score": 1.0}


def test_upload_column_is_resolved_case_insensitively(client):
    t = _register(client)
    r = client.get("/data/v3/values/search", params={"table": t, "column": "store", "query": "Indiranagar", "owner": "u1"})
    assert r.status_code == 200, r.text
    assert r.json()["column"] == "Store"
    r = client.get("/data/v3/values/search", params={"table": t, "column": "Region", "query": "x", "owner": "u1"})
    assert r.status_code == 400 and "has no column 'Region'" in r.json()["detail"]


def test_wrong_owner_missing_owner_and_unknown_upload_are_a_400_attach_again(client):
    t = _register(client)
    for params in (
        {"table": t, "column": "Store", "query": "Kora", "owner": "u2"},
        {"table": t, "column": "Store", "query": "Kora"},
        {"table": "upload_000000000000", "column": "Store", "query": "Kora", "owner": "u1"},
    ):
        r = client.get("/data/v3/values/search", params=params)
        assert r.status_code == 400, (params, r.text)
        assert r.json()["detail"] == f"unknown upload table {params['table']} — attach the file again"


def test_expired_upload_is_gone_from_search(client, monkeypatch):
    t = _register(client, ttlMinutes=1)
    monkeypatch.setattr(uploads, "_now", lambda: uploads.time.time() + 120)
    r = client.get("/data/v3/values/search", params={"table": t, "column": "Store", "query": "Kora", "owner": "u1"})
    assert r.status_code == 400 and r.json()["detail"].startswith("unknown upload table")


def test_a_universe_table_ignores_owner(client):
    with_owner = client.get("/data/v3/values/search", params={"table": "dim_store", "column": "store_name", "query": "Koramangla", "owner": "u1"})
    without = client.get("/data/v3/values/search", params={"table": "dim_store", "column": "store_name", "query": "Koramangla"})
    assert with_owner.status_code == without.status_code == 200
    assert with_owner.json() == without.json()
    assert with_owner.json()["candidates"][0]["id"] == "s2"


def test_search_outside_the_route_needs_the_scoped_owner(client):
    # value_search.search itself resolves the upload through uploads.is_live /
    # engine.relation, which read the thread's scoped owner — no owner bound,
    # no table (the route is what binds it).
    t = _register(client)
    with pytest.raises(value_search.ValueSearchError, match="unknown upload table"):
        value_search.search(t, "Store", "Kora")
    with uploads.scoped_owner("u1"):
        assert value_search.search(t, "Store", "Kora")["candidates"][0]["value"] == "Koramangala"


def test_values_describe_accepts_owner_and_still_404s_an_upload(client):
    t = _register(client)
    r = client.get("/data/v3/values/describe", params={"table": t, "idColumn": "Store", "ids": "Koramangala", "owner": "u1"})
    assert r.status_code == 404 and "no describe columns" in r.json()["detail"]
    r = client.get("/data/v3/values/describe", params={"table": "dim_sku", "idColumn": "sku_id", "ids": "sku-diy-15", "owner": "u1"})
    assert r.status_code == 200 and r.json()["candidates"][0]["id"] == "sku-diy-15"
