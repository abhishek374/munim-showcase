"""Campaigns on the v3 universe (8-Sep-2026): the legacy campaigns.csv was
retired; the campaigns.* semantic metrics now read agg_campaign (headline
holdout maths, built offline by scripts/gen_aggregates.py) and campaign_send
(v3.py's per-recipient derived table, the same 30-day conversion rule applied
at runtime).

These tests are the drift guard between the two: every per-campaign aggregate
recomputed from campaign_send must equal agg_campaign's own row, and the
semantic specs (run through main._run_spec, exactly as POST /data/metric would)
must reproduce the legacy reader.py rate definitions when applied to the same
campaign. They read the real data/v3 files.
"""
import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import engine  # noqa: E402
import main  # noqa: E402
import v3  # noqa: E402


def _campaign_send_frame():
    """campaign_send as a frame, for a test that slices it every which way.

    It is a DuckDB VIEW at runtime (v3.SQL_VIEWS), not a table and not a
    pandas frame: 319,596 rows is above engine.PANDAS_ROW_LIMIT, and no
    serving path materialises it — a filtered aggregate is a scan of two
    Parquet files with the predicate pushed down. Reading the whole thing is
    a thing only a test does, and doing it through `engine.relation` rather
    than `v3.get_table` is what says so out loud.
    """
    return engine.run_sql(f"SELECT * FROM {engine.relation('campaign_send')}")


def test_each_campaign_has_exactly_one_send_date():
    """The invariant `_campaign_send_sql`'s `min(sent_date)` rests on.

    The retired pandas builder took `.first()` of each campaign's sent_date;
    the statement takes `min()`. They are the same value only while a
    campaign sends on one day, which comms_send does — asserted here rather
    than assumed, because a multi-day campaign would silently move every
    conversion window.
    """
    row = engine.run_sql(
        f"SELECT max(n) AS m FROM (SELECT count(DISTINCT substr(CAST(sent_date AS VARCHAR), 1, 10)) "
        f"AS n FROM {engine.relation('comms_send')} GROUP BY campaign_id)"
    )
    assert int(row["m"].iloc[0]) == 1, "a campaign sends on more than one date — _campaign_send_sql's " \
                                       "min(sent_date) is no longer the pandas .first()"


def _spec(table, agg, col, **filters):
    spec = {"kind": "simple", "table": table, "aggregation": agg, "column": col}
    if filters:
        spec["filters"] = [{"column": k, "op": "eq", "value": v} for k, v in filters.items()]
    return spec


def _ratio(num, den, scale=None):
    spec = {"kind": "ratio", "numerator": num, "denominator": den}
    if scale is not None:
        spec["scale"] = scale
    return spec


def _run(spec, campaign_id=None, dimension=None):
    filters = [{"column": "campaign_id", "op": "eq", "value": campaign_id}] if campaign_id else []
    return main._run_spec(spec, dimension or [], filters, None)


