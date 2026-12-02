"""The Sales aggregates reconcile with the facts they are derived from.

These are the tests that would have caught the problem this work exists to fix:
`agg_trading_day` was built from an unpublished `sales_line` intermediate and
then went stale behind `scripts/fix_margins.py`, so network net sales read
Rs 379 Cr on the aggregate and Rs 319 Cr on `sales_sku_day` — the same question
answered 15% apart depending on which table it resolved to. Nothing failed,
because nothing checked.

Runs against the committed data/v3; skipped whole when it is absent (a
deployment reading a bucket, or a checkout without the files).
"""
import os
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.bigframe import whole  # noqa: E402  — a test may materialise; see tests/bigframe.py

import derived_sales  # noqa: E402
import manifest as _manifest  # noqa: E402
import v3  # noqa: E402

pytestmark = pytest.mark.skipif(
    not (v3.V3_DIR / "agg_trading_day.parquet").exists(),
    reason="data/v3 is not present",
)

MONEY = ["net_sales_inr", "gross_sales_inr", "discount_inr", "cogs_inr", "units"]


def _iso(frame: pd.DataFrame, col: str = "date") -> pd.DataFrame:
    """Both sides of every comparison on the ISO day. `v3.get_table` normalises
    a `date` column to str at load; `pd.read_parquet` gives datetime.date. A
    merge across the two silently matches nothing, so neither side is trusted
    to already be in the other's form."""
    return frame.assign(**{col: pd.to_datetime(frame[col]).dt.strftime("%Y-%m-%d")})


@pytest.fixture(scope="module")
def published():
    return {t: pd.read_parquet(v3.V3_DIR / f"{t}.parquet") for t in derived_sales.TABLES}


@pytest.fixture(scope="module")
def day(published):
    return _iso(published["agg_trading_day"])


# ── the reconciliation the stale aggregate failed ────────────────────────────
def test_network_rows_equal_the_sku_fact_day_by_day(day):
    ssd = whole("sales_sku_day")
    fact = _iso(ssd.groupby("date", observed=True)[MONEY].sum().reset_index())
    agg = day[day.grain_level == "network"][["date", *MONEY]]
    merged = agg.merge(fact, on="date", how="outer", suffixes=("_agg", "_fact"))
    assert len(merged) == len(agg) == len(fact)
    for col in MONEY:
        bad = merged[merged[f"{col}_agg"] != merged[f"{col}_fact"]]
        assert bad.empty, f"{col}: {len(bad)} days differ, first {bad.head(1).to_dict('records')}"


def test_store_bills_equal_the_footfall_day_sum(day):
    ff = v3.get_table("footfall")
    fact = _iso(ff.groupby(["date", "store_id"], as_index=False, observed=True).bills.sum())
    fact["store_id"] = fact["store_id"].astype(str)
    stores = day[(day.grain_level == "store") & (day.store_id != "web")][["date", "store_id", "bills"]]
    merged = stores.merge(fact, on=["date", "store_id"], how="outer", suffixes=("_agg", "_ff"))
    assert len(merged) == len(stores) == len(fact)
    assert (merged.bills_agg == merged.bills_ff).all()


def test_web_bills_equal_distinct_online_orders(day):
    fol = whole("fact_order_line")
    online = fol[fol.sales_channel.astype(str) == "online"]
    fact = _iso(online, "order_date").groupby("order_date").order_id.nunique().rename("bills")
    web = day[(day.grain_level == "store") & (day.store_id == "web")].set_index("date").bills
    assert web.sort_index().to_dict() == fact.sort_index().to_dict()


def test_channel_rows_are_the_sum_of_their_stores(day):
    stores = day[day.grain_level == "store"]
    channels = day[day.grain_level == "channel"]
    cols = [*MONEY, "bills"]
    physical = stores[stores.store_id != "web"].groupby("date")[cols].sum()
    assert (channels[channels.store_id == "STORES"].set_index("date")[cols] == physical).all().all()
    web = stores[stores.store_id == "web"].set_index("date")[cols]
    assert (channels[channels.store_id == "web"].set_index("date")[cols] == web).all().all()


