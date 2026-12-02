"""Board-number fixes from the PilotStore tile-by-tile verification (4-Oct-2026).

1. display_names.distinct_labels: two SKUs sharing a title in one list get an
   id tail; a unique title is untouched.
2. Winners & losers classifies on the SAME 30 days for the forecast band and
   the actual (it used 29 days of band against 30 days of sales, which pushed
   SKUs over the top of their band).

    python -m pytest tests/test_board_numbers.py -q
"""
import sys
from pathlib import Path

import pandas as pd

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

from display_names import distinct_labels  # noqa: E402
import product  # noqa: E402


def test_unique_titles_are_untouched():
    assert distinct_labels([("1", "Socks - Sushi"), ("2", "Bag")]) == {"1": "Socks - Sushi", "2": "Bag"}


def test_shared_titles_get_the_shortest_telling_tail():
    out = distinct_labels([
        ("54364832039228", "DIY Block Set Super Hero - Spider Man"),
        ("53342320886076", "DIY Block Set Super Hero - Spider Man"),
        ("52848195862844", "Socks - Sushi"),
    ])
    assert out["54364832039228"] == "DIY Block Set Super Hero - Spider Man · SKU …9228"
    assert out["53342320886076"] == "DIY Block Set Super Hero - Spider Man · SKU …6076"
    assert out["52848195862844"] == "Socks - Sushi"
    # Numeric tails that collide at 4 digits grow until they differ.
    out = distinct_labels([("110000", "X"), ("210000", "X")])
    assert out == {"110000": "X · SKU 110000", "210000": "X · SKU 210000"}
    out = distinct_labels([("5510000", "X"), ("5520000", "X")])
    assert out == {"5510000": "X · SKU …10000", "5520000": "X · SKU …20000"}
    # A readable id is shown whole.
    out = distinct_labels([("sku-candles-11", "Belly Pot"), ("sku-candles-01", "Belly Pot")])
    assert out == {"sku-candles-11": "Belly Pot · SKU sku-candles-11", "sku-candles-01": "Belly Pot · SKU sku-candles-01"}


def test_a_missing_title_falls_back_to_the_id():
    assert distinct_labels([("9", None)]) == {"9": "9"}


def _wl_frame(band_on_first_day: float) -> dict:
    """One SKU selling 1 unit on each of the 30 days D-29 … D (30 units), with
    a forecast band of 0.9–1.0 units on each of those days, plus
    `band_on_first_day` on D-29 itself."""
    D = pd.Timestamp("2026-10-01")
    days = [D - pd.Timedelta(days=i) for i in range(30)]
    ssd = pd.DataFrame({
        "_d": days, "sku_id": "s1", "kind": "online", "units": 1,
        "net_sales_inr": 100, "cogs_inr": 0,
    })
    fsku = pd.DataFrame({
        "_d": days, "sku_id": "s1",
        "lower_80_units": [0.9] * 29 + [0.9],
        "upper_80_units": [1.0] * 29 + [band_on_first_day],
    })
    sku = pd.DataFrame({"sku_id": ["s1"], "sku_name": ["One"], "category": ["C"],
                        "list_price": [100.0], "image_path": [None]})
    sca = pd.DataFrame({"sku_id": ["s1"], "store_id": ["web"], "is_purchasable": [True],
                        "lf": [pd.Timestamp("2026-01-01")], "lt": [pd.NaT]})
    return {"D": D, "ssd": ssd, "fsku": fsku, "sku": sku, "sca": sca}


def test_winners_losers_band_covers_the_same_30_days_as_the_actual():
    # 30 units against a 30-day band topping out at 29 × 1.0 + 1.0 = 30: inside
    # the band, so Steady. With the old 29-day band (top 29) it read accelerating.
    rows = product._classify_skus(_wl_frame(band_on_first_day=1.0))
    assert rows[0]["quad"] == "Steady"
    # A real breakout over the full 30-day band still classifies as accelerating.
    rows = product._classify_skus(_wl_frame(band_on_first_day=0.0))
    assert rows[0]["quad"] in ("Winner", "Emerging")


# ── follow-ups (4-Oct-2026) ──────────────────────────────────────────────────
import v3  # noqa: E402
from metrics import forecast_month  # noqa: E402


def test_withdrawn_products_are_not_fallers():
    sku = pd.DataFrame({"sku_id": ["a", "b", "c", "d", "e"], "is_current": [True] * 5,
                        "product_status": ["active", "draft", "DELETED", "archived", "unlisted"]})
    assert v3._withdrawn_skus(sku) == {"b", "c", "d"}
    # Legacy dim_sku has no product_status: nothing is withdrawn.
    assert v3._withdrawn_skus(sku.drop(columns=["product_status"])) == set()


def test_a_brand_has_no_catalogue_targets(monkeypatch):
    monkeypatch.setattr(product._brand, "current", lambda: object())
    assert product._catalog_targets() is None
    monkeypatch.setattr(product._brand, "current", lambda: None)
    assert product._catalog_targets() == {"pctSoldWeekday": 30, "pctSoldWeekend": 35, "skusTo80": 60, "newSkuShare": [8, 15]}


def test_same_month_last_year_knows_a_part_month():
    # Data 8 May 2024 – 1 Oct 2026. Oct 2027's "last year" is the one synced day of Oct 2026.
    assert forecast_month.last_year_days("2027-10", "2024-05-08", "2026-10-01") == 1
    assert forecast_month.last_year_days("2026-10", "2024-05-08", "2026-10-01") == 31
    # The month the data starts in is a part month too.
    assert forecast_month.last_year_days("2025-05", "2024-05-08", "2026-10-01") == 24
    # Before the data starts: nothing.
    assert forecast_month.last_year_days("2024-03", "2024-05-08", "2026-10-01") == 0


def test_catalogue_labels_one_name_per_sku_everywhere():
    """dim_sku.display_name wins; without it the same "#tail" rule runs over the whole
    catalogue, so a SKU's label never depends on which list it is in."""
    import pandas as pd
    from display_names import catalogue_labels

    sku = pd.DataFrame({"sku_id": ["1004380", "2009900", "3001111"], "sku_name": ["Mug", "Mug", "Cup"]})
    assert catalogue_labels(sku) == {"1004380": "Mug #4380", "2009900": "Mug #9900", "3001111": "Cup"}
    sku["display_name"] = ["Mug (blue)", "", None]
    got = catalogue_labels(sku)
    assert got["1004380"] == "Mug (blue)" and got["2009900"] == "Mug #9900" and got["3001111"] == "Cup"
