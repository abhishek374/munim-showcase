"""Session uploads (T11, 27-Sep-2026): an attached CSV/XLSX as a table in the
query engine — uploads.py, the three /data/v3/uploads routes, the `owner` on
/data/metric, the `valueFrom` filter form, a rawSpec over the upload itself,
and the profile route.

Real DuckDB, the real data/v3 (sales_sku_day, the table the goldens' first
grid case reads), no network. Nothing here touches data/v3 or the manifest:
an upload is a table in the in-memory catalog and is dropped at teardown.

Run from artifacts/data-service:
    .venv/bin/python3 -m pytest tests/test_uploads.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import engine  # noqa: E402
import main  # noqa: E402
import uploads  # noqa: E402
import v3  # noqa: E402

SKUS = ["sku-diy-15", "sku-decor-12", "sku-stationery-03"]
SALES = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"}
SHEET = {
    "owner": "u1", "name": "promo-list.xlsx", "hash": "sha-1",
    "columns": ["SKU", "Target Qty", "Launch Date", "Group"],
    "rows": [
        [SKUS[0], 10, "2026-08-01", "a"],
        [SKUS[1], "20", "2026-08-02", "b"],
        [SKUS[2], None, None, "a"],
    ],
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


def _post(client, **over):
    body = {**SHEET, **over}
    return client.post("/data/v3/uploads", json=body)


def _vf(table, column="SKU", op="in", left="sku_id"):
    return {"column": left, "op": op, "valueFrom": {"upload": table, "column": column}}


# ── registration ─────────────────────────────────────────────────────────────
def test_register_infers_types_and_reports_final_column_names(client):
    r = _post(client)
    assert r.status_code == 201, r.text
    body = r.json()
    assert uploads.NAME_RE.match(body["table"])
    assert body["owner"] == "u1" and body["name"] == "promo-list.xlsx" and body["hash"] == "sha-1"
    assert body["rowCount"] == 3 and body["reused"] is False
    assert body["columns"] == [
        {"name": "SKU", "type": "VARCHAR"},
        {"name": "Target_Qty", "type": "BIGINT"},      # 10 and "20" both parse; None stays null
        {"name": "Launch_Date", "type": "DATE"},
        {"name": "Group", "type": "VARCHAR"},
    ]
    assert body["expiresAt"].endswith("Z")
    # it IS a DuckDB table, and it is NOT the universe
    assert not v3.has_table(body["table"])
    with uploads.scoped_owner("u1"):
        assert engine.table_schema(body["table"]) == {
            "SKU": "VARCHAR", "Target_Qty": "BIGINT", "Launch_Date": "DATE", "Group": "VARCHAR"}


def test_same_owner_and_hash_is_reused_other_owner_is_a_different_table(client):
    a = _post(client).json()
    b = _post(client).json()
    assert b["table"] == a["table"] and b["reused"] is True
    c = _post(client, owner="u2").json()
    assert c["table"] != a["table"] and c["reused"] is False
    assert c["owner"] == "u2"


def test_headers_are_sanitised_and_deduplicated(client):
    r = _post(client, columns=["SKU", "sku", "", "2nd col", "a-b c", "a_b_c"],
              rows=[["x", "y", "z", 1, "p", "q"]])
    assert r.status_code == 201, r.text
    assert [c["name"] for c in r.json()["columns"]] == [
        "SKU", "sku_2", "col_3", "c_2nd_col", "a_b_c", "a_b_c_2"]


def test_zero_padded_codes_stay_text_and_decimals_become_double(client):
    r = _post(client, columns=["code", "price", "flag"],
              rows=[["0042", "1.5", True], ["0043", 2, False]])
    assert [c["type"] for c in r.json()["columns"]] == ["VARCHAR", "DOUBLE", "VARCHAR"]


# ── limits ───────────────────────────────────────────────────────────────────
def test_limits(client):
    assert _post(client, rows=[]).status_code == 400
    assert _post(client, columns=[]).status_code == 400
    r = _post(client, columns=["a"], rows=[[i] for i in range(uploads.MAX_ROWS + 1)])
    assert r.status_code == 413 and "50,000" in r.json()["detail"]
    r = _post(client, columns=[f"c{i}" for i in range(uploads.MAX_COLUMNS + 1)], rows=[[1] * 65])
    assert r.status_code == 413 and "64" in r.json()["detail"]
    r = _post(client, columns=["a", "b"], rows=[[1, 2, 3]])
    assert r.status_code == 400 and "3 cells" in r.json()["detail"]
    assert _post(client, owner="").status_code == 400


# ── GET / DELETE ownership and expiry ────────────────────────────────────────
def test_get_and_delete_ownership(client):
    t = _post(client).json()["table"]
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 200
    got = client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).json()
    assert got["table"] == t and got["reused"] is True and "rows" not in got
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u2"}).status_code == 403
    assert client.get(f"/data/v3/uploads/{t}").status_code == 403
    assert client.get("/data/v3/uploads/upload_000000000000", params={"owner": "u1"}).status_code == 404
    assert client.delete(f"/data/v3/uploads/{t}", params={"owner": "u2"}).status_code == 403
    assert client.delete(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 204
    assert client.delete(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 404
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 404


def test_expired_upload_is_gone_and_access_refreshes_expiry(client, monkeypatch):
    t0 = uploads._now()
    t = _post(client, ttlMinutes=10).json()["table"]
    # 8 minutes later an access refreshes the expiry ...
    monkeypatch.setattr(uploads, "_now", lambda: t0 + 8 * 60)
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 200
    # ... so 15 minutes after registration it is still live ...
    monkeypatch.setattr(uploads, "_now", lambda: t0 + 15 * 60)
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 200
    # ... and 11 minutes after THAT it has expired: 404, the metric path 400s,
    # and the DuckDB table is dropped.
    monkeypatch.setattr(uploads, "_now", lambda: t0 + 27 * 60)
    assert client.get(f"/data/v3/uploads/{t}", params={"owner": "u1"}).status_code == 404
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(t)]})
    assert r.status_code == 400 and r.json()["detail"] == f"unknown upload table {t} — attach the file again"
    assert engine.run_sql("SELECT count(*) AS n FROM duckdb_tables() WHERE table_name = ?", [t])["n"].iloc[0] == 0


# ── /data/metric: valueFrom ──────────────────────────────────────────────────
def _explicit(client, **extra):
    return client.post("/data/metric", json={
        "spec": SALES, "filters": [{"column": "sku_id", "op": "in", "value": SKUS}], **extra}).json()


def test_value_from_equals_an_explicit_in_list(client):
    t = _post(client).json()["table"]
    for extra in ({}, {"dimension": ["store_id"], "dateRange": {"lastNDays": 28}},
                  {"dimension": ["sku_id", "month"], "dateRange": {"calendarMonths": 2}}):
        want = _explicit(client, **extra)
        got = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(t)], **extra}).json()
        assert got == want, extra
        assert got["status"] == "ok"
    # a lower-case spelling of the sheet column still resolves
    got = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(t, column="sku")]}).json()
    assert got == _explicit(client)


def test_value_from_matches_a_store_or_a_product_by_name_as_well_as_by_id(client):
    """A person's sheet says "Jayanagar", the data says "s1"."""
    by_store = {"dimension": ["store_id"], "dateRange": {"lastNDays": 7}}
    want = client.post("/data/metric", json={
        "spec": SALES, "filters": [{"column": "store_id", "op": "in", "value": ["s1", "s3", "s10"]}], **by_store}).json()
    assert want["status"] == "ok" and len(want["series"]) == 3
    # names in any case, a stray space, and one id written as an id
    t = _post(client, hash="stores", columns=["Store", "Pilot"],
              rows=[["Jayanagar", "a"], [" indiranagar ", "b"], ["s10", "c"], ["Atlantis", "d"]]).json()["table"]
    got = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "filters": [_vf(t, column="Store", left="store_id")], **by_store}).json()
    assert got == want
    # products too
    names = engine.run_sql(
        f"SELECT sku_id, sku_name FROM {engine.relation('dim_sku')} WHERE sku_id IN ({', '.join('?' * len(SKUS))}) AND is_current",
        SKUS)
    t2 = _post(client, hash="names", columns=["Product"], rows=[[n] for n in names["sku_name"]]).json()["table"]
    got = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "filters": [_vf(t2, column="Product")], "dimension": ["sku_id"]}).json()
    assert got == _explicit(client, dimension=["sku_id"])
    # a column with no name behind it is matched as written, as before
    got = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "filters": [_vf(t, column="Pilot", left="store_id")]}).json()
    assert got["status"] == "ok" and got["value"] is None


