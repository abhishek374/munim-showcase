"""Date-domain virtual dimensions — calendar rollups every dated table can
answer from its own date column, with no column and no stored week table.

Today that is the WEEK. The rule, stated once here so nothing in the service
can hold a second opinion about which Saturday a Wednesday belongs to:

    a row's week is the week ENDING on Saturday, labelled with that
    Saturday's ISO date ("YYYY-MM-DD").

Labelling by the week-ENDING date (rather than the Monday it starts, or an ISO
week number like "2026-W37") is deliberate on two counts. It is the convention
`agg_customer_week.week_ending` already publishes — v3._build_agg_customer_week
groups on `_saturday_week_ending`, and `_build_sku_weekly_sales` on the SQL
below — so a `week` grouping over the day-grain facts and a read of the weekly
table name the same bucket the same way. And an ISO date sorts as a string
exactly as it orders in time, so a grouped result comes back in calendar order
from a plain `ORDER BY` on the key, with no separate sort column.

PARTIAL WEEKS ARE REPORTED, NOT DROPPED. The label is a property of the ROW's
own date, computed before any date window is applied, so a window whose edge
cuts a week still yields that week with only the days the window contains —
an 8-week `lastNDays: 56` window that does not start on a Sunday returns NINE
rows per entity, the first and last partial. That is the honest shape (the
alternative silently changes the window the user asked for), and it is the
answer's job to say which weeks are partial: the planner is told so in
api-server semantic-layer/virtual-dimensions.ts.

No FastAPI, no data loading, no pandas — just the two spellings of one rule,
so tests/test_virtual_dims_dates.py can check them against each other. See the
package docstring (virtual_dims/__init__.py) for the layout rule; the SQL half
is bound in metric_sql.run_simple next to the derived `month`.
"""

from datetime import date as Date, datetime as DateTime, timedelta

# Saturday, in pandas' Monday=0..Sunday=6 numbering — the number
# v3._saturday_week_ending subtracts from, and what the SQL below reproduces.
WEEK_ENDS_ON = 5

# Saturday week-ending, in SQL. pandas counts weekdays Monday=0..Sunday=6;
# DuckDB's `isodow` is Monday=1..Sunday=7, so `isodow - 1` is pandas' number.
# The `+ 7) % 7` is not decoration: DuckDB's % keeps the sign of the dividend,
# so a Sunday's (5 - 6) % 7 is -1 there and 6 in pandas — the one row that
# would have landed in the WRONG WEEK.
#
# `{col}` must be a DATE. Callers with an arbitrary date-ish column should use
# `week_ending_sql()`, which normalises first.
SATURDAY_WEEK_ENDING_SQL = (
    "CAST({col} + CAST((((5 - (isodow({col}) - 1)) % 7) + 7) % 7 AS INTEGER) AS VARCHAR)")


def week_ending_sql(day_expr: str) -> str:
    """`SATURDAY_WEEK_ENDING_SQL` over an arbitrary date-ish expression.

    `day_expr` may be a DATE, a TIMESTAMP or an ISO string column — the slice
    to "YYYY-MM-DD" then the cast to DATE is the same normalisation
    `metric_sql._day_expr` applies everywhere else, so a minute-grain event
    column and a plain date column bucket identically.
    """
    return SATURDAY_WEEK_ENDING_SQL.format(
        col=f"CAST(substr(CAST({day_expr} AS VARCHAR), 1, 10) AS DATE)")


def week_ending(day) -> str:
    """The same rule in Python: the ISO date of the Saturday that ends `day`'s
    week. A Saturday is its own week-ending date.

    Accepts a `date`, a `datetime` or anything whose string form starts with an
    ISO day, which is every shape a v3 date column takes.
    """
    if isinstance(day, DateTime):
        day = day.date()
    elif not isinstance(day, Date):
        day = Date.fromisoformat(str(day)[:10])
    return (day + timedelta(days=(WEEK_ENDS_ON - day.weekday()) % 7)).isoformat()