class CampaignSendReconcilesWithAggCampaign(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.agg = v3.get_table("agg_campaign").set_index("campaign_id")
        cls.sends = _campaign_send_frame()

    def test_every_campaign_present_once(self):
        self.assertEqual(sorted(self.sends["campaign_id"].unique()), sorted(self.agg.index))
        self.assertEqual(len(self.sends), int(self.agg["targeted"].sum()))

    def test_per_campaign_aggregates_match(self):
        for cid, a in self.agg.iterrows():
            s = self.sends[self.sends["campaign_id"] == cid]
            t = s[s["arm"] == "treated"]
            h = s[s["arm"] == "holdout"]
            with self.subTest(campaign=cid):
                self.assertEqual(len(t), int(a["treated"]))
                self.assertEqual(len(h), int(a["holdout"]))
                self.assertEqual(int(s["delivered"].sum()), int(a["delivered"]))
                self.assertEqual(int(s["opened"].sum()), int(a["opened"]))
                self.assertEqual(int(t["converted"].sum()), int(a["treated_conv"]))
                self.assertEqual(int(h["converted"].sum()), int(a["holdout_conv"]))
                lift = t["converted"].mean() - h["converted"].mean()
                self.assertAlmostEqual(round(lift * 100, 2), float(a["lift_pp"]), places=2)
                inc = (t["revenue_30d_inr"].sum() / len(t) - h["revenue_30d_inr"].sum() / len(h)) * len(t)
                self.assertEqual(int(inc), int(a["incremental_revenue_inr"]))


class CampaignSpecsReproduceLegacyDefinitions(unittest.TestCase):
    """The reader.py _derive_columns formulas, applied to the v3 campaign,
    equal what the new specs return for that campaign."""

    @classmethod
    def setUpClass(cls):
        cls.agg = v3.get_table("agg_campaign").set_index("campaign_id")
        cls.sends = _campaign_send_frame()

    def _legacy(self, cid):
        a = self.agg.loc[cid]
        s = self.sends[self.sends["campaign_id"] == cid]
        t = s[s["arm"] == "treated"]
        h = s[s["arm"] == "holdout"]
        treated_rate = t["converted"].sum() / len(t)
        holdout_rate = h["converted"].sum() / len(h)
        return {
            "treated_purchase_rate": treated_rate,
            "holdout_purchase_rate": holdout_rate,
            "treated_avg_basket": t["revenue_30d_inr"].sum() / t["converted"].sum(),
            "holdout_avg_basket": h["revenue_30d_inr"].sum() / h["converted"].sum(),
            "delivery_rate": s["delivered"].sum() / len(s),
            "open_rate": s["opened"].sum() / s["delivered"].sum(),
            "revenue_per_1000_sent": t["revenue_30d_inr"].sum() / len(s) * 1000,
            "incremental_lift_pp": (treated_rate - holdout_rate) * 100,
            "incremental_revenue": float(a["incremental_revenue_inr"]),
            "roi": float(a["incremental_revenue_inr"]) / float(a["cost_inr"]),
            "cost_per_incremental_rupee": float(a["cost_inr"]) / float(a["incremental_revenue_inr"]),
        }

    def test_specs_match_legacy_formulas_per_campaign(self):
        treated = {"arm": "treated"}
        holdout = {"arm": "holdout"}
        specs = {
            "incremental_revenue": _spec("agg_campaign", "SUM", "incremental_revenue_inr"),
            "roi": _ratio(_spec("agg_campaign", "SUM", "incremental_revenue_inr"), _spec("agg_campaign", "SUM", "cost_inr")),
            "incremental_lift_pp": _spec("agg_campaign", "AVG", "lift_pp"),
            "treated_purchase_rate": _ratio(_spec("campaign_send", "SUM", "converted", **treated), _spec("campaign_send", "COUNT", "customer_id", **treated)),
            "holdout_purchase_rate": _ratio(_spec("campaign_send", "SUM", "converted", **holdout), _spec("campaign_send", "COUNT", "customer_id", **holdout)),
            "treated_avg_basket": _ratio(_spec("campaign_send", "SUM", "revenue_30d_inr", **treated), _spec("campaign_send", "SUM", "converted", **treated)),
            "holdout_avg_basket": _ratio(_spec("campaign_send", "SUM", "revenue_30d_inr", **holdout), _spec("campaign_send", "SUM", "converted", **holdout)),
            "delivery_rate": _ratio(_spec("campaign_send", "SUM", "delivered"), _spec("campaign_send", "COUNT", "customer_id")),
            "open_rate": _ratio(_spec("campaign_send", "SUM", "opened"), _spec("campaign_send", "SUM", "delivered")),
            "revenue_per_1000_sent": _ratio(_spec("campaign_send", "SUM", "revenue_30d_inr", **treated), _spec("campaign_send", "COUNT", "customer_id"), scale=1000),
            "cost_per_incremental_rupee": _ratio(_spec("agg_campaign", "SUM", "cost_inr"), _spec("agg_campaign", "SUM", "incremental_revenue_inr")),
        }
        for cid in self.agg.index:
            expected = self._legacy(cid)
            for name, spec in specs.items():
                with self.subTest(campaign=cid, metric=name):
                    got = _run(spec, campaign_id=cid)
                    self.assertIsNotNone(got)
                    if name == "incremental_lift_pp":
                        # agg_campaign stores lift_pp rounded to 2 dp
                        self.assertAlmostEqual(got, expected[name], places=2)
                    else:
                        self.assertAlmostEqual(got, expected[name], places=6)

    def test_ratio_slices_by_channel(self):
        spec = _ratio(_spec("campaign_send", "SUM", "delivered"), _spec("campaign_send", "COUNT", "customer_id"))
        rows = _run(spec, dimension=["channel"])
        self.assertEqual(sorted(r["channel"] for r in rows), ["sms+whatsapp", "whatsapp"])
        for r in rows:
            self.assertTrue(0.9 < r["value"] < 1.0)

    def test_date_window_applies_to_sent_date(self):
        spec = _spec("agg_campaign", "SUM", "incremental_revenue_inr")
        window = main._run_spec(spec, [], [], {"start": "2026-01-01", "end": "2026-12-31"})
        expected = self.agg[self.agg["sent_date"] >= "2026-01-01"]["incremental_revenue_inr"].sum()
        self.assertEqual(int(window), int(expected))


class CampaignEndpoints(unittest.TestCase):
    def test_list_and_attribution_and_detail_agree(self):
        listing = v3.v3_campaigns()
        attribution = v3.v3_campaigns_attribution()
        self.assertEqual(len(listing), 12)
        self.assertEqual([r["id"] for r in listing], [r["campaignId"] for r in attribution])
        self.assertEqual(listing[0]["sentDate"], max(r["sentDate"] for r in listing))  # newest first
        agg = v3.get_table("agg_campaign").set_index("campaign_id")
        for row in attribution:
            a = agg.loc[row["campaignId"]]
            self.assertEqual(row["incrementalRevenue"], int(round(float(a["incremental_revenue_inr"]))))
            self.assertEqual(row["liftPp"], round(float(a["lift_pp"]), 1))
            self.assertIsNone(row["matchRatePct"])
        detail = v3.v3_campaign_detail(attribution[0]["campaignId"])
        self.assertEqual(detail["recipientCount"], int(agg.loc[detail["id"], "targeted"]))
        self.assertEqual(detail["treated"]["count"], int(agg.loc[detail["id"], "treated"]))
        self.assertIsNone(detail["matchRate"])
        self.assertAlmostEqual(detail["treated"]["purchaseRate"], _run(
            _ratio(_spec("campaign_send", "SUM", "converted", arm="treated"),
                   _spec("campaign_send", "COUNT", "customer_id", arm="treated")),
            campaign_id=detail["id"]))

    def test_unknown_campaign_is_404(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            v3.v3_campaign_detail("nope")
        self.assertEqual(ctx.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