def test_value_from_in_population_filters_and_in_a_raw_spec(client):
    t = _post(client).json()["table"]
    # populationFilters: the roster is the sheet's SKUs, every one present
    r = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "dimension": ["sku_id"], "includeZeros": True,
        "populationFilters": [_vf(t)], "dateRange": {"lastNDays": 7}}).json()
    assert r["status"] == "ok"
    assert sorted(row["sku_id"] for row in r["series"]) == sorted(SKUS)
    assert r["meta"]["population"]["total"] == 3
    # spec.filters of a rawSpec
    raw = {**SALES, "filters": [_vf(t)]}
    got = client.post("/data/metric", json={"spec": raw, "owner": "u1", "raw": True,
                                            "dimension": ["store_id"]}).json()
    want = _explicit(client, dimension=["store_id"])
    # raw: true orders the grouped rows by the aggregate (cap_rows); the rows are the same
    key = lambda row: row["store_id"]  # noqa: E731
    assert sorted(got["series"], key=key) == sorted(want["series"], key=key)


def test_value_from_casts_between_a_numeric_sheet_and_a_text_column_and_back(client):
    # sheet holds NUMBERS, the fact column is VARCHAR: sales_sku_day has no
    # numeric id, so compare a numeric sheet against `units` (INTEGER) both
    # ways — a numeric sheet column and a text sheet column of the same values.
    num = _post(client, hash="units-num", columns=["u"], rows=[[1], [2], [3]]).json()["table"]
    txt = _post(client, hash="units-txt", columns=["u"], rows=[["1"], [" 2"], ["3 "], ["x"]]).json()["table"]
    want = client.post("/data/metric", json={
        "spec": SALES, "filters": [{"column": "units", "op": "in", "value": [1, 2, 3]}],
        "dateRange": {"lastNDays": 14}}).json()
    assert want["status"] == "ok" and want["value"]
    for t in (num, txt):
        got = client.post("/data/metric", json={
            "spec": SALES, "owner": "u1", "filters": [_vf(t, column="u", left="units")],
            "dateRange": {"lastNDays": 14}}).json()
        assert got == want, t
    # and a numeric sheet against a VARCHAR column: cast to text, no error
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(num, column="u")]})
    assert r.status_code == 200 and r.json()["value"] is None   # no sku_id is '1'


