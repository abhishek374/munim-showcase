"""layers.py is the one declaration of table layer / lineage / refresh.

* every physical table in data/v3 (and every runtime-derived relation) has a
  layer — a new table cannot land undeclared;
* the lineage it states for a derived table IS the derived_*.py / v3._DERIVED
  source list — it cannot drift from the code that builds the table;
* the manifest publishes the same three fields per table.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import derived_customer  # noqa: E402
import derived_facts  # noqa: E402
import derived_inventory  # noqa: E402
import derived_sales  # noqa: E402
import layers  # noqa: E402
import manifest as m  # noqa: E402
import v3  # noqa: E402

ALIAS = {"customer_visits": "fact_customer_visit"}


def _norm(sources) -> set:
    return {ALIAS.get(s, s) for s in sources}


def test_every_physical_table_has_a_layer():
    if not v3.V3_DIR.exists():
        pytest.skip("no data/v3 in this checkout")
    tables = {m.table_name(p, v3.V3_DIR) for p in m.data_files(v3.V3_DIR)}
    missing = sorted(t for t in tables if layers.layer_of(t) is None)
    assert not missing, f"tables in data/v3 with no layer in layers.py: {missing}"
    for t in tables:
        assert layers.refresh_of(t), t


def test_every_runtime_derived_relation_has_a_layer():
    for t in list(v3._DERIVED) + list(v3.SQL_VIEWS):
        assert layers.layer_of(t) is not None, t


def test_layer_values_are_the_four_known():
    assert set(layers.LAYERS.values()) <= {layers.RAW, layers.INTERMEDIATE, layers.AGGREGATE, layers.DIMENSION}


def test_lineage_matches_the_definitions_that_build_the_tables():
    for table, sources in derived_sales.SOURCES.items():
        assert _norm(layers.derived_from(table)) == _norm(sources), table
    assert _norm(layers.derived_from(derived_inventory.TABLE)) == _norm(derived_inventory.SOURCES)
    # dim_customer's own row is not a source of itself; the derived attribute comes from the visit fact
    assert _norm(layers.derived_from(derived_customer.TABLE)) == _norm(derived_customer.SOURCES) - {"dim_customer"}
    for table, (_fn, sources) in v3._DERIVED.items():
        if table in derived_sales.SOURCES or table == derived_inventory.TABLE:
            continue  # file-backed definitions checked above
        assert _norm(layers.derived_from(table)) == _norm(sources), table
    for table, (_sql, sources) in v3.SQL_VIEWS.items():
        assert _norm(layers.derived_from(table)) == _norm(sources), table
    # customer / order / product facts (derived_facts.py); dim_sku's product
    # columns come from its own row, so it declares no lineage
    for table, sources in {**derived_facts.SOURCES, **derived_facts.VIEW_SOURCES}.items():
        if table == "dim_sku":
            continue
        assert _norm(layers.derived_from(table)) == _norm(sources), table


def test_lineage_names_only_declared_tables():
    for table, sources in layers.DERIVED_FROM.items():
        assert layers.layer_of(table) is not None, table
        for s in sources:
            assert layers.layer_of(s) is not None, f"{table} <- {s}"


def test_raw_tables_have_no_lineage_and_aggregates_do():
    for t, layer in layers.LAYERS.items():
        if layer == layers.RAW:
            assert not layers.derived_from(t), f"raw table {t} declares lineage"
        if layer == layers.AGGREGATE:
            assert layers.derived_from(t), f"aggregate {t} declares no lineage"


def test_manifest_publishes_the_layer_fields():
    if not v3.V3_DIR.exists() or not (v3.V3_DIR / m.MANIFEST_NAME).exists():
        pytest.skip("no committed manifest")
    published = m.load(v3.V3_DIR)
    for table, entry in published["tables"].items():
        assert entry.get("layer") == layers.layer_of(table), table
        assert entry.get("derivedFrom") == list(layers.derived_from(table)), table
        assert entry.get("refresh") == layers.refresh_of(table), table
