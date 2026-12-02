"""fact_order_line (web orders) and sales_sku_day's web rows carry the same money,
day by day.

gen_web_flow.py reconciles fact_order_line to sales_sku_day (store_id='web') per
date. When fix_margins.py later rewrote sales_sku_day's discount and cogs,
fact_order_line kept the old ones on all 540 days: 2026-08-08 read web net sales
Rs 14.9L on the Web Flow board and Rs 11.6L on the Sales board, the same 715
orders and the same gross. Nothing failed, because nothing compared them. The
fix is scripts/reconcile_web_order_lines.py, now a step in
scripts/regenerate_universe.py.

Runs against the committed data/v3; skipped whole when it is absent.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import engine  # noqa: E402
import v3  # noqa: E402

pytestmark = pytest.mark.skipif(
    not (v3.V3_DIR / "fact_order_line.parquet").exists(),
    reason="data/v3 is not present",
)

MONEY = ("gross_sales_inr", "discount_inr", "net_sales_inr", "cogs_inr")


def _per_date_diffs():
    fol, ssd = engine.relation("fact_order_line"), engine.relation("sales_sku_day")
    sums = ", ".join(f"SUM({c}) AS {c}" for c in MONEY)
    diffs = " OR ".join(f"o.{c} IS DISTINCT FROM s.{c}" for c in MONEY)
    return engine.run_sql(f"""
        WITH o AS (SELECT CAST(order_date AS DATE) AS d, {sums} FROM {fol} GROUP BY 1),
             s AS (SELECT CAST(date AS DATE) AS d, {sums} FROM {ssd}
                   WHERE store_id = 'web' GROUP BY 1)
        SELECT COALESCE(o.d, s.d) AS d,
               {", ".join(f"o.{c} AS fol_{c}, s.{c} AS ssd_{c}" for c in MONEY)}
        FROM o FULL OUTER JOIN s ON o.d = s.d
        WHERE {diffs}
        ORDER BY 1""")


def test_web_net_and_discount_match_sales_sku_day_every_day():
    bad = _per_date_diffs()
    assert bad.empty, (
        f"{len(bad)} day(s) where fact_order_line and sales_sku_day (web) disagree on "
        f"gross/discount/net/cogs — rerun scripts/reconcile_web_order_lines.py via "
        f"regenerate_universe.py. First:\n{bad.head().to_string()}")


def test_order_line_net_is_gross_minus_discount_within_bounds():
    fol = engine.relation("fact_order_line")
    r = engine.run_sql(f"""SELECT
        COUNT(*) FILTER (WHERE net_sales_inr <> gross_sales_inr - discount_inr) AS bad_net,
        COUNT(*) FILTER (WHERE discount_inr < 0 OR discount_inr > gross_sales_inr) AS bad_disc
        FROM {fol}""").iloc[0]
    assert r.bad_net == 0
    assert r.bad_disc == 0


def test_derived_web_tables_follow_the_order_ledger():
    fol, nsh, fr = (engine.relation(t) for t in ("fact_order_line", "native_sales_hourly", "fact_returns"))
    r = engine.run_sql(f"""SELECT
        (SELECT SUM(net_sales_inr) FROM {fol}) AS fol_net,
        (SELECT SUM(discount_inr) FROM {fol}) AS fol_disc,
        (SELECT SUM(net_sales_inr) FROM {nsh}) AS nsh_net,
        (SELECT SUM(discount_inr) FROM {nsh}) AS nsh_disc,
        (SELECT SUM(refund_value_inr) FROM {fol}) AS fol_refund,
        (SELECT SUM(refund_value_inr) FROM {fr}) AS fr_refund""").iloc[0]
    assert r.nsh_net == r.fol_net and r.nsh_disc == r.fol_disc, "native_sales_hourly is stale"
    assert r.fr_refund == r.fol_refund, "fact_returns is stale (rerun scripts/gen_returns.py)"
