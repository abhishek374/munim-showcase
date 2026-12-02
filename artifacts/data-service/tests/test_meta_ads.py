"""Meta Ads (sample): the invariants scripts/gen_meta_ads.py promises, and the two
registry metrics' relationship to the view they read."""
import engine
import metric_registry
import v3


def _sql(q, params=None):
    return engine.run_sql(q, params)


def test_bridge_is_a_one_way_derivation_of_instagram_purchases():
    b, o, e = (engine.relation(t) for t in ("bridge_order_meta_ad", "fact_order_line", "fact_web_event"))
    r = _sql(f"""SELECT
        (SELECT count(*) FROM {b}) AS n,
        (SELECT count(DISTINCT order_id) FROM {b}) AS n_orders,
        (SELECT count(*) FROM {b} WHERE order_id NOT IN (SELECT order_id FROM {o})) AS orphans,
        (SELECT count(DISTINCT order_id) FROM {e}
           WHERE event_name = 'purchase' AND utm_source = 'instagram' AND order_id IS NOT NULL) AS ig_orders""").iloc[0]
    assert r.n == r.n_orders, "an order is attributed to one ad at most"
    assert r.orphans == 0, "every attributed order exists in fact_order_line"
    assert r.n == r.ig_orders, "exactly the instagram-session purchases are attributed"


def test_every_attributed_order_falls_on_a_spend_day_of_its_ad():
    b, f, d = (engine.relation(t) for t in ("bridge_order_meta_ad", "fact_meta_ad_day", "dim_meta_ad"))
    missing = _sql(f"""SELECT count(*) AS n FROM {b} b
        LEFT JOIN {f} f ON f.ad_id = b.ad_id AND f.date = b.attributed_date
        WHERE f.ad_id IS NULL""").iloc[0].n
    assert missing == 0
    assert _sql(f"SELECT count(*) AS n FROM {f} WHERE ad_id NOT IN (SELECT ad_id FROM {d})").iloc[0].n == 0
    assert _sql(f"SELECT min(spend_inr) AS m FROM {f}").iloc[0].m > 0


def test_view_attributed_sales_tie_out_to_the_order_ledger():
    view, b, o = (engine.relation(t) for t in ("agg_meta_ad_day", "bridge_order_meta_ad", "fact_order_line"))
    via_view = _sql(f"SELECT sum(attributed_net_sales_inr) AS s, sum(attributed_orders) AS n FROM {view}").iloc[0]
    direct = _sql(f"""SELECT sum(o.net_sales_inr) AS s, count(DISTINCT o.order_id) AS n
        FROM {o} o WHERE o.order_id IN (SELECT order_id FROM {b})""").iloc[0]
    assert abs(via_view.s - direct.s) < 1.0
    assert via_view.n == direct.n


def test_meta_overcounts_joined_orders():
    view = engine.relation("agg_meta_ad_day")
    r = _sql(f"SELECT sum(meta_purchases) AS meta, sum(attributed_orders) AS joined FROM {view}").iloc[0]
    assert r.meta > r.joined


def test_spend_below_breakeven_is_part_of_total_spend_and_names_only_burning_adsets():
    reg = metric_registry.REGISTRY
    below = reg["meta_spend_below_breakeven"]["fn"]()
    rows = reg["meta_spend_below_breakeven"]["fn"](dimension=["adset_name"])
    view = engine.relation("agg_meta_ad_day")
    latest = str(_sql(f"SELECT max(date) AS d FROM {view}").iloc[0].d)[:10]
    total30 = _sql(f"SELECT sum(spend_inr) AS s FROM {view} WHERE date > CAST(? AS DATE) - 30",
                   [latest]).iloc[0].s
    assert 0 < below < total30
    assert abs(sum(r["value"] for r in rows) - below) < 1.0
    be = v3.get_table("business_targets").set_index("target_key").loc["meta_roas_breakeven", "value"]
    for r in rows:
        roas = _sql(f"""SELECT sum(attributed_net_sales_inr) / sum(spend_inr) AS roas FROM {view}
            WHERE adset_name = ? AND date > CAST(? AS DATE) - 30""", [r["adset_name"], latest]).iloc[0].roas
        assert roas < be