def test_value_from_rejections(client):
    t = _post(client).json()["table"]
    # wrong owner, no owner, unknown table: the one plan-error message
    for owner in ("u2", None):
        body = {"spec": SALES, "filters": [_vf(t)]}
        if owner:
            body["owner"] = owner
        r = client.post("/data/metric", json=body)
        assert r.status_code == 400
        assert r.json()["detail"] == f"unknown upload table {t} — attach the file again"
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf("upload_000000000000")]})
    assert r.status_code == 400 and "unknown upload table upload_000000000000" in r.json()["detail"]
    # op other than in
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(t, op="eq")]})
    assert r.status_code == 400 and "only supported with op 'in'" in r.json()["detail"]
    # unknown sheet column names the real ones
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(t, column="nope")]})
    assert r.status_code == 400
    assert "SKU, Target_Qty, Launch_Date, Group" in r.json()["detail"]
    # too many distinct values
    n = uploads.VALUE_FROM_MAX_DISTINCT + 1
    big = _post(client, hash="big", columns=["SKU"], rows=[[f"k{i}"] for i in range(n)]).json()["table"]
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1", "filters": [_vf(big)]})
    assert r.status_code == 400
    assert f"{n:,} distinct" in r.json()["detail"] and "5,000" in r.json()["detail"]
    # a non-upload table name in valueFrom
    r = client.post("/data/metric", json={"spec": SALES, "owner": "u1",
                                          "filters": [_vf("dim_sku", column="sku_id")]})
    assert r.status_code == 400 and "must name an upload_ table" in r.json()["detail"]


