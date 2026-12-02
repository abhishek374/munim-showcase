"""Pure tests for the Journeys tile's set logic — no pandas frames, no data.

Run from artifacts/data-service:
    python -m unittest discover -s tests -t . -p "test_*.py"
"""

import datetime
import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import v3  # noqa: E402
from metrics.web_flow import (  # noqa: E402
    JOURNEY_STAGES,
    _JOURNEY_EVENT_RANK,
    _JOURNEY_STAGE_OF,
    collapse_stage_path,
    segment_sessions,
    step_funnel,
)
from metrics import web_flow  # noqa: E402


class CollapseStagePathTests(unittest.TestCase):
    def test_consecutive_duplicate_stages_collapse(self):
        events = [
            "session_start", "product_view", "product_view", "add_to_cart", "remove_from_cart",
            "checkout_start", "payment_attempt", "purchase_failed", "payment_attempt", "purchase",
        ]
        self.assertEqual(
            collapse_stage_path(events),
            ("land", "product", "cart", "checkout", "purchase"),
        )

    def test_revisits_and_unknown_events_survive_generically(self):
        # A loop stays a loop; an event with no stage is dropped, not a gap.
        self.assertEqual(
            collapse_stage_path(["session_start", "product_view", "add_to_cart", "product_view", "not_an_event"]),
            ("land", "product", "cart", "product"),
        )
        self.assertEqual(collapse_stage_path([]), ())

    def test_every_event_has_a_stage_and_a_rank_and_stages_are_ranked_in_order(self):
        self.assertEqual(set(_JOURNEY_STAGE_OF), set(_JOURNEY_EVENT_RANK))
        # The logical event order must walk the stage list forwards, never back.
        stages_in_rank_order = [_JOURNEY_STAGE_OF[e] for e in sorted(_JOURNEY_EVENT_RANK, key=_JOURNEY_EVENT_RANK.get)]
        idx = [JOURNEY_STAGES.index(s) for s in stages_in_rank_order]
        self.assertEqual(idx, sorted(idx))


class SegmentAndStepFunnelTests(unittest.TestCase):
    def test_segment_is_the_intersection(self):
        self.assertEqual(segment_sessions([{"a", "b", "c"}, {"b", "c", "d"}]), {"b", "c"})
        self.assertEqual(segment_sessions([{"a", "b"}]), {"a", "b"})
        self.assertEqual(segment_sessions([]), set())

    def test_step_funnel_walks_open_event_then_later_stages_only(self):
        opened = {"s1", "s2", "s3", "s4"}
        searched = {"s1", "s2", "s3"}          # s4 never searched
        stages = {
            "cart": {"s1", "s2", "s4"},          # s3 searched but never carted
            "checkout": {"s1", "s4"},
            "purchase": {"s1"},
        }
        steps = step_funnel(opened, [("search_submitted", "search", searched)], stages)
        self.assertEqual([s["step"] for s in steps], ["open", "search_submitted", "cart", "checkout", "purchase"])
        self.assertEqual([s["sessions"] for s in steps], [4, 3, 2, 1, 1])
        self.assertAlmostEqual(steps[1]["stepPct"], 75.0)
        self.assertAlmostEqual(steps[2]["stepPct"], 200 / 3)
        self.assertAlmostEqual(steps[4]["ofOpenPct"], 25.0)
        self.assertIsNone(steps[0]["stepPct"])

    def test_step_funnel_skips_stages_at_or_before_the_deepest_chosen_event(self):
        opened = {"s1", "s2"}
        stages = {"cart": {"s1", "s2"}, "checkout": {"s1"}, "purchase": {"s1"}}
        steps = step_funnel(opened, [("add_to_cart", "cart", {"s1", "s2"})], stages)
        # add_to_cart IS the cart stage, so 'cart' is not repeated as a step.
        self.assertEqual([s["step"] for s in steps], ["open", "add_to_cart", "checkout", "purchase"])
        # A stage-less (derived) event keeps every later stage step.
        steps = step_funnel(opened, [("client_error", None, {"s1"})], stages)
        self.assertEqual([s["step"] for s in steps], ["open", "client_error", "cart", "checkout", "purchase"])
        self.assertEqual([s["sessions"] for s in steps], [2, 1, 1, 1, 1])


