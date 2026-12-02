"""Fix 2 of the PilotStore Ask root-cause trace (6-Oct-2026): wrong or partial
data from the tool layer (origin class D in Claude outputs/ask-root-cause).

1. A week has two readings: the rolling 7 days and the Mon–Sun calendar week.
   date_window.week_readings names the calendar windows; /data/metric computes
   them beside a rolling-7-day scalar when asked (`weekReadings`) — r1, s1.
2. A plural phrase matches through its singular (value_search: "DIY block
   sets" is in no SKU name, "DIY Block Set" is in 98) — s1.
3. product_facts: the launch is the title's FIRST SALE in the data we have
   (founder decision, 7-Oct-2026, replacing fix 2's listing-date rule): the
   listing date (dim_sku.launch_date) is not read, and a product that never
   sold has no launch and no row — s5.
4. repeat_customer_count_share: repeat customers as a share of CUSTOMERS, beside
   the sales share repeat_customer_share — s4.
5. One spelling per product title, for exact relistings only: "DIY - Cherry
   Blossom" / "DIY- Cherry Blossom" — j8, r1. A plural is not a relisting:
   "DIY Pixel Characters" / "DIY Pixel Character" are two products (founder
   decision, 7-Oct-2026).

The brand cases run DuckDB over a COPY of the PilotStore brand folder (never the
folder itself), skipped when it is not on this machine. Truth: Claude
outputs/.../2026-10-05-batch5/truth-notes.md (data to Thu 1 Oct 2026).

    python -m pytest tests/test_fix2_data_layer.py -q
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

from date_window import week_readings  # noqa: E402
from derived_facts import merge_title_variants, title_key  # noqa: E402
from value_search import singular_phrase  # noqa: E402

PILOTSTORE = Path(os.environ.get("PILOTSTORE_BRAND_DIR", "C:/munim-brands-p5/t_pilot"))


# ── 1. calendar-week readings (pure) ─────────────────────────────────────────

def test_week_readings_on_a_thursday():
    # data to Thu 1 Oct 2026: this week so far is Mon 28 Sep – Thu 1 Oct (4 days)
    assert week_readings("2026-10-01", {"lastNDays": 7}) == [
        {"reading": "week_to_date", "start": "2026-09-28", "end": "2026-10-01", "days": 4},
        {"reading": "last_full_week", "start": "2026-09-21", "end": "2026-09-27", "days": 7},
        {"reading": "week_before_last", "start": "2026-09-14", "end": "2026-09-20", "days": 7},
    ]


def test_week_readings_on_a_sunday_have_no_part_week():
    out = week_readings("2026-09-27", {"lastNDays": 7})
    assert [w["reading"] for w in out] == ["last_full_week", "week_before_last"]
    assert out[0]["start"] == "2026-09-21" and out[0]["end"] == "2026-09-27"


@pytest.mark.parametrize("dr", [{"lastNDays": 30}, {"lastNDays": 7, "offsetDays": 7}, {"mtd": True},
                                {"calendarMonths": 1}, {"start": "2026-09-01", "end": "2026-09-07"}, None])
def test_week_readings_only_beside_the_rolling_seven_days(dr):
    assert week_readings("2026-10-01", dr) == []


# ── 2. plural phrases (pure) ─────────────────────────────────────────────────

def test_singular_phrase():
    assert singular_phrase("DIY block sets") == "DIY block set"
    assert singular_phrase("Glass tumblers") == "Glass tumbler"
    assert singular_phrase("glass") == "glass"          # "ss" stays
    assert singular_phrase("bus") == "bus"              # three letters stay
    assert singular_phrase("DIY Block") == "DIY Block"


# ── 5. title variants (pure) ─────────────────────────────────────────────────

def test_title_key_reads_exact_relistings_as_one():
    assert title_key("DIY Pixel Characters") != title_key("DIY Pixel Character")  # a plural is another product
    assert title_key("Mug - Hearts") != title_key("Mug Heart")
    assert title_key("  DIY  Pixel CHARACTER ") == title_key("DIY Pixel Character")
    assert title_key("DIY - Cherry Blossom") == title_key("DIY- Cherry Blossom")
    assert title_key("Lunch bag") == title_key("Lunch Bag")
    assert title_key("Glass Tumbler - Daisy") != title_key("Glass Tumbler - Cherry Daisy")
    assert title_key(None) is None


def test_merge_title_variants_takes_the_commonest_spelling_and_the_current_name():
    df = pd.DataFrame({
        "sku_id": ["a1", "a2", "a3", "b1", "d1", "c1", "c2"],
        "product_id": ["A", "A", "A", "B", "D", "C", "C"],
        "product_title": ["DIY - Cherry Blossom", "DIY - Cherry Blossom", "DIY - Cherry Blossom",
                          "DIY- Cherry Blossom", "DIY - Cherry Blossoms", "Old name", "New name"],
        "is_current": [True, True, True, True, True, False, True],
    })
    notes = merge_title_variants(df)
    assert list(df["product_title"]) == (["DIY - Cherry Blossom"] * 4
                                         + ["DIY - Cherry Blossoms", "New name", "New name"])  # the plural stays
    assert notes == ["'DIY - Cherry Blossom' <- ['DIY - Cherry Blossom', 'DIY- Cherry Blossom']"]
    again = df.copy()
    assert merge_title_variants(again) == [] and again["product_title"].equals(df["product_title"])  # idempotent


# ── the brand folder, copied ─────────────────────────────────────────────────

_PROBE = r'''
import json, subprocess, sys
from fastapi.testclient import TestClient
import main, value_search
c = TestClient(main.app)
def post(body):
    r = c.post("/data/metric", json=body)
    return {"code": r.status_code, **r.json()}
units = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}
join = {"table": "dim_sku", "on": "sku_id", "select": ["sku_name"]}
diy = [{"column": "sku_name", "op": "contains", "value": "DIY Block Set"}]
net = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"}
out = {
  "s1_last7": post({"spec": units, "filters": diy, "join": join, "dateRange": {"lastNDays": 7}, "weekReadings": True}),
  "s1_prior7": post({"spec": units, "filters": diy, "join": join, "dateRange": {"lastNDays": 7, "offsetDays": 7}, "weekReadings": True}),
  "s1_plain": post({"spec": units, "filters": diy, "join": join, "dateRange": {"lastNDays": 7}}),
  "r1_net": post({"spec": net, "dateRange": {"lastNDays": 7}, "weekReadings": True}),
  "plural": value_search.search("dim_sku", "sku_name", "DIY block sets", 8),
  "count_share": post({"spec": {"kind": "registry", "fn": "repeat_customer_count_share"}, "dateRange": {"lastNDays": 30}}),
  "sales_share": post({"spec": {"kind": "registry", "fn": "repeat_customer_share"}, "dateRange": {"lastNDays": 30}}),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def web(tmp_path_factory):
    """A copy of the PilotStore brand folder with dim_sku and product_facts rebuilt
    by this branch's code — the original is only ever read."""
    if not (PILOTSTORE / "v3" / "dim_sku.parquet").exists():
        pytest.skip(f"PilotStore brand folder not on this machine ({PILOTSTORE})")
    root = tmp_path_factory.mktemp("fix2") / "t_pilot"
    shutil.copytree(PILOTSTORE, root)
    for only in ("dim_sku", "product_facts"):
        r = subprocess.run([sys.executable, "scripts/build_derived.py", "--dir", str(root / "v3"), "--only", only],
                           cwd=str(_SERVICE), capture_output=True, text=True, timeout=600, encoding="utf-8")
        assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    return root


