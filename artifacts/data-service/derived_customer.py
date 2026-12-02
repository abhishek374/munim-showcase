"""`dim_customer.first_purchase_date`, derived from the visit fact.

The customer domain had the same shape of problem the Sales aggregates had: two
places claimed to know when a customer first bought, and they disagreed.

* `dim_customer.first_purchase_date` was drawn by the dimension generator,
  independently of any fact. For 44,958 of the 45,000 customers it does not
  match the customer's earliest row in the visit fact.
* the `customer_type` virtual dimension (fresh vs repeat) therefore could not
  trust it, and recomputed `min(date)` per customer over the whole 1,024,736-row
  fact on EVERY call.

The publish step now derives the attribute (`semantic/dim_customer.sql`), which
makes the dimension the cheap, correct place to read it from — see
`virtual_dims/customer.customer_type_from_first_purchase`.

Kept separate from `derived_sales.py` because it is a different domain with a
different cadence; both use `semantic_sql` to load their statement.
"""

from __future__ import annotations

import pandas as pd

import semantic_sql

TABLE = "dim_customer"
SOURCES = ("dim_customer", "fact_customer_visit")

# The columns that must come back as strings rather than object, so the
# published Parquet keeps the schema every consumer already reads.
_STRING_COLUMNS = ("customer_id", "home_store_id", "loyalty_tier",
                   "acquisition_channel", "occasion_breadth_segment")


def build() -> pd.DataFrame:
    """dim_customer with first_purchase_date := min visit date per customer."""
    import engine  # noqa: PLC0415 — same import-order rule as derived_sales

    df = engine.run_sql(semantic_sql.statement(TABLE))
    df["first_purchase_date"] = pd.to_datetime(df["first_purchase_date"]).dt.date
    for col in _STRING_COLUMNS:
        if col in df.columns:
            df[col] = df[col].astype("str")
    return df


def changed_rows(before: pd.DataFrame, after: pd.DataFrame) -> int:
    """How many customers' first_purchase_date the derivation moves — what the
    publish step reports so a data change is never silent."""
    a = pd.to_datetime(before["first_purchase_date"]).dt.date
    b = pd.to_datetime(after["first_purchase_date"]).dt.date
    return int((a.to_numpy() != b.to_numpy()).sum())