def test_a_stale_upload_as_spec_table_or_join_is_a_400_not_a_500(client):
    t = _post(client).json()["table"]
    raw = {"kind": "simple", "table": t, "aggregation": "SUM", "column": "Target_Qty"}
    for body in ({"spec": raw, "raw": True},                           # no owner
                 {"spec": raw, "raw": True, "owner": "u2"},            # other owner
                 {"spec": SALES, "owner": "u2", "join": {"table": t, "on": "sku_id", "select": ["Group"]}},
                 {"spec": {"kind": "ratio", "numerator": raw, "denominator": SALES}, "owner": "u2"}):
        r = client.post("/data/metric", json=body)
        assert r.status_code == 400, body
        assert r.json()["detail"] == f"unknown upload table {t} — attach the file again"


# ── rawSpec over the upload itself ──────────────────────────────────────────
def test_raw_spec_over_the_upload(client):
    t = _post(client).json()["table"]
    raw = {"kind": "simple", "table": t, "aggregation": "SUM", "column": "Target_Qty"}
    r = client.post("/data/metric", json={"spec": raw, "owner": "u1", "raw": True, "dimension": ["Group"]}).json()
    assert r["status"] == "ok"
    assert sorted(r["series"], key=lambda x: x["Group"]) == [
        {"Group": "a", "value": 10.0}, {"Group": "b", "value": 20.0}]
    r = client.post("/data/metric", json={"spec": raw, "owner": "u1", "raw": True}).json()
    assert r["status"] == "ok" and r["value"] == 30.0 and r["meta"]["window"] is None
    r = client.post("/data/metric", json={"spec": {**raw, "aggregation": "COUNT_DISTINCT", "column": "SKU"},
                                          "owner": "u1", "raw": True}).json()
    assert r["value"] == 3.0
    # no date column: a dateRange is the existing 400
    r = client.post("/data/metric", json={"spec": raw, "owner": "u1", "raw": True, "dateRange": {"lastNDays": 7}})
    assert r.status_code == 400 and "no date column" in r.json()["detail"]
    # a sheet whose column IS named `date` gets a date axis
    dated = _post(client, hash="dated", columns=["date", "target"],
                  rows=[["2026-08-01", 5], ["2026-08-08", 7], ["2026-07-01", 100]]).json()["table"]
    r = client.post("/data/metric", json={
        "spec": {"kind": "simple", "table": dated, "aggregation": "SUM", "column": "target"},
        "owner": "u1", "raw": True, "dateRange": {"lastNDays": 8}}).json()
    assert r["status"] == "ok" and r["value"] == 12.0
    assert r["meta"]["window"] == {"start": "2026-08-01", "end": "2026-08-08"}


def test_raw_spec_over_the_upload_is_capped_like_any_raw_spec(client, monkeypatch):
    import metric_sql  # noqa: PLC0415

    monkeypatch.setattr(metric_sql, "RAWSPEC_MAX_ROWS", 2)
    t = _post(client, hash="many", columns=["k", "v"], rows=[[f"k{i}", i] for i in range(10)]).json()["table"]
    r = client.post("/data/metric", json={
        "spec": {"kind": "simple", "table": t, "aggregation": "SUM", "column": "v"},
        "owner": "u1", "raw": True, "dimension": ["k"]}).json()
    assert len(r["series"]) == 2 and r["meta"]["truncated"] is True and r["meta"]["totalRows"] == 10