@pytest.fixture(scope="module")
def probe(web):
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(web), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env, capture_output=True,
                       text=True, timeout=600, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


def test_s1_both_readings_of_the_week_from_executed_rows(probe):
    last7 = probe["s1_last7"]
    assert last7["code"] == 200 and last7["value"] == 681                       # 25 Sep – 1 Oct
    assert probe["s1_prior7"]["value"] == 716                                    # 18 – 24 Sep
    readings = {w["reading"]: w for w in last7["meta"]["weekReadings"]}
    assert readings["week_to_date"] == {"reading": "week_to_date", "start": "2026-09-28", "end": "2026-10-01", "days": 4, "value": 415}
    assert readings["last_full_week"]["value"] == 700                           # Mon 21 – Sun 27 Sep
    assert readings["week_before_last"]["value"] == 695                         # 14 – 20 Sep
    # only the unshifted call, and only when asked
    assert "weekReadings" not in probe["s1_prior7"]["meta"]
    assert "weekReadings" not in probe["s1_plain"]["meta"]


def test_r1_calendar_week_net_sales(probe):
    readings = {w["reading"]: w for w in probe["r1_net"]["meta"]["weekReadings"]}
    # truth: Mon–Sun 21–27 Sep ₹3,84,432.38 vs 14–20 Sep ₹3,34,319.40 (+15.0%), ex-GST as stored
    assert readings["last_full_week"]["value"] == pytest.approx(384432.38, abs=1)
    assert readings["week_before_last"]["value"] == pytest.approx(334319.40, abs=1)


