"""The v3 pulse / prompt endpoints (8-Sep-2026) — the shapes the api-server
report path (pulse/data-service-adapter.ts), the digest and Ask's prompt
snapshot read, now computed on the v3 universe in main.py.

Checks the contract each consumer relies on (field presence, null-vs-zero
baseline semantics, ordering) and that every headline number equals what the
same executor spec / registry function returns on its own — the "one
computation" guarantee, asserted rather than assumed. Reads the real data/v3.
"""
import os
import sys
import unittest

import pandas as pd
from fastapi import HTTPException

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import main  # noqa: E402
import metric_registry  # noqa: E402
import v3  # noqa: E402


class NetworkSummary(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s = main.v3_pulse_network_summary()

    def test_headline_equals_the_v4_net_sales_spec(self):
        day = {"start": self.s["date"], "end": self.s["date"]}
        self.assertEqual(self.s["totalSalesYesterday"], int(main._run_spec(main._V3_SALES_SPEC, [], [], day)))
        self.assertEqual(self.s["totalBillsYesterday"], int(main._run_spec(main._V3_BILLS_SPEC, [], [], day)))
        # ...and the Sales board's NETWORK row says the same thing.
        atd = v3.get_table("agg_trading_day")
        net = atd[(atd.grain_level == "network") & (atd.date == self.s["date"])].iloc[0]
        self.assertEqual(self.s["totalSalesYesterday"], int(net["net_sales_inr"]))
        self.assertEqual(self.s["totalBillsYesterday"], int(net["bills"]))

    def test_partial_day_and_baseline_guards_are_honest(self):
        self.assertEqual(self.s["storesReporting"], self.s["storesExpected"])
        self.assertIn(self.s["baselineDays"], (0, main._V3_BASELINE_WINDOW_DAYS))
        if self.s["baselineDays"]:
            self.assertIsNotNone(self.s["salesVs4wkAvgPct"])
        else:
            self.assertIsNone(self.s["salesVs4wkAvgPct"])
        self.assertEqual(self.s["storesAboveAvg"] + self.s["storesBelowAvg"], self.s["storesReporting"])

    def test_inventory_figures_are_the_registry_numbers(self):
        frozen, _ = metric_registry.run("frozen_capital")
        outs, _ = metric_registry.run("stockouts_on_sellers")
        self.assertEqual(self.s["cashFrozenTotal"], int(round(frozen)))
        self.assertEqual(self.s["totalSkusAtRisk"], int(outs))

    def test_month_meta_and_sparkline(self):
        self.assertEqual(self.s["reportMonth"], self.s["date"][:7])
        self.assertEqual(self.s["dayOfMonth"], int(self.s["date"][8:10]))
        self.assertGreaterEqual(self.s["daysInMonth"], self.s["dayOfMonth"])
        self.assertEqual(len(self.s["networkSalesLast30d"]), 30)
        self.assertEqual(self.s["networkSalesLast30d"][-1]["date"], self.s["date"])


class StorePulses(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = main.v3_pulse_stores()
        cls.summary = main.v3_pulse_network_summary()

    def test_sorted_by_sales_and_sum_to_the_network(self):
        sales = [r["salesYesterday"] for r in self.rows]
        self.assertEqual(sales, sorted(sales, reverse=True))
        self.assertEqual(sum(sales), self.summary["totalSalesYesterday"])
        self.assertEqual(sum(r["billsYesterday"] for r in self.rows), self.summary["totalBillsYesterday"])

    def test_every_store_row_has_the_adapter_contract(self):
        for r in self.rows:
            with self.subTest(store=r["storeId"]):
                self.assertTrue(r["storeName"])
                self.assertEqual(r["avgBill"], round(r["salesYesterday"] / r["billsYesterday"]) if r["billsYesterday"] else 0)
                for key in ("salesVs4wkAvgPct", "billsVs4wkAvgPct", "avgBillVs4wkAvgPct"):
                    self.assertTrue(r[key] is None or isinstance(r[key], float))
                if r["baselineDays"] == 0:
                    self.assertIsNone(r["salesVs4wkAvgPct"])
                self.assertIsNone(r["topAlert"])
                self.assertEqual(r["alertType"], "neutral")
                self.assertEqual(r["reportDateLabel"], self.summary["reportDateLabel"])

    def test_store_baseline_pct_matches_the_baseline_column(self):
        atd = v3.get_table("agg_trading_day")
        for r in self.rows[:3]:
            row = atd[(atd.grain_level == "store") & (atd.store_id == r["storeId"]) & (atd.date == r["date"])].iloc[0]
            expected = round((row["net_sales_inr"] - row["baseline_inr"]) / row["baseline_inr"] * 100, 1)
            self.assertEqual(r["salesVs4wkAvgPct"], expected)


class StoreProfit(unittest.TestCase):
    def test_profit_rows_read_agg_trading_day_columns(self):
        rows = main.v3_pulse_store_profit()
        self.assertTrue(rows)
        phys = v3._phys_store_ids()
        self.assertTrue(all(r["storeId"] in phys for r in rows))
        atd = v3.get_table("agg_trading_day")
        r = rows[0]
        src = atd[(atd.grain_level == "store") & (atd.store_id == r["storeId"]) & (atd.date == r["date"])].iloc[0]
        self.assertEqual(r["grossProfitYesterday"], int(src["gross_profit_inr"]))
        self.assertEqual(r["profitTrend7d"][-1], r["grossProfitYesterday"])
        self.assertLessEqual(len(r["profitTrend7d"]), 7)


class Hourly(unittest.TestCase):
    def test_store_hourly_rows_and_labels(self):
        rows = main.v3_pulse_store_hourly("s1")
        self.assertEqual([r["hour"] for r in rows], list(range(10, 21)))
        self.assertEqual(rows[0]["label"], "10–11 am")
        self.assertEqual(rows[1]["label"], "11 am–12 pm")
        self.assertEqual(rows[2]["label"], "12–1 pm")
        self.assertEqual(rows[-1]["label"], "8–9 pm")
        self.assertTrue(all(r["expectedBills"] >= 0 and r["bills"] >= 0 for r in rows))
        self.assertGreater(sum(r["expectedBills"] for r in rows), 0)
        with self.assertRaises(HTTPException):
            main.v3_pulse_store_hourly("nope")

    def test_network_hourly_is_cumulative_and_closes_on_the_network_total(self):
        h = main.v3_pulse_network_hourly()
        today = [r["today"] for r in h["rows"]]
        self.assertEqual(today, sorted(today))
        self.assertEqual(h["projectedTotal"], today[-1])
        summary = main.v3_pulse_network_summary()
        self.assertEqual(h["date"], summary["date"])
        # Hour-grain network rows sum to the day-grain network figure.
        self.assertAlmostEqual(h["projectedTotal"], summary["totalSalesYesterday"], delta=1)
        self.assertTrue(h["isComplete"])


class WeeklyAndCategories(unittest.TestCase):
    def test_weekly_matches_offset_period_specs(self):
        w = main.v3_pulse_weekly()
        self.assertEqual(w["weekSales"], int(main._run_spec(main._V3_SALES_SPEC, [], [], {"lastNDays": 7, "offsetPeriods": 0})))
        self.assertEqual(w["avgBillWeek"], round(w["weekSales"] / w["weekBills"]))
        self.assertEqual(w["weekEnding"], main._v3_latest_day())

    def test_category_mix_shares_sum_to_100(self):
        c = main.v3_pulse_category_sales()
        self.assertTrue(c["categories"])
        self.assertAlmostEqual(sum(r["sharePct"] for r in c["categories"]), 100.0, delta=0.5)
        self.assertEqual(sum(r["weekSales"] for r in c["categories"]), c["totalWeekSales"])
        # The same join the executor runs for an Ask "sales by category" call.
        rows = main._run_spec(main._V3_CATEGORY_SALES_SPEC, ["category"], [], {"lastNDays": 7}, join=main._V3_CATEGORY_JOIN)
        self.assertEqual(int(sum(r["value"] for r in rows)), c["totalWeekSales"])


class InventoryPulse(unittest.TestCase):
    def test_summary_equals_the_inventory_board_registry(self):
        inv = main.v3_pulse_inventory()
        s = inv["summary"]
        for key, fn in (("totalStockValue", "capital_in_stock"), ("totalFrozenValue", "frozen_capital"),
                        ("deadStock90dValue", "dead_stock_value")):
            val, _ = metric_registry.run(fn)
            self.assertEqual(s[key], int(round(val)), key)
        outs, _ = metric_registry.run("stockouts_on_sellers")
        self.assertEqual(s["totalSkusAtRisk"], int(outs))
        cover, _ = metric_registry.run("days_of_cover")
        self.assertEqual(s["coverDaysNetwork"], round(float(cover), 1))
        self.assertGreaterEqual(s["frozen30d"], s["frozen60d"])
        self.assertGreaterEqual(s["frozen60d"], s["frozen90d"])
        self.assertEqual(sum(r["frozenValue"] for r in inv["byStore"]), s["totalFrozenValue"])
        self.assertEqual([r["frozenValue"] for r in inv["byStore"]], sorted((r["frozenValue"] for r in inv["byStore"]), reverse=True))


class StoresDropsCompare(unittest.TestCase):
    def test_stores_are_the_physical_dim_store_rows(self):
        stores = main.v3_stores()
        self.assertEqual([s["id"] for s in stores], [f"s{i}" for i in range(1, 12)])
        self.assertTrue(all(s["sqft"] and s["name"] and s["zone"] for s in stores))

    def test_compare_shape(self):
        c = main.v3_store_compare("Candles & Fragrance")
        self.assertEqual(len(c["stores"]), 11)
        self.assertTrue(c["insight"])
        for r in c["stores"]:
            self.assertIsNone(r["attachRate"])
            self.assertIsNotNone(r["avgBill"])
            self.assertIsNotNone(r["salesPerSqft"])

    def test_drops_and_sellthrough(self):
        drops = main.v3_drops()
        self.assertEqual(len(drops), 10)
        self.assertEqual(drops[0]["launchDate"], max(d["launchDate"] for d in drops))
        active = [d for d in drops if d["status"] == "active"]
        self.assertTrue(active)
        detail = main.v3_drop_sellthrough(active[0]["id"])
        self.assertEqual(detail["dropName"], active[0]["name"])
        self.assertEqual(detail["daysLive"], active[0]["daysLive"])
        self.assertTrue(detail["skuBreakdown"])
        self.assertTrue(detail["byStore"])
        pcts = [r["networkSellthroughPct"] for r in detail["skuBreakdown"] if r["networkSellthroughPct"] is not None]
        self.assertEqual(pcts, sorted(pcts))  # weakest sellers first
        with self.assertRaises(HTTPException):
            main.v3_drop_sellthrough("nope")


if __name__ == "__main__":
    unittest.main()