# ── join to the upload (one hop) ─────────────────────────────────────────────
def test_join_to_an_upload_on_a_shared_key(client):
    t = _post(client, hash="groups", columns=["sku_id", "promo_group"],
              rows=[[SKUS[0], "a"], [SKUS[1], "b"], [SKUS[2], "a"]]).json()["table"]
    r = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "dimension": ["promo_group"], "dateRange": {"lastNDays": 28},
        "filters": [{"column": "sku_id", "op": "in", "value": SKUS}],
        "join": {"table": t, "on": "sku_id", "select": ["promo_group"]}})
    assert r.status_code == 200, r.text
    by = {row["promo_group"]: row["value"] for row in r.json()["series"]}
    per_sku = client.post("/data/metric", json={
        "spec": SALES, "dimension": ["sku_id"], "dateRange": {"lastNDays": 28},
        "filters": [{"column": "sku_id", "op": "in", "value": SKUS}]}).json()["series"]
    v = {row["sku_id"]: row["value"] for row in per_sku}
    assert by == pytest.approx({"a": v[SKUS[0]] + v[SKUS[2]], "b": v[SKUS[1]]})


def test_join_to_an_upload_with_a_numeric_key_compares_as_text(client):
    # units is INTEGER on the fact; the sheet's `units` column is text here
    t = _post(client, hash="units-label", columns=["units", "band"],
              rows=[["1", "one"], ["2", "two"], ["3", "three"]]).json()["table"]
    r = client.post("/data/metric", json={
        "spec": SALES, "owner": "u1", "dimension": ["band"], "dateRange": {"lastNDays": 7},
        "filters": [{"column": "units", "op": "in", "value": [1, 2, 3]}],
        "join": {"table": t, "on": "units", "select": ["band"]}})
    assert r.status_code == 200, r.text
    assert {row["band"] for row in r.json()["series"]} <= {"one", "two", "three"}
    assert r.json()["series"]


# ── profile ──────────────────────────────────────────────────────────────────
def test_profile_of_an_upload(client):
    t = _post(client).json()["table"]
    r = client.get(f"/data/v3/profile/{t}", params={"owner": "u1"})
    assert r.status_code == 200, r.text
    p = r.json()
    assert p["table"] == t and p["rows"] == 3 and p["dateColumn"] == "Launch_Date"
    by = {c["name"]: c for c in p["columns"]}
    assert by["Target_Qty"]["class"] == "metric" and by["Target_Qty"]["max"] == 20.0
    assert by["Group"]["class"] == "dimension"
    assert {v["value"] for v in by["Group"]["topValues"]} == {"a", "b"}
    for c in p["columns"]:
        assert "rows" not in c and "values" not in c
    assert client.get(f"/data/v3/profile/{t}", params={"owner": "u2"}).status_code == 403
    assert client.get(f"/data/v3/profile/{t}").status_code == 403
    assert client.get("/data/v3/profile/upload_000000000000", params={"owner": "u1"}).status_code == 404
    # a universe table still profiles with or without an owner
    assert client.get("/data/v3/profile/dim_store", params={"owner": "u1"}).status_code == 200


# ── sources: a table this machine does not hold ─────────────────────────────
# Prod runs two machines and the registry is one process's memory (28-Sep-2026:
# registered on one, "unknown upload table" on the other). Forgetting the
# registry here IS the other machine.
def _sources(*pairs):
    import base64  # noqa: PLC0415
    import json  # noqa: PLC0415

    body = json.dumps([{"table": t, "url": u} for t, u in pairs]).encode("utf-8")
    return {"x-upload-sources": base64.urlsafe_b64encode(body).decode("ascii").rstrip("=")}


@pytest.fixture
def stored(monkeypatch):
    """The api-server's stored copies, by link; every fetch is recorded."""
    import json  # noqa: PLC0415

    store, fetched = {}, []

    def fetch(url):
        fetched.append(url)
        return json.dumps(store[url]).encode("utf-8")

    monkeypatch.setattr(uploads, "_fetch_source", fetch)
    monkeypatch.setenv("UPLOAD_SOURCE_HOSTS", "bucket.example")
    return store, fetched