def test_network_rows_are_the_sum_of_every_store(day):
    stores = day[day.grain_level == "store"]
    cols = [*MONEY, "bills"]
    total = stores.groupby("date")[cols].sum()
    assert (day[day.grain_level == "network"].set_index("date")[cols] == total).all().all()


def test_hourly_sums_to_the_day_and_network_sums_to_its_stores(published, day):
    hour = _iso(published["agg_trading_hour"])
    cols = ["net_sales_inr", "bills", "units"]
    per_day = hour[hour.grain_level == "store"].groupby(["date", "store_id"])[cols].sum()
    stores = day[day.grain_level == "store"].set_index(["date", "store_id"])[cols]
    assert (per_day.sort_index() == stores.sort_index()).all().all()

    per_hour = hour[hour.grain_level == "store"].groupby(["date", "hour"])[cols].sum()
    network = hour[hour.grain_level == "network"].set_index(["date", "hour"])[cols]
    assert (per_hour.sort_index() == network.sort_index()).all().all()


def test_period_rows_are_window_sums_of_the_day_table(published, day):
    period = published["agg_trading_period"]
    network = day[day.grain_level == "network"].sort_values("date")
    end = pd.Timestamp(network.date.max())
    last7 = network[pd.to_datetime(network.date) >= end - pd.Timedelta(days=6)]
    row = period[(period.period == "Last 7 days") & (period.store_id == "NETWORK")].iloc[0]
    assert row.days == 7
    for col in ("net_sales_inr", "bills", "units", "cogs_inr"):
        assert int(row[col]) == int(last7[col].sum()), col


def test_league_is_the_physical_store_rows_with_the_dimension_attached(published, day):
    league = _iso(published["agg_store_league_day"])
    stores = day[(day.grain_level == "store") & (day.store_id != "web")]
    cols = [*MONEY, "bills"]
    assert (league.set_index(["date", "store_id"])[cols].sort_index()
            == stores.set_index(["date", "store_id"])[cols].sort_index()).all().all()
    assert "web" not in set(league.store_id)
    assert league.store_name.notna().all()


def test_the_weekday_baselines_match_the_documented_pandas_rule(day):
    """The SQL window == the convention stated in every doc, `metrics/
    input_metrics._weekday_baseline` and `tests/test_profit_baseline.py`:
    per grain member and weekday, the median of the trailing four same-weekday
    values shifted by one, NaN until two of them exist — over the days since
    the member's last located level change (derived_sales.level_floors), with
    the seven-day level as the fallback while fewer than two exist since it.

    Asserted on the published data so the SQL and the pandas form cannot drift
    apart in the one direction a synthetic unit test would never see.
    """
    from tests.baseline_reference import reference_baseline  # noqa: PLC0415

    frame = day.sort_values("date", kind="stable")
    floors = derived_sales.level_floors(frame)
    for value, baseline in (("net_sales_inr", "baseline_inr"),
                            ("gross_profit_inr", "baseline_profit_inr")):
        expected, basis = reference_baseline(frame, value, floors)
        pd.testing.assert_series_equal(
            frame[baseline].reset_index(drop=True),
            expected.reset_index(drop=True),
            check_names=False,
        )
        if baseline == "baseline_inr":
            pd.testing.assert_series_equal(
                frame["baseline_basis"].reset_index(drop=True).astype("object").where(frame["baseline_basis"].notna().to_numpy(), None),
                basis.reset_index(drop=True),
                check_names=False,
            )


def test_the_web_baseline_is_not_the_pre_8_sep_double_counted_one(day):
    """The bug the pandas original had: it partitioned by (store_id, weekday)
    alone, so web's store row and its identical channel row formed ONE series
    and every web baseline was a median over each day counted twice — 486 of
    540 rows wrong, and the first baseline fired four days early.

    The two rows must now carry the same baseline as each other (same member),
    and it must be the median over DISTINCT days.
    """
    web = day[day.store_id == "web"].sort_values(["date", "grain_level"])
    store = web[web.grain_level == "store"].set_index("date")
    channel = web[web.grain_level == "channel"].set_index("date")
    pd.testing.assert_series_equal(store.baseline_inr, channel.baseline_inr, check_names=False)
    # Four days of history is not enough for a baseline under the correct rule;
    # under the doubled series it was.
    first_seven = sorted(store.index)[:7]
    assert store.loc[first_seven, "baseline_inr"].isna().all()