class CompactSessionTableRegressionTests(unittest.TestCase):
    """2026-09-05 performance rework: journeys_payload now reads a compact
    per-session table (_journey_session_compact, built once per data version
    at the 28-day max window) instead of re-scanning fact_web_event for every
    request. This pins the new pipeline's output against numbers HAND-derived
    from a tiny synthetic dataset walked through the same rules the old,
    directly-computed code used (funnel stage transitions, purchase/net-sales
    join, segment cohort, hot SKUs, event stats) — a regression on the
    compact-table path (bitmask cohort membership, cart_sku_ids explode,
    session-level date filtering) would show up as a wrong number here even
    though it's invisible to the pure set-logic tests above.

    Three sessions, one calendar day (2026-08-08):
      s1 (mobile/google): session_start, product_view, add_to_cart(sku-a),
        checkout_start, purchase(order o1, ₹500) — reaches every stage.
      s2 (mobile/google): session_start, product_view, add_to_cart(sku-b) —
        exits after cart, never buys.
      s3 (desktop/direct): session_start, search_submitted(suggestion
        clicked), product_view — exits after product, never carts.
    fact_web_event_item (via _web_event_item_frame, its direct-Parquet
    accessor since the 7-Sep memory round) and fact_order_line (via
    v3.get_table) are monkeypatched so this never touches the real 3.3M-row
    Parquet files; _frame_cache is cleared first so no other test's cached
    frames leak in.
    """

    def setUp(self):
        # This fixture substitutes the journeys pipeline's INPUTS — the raw
        # 28-day event window, the per-session cart SKUs, and the online order
        # sales — with three synthetic sessions, and pins the pandas tail that
        # turns them into the compact table.
        #
        # It used to do that by monkeypatching the pandas frames the pipeline
        # read (`_web_event_item_frame`, `v3.get_table`) and pinning
        # METRIC_ENGINE=pandas so the SQL path would not ignore them. Both
        # halves are gone: there is no engine flag, and the two frames were
        # deleted with the pandas bodies. The substitution now happens one
        # level up, at the three reduced accessors — which is the better seam
        # anyway, since it is the pipeline's actual interface to the data.
        web_flow._frame_cache.clear()
        self._orig_raw_frame = web_flow._journey_raw_frame
        self._orig_cart_skus = web_flow._session_cart_sku_ids
        self._orig_order_sales = web_flow._fol_online_order_sales

        def occurred(hour, minute):
            return pd.Timestamp(2026, 8, 8, hour, minute)

        day = datetime.date(2026, 8, 8)
        rows = [
            # s1 — full funnel through to purchase.
            dict(event_id="e1", event_name="session_start", munim_session_id="s1", page_type="home",
                 occurred_at=occurred(10, 0), device_type="mobile", utm_source="google"),
            dict(event_id="e2", event_name="product_view", munim_session_id="s1", page_type="product",
                 occurred_at=occurred(10, 5), device_type="mobile", utm_source="google"),
            dict(event_id="e3", event_name="add_to_cart", munim_session_id="s1", page_type="product",
                 occurred_at=occurred(10, 10), device_type="mobile", utm_source="google"),
            dict(event_id="e4", event_name="checkout_start", munim_session_id="s1", page_type="checkout",
                 occurred_at=occurred(10, 15), device_type="mobile", utm_source="google"),
            dict(event_id="e5", event_name="purchase", munim_session_id="s1", page_type="checkout",
                 occurred_at=occurred(10, 20), device_type="mobile", utm_source="google", order_id="o1"),
            # s2 — carts, never checks out.
            dict(event_id="e6", event_name="session_start", munim_session_id="s2", page_type="home",
                 occurred_at=occurred(11, 0), device_type="mobile", utm_source="google"),
            dict(event_id="e7", event_name="product_view", munim_session_id="s2", page_type="product",
                 occurred_at=occurred(11, 5), device_type="mobile", utm_source="google"),
            dict(event_id="e8", event_name="add_to_cart", munim_session_id="s2", page_type="product",
                 occurred_at=occurred(11, 10), device_type="mobile", utm_source="google"),
            # s3 — searches (with a suggestion click), views, never carts.
            dict(event_id="e9", event_name="session_start", munim_session_id="s3", page_type="home",
                 occurred_at=occurred(12, 0), device_type="desktop", utm_source="direct"),
            dict(event_id="e10", event_name="search_submitted", munim_session_id="s3", page_type="search",
                 occurred_at=occurred(12, 5), device_type="desktop", utm_source="direct",
                 suggestions_shown=1, suggestion_clicked=1),
            dict(event_id="e11", event_name="product_view", munim_session_id="s3", page_type="product",
                 occurred_at=occurred(12, 10), device_type="desktop", utm_source="direct"),
        ]
        raw = pd.DataFrame(rows)
        for col in ("order_id", "payment_attempt_number", "suggestions_shown", "suggestion_clicked",
                    "had_error", "failure_reason"):
            if col not in raw.columns:
                raw[col] = None
        raw["event_date"] = day

        fol = pd.DataFrame([{"order_id": "o1", "sales_channel": "online", "net_sales_inr": 500.0}])
        fwei = pd.DataFrame([
            {"event_id": "e3", "item_action": "added", "sku_id": "sku-a"},
            {"event_id": "e8", "item_action": "added", "sku_id": "sku-b"},
        ])

        # The add_to_cart items, as the reduced accessor returns them: one
        # tuple of distinct sku_ids per session. e3 is s1's cart-add, e8 is
        # s2's; s3 never carts and is simply absent.
        cart_skus = pd.Series({"s1": ("sku-a",), "s2": ("sku-b",)}, name="sku_id")

        web_flow._journey_raw_frame = lambda: raw.copy()
        web_flow._session_cart_sku_ids = lambda days=None: cart_skus.copy()
        web_flow._fol_online_order_sales = lambda: fol.set_index("order_id").net_sales_inr

    def tearDown(self):
        web_flow._journey_raw_frame = self._orig_raw_frame
        web_flow._session_cart_sku_ids = self._orig_cart_skus
        web_flow._fol_online_order_sales = self._orig_order_sales
        web_flow._frame_cache.clear()

    def test_all_block_nodes_links_top_paths_and_outcome(self):
        payload = web_flow.journeys_payload(7, [], top=10)
        all_block = payload["all"]
        self.assertEqual(all_block["sessions"], 3)

        nodes = {n["stage"]: n["sessions"] for n in all_block["nodes"]}
        self.assertEqual(nodes, {"land": 3, "search": 1, "product": 3, "cart": 2, "checkout": 1, "purchase": 1})

        links = {(link["from"], link["to"]): link["sessions"] for link in all_block["links"]}
        self.assertEqual(links, {
            ("land", "product"): 2, ("land", "search"): 1,
            ("product", "cart"): 2, ("product", "exit"): 1,
            ("cart", "checkout"): 1, ("cart", "exit"): 1,
            ("checkout", "purchase"): 1, ("search", "product"): 1,
        })

        top_paths = {tuple(p["path"]): p["sessions"] for p in all_block["topPaths"]}
        self.assertEqual(top_paths, {
            ("land", "product", "cart", "checkout", "purchase"): 1,
            ("land", "product", "cart", "exit"): 1,
            ("land", "search", "product", "exit"): 1,
        })

        hot_skus = {r["sku_id"]: r["cartSessions"] for r in all_block["hotSkus"]}
        self.assertEqual(hot_skus, {"sku-a": 1, "sku-b": 1})

        outcome = all_block["outcome"]
        self.assertEqual(outcome["sessions"], 3)
        self.assertEqual(outcome["purchaseSessions"], 1)
        self.assertAlmostEqual(outcome["purchaseRatePct"], 100 / 3)
        self.assertEqual(outcome["netSalesInr"], 500.0)
        self.assertAlmostEqual(outcome["netSalesPerSessionInr"], 500.0 / 3)

    def test_segment_compare_and_event_stats(self):
        payload = web_flow.journeys_payload(7, ["add_to_cart"], top=10, compare=True)

        self.assertEqual(payload["segment"]["sessions"], 2)
        self.assertEqual(payload["rest"]["sessions"], 1)
        self.assertEqual(payload["segment"]["outcome"]["purchaseRatePct"], 50.0)
        self.assertEqual(payload["rest"]["outcome"]["purchaseRatePct"], 0.0)
        rest_hot_skus = payload["rest"]["hotSkus"]
        self.assertEqual(rest_hot_skus, [])

        stats = payload["eventStats"]
        self.assertEqual(stats["sessions"], 2)
        self.assertAlmostEqual(stats["reachPct"], 200 / 3)
        self.assertAlmostEqual(stats["openToEventPct"], 200 / 3)  # opened = all 3, cohort∩opened = 2
        self.assertEqual(stats["conversionWithPct"], 50.0)
        self.assertEqual(stats["conversionWithoutPct"], 0.0)
        self.assertIsNone(stats["liftRatio"])  # conversionWithoutPct == 0 — undefined, not infinite
        self.assertEqual(stats["netSalesPerSessionWithInr"], 250.0)  # (500 + 0) / 2
        self.assertEqual(stats["netSalesPerSessionWithoutInr"], 0.0)

        step_labels = [s["step"] for s in stats["stepFunnel"]]
        step_sessions = [s["sessions"] for s in stats["stepFunnel"]]
        self.assertEqual(step_labels, ["open", "add_to_cart", "checkout", "purchase"])
        self.assertEqual(step_sessions, [3, 2, 1, 1])

        around = stats["around"][0]
        self.assertEqual(around["event"], "add_to_cart")
        self.assertEqual(around["sessions"], 2)
        self.assertEqual({b["event"]: b["sessions"] for b in around["before"]}, {"product_view": 2})
        self.assertEqual(
            {a["event"]: a["sessions"] for a in around["after"]},
            {"checkout_start": 1, "(left the site)": 1},
        )

    def test_available_events_and_window(self):
        payload = web_flow.journeys_payload(7, [], top=10)
        counts = {r["event"]: r["sessions"] for r in payload["availableEvents"]}
        self.assertEqual(counts["session_start"], 3)
        self.assertEqual(counts["product_view"], 3)
        self.assertEqual(counts["add_to_cart"], 2)
        self.assertEqual(counts["checkout_start"], 1)
        self.assertEqual(counts["purchase"], 1)
        self.assertEqual(counts["search_submitted"], 1)
        self.assertEqual(counts["search_suggestion_click"], 1)
        self.assertEqual(counts["search_without_suggestions"], 0)
        self.assertEqual(counts["client_error"], 0)
        self.assertEqual(payload["windowStart"], "2026-08-08")
        self.assertEqual(payload["latestDate"], "2026-08-08")

    def test_smaller_window_filters_the_compact_table_by_session_date(self):
        """days=7 here is already a filter of the (equally synthetic) 28-day
        max-window build, not a fresh scan — exercising _journey_sessions'
        'days < JOURNEY_MAX_DAYS' branch even though every row in this tiny
        dataset happens to land on one date within it."""
        full = web_flow._journey_sessions(28)
        windowed = web_flow._journey_sessions(7)
        self.assertEqual(set(full.munim_session_id), set(windowed.munim_session_id))
        self.assertEqual(len(windowed), 3)


if __name__ == "__main__":
    unittest.main()