def test_a_table_this_machine_never_saw_is_loaded_from_its_source(client, stored):
    store, fetched = stored
    t = _post(client).json()["table"]
    want = _explicit(client)
    url = f"https://munim.bucket.example/ask-upload-tables/u1/{t}.json?X-Amz-Signature=abc"
    store[url] = SHEET
    body = {"spec": SALES, "owner": "u1", "filters": [_vf(t)]}

    uploads._reset_for_tests()
    r = client.post("/data/metric", json=body)
    assert r.status_code == 400 and "unknown upload table" in r.json()["detail"]

    r = client.post("/data/metric", json=body, headers=_sources((t, url)))
    assert r.status_code == 200, r.text
    assert r.json() == want
    assert fetched == [url]
    # held now: the next request reads memory, not the bucket
    assert client.post("/data/metric", json=body, headers=_sources((t, url))).json() == want
    assert fetched == [url]

    # the three read routes heal the same way
    for path, params in ((f"/data/v3/uploads/{t}", {"owner": "u1"}),
                         (f"/data/v3/profile/{t}", {"owner": "u1"}),
                         ("/data/v3/values/search", {"table": t, "column": "SKU", "query": "diy", "owner": "u1"})):
        uploads._reset_for_tests()
        assert client.get(path, params=params).status_code in (400, 404), path
        assert client.get(path, params=params, headers=_sources((t, url))).status_code == 200, path


def test_a_source_is_refused_unless_it_is_this_owners_sheet_at_a_named_host(client, stored, monkeypatch):
    store, fetched = stored
    t = _post(client).json()["table"]
    good = f"https://bucket.example/{t}.json"
    store[good] = SHEET
    body = {"spec": SALES, "owner": "u1", "filters": [_vf(t)]}

    def refused(headers, payload=body):
        uploads._reset_for_tests()
        r = client.post("/data/metric", json=payload, headers=headers)
        assert r.status_code == 400 and "unknown upload table" in r.json()["detail"], r.text

    # a host nobody named, a look-alike, plain http, a redirect target
    for url in (f"https://elsewhere.example/{t}.json", f"https://bucket.example.evil.test/{t}.json",
                f"http://bucket.example/{t}.json", f"https://notbucket.example/{t}.json"):
        store[url] = SHEET
        refused(_sources((t, url)))
    assert fetched == []

    # someone else's sheet behind the link, or a different sheet of the same owner
    other = "https://bucket.example/other.json"
    store[other] = {**SHEET, "owner": "u2"}
    refused(_sources((t, other)))
    store[other] = {**SHEET, "hash": "sha-2"}
    refused(_sources((t, other)))
    # another owner holding the right link still gets nothing
    refused(_sources((t, good)), {**body, "owner": "u2"})

    # a link that cannot be read, and a header that is not what it should be
    refused(_sources((t, "https://bucket.example/missing.json")))
    refused({"x-upload-sources": "not base64 json"})

    # no host named at all: nothing is fetched
    fetched.clear()
    monkeypatch.delenv("UPLOAD_SOURCE_HOSTS")
    refused(_sources((t, good)))
    assert fetched == []


def test_a_loopback_stand_in_is_read_over_http_only_when_named(monkeypatch):
    monkeypatch.setenv("UPLOAD_SOURCE_HOSTS", "127.0.0.1")
    assert uploads.host_allowed("http://127.0.0.1:9000/b/k.json")
    assert not uploads.host_allowed("http://10.0.0.5/b/k.json")
    assert not uploads.host_allowed("file:///etc/passwd")
    monkeypatch.setenv("UPLOAD_SOURCE_HOSTS", "bucket.example")
    assert not uploads.host_allowed("http://127.0.0.1:9000/b/k.json")


# ── the universe is untouched ────────────────────────────────────────────────
def test_uploads_never_enter_the_universe(client):
    t = _post(client).json()["table"]
    assert not v3.has_table(t)
    assert t not in client.get("/data/v3/tables").json()
    assert not engine.is_registered(t)
    # outside a request no owner is bound: the table is not "known"
    assert not main._metric_table_known(t)
    with uploads.scoped_owner("u1"):
        assert main._metric_table_known(t)
    assert not main._metric_table_known(t)
