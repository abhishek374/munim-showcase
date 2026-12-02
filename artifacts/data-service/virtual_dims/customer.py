"""Customer-domain virtual dimensions — rules about who the customer is on a
given row (fresh vs repeat, and whatever follows: loyalty band, lapse status).

Pure pandas, no FastAPI, no data loading; tested in
tests/test_virtual_dims_customer.py. Bound to tables in main.py `_VIRTUAL_DIMS`
and declared for the planner in api-server semantic-layer/virtual-dimensions.ts
— see the package docstring (virtual_dims/__init__.py) for the layout rule.
"""

import numpy as np
import pandas as pd

CUSTOMER_TYPE_FRESH = "fresh"
CUSTOMER_TYPE_REPEAT = "repeat"


def customer_type_from_first_purchase(
    df: pd.DataFrame,
    date_col: str,
    dim_customer: pd.DataFrame,
    customer_col: str = "customer_id",
) -> pd.DataFrame:
    """Classify every customer-visit row as 'fresh' or 'repeat'.

    fresh  = the row's date IS that customer's first purchase date;
    repeat = any later visit by the same customer.

    Read from `dim_customer.first_purchase_date`, which the publish step derives
    as min(date) per customer over `fact_customer_visit`
    (`semantic/dim_customer.sql`). Before 8-Sep this rule recomputed that
    minimum itself, per call, over the whole 1,024,736-row fact — because the
    stored attribute was drawn independently of the fact and disagreed with it
    for 44,958 of the 45,000 customers. Now that the attribute IS the fact's
    minimum, the dimension is both correct and cheap, and
    `tests/test_derived_customer.py` keeps the two tied.

    A customer with no row in the dimension classifies as 'repeat' — the same
    answer DuckDB's LEFT JOIN gives for a missed key, so the two engines agree.

    Cost note: the lookup is applied per CATEGORY, not per row. `customer_id`
    on the visits fact is category dtype (45K categories over 1M rows), so
    reindexing the dimension onto the categories and indexing by the codes is
    45K lookups; `.astype(str).map(...)` would materialise a million Python
    strings first (the trap `visit_gaps` documents from the other direction).
    """
    if customer_col not in df.columns or date_col not in df.columns:
        raise KeyError(f"customer_type needs {customer_col!r} and {date_col!r}")
    if customer_col not in dim_customer.columns or "first_purchase_date" not in dim_customer.columns:
        raise KeyError(f"customer_type needs {customer_col!r} and 'first_purchase_date' on dim_customer")

    lookup = pd.Series(
        pd.to_datetime(dim_customer["first_purchase_date"]).dt.normalize().to_numpy(),
        index=pd.Index(dim_customer[customer_col].astype(str)),
    )
    lookup = lookup[~lookup.index.duplicated()]

    keys = df[customer_col]
    if isinstance(keys.dtype, pd.CategoricalDtype):
        per_category = lookup.reindex(keys.cat.categories.astype(str)).to_numpy()
        codes = keys.cat.codes.to_numpy()
        first = np.where(codes >= 0, per_category[codes.clip(min=0)], np.datetime64("NaT", "ns"))
    else:
        first = lookup.reindex(keys.astype(str)).to_numpy()

    days = pd.to_datetime(df[date_col]).dt.normalize()
    return df.assign(
        customer_type=np.where(days.to_numpy() == first, CUSTOMER_TYPE_FRESH, CUSTOMER_TYPE_REPEAT)
    )


# ── Lapse / reactivation (the weekly cohort rule) ─────────────────────────────
# ONE threshold for "this customer has gone quiet": LAPSE_DAYS without an
# identified purchase. It defines, together, the weekly cohort counts the
# v3 agg_customer_week derived table publishes (v3.py) — so active base,
# lapsed and reactivated can never disagree about where the line is:
#   active   — a purchase in the trailing LAPSE_DAYS ending on the day asked
#   lapsed   — the day a customer's last purchase turns LAPSE_DAYS old with no
#              purchase since (they may lapse more than once over a history)
#   reactivated — a purchase whose gap since the customer's previous purchase
#              exceeds LAPSE_DAYS (they had lapsed, and came back)
# 90 days is the retail-gifting cadence the team works to (a customer who has
# missed a full quarter's occasions); the 30-day boundary that splits the
# stored `seg` Regular/Returning label is a visit-type rule, not a lapse rule.
LAPSE_DAYS = 90


def visit_gaps(df: pd.DataFrame, date_col: str, customer_col: str = "customer_id") -> pd.DataFrame:
    """Per-visit history frame: one row per input row with

        customer_id, day (datetime64, normalised), prev_day (NaT on the first
        visit), gap_days (NaN on the first visit), customer_type (fresh on the
        customer's earliest row, repeat after), reactivated (gap > LAPSE_DAYS)

    Sorted by customer then day. This is the FACT's own answer to fresh/repeat,
    reached without the dimension — which is exactly why
    tests/test_derived_customer.py uses it to check that the published
    `dim_customer.first_purchase_date` (and therefore
    `customer_type_from_first_purchase`) says the same thing. Pass the
    unwindowed fact, or the first visit inside the window masquerades as a
    first purchase.
    """
    if customer_col not in df.columns or date_col not in df.columns:
        raise KeyError(f"visit_gaps needs {customer_col!r} and {date_col!r}")
    # Integer codes for the sort/shift — sorting 1M python strings took ~6 s
    # on the visits fact, the coded path well under 1 s (measured 8-Sep).
    codes, labels = pd.factorize(df[customer_col], sort=True)
    day = pd.to_datetime(df[date_col]).dt.normalize().to_numpy()
    order = np.lexsort((day, codes))
    codes, day = codes[order], day[order]
    first_of_customer = np.ones(len(codes), dtype=bool)
    first_of_customer[1:] = codes[1:] != codes[:-1]
    prev = np.empty_like(day)
    prev[1:] = day[:-1]
    prev[first_of_customer] = np.datetime64("NaT")
    out = pd.DataFrame({
        "customer_id": pd.Index(labels).astype(str).to_numpy()[codes],
        "day": day,
        "prev_day": prev,
    })
    out["gap_days"] = (out["day"] - out["prev_day"]).dt.days
    out["customer_type"] = np.where(first_of_customer, CUSTOMER_TYPE_FRESH, CUSTOMER_TYPE_REPEAT)
    out["reactivated"] = out["gap_days"] > LAPSE_DAYS
    return out


def lapse_days(gaps: pd.DataFrame, as_of: "pd.Timestamp | str") -> pd.DataFrame:
    """The days customers lapsed, from a visit_gaps() frame: one row per lapse
    event (customer_id, day). A lapse happens LAPSE_DAYS after a purchase that
    was not followed by another purchase within LAPSE_DAYS — either the next
    visit came later (a gap > LAPSE_DAYS) or there was no next visit and the
    history has already run LAPSE_DAYS past that last purchase as of `as_of`.
    """
    as_of = pd.Timestamp(as_of).normalize()
    horizon = pd.Timedelta(days=LAPSE_DAYS)
    mid = gaps.loc[gaps["reactivated"], ["customer_id", "prev_day"]].rename(columns={"prev_day": "day"})
    mid["day"] = mid["day"] + horizon
    last = gaps.groupby("customer_id", sort=False)["day"].max().reset_index()
    last["day"] = last["day"] + horizon
    last = last[last["day"] <= as_of]
    return pd.concat([mid, last], ignore_index=True)[["customer_id", "day"]]
