"""`dim_customer.first_purchase_date` IS the visit fact's minimum.

That equality is what lets the `customer_type` virtual dimension read the
45,000-row dimension instead of scanning the 1,024,736-row fact on every call.
If it ever stops holding, fresh/repeat quietly becomes a second truth — so it
is asserted here rather than assumed.

Runs against the committed data/v3; skipped whole when it is absent.
"""
import os
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.bigframe import whole  # noqa: E402  — a test may materialise; see tests/bigframe.py

import derived_customer  # noqa: E402
import v3  # noqa: E402
from virtual_dims.customer import customer_type_from_first_purchase, visit_gaps  # noqa: E402

pytestmark = pytest.mark.skipif(
    not (v3.V3_DIR / "fact_customer_visit.parquet").exists(),
    reason="data/v3 is not present",
)


@pytest.fixture(scope="module")
def visits():
    return whole("fact_customer_visit")


@pytest.fixture(scope="module")
def dim():
    return v3.get_table("dim_customer")


def test_the_alias_and_the_fact_name_resolve_to_the_same_file():
    assert v3.table_path("customer_visits") == v3.table_path("fact_customer_visit")
    assert v3.table_path("fact_customer_visit").name == "fact_customer_visit.parquet"


def test_first_purchase_date_is_the_minimum_visit_date(visits, dim):
    first = (
        visits.assign(day=pd.to_datetime(visits.date))
        .groupby(visits.customer_id.astype(str), observed=True)
        .day.min()
    )
    stored = pd.Series(
        pd.to_datetime(dim.first_purchase_date).to_numpy(),
        index=pd.Index(dim.customer_id.astype(str)),
    ).reindex(first.index)
    assert stored.notna().all(), "a customer with visits is missing from dim_customer"
    disagree = first[stored.to_numpy() != first.to_numpy()]
    assert disagree.empty, f"{len(disagree)} customers disagree, e.g. {disagree.head(3).to_dict()}"


def test_customers_without_visits_keep_their_stored_value(visits, dim):
    """Reported, not assumed — the count is what the publish step's coalesce
    is for, and today it is zero."""
    seen = set(visits.customer_id.astype(str))
    missing = [c for c in dim.customer_id.astype(str) if c not in seen]
    assert missing == [], f"{len(missing)} customers have no visits (expected none in this dataset)"


def test_the_dimension_rule_agrees_with_the_facts_own_ordering(visits, dim):
    """fresh/repeat read from the dimension == fresh/repeat derived from the
    fact's own visit ordering, row for row, over the whole 1M-row fact."""
    from_dim = customer_type_from_first_purchase(visits, "date", dim)
    from_fact = visit_gaps(visits, "date")
    a = from_dim.assign(day=pd.to_datetime(from_dim.date)).sort_values(["customer_id", "day"])
    b = from_fact.sort_values(["customer_id", "day"])
    assert a.customer_type.tolist() == b.customer_type.tolist()


def test_rebuilding_the_dimension_changes_nothing(dim):
    """Idempotence, same contract as the Sales aggregates: a second run of
    semantic/dim_customer.sql reproduces the published file."""
    fresh = derived_customer.build()
    published = pd.read_parquet(v3.V3_DIR / "dim_customer.parquet")
    pd.testing.assert_frame_equal(fresh, published, check_exact=True)
    assert derived_customer.changed_rows(published, fresh) == 0
