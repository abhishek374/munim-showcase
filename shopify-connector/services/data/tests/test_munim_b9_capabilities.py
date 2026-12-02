"""Munim B9 (7-Oct-2026): the metrics Ask's composer kept hand-writing are registered in Munim
(artifacts/data-service/semantic/metric_sources.json, vendored here). None is in the subset
sheet, so each is assessed from the data (an `auto` row, 3b8c793): on the PilotStore export every
one is available, and on a store whose orders carry no customer ids the customer ones are not.
Reads a COPY of the PilotStore brand folder; skipped when it is not on this machine."""
import os
import shutil
from pathlib import Path

import pytest

from models.munim import capabilities

PILOTSTORE = Path(os.environ.get("PILOTSTORE_BRAND_DIR", "C:/munim-brands-p5/t_pilot")) / "v3"
B9 = {
    "customer_facts.spend_per_customer_60d", "customer_facts.repeat_rate_by_first_product",
    "customer_facts.repeat_order_unit_share", "product_facts.days_to_n_units",
    "order_lines.aov_basket_mix", "v4_trading_day.peak_week",
}


def test_b9_metrics_are_in_the_vendored_map_as_auto_rows():
    rows = {r["metric"]: r for r in capabilities.subset_rows()}
    assert B9 <= set(rows)
    assert all(rows[m].get("auto") for m in B9)
    assert capabilities.metric_sources("product_facts.days_to_n_units") == ("product_facts", "sales_line", "dim_sku")


@pytest.fixture(scope="module")
def facts(tmp_path_factory):
    if not (PILOTSTORE / "fact_order.parquet").exists():
        pytest.skip(f"PilotStore brand folder not on this machine ({PILOTSTORE})")
    v3 = tmp_path_factory.mktemp("b9") / "v3"
    shutil.copytree(PILOTSTORE, v3)
    f = capabilities.tenant_facts(v3)
    tables = {p.name.removesuffix(".parquet"): 1 for p in v3.iterdir()}
    return {**f, "written": {**f.get("written", {}), **tables}}


def test_pilot_gets_every_b9_metric(facts):
    rows = {r["metric"]: r for r in capabilities.subset_rows()}
    for m in sorted(B9):
        out = capabilities.metric_status(rows[m], facts, stock_reliable=False)
        assert out["status"] in ("yes", "partial") and out.get("auto"), (m, out)


def test_no_customer_ids_blocks_the_customer_ones(facts):
    rows = {r["metric"]: r for r in capabilities.subset_rows()}
    anon = {**facts, "has_customer_ids": False}
    for m in sorted(B9):
        out = capabilities.metric_status(rows[m], anon, stock_reliable=False)
        assert (out["status"] == "no") == m.startswith("customer_facts."), (m, out)
