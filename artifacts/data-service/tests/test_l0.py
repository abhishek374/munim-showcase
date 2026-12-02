"""The L0 read's gate readings over plain series (l0._gate). The figures themselves
are the boards' own functions, so only the reading built on them is tested here.

    python -m pytest tests/test_l0.py -q
"""
from datetime import date, timedelta

import l0

END = date(2026, 10, 31)


def _rows(n=120, spike=1.0):
    rows = {}
    for i in range(n):
        d = END - timedelta(days=i)
        sales = (1000.0 + 40 * (i % 5)) * (spike if i == 0 else 1.0)
        rows[d.isoformat()] = {"netSales": sales, "bills": 10.0, "sessions": 500.0, "webOrders": 10.0,
                               "newSkuSales": sales * 0.1, "catalogueSales": sales}
    return rows


def _reading(rows, field, profile, parts=None):
    return l0._gate(rows, "b", field, field, profile, parts, END.isoformat(), 1, set())


def test_a_steady_day_is_not_flagged_and_a_large_move_is():
    assert _reading(_rows(), "netSales", {"kind": "amount"})["flagged"] is False
    assert _reading(_rows(spike=3.0), "netSales", {"kind": "amount"})["flagged"] is True


def test_shares_read_as_percentages_like_the_boards():
    rows = _rows()
    assert round(_reading(rows, "conversion", {"kind": "rate", "minDenominator": 30}, ("webOrders", "sessions"))["observed"], 2) == 2.0
    assert round(_reading(rows, "newSkuShare", {"kind": "ratio"}, ("newSkuSales", "catalogueSales"))["observed"], 2) == 10.0


def test_the_window_ends_on_the_day_asked_for():
    r = l0._gate(_rows(), "b", "netSales", "x", {"kind": "amount"}, None, END.isoformat(), 7, set())
    assert (r["start"], r["end"], r["windowDays"]) == ("2026-10-25", "2026-10-31", 7)
