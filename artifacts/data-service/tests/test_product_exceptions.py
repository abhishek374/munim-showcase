"""/product/exceptions picks a cohort only when the maturity tile reads it as behind.

4-Oct-2026 (PilotStore): a 25-SKU cohort 3.2 points behind the D5 curve was
flagged "behind the catalogue's D5 curve" while the SKU-maturity tile, on the
same numbers, read it as "in line with the catalogue's usual curve".
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import product  # noqa: E402

WHOLE = {"d5": 15.2, "d15": 20.7, "d30": 27.2}


def _row(label, gap, n=25):
    return {"label": label, "note": f"{n} SKUs launched within 7 days of each other", "n": n,
            "milestoneKey": "d5", "d5": WHOLE["d5"] + gap, "gap": gap}


def test_a_cohort_inside_the_edge_is_not_an_exception():
    pane = {"whole": WHOLE, "cohorts": [_row("26 Aug – 1 Sep 2026", -3.2), _row("2 Sep – 8 Sep 2026", 21.1)]}
    assert product._worst_behind_cohort(pane) is None


def test_the_furthest_behind_past_the_edge_is_picked():
    pane = {"whole": WHOLE, "cohorts": [_row("A", -8.0), _row("B", -12.5), _row("C", -3.0), _row("D", 4.0)]}
    worst = product._worst_behind_cohort(pane)
    assert worst["label"] == "B"
    assert worst["base"] == WHOLE["d5"] and worst["key"] == "d5" and worst["gap"] == -12.5


def test_the_edge_is_the_tiles_own():
    # exactly at the edge the tile reads "behind", so the card flags it too
    pane = {"whole": WHOLE, "cohorts": [_row("A", -product.COHORT_CURVE_EDGE_PP)]}
    assert product._worst_behind_cohort(pane)["label"] == "A"


# ── the occasion "opportunity" ──────────────────────────────────────────────
import pandas as pd  # noqa: E402

T = pd.Timestamp


def test_an_occasion_that_lowered_sales_last_year_is_no_opportunity():
    # PilotStore 4-Oct-2026: Maha Navami ran −30.6% against its baseline last year.
    assert not product._is_opportunity(-30.6, 9)
    assert not product._is_opportunity(0.0, 9)
    assert not product._is_opportunity(None, 9)
    assert product._is_opportunity(59.4, 11)


def test_the_forecast_must_reach_the_window():
    fmax = T("2026-10-31")
    # Deepavali 21 Oct – 11 Nov: the forecast covers 11 of its 22 days.
    assert product._forecast_days(T("2026-10-21"), T("2026-11-11"), fmax) == 11
    # Fully covered, and entirely past the horizon.
    assert product._forecast_days(T("2026-10-13"), T("2026-10-21"), fmax) == 9
    assert product._forecast_days(T("2026-12-08"), T("2026-12-31"), fmax) == 0
    assert product._forecast_days(T("2026-10-13"), T("2026-10-21"), pd.NaT) == 0
    assert not product._is_opportunity(116.1, 0)


# ── plain-language cards (24-Nov-2026) ─────────────────────────────────────────
from display_names import short_label  # noqa: E402


def test_short_label_is_the_name_a_person_says():
    assert short_label("DIY Block Set Super Hero - Batman #4380") == "Batman #4380"
    assert short_label("Soft Plush Panda") == "Soft Plush Panda"
    assert short_label("Winter Candle 220g") == "Winter Candle 220g"
    assert short_label("Hand Painted Ceramic Coffee Mug With Lid Large #12") == "Hand Painted Ceramic #12"
    assert short_label("") == ""


def test_the_family_is_the_same_product_under_other_listings():
    sku = pd.DataFrame({"sku_id": ["1", "2", "3"], "sku_name": ["Batman", "Batman", "Robin"]})
    rows = [
        {"sku": "1", "name": "Batman #1", "s30": 31_075.0, "s30Prior": 68_400.0},
        {"sku": "2", "name": "Batman #2", "s30": 78_600.0, "s30Prior": 22_000.0},
        {"sku": "3", "name": "Robin", "s30": 5_000.0, "s30Prior": 5_000.0},
    ]
    fam = product._family_of("1", sku, rows)
    assert fam["listings"] == 1 and fam["s30"] == 78_600.0 and fam["s30Prior"] == 22_000.0
    assert fam["top"]["shortName"] == "Batman #2"
    assert product._family_of("3", sku, rows) is None


def test_a_deleted_category_never_leads_an_occasion():
    assert product._is_deleted_cat("Deleted product")
    assert not product._is_deleted_cat("Soft Toy")