# ── the definition is the file ───────────────────────────────────────────────
@pytest.mark.parametrize("table", derived_sales.TABLES)
def test_published_parquet_equals_a_fresh_run_of_the_definition(table, published):
    """Idempotence: `scripts/build_derived.py` run again writes the same rows.

    This is what makes the SQL in semantic/ the definition rather than a
    plausible-looking second implementation — if the committed file drifts from
    what the statement produces, this fails instead of the drift shipping.
    """
    fresh = derived_sales.build(table)
    pd.testing.assert_frame_equal(fresh, published[table], check_exact=True)


def test_a_windowed_build_matches_the_full_build_on_the_days_it_emits(published):
    """The live-tail hook: `build(start=...)` is the SAME definition over a
    window, baseline included — the scan reaches BASELINE_LOOKBACK_DAYS further
    back than the first emitted day precisely so it is."""
    full = published["agg_trading_day"]
    start = sorted(set(full.date))[-14]
    windowed = derived_sales.build("agg_trading_day", start=start)
    expected = full[full.date >= start].reset_index(drop=True)
    pd.testing.assert_frame_equal(windowed.reset_index(drop=True), expected, check_exact=True)


def test_the_manifest_covers_what_was_published():
    published_manifest = _manifest.load(v3.V3_DIR)
    assert published_manifest is not None
    assert _manifest.check(published_manifest, v3.V3_DIR) == {}


def test_sales_line_reconciles():
    """The bill-line fact (data/v3/sales_line/, partitioned) sums to the SKU
    fact cell by cell, its bills are the aggregate's bills, and the visit fact
    is its identified (customer, date) sums — the three equalities that make a
    bill-level answer the same rupees as a board figure. Guards the staleness
    found 9-Sep-2026 (a visit fact derived from pre-fix lines, ~19% high)."""
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415
    import v3  # noqa: PLC0415

    if not v3.table_files("sales_line") or v3.table_path("sales_sku_day") is None:
        pytest.skip("no published sales_line/ in this checkout")
    sl = engine.parquet_from("sales_line")
    ssd = engine.parquet_from("sales_sku_day")
    agg = engine.parquet_from("agg_trading_day")
    cv = engine.parquet_from("fact_customer_visit")
    con = duckdb.connect()
    q = lambda sql: con.execute(sql).fetchone()  # noqa: E731

    cells = q(f"""
        WITH l AS (SELECT date, store_id, sku_id, sum(qty) units, sum(gross_sales_inr) gross,
                          sum(discount_inr) disc, sum(net_sales_inr) net, sum(cogs_inr) cogs
                   FROM {sl} GROUP BY ALL),
             s AS (SELECT CAST(date AS DATE) date, store_id, sku_id, units, gross_sales_inr gross,
                          discount_inr disc, net_sales_inr net, cogs_inr cogs FROM {ssd} WHERE units > 0)
        SELECT count(*),
               sum(l.units IS DISTINCT FROM s.units OR l.gross IS DISTINCT FROM s.gross
                   OR l.disc IS DISTINCT FROM s.disc OR l.net IS DISTINCT FROM s.net
                   OR l.cogs IS DISTINCT FROM s.cogs),
               (SELECT count(*) FROM l) - count(*)
        FROM s LEFT JOIN l ON l.date = s.date AND l.store_id = s.store_id AND l.sku_id = s.sku_id""")
    assert cells[0] > 500_000, "the SKU fact should have ~546K selling cells"
    assert cells[1] == 0, f"{cells[1]} SKU-day cells where the lines do not sum to sales_sku_day"
    assert cells[2] == 0, f"{cells[2]} line cells with no sales_sku_day row"

    bills = q(f"""
        WITH l AS (SELECT date, store_id, count(DISTINCT txn_id) bills FROM {sl} GROUP BY ALL),
             a AS (SELECT CAST(date AS DATE) date, store_id, bills FROM {agg} WHERE grain_level = 'store')
        SELECT count(*), sum(l.bills IS DISTINCT FROM a.bills)
        FROM a LEFT JOIN l USING (date, store_id)""")
    assert bills[0] == 6480 and bills[1] == 0, f"{bills[1]} store-days where distinct bills != agg_trading_day.bills"

    visits = q(f"""
        WITH l AS (SELECT customer_id, date, sum(net_sales_inr) sales FROM {sl}
                   WHERE customer_id IS NOT NULL GROUP BY ALL),
             v AS (SELECT CAST(customer_id AS VARCHAR) customer_id, CAST(date AS DATE) date, sales FROM {cv})
        SELECT (SELECT count(*) FROM l), (SELECT count(*) FROM v),
               (SELECT count(*) FROM v LEFT JOIN l USING (customer_id, date)
                 WHERE l.sales IS DISTINCT FROM v.sales)""")
    assert visits[0] == visits[1], f"visit rows {visits[1]:,} vs identified (customer, date) pairs {visits[0]:,}"
    assert visits[2] == 0, f"{visits[2]} visit rows whose sales differ from the lines"