def test_s1_plural_phrase_matches_its_singular(probe):
    p = probe["plural"]
    assert p.get("matchedPhrase") == "DIY block set"
    assert len(p["candidates"]) == 8
    assert all("diy block set" in c["value"].lower() for c in p["candidates"])


def test_s4_repeat_share_of_customers_beside_the_share_of_sales(probe):
    row = probe["count_share"]["series"][0]
    # 183 of the 3,165 customers who bought 2 Sep – 1 Oct had bought on an earlier day
    assert (row["customers"], row["repeat_customers"]) == (3165, 183)
    assert row["value"] == pytest.approx(5.78, abs=0.01)
    assert (row["window_from"], row["window_to"]) == ("2026-09-02", "2026-10-01")
    # the sales share is unchanged (8.05%): two metrics, two names
    assert probe["sales_share"]["value"] == pytest.approx(8.05, abs=0.01)


def test_s5_launch_is_the_first_sale_in_the_data(web):
    pf = pd.read_parquet(web / "v3" / "product_facts.parquet")
    tumblers = pf[pf["product_title"].str.startswith("Glass Tumbler")].set_index("product_title")
    # listed 24 Sep, first sold 27 Sep: the launch is the first sale (fix 2 said 24 Sep)
    assert str(tumblers.loc["Glass Tumbler - Cherry Daisy", "product_launch_date"])[:10] == "2026-09-27"
    # listed 25 Aug, never sold: no launch, no row (fix 2 had them with zero units)
    for name in ("Glass Tumbler - Huntrix", "Glass Tumbler - Strawberry", "Glass Tumbler - Avacado"):
        assert name not in tumblers.index
    # every row's launch is its title's first sale on sales_line (through dim_sku's current title)
    sku = pd.read_parquet(web / "v3" / "dim_sku.parquet")
    sku = sku[sku["is_current"].astype(bool)].drop_duplicates("sku_id")
    sl = pd.read_parquet(web / "v3" / "sales_line", columns=["sku_id", "date"])
    sl = sl.assign(sku_id=sl["sku_id"].astype(str)).merge(
        sku.assign(sku_id=sku["sku_id"].astype(str))[["sku_id", "product_title"]], on="sku_id")
    first = pd.to_datetime(sl.groupby("product_title")["date"].min()).dt.strftime("%Y-%m-%d")
    got = pf.dropna(subset=["product_title"]).groupby("product_title")["product_launch_date"].min()
    got = pd.to_datetime(got).dt.strftime("%Y-%m-%d")
    common = got.index.intersection(first.index)
    assert len(common) == len(got) and (got[common] == first[common]).all()


def test_j8_exact_relistings_are_one_product_plurals_are_two(web):
    sku = pd.read_parquet(web / "v3" / "dim_sku.parquet")
    titles = set(sku["product_title"].dropna())
    assert {"DIY Pixel Characters", "DIY Pixel Character"} <= titles
    assert len({t for t in titles if "cherry blossom" in t.lower() and t.lower().startswith("diy")}) == 1
    pf = pd.read_parquet(web / "v3" / "product_facts.parquet")
    launch = pf.groupby("product_title")["product_launch_date"].agg(["min", "nunique"])
    # each title launches once, on its own first sale: Characters 31 May, Character 24 Jul
    assert launch.loc["DIY Pixel Characters", "nunique"] == 1 and launch.loc["DIY Pixel Character", "nunique"] == 1
    assert str(launch.loc["DIY Pixel Characters", "min"])[:10] == "2026-05-31"
    assert str(launch.loc["DIY Pixel Character", "min"])[:10] == "2026-07-24"