# ── An online-only network (a Shopify brand): the whole day, from real orders ──
# 2-Oct-2026: the web shape was always cut to 10:00-20:00 and renormalised —
# right for a network whose axis is its shops' trading hours, invented for a
# brand with no shops, whose orders run round the clock (PilotStore: a third of
# them between 21:00 and 09:00, "sold by 16:00" read Rs 44.2k against a true
# Rs 38.8k). With footfall empty, web keeps hours 0-23 and each hour carries
# its own orders' net sales, bills and units.
_ONLINE_ONLY_PROBE = r'''
import json
import derived_sales
df = derived_sales.build("agg_trading_hour")
df = df[df.grain_level == "store"].sort_values(["date", "hour"])
print("@@" + json.dumps(df[["hour", "net_sales_inr", "bills", "units"]].astype(int).values.tolist()))
'''


def test_an_online_only_network_keeps_its_real_hours(tmp_path):
    import json
    import subprocess
    from datetime import date, datetime

    d = date(2026, 10, 1)
    # (hour, order, net, qty): one order at 00h, two at 09h, one at 22h
    lines = [(0, "o1", 500.4, 1), (9, "o2", 1200.0, 2), (9, "o3", 299.6, 1), (22, "o4", 3000.0, 3)]
    pd.DataFrame([{"order_id": o, "sku_id": "A", "ordered_quantity": q, "gross_sales_inr": n, "cogs_inr": None,
                   "discount_inr": 0.0, "net_sales_inr": n, "refunded_quantity": 0, "refund_value_inr": 0.0,
                   "line_item_id": o, "order_created_at": datetime(d.year, d.month, d.day, h), "order_date": d,
                   "sales_channel": "online"} for h, o, n, q in lines]).to_parquet(tmp_path / "fact_order_line.parquet")
    pd.DataFrame([{"date": d, "store_id": "web", "sku_id": "A", "units": 7, "gross_sales_inr": 5000.0,
                   "discount_inr": 0.0, "net_sales_inr": 5000.0, "cogs_inr": None}]).to_parquet(tmp_path / "sales_sku_day.parquet")
    pd.DataFrame({"date": pd.Series(dtype="object"), "store_id": pd.Series(dtype="object"),
                  "hour": pd.Series(dtype="int64"), "bills": pd.Series(dtype="int64"),
                  "visitors": pd.Series(dtype="int64")}).to_parquet(tmp_path / "footfall.parquet")
    pd.DataFrame({"date": pd.Series(dtype="object"), "store_id": pd.Series(dtype="object"),
                  "sku_id": pd.Series(dtype="object"), "forecast_net_sales_inr": pd.Series(dtype="float64")}
                 ).to_parquet(tmp_path / "forecast_sku_day.parquet")

    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"DATA_V3_DIR": str(tmp_path), "PYTHONIOENCODING": "utf-8"})
    service = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    r = subprocess.run([sys.executable, "-c", _ONLINE_ONLY_PROBE], cwd=service, env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    rows = json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])
    # Hours outside 10-20 survive, and each hour is its own orders — to the rupee.
    assert rows == [[0, 500, 1, 1], [9, 1500, 2, 3], [22, 3000, 1, 3]]
    # The identity the pacing cards divide by still holds: the hours sum to the day.
    assert sum(x[1] for x in rows) == 5000 and sum(x[2] for x in rows) == 4 and sum(x[3] for x in rows) == 7
