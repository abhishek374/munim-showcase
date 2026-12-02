"""Compile a declarative metric spec (`kind:"simple"`) to ONE DuckDB statement.

This is the SQL half of `main.py`'s `_run_simple`. It exists to remove the
"decode the whole table into RAM, then reduce" step for the 51 simple + 30
ratio specs in `schema.ts` — measured at +627 MB RSS for one pandas base frame
over `fact_web_event` versus +6-10 MB for the same questions in DuckDB
(docs/design/data-architecture-2026-09.md §2.3).

**The pandas path is the contract.** Every choice below exists to reproduce
`_run_simple`'s answer exactly, not to write the SQL a person would write from
the spec alone:

* `_V3Cache` normalises `date` / `snapshot_date` / `sent_date` to sliced ISO
  strings at load; so does `_norm_col` here, so a grouped `date` comes back as
  "2026-09-07" and not a datetime.
* pandas `groupby` drops rows whose key is NaN; so each dimension gets an
  `IS NOT NULL`. Dropping them is right; dropping them SILENTLY was not —
  `_null_key_stats` counts what went, and the response says so.
* pandas `sum` of an all-null group is 0.0, SQL's is NULL; so SUM is wrapped
  in `coalesce(...,0)` — and the scalar path carries a row count so "no rows
  at all" still returns None, exactly as `if df.empty: return None` does.
* pandas decides an integer column's dtype for the WHOLE table at read time,
  so a BIGINT dimension with a null anywhere serialises its keys as 5.0; the
  compiler asks `engine.has_nulls` and casts to DOUBLE to match.
* pandas 3 groups with `observed=True` and sorts group keys ascending; the
  categorical dictionaries these Parquet files carry are written sorted
  (`scripts/gen_*.py` `_categorize`), so `ORDER BY` on the key columns is the
  same order. Verified by `scripts/parity.py`, which is the real guard.

Anything the compiler cannot reproduce raises `NotCompilable` and the caller
runs pandas — a fallback is a logged decision, never a wrong number.
"""

from __future__ import annotations

import os
import re
from datetime import date as Date, timedelta

import brand as _brand
import engine
from date_window import DateRangeError, anchor_day, resolve_window
from virtual_dims.dates import week_ending_sql

# A rawSpec groupBy has no natural bound the way a dictionary metric's
# declared dimension does (dim_sku is 126 rows, dim_store 13 — a SKU×store
# breakdown is ~1,638 rows and a store×week-of-year one ~680; both comfortably
# under this). A customer-level breakdown (dim_customer, 45,000) or a SKU×day
# one over a quarter (~11,000) is not, and nothing upstream stops the planner
# from composing one. 5,000 rows is generous for every breakdown the catalogue
# actually has and only caps the genuinely too-fine ones — which is exactly
# the case a `topK` or a filter should narrow instead. (16-Sep-2026)
RAWSPEC_MAX_ROWS = int(os.getenv("RAWSPEC_MAX_ROWS", "5000"))

# Columns `v3._V3Cache.get()` rewrites to sliced ISO strings on load. Any
# reference to one of these must compare and group on the same string form.
NORMALISED_DATE_COLS = ("date", "snapshot_date", "sent_date")

_AGG_SQL = {
    "SUM": "sum",
    "COUNT": "count",
    "AVG": "avg",
    "COUNT_DISTINCT": "count",  # rendered with DISTINCT
    "MEDIAN": "median",
    "MAX": "max",
}

# `P<n>` — an interpolated percentile, n in 1..99. P50 is exactly MEDIAN
# (DuckDB's median IS quantile_cont), so the two never disagree; P90/P95/P99
# are the tail questions ("the 90th percentile order value") that used to have
# no vocabulary at all and 400'd as "unknown aggregation".
_PERCENTILE_RE = re.compile(r"^P(\d{1,2}(?:\.\d+)?)$")

_OP_SQL = {"eq": "=", "gte": ">=", "lte": "<=", "lt": "<", "gt": ">"}

# Aggregations where "this group had no rows in that window" genuinely means
# ZERO, so a group present in only one window is still rankable by change.
#
# The distinction is the whole missing-entity policy for `topKByChange`:
#   * SUM / COUNT / COUNT_DISTINCT — a SKU that sold nothing in the prior 30
#     days and 40 units in the last 30 grew BY 40. Dropping it would hide the
#     single most interesting kind of mover (a launch), and dropping the
#     mirror case would hide a SKU that stopped selling entirely — which is
#     the whole point of direction "decrease". So: FULL OUTER JOIN, missing
#     side coalesced to 0.
#   * AVG / MEDIAN / MAX / P<n> — there is no zero. "Average selling price rose
#     from nothing to Rs 1,200" is not a number, it is a category error, and it
#     would dominate every ranking. So: those entities are EXCLUDED (inner
#     join), and the answer ranks only entities present in both windows.
# An entity absent from BOTH windows has no rows at all and cannot appear
# under either rule.
#
# The SAME set answers the same question for `include_zeros` (the anti-join
# below): SUM/COUNT/COUNT_DISTINCT of no rows IS zero — arithmetic, not an
# assumption — while AVG/MEDIAN/MAX/P<n> of no rows is undefined, so those come
# back NULL with the `_noRows` marker saying why. Two features, one rule, one
# place: a group with nothing in it is 0 exactly where 0 is a measurement.
_ZERO_FILL_AGGS = {"SUM", "COUNT", "COUNT_DISTINCT"}

_CHANGE_DIRECTIONS = ("increase", "decrease", "absolute")

# Filter ops that take NO value. A `value` on one of these is IGNORED rather
# than rejected: the op alone says everything, and 400-ing a call the planner
# got semantically right would cost a re-plan for nothing.
_VALUELESS_OP_SQL = {"is_null": "IS NULL", "is_not_null": "IS NOT NULL"}

# preAggregate.topK ranking directions. "desc" = the biggest k groups (the
# "top 5 SKUs" reading), "asc" = the smallest k (the "worst 5" reading).
_TOPK_DIRS = {"desc": "DESC", "asc": "ASC"}

# preAggregate.having comparison ops. A DELIBERATE subset of _OP_SQL: `in` is
# excluded because "the group total is one of these exact values" is not a
# threshold anyone asks for, and it would need list params this clause does
# not carry. Everything here compares one aggregate against one number.
_HAVING_OPS = {"eq": "=", "gte": ">=", "lte": "<=", "lt": "<", "gt": ">"}

_INT_TYPES = {"TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT",
              "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT"}
_DATEISH_TYPES = ("DATE", "TIMESTAMP", "TIME")


class NotCompilable(Exception):
    """This spec/call cannot be reproduced in SQL — run it on pandas."""


class MetricError(Exception):
    """The call is wrong and the answer is a 400 — not a fallback.

    Most of what the compiler used to decline with `NotCompilable` was never a
    difference of opinion between the engines: an unknown column, a dimension
    the table does not carry, a preAggregate that groups by the column it
    aggregates. pandas ran, raised its own 400, and the caller got that. Those
    are raised here instead, carrying pandas' message VERBATIM, so the
    fallback list is left holding only the cases where the two engines would
    genuinely have answered differently. main.py turns this into the same
    HTTPException the pandas body raised.
    """


# Alias for the base CTE's scan — see `_base_cte`. Double-underscored so it
# cannot collide with a real v3 column name.
BASE_ALIAS = "__src"


def _q(name: str) -> str:
    return engine.quote_ident(name)


def _is_dateish(sql_type: str) -> bool:
    return any(sql_type.startswith(t) for t in _DATEISH_TYPES)


# ── Column expressions ───────────────────────────────────────────────────────
def _norm_col(name: str, schema: dict, ref: "str | None" = None) -> str:
    """A base-table column, rendered the way pandas would see it after
    `_V3Cache` normalisation. `ref` overrides how the column is named — a
    joined column has to carry its table alias."""
    ref = ref if ref is not None else _q(name)
    if name in NORMALISED_DATE_COLS:
        return f"substr(CAST({ref} AS VARCHAR), 1, 10)"
    return ref


def _col_ref(name: str, plan: "_Plan") -> str:
    """How to NAME a column inside the base scan: joined columns carry the
    join alias, everything else resolves through the base scan unqualified."""
    return plan.join_cols.get(name, _q(name))


def _day_expr(date_col: str, schema: dict, ref: "str | None" = None) -> str:
    """`df[col].astype(str).str.slice(0, 10)` — the ISO day of any date-ish
    column, the one form `_metric_date_range` compares on. Deliberately the
    same expression for every column type: a DATE, a TIMESTAMP and an ISO
    string all reduce to "YYYY-MM-DD", which is exactly what the pandas path
    windows on."""
    return f"substr(CAST({ref or _q(date_col)} AS VARCHAR), 1, 10)"


def _daystr_expr(date_col: str, schema: dict, ref: "str | None" = None) -> str:
    """`df[col].astype(str)` UNSLICED — what the occasion-day exclusion in
    `_run_simple` compares against, so a minute-grain column deliberately
    never matches a calendar date there either."""
    ref = ref or _q(date_col)
    if date_col in NORMALISED_DATE_COLS:
        return f"substr(CAST({ref} AS VARCHAR), 1, 10)"
    return f"CAST({ref} AS VARCHAR)"


# ── derived date dimensions ──────────────────────────────────────────────────
# Both take the base-scan REFERENCE to the table's date column (already
# join-aliased where it is a joined column) and return the dimension's value.
# `month` is the ISO year-month prefix; `week` is the Saturday week-ending date
# — one rule, spelled once, in virtual_dims/dates.py, because the published
# weekly tables (agg_customer_week.week_ending, sku_weekly_sales) bucket by it
# too and a `week` grouping must land in the same bucket they do.
def _month_dim_expr(ref: str) -> str:
    return f"substr(CAST({ref} AS VARCHAR), 1, 7)"


_week_dim_expr = week_ending_sql

# `week_7d` (5-Oct-2026, batch-1 a18): 7-day blocks ENDING on the window's last
# day — the latest data day for a relative window — each labelled with its own
# last day. "Net sales week by week for the last 4 weeks" is four 7-day blocks
# ending on 1 Oct (4-10, 11-17, 18-24 Sep, 25 Sep-1 Oct), never Saturday-ending
# calendar weeks that start on a partial week and end on a 5-day one. `week`
# (the Saturday week-ending date) stays the calendar reading.
WEEK_7D = "week_7d"


def _week_7d_end(plan: "_Plan", date_col: str, date_range) -> str:
    """The day the 7-day blocks end on: the window's end, else the anchor."""
    if date_col in plan.join_cols:
        raise MetricError(f"dimension {WEEK_7D!r} needs the table's own date column")
    day = f"substr(CAST({_q(date_col)} AS VARCHAR), 1, 10)"
    out = engine.run_sql(f"SELECT max({day}) AS m FROM {plan.src} AS {BASE_ALIAS}")
    latest = out["m"].iloc[0]
    latest = anchor_day(str(latest)[:10]) if isinstance(latest, str) and latest else None
    if latest is None:
        raise MetricError(f"dimension {WEEK_7D!r}: the table has no dated rows")
    try:
        window = resolve_window(latest, date_range) if date_range else None
    except DateRangeError as e:
        raise MetricError(str(e)) from e
    end = (window[1] if window and window[1] else None) or latest
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", end):
        raise MetricError(f"dimension {WEEK_7D!r}: bad window end {end!r}")
    return end


def _week_7d_expr(plan: "_Plan", date_col: str, date_range) -> str:
    """The block's last day, as an ISO string, for each row's day."""
    end = _week_7d_end(plan, date_col, date_range)
    d = f"CAST(substr(CAST({_col_ref(date_col, plan)} AS VARCHAR), 1, 10) AS DATE)"
    return (f"CAST(DATE '{end}' - CAST(7 * floor(date_diff('day', {d}, DATE '{end}') / 7) AS INTEGER) AS VARCHAR)")


JOIN_ALIAS = "__j"
# At most this many parallel enrichment joins on one call — the api-server's
# MAX_JOINS_PER_CALL, enforced again here because the executor never trusts a
# caller-supplied bound. Two covers the real shape (a product attribute and a
# store attribute together); this is a star schema, not a chain.
MAX_JOINS = 2


class _Plan:
    """Everything the statement needs, resolved once."""

    def __init__(self, table: str, schema: dict, date_col: "str | None"):
        self.table = table
        self.schema = schema
        self.date_col = date_col
        self.src = engine.relation(table)
        self.projected: "dict[str, str]" = {}   # output name -> SQL over the raw table
        self.base_where: list[str] = []
        self.base_params: list = []
        self.window_fns: "dict[str, str]" = {}  # output name -> window expression
        self.join_sql: "str | None" = None      # the LEFT JOIN clause(s) on the base scan
        self.join_cols: "dict[str, str]" = {}   # joined column -> SQL over its join alias
        self.join_types: "dict[str, str]" = {}  # joined column -> its DuckDB type
        # Per COLUMN, not per plan: with two parallel joins one may match every
        # left row and the other not, and only the latter's integer columns
        # need pandas' float-fill cast (see _dim_casts).
        self.join_matched: "dict[str, bool]" = {}

    def project(self, name: str, expr: str) -> None:
        self.projected.setdefault(name, expr)


# ── One-hop enrichment join ──────────────────────────────────────────────────
# The SQL half of what main.py's `_apply_join` did with a pandas left-merge.
# Same contract, clause for clause, because its two guards ARE the feature:
# the functional-dependency check (does `on` actually determine the selected
# column, or is it merely a column both tables happen to carry) and the
# match-rate check. Both were argued for as "pandas-side validation, not a
# query" while the pandas frames were there anyway; neither needs a frame —
# each is one aggregate over the RIGHT table, which is always a dimension.
#
# The probes are memoised per (right table, key, columns, data version): a
# grouped call re-asks the identical question once per ratio side, and
# dim_sku's answer cannot change while its file does not.
_join_probe_cache: "dict[tuple, dict]" = _brand.scoped(dict)  # per brand


def _join_key_expr(col: str, schema: dict, alias: "str | None" = None,
                   cast: "str | None" = None) -> str:
    """The join key as pandas would have merged on it.

    `_V3Cache` rewrites date / snapshot_date / sent_date to sliced ISO strings
    on load, so a merge on `date` compares two strings on BOTH sides. Every
    other column merges on its own type — unless `cast` names one (a join to
    a session upload whose key column was inferred as a different type).
    """
    ref = _q(col) if alias is None else f"{alias}.{_q(col)}"
    if col in NORMALISED_DATE_COLS:
        return f"substr(CAST({ref} AS VARCHAR), 1, 10)"
    return f"CAST({ref} AS {cast})" if cast else ref


def _join_probe(table: str, right_table: str, on: str, select: list,
                right_rel: str, right_schema: dict, left_rel: str, left_schema: dict,
                key_cast: "str | None" = None) -> dict:
    """`_apply_join`'s two validations, as two statements over the dimension.

    Returns {"fd": {col: bad_key_count}, "mixedNull": {col: n}, "rows": n,
    "matched": n}. Cached on the data version of both tables. `key_cast`
    (a type name) wraps BOTH key expressions — see compile_join.
    """
    key = (table, right_table, on, tuple(select),
           str(v3_signature(table)), str(v3_signature(right_table)), key_cast)
    hit = _join_probe_cache.get(key)
    if hit is not None:
        return hit

    current = " WHERE CAST(is_current AS BOOLEAN)" if "is_current" in right_schema else ""
    rkey = _join_key_expr(on, right_schema, cast=key_cast)
    # nunique(dropna=True) ignores null VALUES; groupby drops null KEYS.
    per_col = ", ".join(
        f"count(DISTINCT {_q(c)}) AS {_q('nd_' + c)}, "
        f"count(*) - count({_q(c)}) AS {_q('nn_' + c)}"
        for c in select
    )
    grouped = (f"SELECT {rkey} AS __k, {per_col} FROM {right_rel}{current} "
               f"{'AND' if current else 'WHERE'} {rkey} IS NOT NULL GROUP BY 1")
    agg = ", ".join(
        f"count(*) FILTER (WHERE {_q('nd_' + c)} > 1) AS {_q('bad_' + c)}, "
        f"count(*) FILTER (WHERE {_q('nd_' + c)} >= 1 AND {_q('nn_' + c)} > 0) "
        f"AS {_q('mix_' + c)}"
        for c in select
    )
    row = engine.run_sql(f"WITH g AS ({grouped}) SELECT {agg} FROM g").iloc[0]

    # Match rate: did the KEY find a row on the right — not whether the
    # selected attribute is non-null (occasion_code is null on ordinary
    # trading days and that is a correct join). A NULL key matches nothing,
    # which is what a left merge on a NaN key does for every real dimension
    # here (none carries a null key row).
    lkey = _join_key_expr(on, left_schema, BASE_ALIAS, cast=key_cast)
    dedup = (f"SELECT {rkey} AS __k FROM {right_rel}{current} "
             f"{'AND' if current else 'WHERE'} {rkey} IS NOT NULL GROUP BY 1")
    counts = engine.run_sql(
        f"WITH d AS ({dedup}) "
        f"SELECT count(*) AS n, count(d.__k) AS matched "
        f"FROM {left_rel} AS {BASE_ALIAS} LEFT JOIN d ON {lkey} = d.__k"
    ).iloc[0]

    out = {
        "fd": {c: int(row[f"bad_{c}"]) for c in select},
        "mixedNull": {c: int(row[f"mix_{c}"]) for c in select},
        "rows": int(counts["n"]),
        "matched": int(counts["matched"]),
    }
    _join_probe_cache[key] = out
    return out


def v3_signature(table: str):
    # engine.signature: v3.frame_signature for a universe table, the
    # registration instant for a session upload (uploads.py).
    return engine.signature(table)


def compile_join(plan: _Plan, table: str, join: dict, schema: dict, table_known,
                 alias: str = JOIN_ALIAS, taken: dict = None) -> dict:
    """Validate and compile ONE enrichment join onto `plan`. Returns the joined
    columns' schema. Every rejection carries `_apply_join`'s exact message —
    these strings are the api-server's contract, not diagnostics.

    Called once per join in `joins`. `alias` keeps each join's dedup subquery
    distinct; `taken` is what earlier joins have already brought in, so two
    joins cannot both claim the same output column. `on` is checked against
    `schema` — the BASE table's own columns — which is what makes these joins
    parallel rather than chained: no join may key off a column another join
    supplied.
    """
    right_table = join.get("table")
    on = join.get("on")
    select = join.get("select")
    if not right_table or not on or not select:
        raise MetricError("join needs table, on, and select")
    if not table_known(right_table):
        raise MetricError(f"join: unknown table {right_table!r}")
    if on not in schema:
        raise MetricError(f"join: key {on!r} not on table {table!r}")
    right_schema = engine.table_schema(right_table)
    if right_schema is None:
        raise MetricError(f"join: unknown table {right_table!r}")
    if on not in right_schema:
        raise MetricError(f"join: key {on!r} not on table {right_table!r}")
    missing = [c for c in select if c not in right_schema]
    if missing:
        raise MetricError(f"join: column(s) {missing} not on table {right_table!r}")
    twice = [c for c in select if c not in schema and c in (taken or {})]
    if twice:
        raise MetricError(
            f"join {table}.{on} -> {right_table}.{on}: column(s) {twice} were already "
            f"brought in by an earlier join on this call — each joined column may come "
            f"from exactly one join"
        )
    collide = [c for c in select if c in schema]
    if collide:
        # pandas' merge would have suffixed these to <col>_x / <col>_y and the
        # requested dimension would then be "not on the table" two lines
        # later. Say what actually happened instead of reproducing a rename.
        raise MetricError(
            f"join {table}.{on} → {right_table}.{on}: column(s) {collide} already exist on "
            f"table {table!r} — a join may only bring in columns the table lacks"
        )

    right_rel = engine.relation(right_table)
    # A session upload as the right table (T11): its key column's type was
    # INFERRED from the sheet, so a numeric-looking sku column meets a VARCHAR
    # sku_id. Compare both keys as text then; a universe join is untouched.
    key_cast = None
    if right_table.startswith("upload_") and on not in NORMALISED_DATE_COLS:
        if str(schema[on]).split("(")[0] != str(right_schema[on]).split("(")[0]:
            key_cast = "VARCHAR"
    probe = _join_probe(table, right_table, on, list(select), right_rel, right_schema,
                        plan.src, schema, key_cast=key_cast)

    for c in select:
        bad_keys = probe["fd"][c]
        if bad_keys:
            raise MetricError(
                f"join {table}.{on} → {right_table}.{on}: {on!r} does not uniquely "
                f"determine {c!r} ({bad_keys} key(s) map to multiple {c!r} values) — "
                f"not a valid dimension lookup for this column"
            )
        if probe["mixedNull"][c]:
            # `drop_duplicates(subset=[on])` keeps the FIRST row per key, so
            # when a key has both a null and a non-null value of `c` the
            # answer depended on file order. No dimension in data/v3 does
            # this; say so rather than pick one arbitrarily in a new way.
            raise MetricError(
                f"join {table}.{on} → {right_table}.{on}: {on!r} has rows where {c!r} is "
                f"null and rows where it is not for the same key — not a well-defined "
                f"dimension lookup"
            )

    if probe["rows"]:
        match_rate = probe["matched"] / probe["rows"]
        # A session upload is a SUBSET by nature (the 40 accounts in my
        # sheet), so the dimension-lookup bar of 50% would refuse every real
        # one; for an upload only a key that matches nothing is rejected, and
        # the unmatched rows land in the NULL group the call discloses as
        # nullDropped (or are filtered away by a valueFrom on the same key).
        if right_table.startswith("upload_"):
            if probe["matched"] == 0:
                raise MetricError(
                    f"join {table}.{on} → {right_table}.{on} matched no rows — likely the "
                    f"wrong join key, or the upload's {on!r} values are spelled differently")
        elif match_rate < 0.5:
            raise MetricError(
                f"join {table}.{on} → {right_table}.{on} matched only "
                f"{match_rate:.0%} of rows — likely the wrong join key"
            )

    current = " WHERE CAST(is_current AS BOOLEAN)" if "is_current" in right_schema else ""
    rkey = _join_key_expr(on, right_schema, cast=key_cast)
    # One row per key, the selected columns only: `right[[on, *select]]
    # .drop_duplicates(subset=[on])`. min() is drop_duplicates-first exactly
    # when the key determines the column and never mixes null with non-null —
    # which the two checks above have just established.
    cols = ", ".join(f"min({_q(c)}) AS {_q(c)}" for c in select)
    dedup = (f"SELECT {rkey} AS __k, {cols} FROM {right_rel}{current} "
             f"{'AND' if current else 'WHERE'} {rkey} IS NOT NULL GROUP BY 1")
    lkey = _join_key_expr(on, schema, BASE_ALIAS, cast=key_cast)
    # GROUP BY 1 above is the fan-out guard: the right side is exactly one row
    # per key, so this LEFT JOIN matches at most one row and the base scan's
    # row count is unchanged. That is what makes N parallel joins safe — each
    # is row-preserving on its own, so composing them still preserves rows.
    plan.join_sql = (plan.join_sql or "") + (
        f" LEFT JOIN ({dedup}) AS {alias} ON {lkey} = {alias}.__k"
    )
    types = {c: right_schema[c] for c in select}
    matched = probe["matched"] == probe["rows"]
    plan.join_cols.update({c: f"{alias}.{_q(c)}" for c in select})
    plan.join_types.update(types)
    plan.join_matched.update({c: matched for c in select})
    return types


# ── The compiler ─────────────────────────────────────────────────────────────
def run_simple(
    spec: dict,
    dimension: list,
    call_filters: list,
    date_range,
    strict_filters: bool,
    *,
    table: str,
    date_col_for: callable,
    virtual_dims: dict,
    excluded_occasion_dates: callable,
    join=None,          # one join descriptor, or a list of parallel ones
    table_known: callable = None,
    stats: dict = None,
    top_k_by_change: dict = None,
    include_zeros: bool = False,
    population: dict = None,
    population_filters: list = None,
    cap_rows: bool = False,
):
    """Compute a `kind:"simple"` spec in DuckDB.

    Raises `MetricError` for a call that is simply wrong (the 400 the pandas
    body raised, word for word) and `NotCompilable` for the vanishing set the
    compiler genuinely cannot reproduce.

    `stats`, when given, is filled in place with what the grouped answer left
    out — see `_null_key_stats`. Costs one extra aggregate, so only the
    caller that will actually SHOW it (compute_metric) passes one; the
    per-day baseline loop and the board builders do not.

    `include_zeros` turns the grouped result from "the dimension values that
    HAVE rows" into "every value the entity really has" — see
    `_population_cte`. `population` is the resolved registry entry main.py
    looked up for the dimension ({"table", "column", "filters"}); it is never
    caller-supplied, so no request can name an arbitrary table to scan.

    `cap_rows` (16-Sep-2026): a grouped result is bounded to `RAWSPEC_MAX_ROWS`
    rows, ordered by the aggregate itself (desc, ties broken by the group
    keys) so the cap is a stable "biggest groups first" rather than an
    arbitrary alphabetical prefix — see the block below `if dims:`. Only
    `main.py`'s rawSpec dispatch (`_run_simple(is_raw=True)`) passes this: a
    dictionary metric's dimension is chosen by whoever wrote the metric and
    is already bounded (SKUs, stores, weeks); a planner-composed rawSpec
    groupBy is the one shape that can accidentally ask for a customer-level or
    SKU×day breakdown with no LIMIT anywhere. A call that already carries
    `preAggregate.topK` is left alone — its own LIMIT already bounds the
    groups that survive.

    `date_col_for(table, columns)` and `virtual_dims` / `excluded_occasion_dates`
    are passed in rather than imported so this module stays free of main.py
    (which imports it) — the metric semantics still live in exactly one place.

    The ORDER of the checks below is load-bearing: it is `_run_simple`'s, so a
    call that is wrong in two ways reports the same one it always reported.
    """
    schema = engine.table_schema(table)
    if schema is None:
        raise NotCompilable(f"no SQL relation for table {table!r}")

    # ── the one-hop join(s), first — as in _run_simple, before anything reads
    #    a column, so their rejections stay the first thing a bad call hears.
    #    `join` accepts a single descriptor (every caller inside this service)
    #    or a LIST of them: two attributes from two different dimensions on the
    #    same call ("Disney SKUs in North zone stores"). They are parallel —
    #    each keys off the BASE table — and each is validated on its own,
    #    exactly as the single one always was. ────────────────────────────────
    joins = [j for j in (join if isinstance(join, list) else [join]) if j]
    if len(joins) > MAX_JOINS:
        raise MetricError(f"at most {MAX_JOINS} joins per call, got {len(joins)}")
    joined: dict = {}
    plan_for_join = _Plan(table, schema, None)
    known = table_known or (lambda t: engine.table_schema(t) is not None)
    for i, one in enumerate(joins):
        joined.update(compile_join(plan_for_join, table, one, schema, known,
                                   alias=f"{JOIN_ALIAS}{i}", taken=joined))
    columns = dict(schema)
    columns.update(joined)

    col = spec.get("column")
    if col not in columns:
        raise MetricError(f"unknown column {col!r} on table {table!r}")
    agg = spec.get("aggregation")
    if not _agg_known(agg):
        raise MetricError(_unknown_agg_msg(agg))

    # divideBy (16-Sep-2026) — the rawSpec safe-division shape: a SECOND
    # aggregate, over the SAME rows (same groupBy/filters/dateRange as the
    # numerator, validated and projected exactly like `col`), combined as
    # `agg(num) / NULLIF(agg(den), 0)` at the point the numerator's own
    # aggregate is emitted (see `_measure_expr` below) — one DuckDB
    # expression, so a zero denominator reads NULL, never Infinity and never
    # a 500. Kept to the plain single-stage shape: combined with preAggregate
    # /topKByChange/includeZeros/sameWeekdayWindowDays below, each of which
    # has its own aggregation machinery this does not plug into.
    divide_by = spec.get("divideBy")
    den_col = den_agg = None
    if divide_by is not None:
        if not isinstance(divide_by, dict):
            raise MetricError("divideBy must be an object with column and aggregation")
        den_col = divide_by.get("column")
        den_agg = divide_by.get("aggregation")
        if den_col not in columns:
            raise MetricError(f"unknown divideBy column {den_col!r} on table {table!r}")
        if not _agg_known(den_agg):
            raise MetricError("divideBy " + _unknown_agg_msg(den_agg))

    dims = list(dimension or [])
    spec_filters = list(spec.get("filters") or [])
    call_filters = list(call_filters or [])
    pre = spec.get("preAggregate")
    pre_by = list((pre or {}).get("groupBy") or [])
    date_col = date_col_for(table, list(columns))

    plan = _Plan(table, schema, date_col)
    if joins:
        plan.join_sql = plan_for_join.join_sql
        plan.join_cols = plan_for_join.join_cols
        plan.join_types = plan_for_join.join_types
        plan.join_matched = plan_for_join.join_matched
        for name, expr in plan.join_cols.items():
            plan.project(name, _norm_col(name, columns, ref=expr))

    # ── derived date dimensions: `month`, `week` (any dated table accepts) ───
    # Calendar rollups the table has no column for. Each is one expression over
    # the table's own date column, projected into the base scan like any other
    # column — so it groups, filters, joins, pre-aggregates and composes with
    # every other dimension ("weekly net sales by store" is dimension
    # ["week", "store_id"]) with nothing else in the compiler aware of it.
    #
    # The label is a property of the ROW's date and is computed BEFORE the
    # window CTE, so a `dateRange` (and its `offsetDays` / same-weekday twin,
    # which are the same statement over an earlier window) never changes how a
    # row is bucketed — only which rows are there. A week cut by the window
    # edge is therefore still reported, with the days it has; see
    # virtual_dims/dates.py, and virtual-dimensions.ts for the planner's half.
    for name, dim_expr in (("month", _month_dim_expr), ("week", _week_dim_expr), (WEEK_7D, None)):
        wanted = (
            name in dims
            or name in pre_by
            or any((f or {}).get("column") == name for f in spec_filters + call_filters)
        )
        if not wanted or name in columns:
            continue
        if date_col is None:
            raise MetricError(f"dimension {name!r} needs a date column on {table!r}")
        if name == WEEK_7D:
            plan.project(name, _week_7d_expr(plan, date_col, date_range))
            continue
        plan.project(name, dim_expr(_col_ref(date_col, plan)))

    # ── virtual dimensions ───────────────────────────────────────────────────
    for (t, name), cfg in virtual_dims.items():
        if t != table or name in columns:
            continue
        wanted = (
            name in dims
            or name in pre_by
            or any((f or {}).get("column") == name for f in spec_filters + call_filters)
        )
        if not wanted:
            continue
        if "derive" in cfg:
            if date_col is None:
                raise MetricError(f"dimension {name!r} needs a date column on table {table!r}")
            derived = _derived_dim_expr(name, plan)
            if derived is None:
                raise NotCompilable(f"virtual dimension {name!r} is derived in Python only")
            plan.window_fns[name] = derived
            continue
        wcol, wval = cfg["where"]
        if wcol not in columns or cfg["source"] not in columns:
            raise MetricError(f"dimension {name!r} is not available on table {table!r}")
        # Row-subset dimension: keep the selector's rows, read the value from
        # `source`, and drop any filter pinning the selector (see _VIRTUAL_DIMS).
        plan.base_where.append(f"CAST({_col_ref(wcol, plan)} AS VARCHAR) = ?")
        plan.base_params.append(wval)
        plan.project(name, _norm_col(cfg["source"], columns, ref=_col_ref(cfg["source"], plan)))
        spec_filters = [f for f in spec_filters if (f or {}).get("column") != wcol]
        call_filters = [f for f in call_filters if (f or {}).get("column") != wcol]

    available = set(columns) | set(plan.projected) | set(plan.window_fns)
    for d in dims:
        if d not in available:
            raise MetricError(f"dimension {d!r} not on table {table!r}")

    # ── dimension keys must round-trip like pandas' ──────────────────────────
    dim_cast = _dim_casts(table, dims + pre_by, schema, plan)

    # ── project everything the statement touches ─────────────────────────────
    plan.project(col, _norm_col(col, columns, ref=_col_ref(col, plan)))
    if den_col:
        plan.project(den_col, _norm_col(den_col, columns, ref=_col_ref(den_col, plan)))
    for name in dims + pre_by:
        if name in columns:
            plan.project(name, _norm_col(name, columns, ref=_col_ref(name, plan)))
    for f in spec_filters + call_filters:
        fcol = (f or {}).get("column")
        if fcol in columns:
            plan.project(fcol, _norm_col(fcol, columns, ref=_col_ref(fcol, plan)))
    if date_col and date_col in columns:
        plan.project("__day", _day_expr(date_col, columns, ref=_col_ref(date_col, plan)))
        plan.project("__daystr", _daystr_expr(date_col, columns, ref=_col_ref(date_col, plan)))

    # ── preAggregate GROUP FILTERS (topK, having) ────────────────────────────
    #    Both are validated and projected HERE, not down at the `pre` block,
    #    because the column each one measures has to reach the base CTE like
    #    any other column the statement touches. Only calls that use these
    #    fields can reach these errors, so the load-bearing order of the checks
    #    above is untouched.
    #
    #    The two are the SAME shape — decide which groups qualify, then let the
    #    spec's own aggregation run over every original row of the survivors —
    #    differing only in the survivor test: a rank for topK, a threshold for
    #    having. That is why they compile to the same join-back-to-rows CTE
    #    pair below and can chain.
    topk = (pre or {}).get("topK")
    t_col = t_agg = t_dir = None
    t_k = 0
    if topk:
        if not pre_by:
            raise MetricError("preAggregate.topK needs a non-empty groupBy")
        t_col = topk.get("column")
        if t_col not in columns:
            raise MetricError(f"preAggregate.topK column {t_col!r} not on table {table!r}")
        t_agg = topk.get("aggregation")
        if t_agg not in _AGG_SQL:
            raise MetricError(f"unknown preAggregate.topK aggregation {topk.get('aggregation')!r}")
        t_dir = _TOPK_DIRS.get(topk.get("direction", "desc"))
        if t_dir is None:
            raise MetricError(
                f"preAggregate.topK direction must be 'asc' or 'desc', got {topk.get('direction')!r}")
        t_k = topk.get("k")
        # bool is an int in Python — `{"k": true}` must not read as k=1.
        if isinstance(t_k, bool) or not isinstance(t_k, int) or t_k < 1:
            raise MetricError(f"preAggregate.topK k must be a positive integer, got {topk.get('k')!r}")
        plan.project(t_col, _norm_col(t_col, columns, ref=_col_ref(t_col, plan)))

    having = (pre or {}).get("having")
    h_col = h_agg = h_op = None
    h_val = None
    if having:
        if not pre_by:
            raise MetricError("preAggregate.having needs a non-empty groupBy")
        h_col = having.get("column")
        if h_col not in columns:
            raise MetricError(f"preAggregate.having column {h_col!r} not on table {table!r}")
        h_agg = having.get("aggregation")
        if h_agg not in _AGG_SQL:
            raise MetricError(f"unknown preAggregate.having aggregation {having.get('aggregation')!r}")
        h_op = _HAVING_OPS.get(having.get("op"))
        if h_op is None:
            raise MetricError(
                f"preAggregate.having op must be one of {', '.join(sorted(_HAVING_OPS))}, "
                f"got {having.get('op')!r}")
        h_val = having.get("value")
        # bool again, and a string threshold: the comparison is numeric on both
        # sides, so a value that is not a number is a wrong call, not a cast.
        if isinstance(h_val, bool) or not isinstance(h_val, (int, float)):
            raise MetricError(f"preAggregate.having value must be a number, got {having.get('value')!r}")
        plan.project(h_col, _norm_col(h_col, columns, ref=_col_ref(h_col, plan)))

    same_weekday = spec.get("sameWeekdayWindowDays")
    # `_metric_date_range` raises before the sameWeekday block does, so a call
    # that is missing a date column AND asks for both hears the dateRange one.
    if date_range and (date_col is None or date_col not in columns):
        raise MetricError(f"table {table!r} has no date column — dateRange not supported")
    if same_weekday and (date_col is None or date_col not in columns):
        raise MetricError(f"sameWeekdayWindowDays needs a date column on {table!r}")

    if den_col and (pre or include_zeros or same_weekday or top_k_by_change):
        raise MetricError(
            "divideBy only supports a single-stage aggregate over groupBy/filters/dateRange — "
            "not combined with preAggregate, includeZeros, sameWeekdayWindowDays or topKByChange"
        )

    # ── the window: resolved by date_window.py, never re-derived here ────────
    win_where, win_params = [], []
    resolved_window = None
    if date_range:
        # the tenant's latest data day when this table merely had nothing to
        # record on its last days (date_window.anchor_day; batch-1 a13)
        anchor = anchor_day(_anchor(plan))
        if anchor is None:
            # Empty table — pandas skipped the window too. With include_zeros the
            # honest answer is still every entity, all of them with no rows: the
            # feature exists to stop a missing entity from disappearing silently,
            # and an empty fact table is the extreme case of that.
            if include_zeros and dims:
                _check_zero_fill(dims[0], dims, columns, agg, population, table)
                return _empty_population(population, dims, agg, population_filters)
            return [] if dims else None
        try:
            window = resolve_window(anchor, date_range)
        except DateRangeError as e:
            raise MetricError(str(e)) from e
        if window:
            resolved_window = window
            start, end = window
            if start:
                win_where.append("__day >= ?")
                win_params.append(start)
            if end:
                win_where.append("__day <= ?")
                win_params.append(end)

    # ── sameWeekdayWindowDays (the RCA baseline pool) ────────────────────────
    sw_ctes: list[str] = []
    sw_params: list = []
    source_rel = "win"
    if same_weekday:
        anchor = _anchor(plan, win_where, win_params)
        if anchor is None:
            if include_zeros and dims:
                _check_zero_fill(dims[0], dims, columns, agg, population, table)
                return _empty_population(population, dims, agg, population_filters)
            return [] if dims else None
        as_of = Date.fromisoformat(anchor)
        start = (as_of - timedelta(days=int(same_weekday))).isoformat()
        sw_ctes.append(
            "sw AS (SELECT * FROM win WHERE __day >= ? AND __day < ? "
            "AND isodow(CAST(__day AS DATE)) = ?)"
        )
        sw_params += [start, anchor, as_of.weekday() + 1]
        excluded = set() if spec.get("includeOccasionDays") else (excluded_occasion_dates() or set())
        if excluded:
            marks = ", ".join(["?"] * len(excluded))
            sw_ctes.append(f"swx AS (SELECT * FROM sw WHERE __daystr NOT IN ({marks}))")
            sw_params += sorted(excluded)
            # "a thin pool (< 2 rows) after exclusion falls back to the
            # unfiltered pool" — the same rule, as a single statement.
            sw_ctes.append(
                "swpick AS (SELECT * FROM swx WHERE (SELECT count(*) FROM swx) >= 2 "
                "UNION ALL SELECT * FROM sw WHERE (SELECT count(*) FROM swx) < 2)"
            )
            source_rel = "swpick"
        else:
            source_rel = "sw"

    # ── filters ──────────────────────────────────────────────────────────────
    f_where, f_params = [], []
    for f, strict in [(f, True) for f in spec_filters] + [(f, strict_filters) for f in call_filters]:
        clause, params = _filter_clause(f, columns, plan, strict, table)
        if clause is None:
            continue
        f_where.append(clause)
        f_params += params

    # ── rank the groups by their period-over-period change ───────────────────
    # Everything above (the base projection, the join, the virtual dimensions,
    # the dimension casts, the filters) is window-independent, so the two
    # windows are two CTEs over the SAME base scan — one statement, one pass,
    # no second HTTP round trip and no arithmetic outside the engine.
    if top_k_by_change:
        if spec.get("latestOnly") and date_col is None:
            raise MetricError(f"latestOnly needs a date column on table {table!r}")
        if include_zeros:
            # topKByChange returns the K biggest MOVERS; includeZeros returns
            # every entity including the ones with nothing. Silently honouring
            # only one would answer a question nobody asked.
            raise MetricError(
                "includeZeros cannot be combined with topKByChange — one completes the roster, "
                "the other cuts it to the top K movers; run them as separate calls"
            )
        return _run_top_k_by_change(
            plan, top_k_by_change,
            table=table,
            dims=dims,
            dim_cast=dim_cast,
            agg=agg,
            col=col,
            pre=pre,
            pre_by=pre_by,
            available=available,
            f_where=f_where,
            f_params=f_params,
            window=resolved_window,
            same_weekday=same_weekday,
            latest_only=bool(spec.get("latestOnly")),
            group_filter=("preAggregate.topK" if topk else
                          "preAggregate.having" if having else None),
        )

    # ── assemble ─────────────────────────────────────────────────────────────
    base_sql, base_params = _base_cte(plan)
    ctes = [base_sql]
    params = list(base_params)
    ctes.append("win AS (SELECT * FROM base" + _where(win_where) + ")")
    params += win_params
    ctes += sw_ctes
    params += sw_params
    ctes.append(f"rows AS (SELECT * FROM {source_rel}" + _where(f_where) + ")")
    params += f_params

    # ── latestOnly: the LATEST day inside the window, nothing else ───────────
    # Snapshot semantics. inventory_snapshot is a series of daily snapshots;
    # "how much stock is aged over 60 days right now" is the latest snapshot's
    # rows, and a windowed SUM over the raw table adds several snapshots
    # together (the mistake that made the aged-stock alternate un-declarable
    # on 10-Sep). `latestOnly` keeps the rows whose day is the maximum day
    # among the rows that survived the window and the filters — so with a
    # dateRange it is "the latest snapshot as of the window's end", and with
    # none it is the latest the table has. Every downstream stage (group,
    # preAggregate, includeZeros, the null-key probe) reads the narrowed
    # relation, so nothing else changes.
    latest_only = bool(spec.get("latestOnly"))
    latest_rel = "rows"
    if latest_only:
        if date_col is None:
            raise MetricError(f"latestOnly needs a date column on table {table!r}")
        ctes.append("latest AS (SELECT * FROM rows WHERE __day = (SELECT max(__day) FROM rows))")
        latest_rel = "latest"

    measure = _q(col)
    # The measure over the RAW rows, kept before a preAggregate rebinds it —
    # the null-key probe below reports what the dropped rows were worth, and
    # under a preAggregate the outer measure (`__pre__`) does not exist on the
    # raw relation.
    raw_measure = measure
    rel = latest_rel
    # Set only where the `pre` CTE is actually built (NOT under a group
    # filter, which leaves the relation row-level) — the probe needs to know
    # whether NULL-keyed rows were already dropped upstream.
    pre_applied = False

    def _measure_expr() -> str:
        """The numerator's own aggregate, or — with divideBy — that aggregate
        safely divided by the denominator's: `agg(num) / NULLIF(agg(den), 0)`
        as ONE DuckDB expression, so a zero denominator reads NULL (never
        Infinity, never a 500) and the division happens in the engine, not in
        a caller's arithmetic. `den_col` is only ever set on the plain
        single-stage path (the guard above rejects every other combination),
        so `measure` here is always the numerator's own column, never a
        preAggregate's `__pre__`."""
        num = _agg_expr(agg, measure)
        return num if not den_col else f"({num}) / NULLIF({_agg_expr(den_agg, _q(den_col))}, 0)"

    if pre and (topk or having):
        for c in pre_by:
            if c not in available:
                raise MetricError(f"preAggregate column {c!r} not on table {table!r}")

    # ── GROUP FILTERS: keep the ROWS of the groups that qualify ──────────────
    #
    # Both `having` and `topK` are group filters, not aggregations: they decide
    # WHICH groups survive, and the spec's own `aggregation`/`column` then runs
    # over every original ROW of a survivor — which is the whole point ("total
    # DISCOUNT on orders above ₹2000 of NET SALES", "total SALES of the top 5
    # SKUs by UNITS": the measured column is not the deciding column). So
    # `preAggregate.aggregation` is unused under either, exactly as it is under
    # the other, and a two-stage average of the survivors would be a different,
    # unrequested number. The planner emits that field out of habit; it is
    # ignored rather than rejected.
    #
    # This is real SQL rather than a NotCompilable hand-off: since the 8-Sep
    # fallback closure there is no pandas body to hand off TO, so a decline is
    # a 500, not a slower answer. (The HAVING feature was first written as a
    # pandas `groupby().transform()` against the older executor; the JSON
    # contract is unchanged, only the implementation moved.)
    #
    # Neither join can fan out: each CTE's keys come from a GROUP BY, so a key
    # appears exactly once. They chain — `having` narrows first, `topK` then
    # ranks what is left — because each reads the CURRENT `rel` and writes a
    # new one.
    def _group_keys():
        """The four fragments both group filters need, off `pre_by`: the key
        list, the NOT NULL guard, the positional GROUP BY, and the join-back
        predicate. Identical for both because they filter the same groups."""
        keys = ", ".join(_q(c) for c in pre_by)
        notnull = _where([f"{_q(c)} IS NOT NULL" for c in pre_by])
        group_idx = ", ".join(str(i + 1) for i in range(len(pre_by)))
        on = " AND ".join(f"r.{_q(c)} = g.{_q(c)}" for c in pre_by)
        return keys, notnull, group_idx, on

    if having:
        keys, notnull, group_idx, on = _group_keys()
        # The threshold lands in a real HAVING clause — DuckDB evaluates it
        # against the group's own aggregate, so nothing here re-derives it.
        # Deterministic by construction: this is a SET of groups, not a
        # ranking, so unlike topK there is no LIMIT and no tiebreak to get
        # wrong. NULL aggregates fail every comparison and drop out, which is
        # the right reading — a group with nothing to measure did not clear
        # the bar.
        ctes.append(
            f"havg AS (SELECT {keys} FROM {rel}{notnull} GROUP BY {group_idx} "
            f"HAVING {_agg_expr(h_agg, _q(h_col))} {h_op} ?)"
        )
        params.append(h_val)
        ctes.append(f"hkept AS (SELECT r.* FROM {rel} r JOIN havg g ON {on})")
        rel = "hkept"

    if topk:
        keys, notnull, group_idx, on = _group_keys()
        # NULLS LAST in BOTH directions: a group with nothing to measure is
        # neither the top nor the bottom of a ranking. The key columns are a
        # deterministic tiebreak — a bare LIMIT among tied groups would let
        # the same question answer differently run to run, which is the one
        # thing this executor exists to prevent.
        ctes.append(
            f"topk AS (SELECT {keys}, {_agg_expr(t_agg, _q(t_col))} AS __rank__ "
            f"FROM {rel}{notnull} GROUP BY {group_idx} "
            f"ORDER BY __rank__ {t_dir} NULLS LAST, {keys} LIMIT ?)"
        )
        params.append(t_k)
        ctes.append(f"kept AS (SELECT r.* FROM {rel} r JOIN topk g ON {on})")
        rel = "kept"

    if pre and not topk and not having:
        for c in pre_by:
            if c not in available:
                raise MetricError(f"preAggregate column {c!r} not on table {table!r}")
        inner = pre.get("aggregation")
        if not _agg_known(inner):
            raise MetricError("preAggregate " + _unknown_agg_msg(inner))
        group_cols = list(dict.fromkeys(pre_by + dims))
        if col in group_cols:
            # Ambiguous — the group key, or the aggregate of it? pandas
            # silently picks the aggregate and discards the key, so this is a
            # 400 on both engines rather than a difference between them.
            raise MetricError(
                f"preAggregate column {col!r} cannot also be a groupBy/dimension column")
        keys = ", ".join(dim_cast.get(c, _q(c)) + f" AS {_q(c)}" for c in group_cols)
        notnull = _where([f"{_q(c)} IS NOT NULL" for c in group_cols])
        ctes.append(
            f"pre AS (SELECT {keys}, {_agg_expr(inner, measure)} AS __pre__ "
            f"FROM {rel}{notnull} GROUP BY {', '.join(str(i + 1) for i in range(len(group_cols)))})"
        )
        rel, measure = "pre", _q("__pre__")
        pre_applied = True
        dim_cast = {}  # already cast in the inner stage

    # ── includeZeros: complete the grouped result against the full roster ────
    # Built as its OWN statement rather than bolted onto `with_sql` below,
    # because it adds two more CTEs (`grouped`, `pop`) and a different final
    # SELECT. The null-key probe is not run here: on this path a NULL key is
    # not a silent hole in the total, it is an entity the roster does not
    # contain, and every entity the roster DOES contain is already listed.
    if include_zeros and dims:
        dim = dims[0]
        _check_zero_fill(dim, dims, columns, agg, population, table)
        keys = ", ".join(dim_cast.get(d, _q(d)) + f" AS {_q(d)}" for d in dims)
        notnull = _where([f"{_q(d)} IS NOT NULL" for d in dims])
        order = ", ".join(str(i + 1) for i in range(len(dims)))
        z_ctes = list(ctes)
        z_params = list(params)
        z_ctes.append(
            f"grouped AS (SELECT {keys}, {_agg_expr(agg, measure)} AS __metric_value__ "
            f"FROM {rel}{notnull} GROUP BY {order})"
        )
        pop_cte, pop_params = _population_cte(population, dim, population_filters)
        z_ctes.append(pop_cte)
        z_params += pop_params
        # 0 only where 0 is the arithmetic truth (see _ZERO_FILL_AGGS);
        # otherwise the cell stays NULL and __no_rows__ says why.
        fill = ("coalesce(g.__metric_value__, 0)" if agg in _ZERO_FILL_AGGS
                else "g.__metric_value__")
        sql = (
            "WITH " + ",\n     ".join(z_ctes)
            + f"\nSELECT pop.{_q(dim)} AS {_q(dim)}, {fill} AS __metric_value__, "
            f"(g.{_q(dim)} IS NULL) AS __no_rows__ "
            f"FROM pop LEFT JOIN grouped AS g ON g.{_q(dim)} = pop.{_q(dim)} "
            f"ORDER BY 1"
        )
        return _rows(engine.run_sql(sql, z_params), dims, no_rows=True)

    with_sql = "WITH " + ",\n     ".join(ctes)

    if dims:
        keys = ", ".join(dim_cast.get(d, _q(d)) + f" AS {_q(d)}" for d in dims)
        notnull = _where([f"{_q(d)} IS NOT NULL" for d in dims])
        order = ", ".join(str(i + 1) for i in range(len(dims)))
        metric_col = f"{_measure_expr()} AS __metric_value__"
        # cap_rows (16-Sep-2026, see run_simple's docstring): a rawSpec
        # breakdown with no `preAggregate.topK` of its own has no LIMIT
        # anywhere in this statement — `topk` above already bounds its case
        # via the `kept` CTE, so it is left on the plain, dimension-key order
        # it has always used. Ordered by the aggregate itself (desc, ties
        # broken by the group keys) rather than the key order, because a
        # truncated ALPHABETICAL prefix is an arbitrary answer to "top" and a
        # truncated BY-VALUE one is at least the biggest groups first.
        # `count(*) OVER ()` is a window function: it runs after the GROUP BY
        # and before the LIMIT, so it reports the TRUE number of groups no
        # matter how many rows the LIMIT keeps — one pass, no second query.
        if cap_rows and not topk:
            metric_pos = len(dims) + 1
            sql = (
                f"{with_sql}\nSELECT {keys}, {metric_col}, "
                f"count(*) OVER () AS __total_groups__ "
                f"FROM {rel}{notnull} GROUP BY {order} "
                f"ORDER BY {metric_pos} DESC NULLS LAST, {order} LIMIT ?"
            )
            out = engine.run_sql(sql, params + [RAWSPEC_MAX_ROWS])
            if stats is not None and len(out):
                total = int(out["__total_groups__"].iloc[0])
                if total > RAWSPEC_MAX_ROWS:
                    stats["truncated"] = True
                    stats["totalRows"] = total
        else:
            sql = (
                f"{with_sql}\nSELECT {keys}, {metric_col} "
                f"FROM {rel}{notnull} GROUP BY {order} ORDER BY {order}"
            )
            out = engine.run_sql(sql, params)
        if stats is not None:
            dropped = _null_key_stats(
                with_sql, params, dims, agg, raw_measure, pre_applied,
                latest_rel if pre_applied else rel,
            )
            if dropped:
                stats["nullDropped"] = dropped
        return _rows(out, dims)

    if include_zeros:
        raise MetricError("includeZeros needs a dimension — it fills in the entities a "
                          "grouped result is missing, so an undimensioned call has nothing to fill")

    sql = (
        f"{with_sql}\nSELECT count(*) AS __n__, {_measure_expr()} AS __metric_value__ "
        f"FROM {rel}"
    )
    out = engine.run_sql(sql, params)
    if int(out["__n__"].iloc[0]) == 0:
        return None                     # `if df.empty: return None`
    return _num(out["__metric_value__"].iloc[0])


# ── The full-population left join (includeZeros) ─────────────────────────────
# The ordinary grouped path can only ever return dimension values that HAVE
# rows after the filters and the date window. That is the right answer for
# "top 5 SKUs" and the WRONG one for "which SKUs sold nothing" — a SKU with no
# sales simply has no row, so the entities the question is actually about are
# exactly the ones missing from the result, and nothing in the payload says
# so. Live, 9-Sep: "which active SKUs sold nothing in the last 30 days?"
# returned 113 rows of a 120-SKU catalogue and the answer confidently named
# three SKUs from an unrelated metric that happened to have three rows.
#
# `include_zeros` inverts that: take the CANONICAL full list of the entity
# (main.py's _DIMENSION_POPULATIONS — a declared dimension table, never a
# caller-supplied one), LEFT JOIN the grouped result onto it, and fill the
# misses. Every row then carries `_noRows`, so "0 because nothing happened"
# and "0 because it summed to zero" are distinguishable, and main.py echoes
# the population's size in meta so the answer prompt can state the
# denominator instead of guessing at it.
#
# Deliberately narrow (see also the api-server companion
# semantic-layer/entity-populations.ts):
#  - ONE dimension. A two-dimension fill is a cartesian spine (every SKU x
#    every day?) with no single obviously-right reading; guessing one would
#    recreate the bug this fixes.
#  - VARCHAR keys only, on both sides. Every declared population is a string
#    id/name; allowing numeric keys would drag in the float-vs-int group-key
#    parity rules (_dim_casts) for no question anybody asks.
#  - Only dimensions with a declared population. An undeclared one is a 400
#    naming the supported list, never a scan of whatever table looks close.
def _check_zero_fill(dim: str, dims: list, columns: dict, agg: str,
                     population: dict, table: str) -> None:
    """Everything includeZeros needs to be true before a statement is built."""
    if population is None:
        raise MetricError(
            f"includeZeros is not available for dimension {dim!r} — no canonical full "
            "population is declared for it (see _DIMENSION_POPULATIONS)"
        )
    if len(dims) != 1:
        raise MetricError(
            f"includeZeros supports exactly one dimension, got {dims!r} — ask for the "
            "entity on its own, then break the entities that matter down separately"
        )
    dim_type = str(columns.get(dim, ""))
    if not dim_type.startswith("VARCHAR"):
        raise MetricError(
            f"includeZeros needs a text dimension; {dim!r} on table {table!r} is {dim_type}"
        )
    if not _agg_known(agg):                                   # pragma: no cover - checked upstream
        raise MetricError(_unknown_agg_msg(agg))


def _population_cte(population: dict, dim: str,
                    population_filters: list = None) -> "tuple[str, list]":
    """`pop AS (SELECT DISTINCT <key> AS <dim> FROM <dimension table> ...)`.

    The registry entry's own filters come first (they are what makes the list
    canonical — `is_current = true` on an SCD dimension is not optional), then
    any caller `populationFilters`, which scope WHICH entities count as part
    of the population ("only this vendor's SKUs") as opposed to the call's own
    filters, which scope the MEASUREMENT and never the population.
    """
    ptable, pcol = population["table"], population["column"]
    pschema = engine.table_schema(ptable)
    if pschema is None or pcol not in pschema:
        raise MetricError(
            f"includeZeros: the declared population for {dim!r} ({ptable}.{pcol}) is not readable"
        )
    if not str(pschema[pcol]).startswith("VARCHAR"):
        raise MetricError(
            f"includeZeros: population column {ptable}.{pcol} is {pschema[pcol]}, not text"
        )
    pplan = _Plan(ptable, pschema, None)
    where = [f"{_q(pcol)} IS NOT NULL"]
    params: list = []
    for f in list(population.get("filters") or []) + list(population_filters or []):
        clause, p = _filter_clause(f, pschema, pplan, True, ptable)
        if clause is None:                                    # pragma: no cover - strict=True raises
            continue
        where.append(clause)
        params += p
    rel = engine.relation(ptable)
    return (f"pop AS (SELECT DISTINCT {_q(pcol)} AS {_q(dim)} FROM {rel}{_where(where)})",
            params)


def _empty_population(population: dict, dims: list, agg: str,
                      population_filters: list = None) -> list:
    """Every entity, none of them with rows — the include_zeros answer when
    the fact table has no dated rows at all to window."""
    dim = dims[0]
    cte, params = _population_cte(population, dim, population_filters)
    fill = "0" if agg in _ZERO_FILL_AGGS else "CAST(NULL AS DOUBLE)"
    out = engine.run_sql(
        f"WITH {cte}\nSELECT {_q(dim)}, {fill} AS __metric_value__, "
        f"TRUE AS __no_rows__ FROM pop ORDER BY 1",
        params,
    )
    return _rows(out, dims, no_rows=True)


# ── rank-by-change ───────────────────────────────────────────────────────────
def _grouped_side(prefix: str, window, f_where: list, f_params: list, *,
                  dims: list, dim_cast: dict, agg: str, col: str,
                  pre: dict, pre_by: list, latest_only: bool = False) -> "tuple[list, list, str]":
    """The CTEs computing `agg` per `dims` over ONE window, off the shared
    `base` scan. Returns (ctes, params, relation name).

    This is deliberately the SAME chain `run_simple` runs for a single
    window — window predicate, then filters, then the optional preAggregate
    stage, then the group — so a `topKByChange` row's `value` is bit-for-bit
    the number the same call WITHOUT topKByChange would have returned for
    that group. The comparison is only trustworthy if both sides are the
    metric, not a re-derivation of it.
    """
    ctes: list = []
    params: list = []
    start, end = window
    where = []
    if start:
        where.append("__day >= ?")
        params.append(start)
    if end:
        where.append("__day <= ?")
        params.append(end)
    rows = f"{prefix}_rows"
    ctes.append(f"{rows} AS (SELECT * FROM base{_where(where + f_where)})")
    params += list(f_params)
    if latest_only:
        # Snapshot semantics, per window — the same narrowing run_simple's
        # `latest` CTE applies: this window's LATEST day, so a ranked change on
        # a snapshot table is stock-then vs stock-now, never two window sums.
        ctes.append(f"{prefix}_latest AS (SELECT * FROM {rows} WHERE __day = (SELECT max(__day) FROM {rows}))")
        rows = f"{prefix}_latest"

    measure = _q(col)
    rel = rows
    cast = dict(dim_cast)
    if pre:
        group_cols = list(dict.fromkeys(pre_by + dims))
        keys = ", ".join(cast.get(c, _q(c)) + f" AS {_q(c)}" for c in group_cols)
        notnull = _where([f"{_q(c)} IS NOT NULL" for c in group_cols])
        ctes.append(
            f"{prefix}_pre AS (SELECT {keys}, {_agg_expr(pre['aggregation'], measure)} AS __pre__ "
            f"FROM {rows}{notnull} "
            f"GROUP BY {', '.join(str(i + 1) for i in range(len(group_cols)))})"
        )
        rel, measure = f"{prefix}_pre", _q("__pre__")
        cast = {}  # already cast in the inner stage

    keys = ", ".join(cast.get(d, _q(d)) + f" AS {_q(d)}" for d in dims)
    notnull = _where([f"{_q(d)} IS NOT NULL" for d in dims])
    out = f"{prefix}_g"
    ctes.append(
        f"{out} AS (SELECT {keys}, {_agg_expr(agg, measure)} AS __v__ FROM {rel}{notnull} "
        f"GROUP BY {', '.join(str(i + 1) for i in range(len(dims)))})"
    )
    return ctes, params, out


def _run_top_k_by_change(plan: _Plan, top_k: dict, *, table: str, dims: list, dim_cast: dict,
                         agg: str, col: str, pre: dict, pre_by: list, available: set,
                         f_where: list, f_params: list, window, same_weekday,
                         latest_only: bool = False, group_filter: str = None):
    """Rank the dimension groups by `agg(col)` THIS window minus `agg(col)`
    the same window shifted back `compareOffsetDays` days, and return the
    top `k`.

    One statement: the base scan is shared, each window becomes its own
    filter -> preAggregate -> group chain (`_grouped_side`), the two are joined
    on the group key, and the delta is ordered and limited in the engine. The
    caller gets `value` (this window), `prior` and `change` per row, so the
    answer can show its working without doing any of the arithmetic.

    Missing-window policy: see `_ZERO_FILL_AGGS`.
    """
    if same_weekday:
        raise MetricError(
            "topKByChange cannot be combined with sameWeekdayWindowDays — a weekday-matched "
            "baseline and a period-over-period delta are two different comparisons"
        )
    if group_filter:
        # `_grouped_side` rebuilds the per-window chain off `base` and does NOT
        # replay the group-filter CTEs (havg/hkept, topk/kept), so honouring
        # one here would silently rank the UNFILTERED groups. Refusing names
        # the conflict; ignoring it would answer a different question.
        raise MetricError(
            f"topKByChange cannot be combined with {group_filter} — one ranks groups by their "
            "change between two windows, the other selects groups within one window; "
            "run them as separate calls"
        )
    if not dims:
        raise MetricError("topKByChange needs a dimension to rank")
    if not window or not window[0] or not window[1]:
        raise MetricError(
            "topKByChange needs a closed date window to shift — use dateRange "
            "{lastNDays: N}, {mtd: true} or {start, end}"
        )
    offset = top_k.get("compareOffsetDays")
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 1:
        raise MetricError("topKByChange.compareOffsetDays must be an integer >= 1")
    k = top_k.get("k")
    if not isinstance(k, int) or isinstance(k, bool) or k < 1:
        raise MetricError("topKByChange.k must be an integer >= 1")
    direction = top_k.get("direction") or "increase"
    if direction not in _CHANGE_DIRECTIONS:
        raise MetricError(f"topKByChange.direction must be one of {list(_CHANGE_DIRECTIONS)}")
    if pre:
        for c in pre_by:
            if c not in available:
                raise MetricError(f"preAggregate column {c!r} not on table {table!r}")
        if not _agg_known(pre.get("aggregation")):
            raise MetricError("preAggregate " + _unknown_agg_msg(pre.get("aggregation")))
        if col in list(dict.fromkeys(pre_by + dims)):
            raise MetricError(
                f"preAggregate column {col!r} cannot also be a groupBy/dimension column")

    back = timedelta(days=offset)
    prior = ((Date.fromisoformat(window[0]) - back).isoformat(),
             (Date.fromisoformat(window[1]) - back).isoformat())
    # An explicit comparison window (main._normalize_top_k_by_change) wins over
    # the shift: a calendar month against the whole previous month.
    cw = top_k.get("compareWindow")
    if cw:
        prior = (Date.fromisoformat(cw["start"]).isoformat(), Date.fromisoformat(cw["end"]).isoformat())

    base_sql, base_params = _base_cte(plan)
    # latest_only: each window reads its OWN latest snapshot (a snapshot
    # table's ranked change is stock at the end of this window vs at the end
    # of the comparison window).
    side_kwargs = dict(dims=dims, dim_cast=dim_cast, agg=agg, col=col, pre=pre, pre_by=pre_by,
                       latest_only=latest_only)
    cur_ctes, cur_params, cur_rel = _grouped_side("cur", window, f_where, f_params, **side_kwargs)
    pri_ctes, pri_params, pri_rel = _grouped_side("pri", prior, f_where, f_params, **side_kwargs)
    ctes = [base_sql] + cur_ctes + pri_ctes
    params = list(base_params) + cur_params + pri_params

    zero_fill = agg in _ZERO_FILL_AGGS
    join_kind = "FULL OUTER JOIN" if zero_fill else "JOIN"
    cur_v = "coalesce(c.__v__, 0)" if zero_fill else "c.__v__"
    pri_v = "coalesce(p.__v__, 0)" if zero_fill else "p.__v__"
    # IS NOT DISTINCT FROM, not "=": the group keys are already NOT NULL on
    # both sides, but this keeps the join total under DuckDB's null semantics
    # whatever a future dimension does.
    on = " AND ".join(f"c.{_q(d)} IS NOT DISTINCT FROM p.{_q(d)}" for d in dims)
    keys = ", ".join(f"coalesce(c.{_q(d)}, p.{_q(d)}) AS {_q(d)}" for d in dims)
    ctes.append(
        f"joined AS (SELECT {keys}, {cur_v} AS __cur__, {pri_v} AS __pri__ "
        f"FROM {cur_rel} AS c {join_kind} {pri_rel} AS p ON {on})"
    )

    rank = {"increase": "__change__ DESC",
            "decrease": "__change__ ASC",
            "absolute": "abs(__change__) DESC"}[direction]
    # Ties broken on the group key so the same question returns the same K
    # rows every time — determinism is a product requirement here too.
    tiebreak = ", ".join(_q(d) for d in dims)
    sql = (
        "WITH " + ",\n     ".join(ctes) + "\n"
        f"SELECT {', '.join(_q(d) for d in dims)}, "
        "__cur__ AS __metric_value__, __pri__ AS __prior_value__, "
        "(__cur__ - __pri__) AS __change__ "
        "FROM joined WHERE __cur__ IS NOT NULL AND __pri__ IS NOT NULL "
        f"ORDER BY {rank}, {tiebreak} LIMIT {int(k)}"
    )
    out = engine.run_sql(sql, params)
    cols = {d: out[d].tolist() for d in dims}
    values = out["__metric_value__"].tolist()
    priors = out["__prior_value__"].tolist()
    changes = out["__change__"].tolist()
    return [
        {**{d: cols[d][i] for d in dims},
         "value": _num(values[i]), "prior": _num(priors[i]), "change": _num(changes[i])}
        for i in range(len(values))
    ]


# ── what the grouping left out ───────────────────────────────────────────────
def _null_key_stats(with_sql: str, params: list, dims: list, agg: str,
                    raw_measure: str, two_stage: bool, probe_rel: str) -> "dict | None":
    """The rows a dimensioned answer silently dropped, so the caller can SAY so.

    Grouping by a dimension omits every row whose key is NULL — the module
    header's third bullet, and the `IS NOT NULL` in the statement above. That
    is the right ANSWER (a NULL is not a group), but it was invisible:
    `COUNT_DISTINCT(sku_id) BY character_ip` returned six groups totalling 68
    of a 120-SKU catalog, and nothing in the response said the other 52 had no
    character_ip. A share computed off that total is wrong by the size of the
    hole — 13/68 = 19% where the truth is 13/120 = 11%.

    So the same relation is asked the complementary question: how many rows
    have a NULL key, and what were they worth. One extra aggregate, reusing
    the statement's own CTEs and parameters, so it can never disagree with the
    answer it annotates.

    `probe_rel` is the relation the FINAL grouping reads — `rows` normally,
    but `hkept`/`kept` when a group filter (having/topK) narrowed it first, so
    the count is of rows the grouping ACTUALLY dropped rather than of rows a
    group filter had already excluded for an unrelated reason.

    `value` is the metric over the dropped rows — the number an honest
    disclosure quotes ("52 SKUs have no character_ip"). With a preAggregate
    the NULL-keyed rows are already gone upstream (the `pre` CTE groups on the
    dimension too), so the probe falls back to the raw `rows` relation for the
    COUNT and leaves `value` None rather than inventing a second definition of
    the metric.

    Returns None when nothing was dropped — the common case, and the one that
    must not put a "0 dropped" line in front of every answer.
    """
    per_dim = ", ".join(
        f"count(*) FILTER (WHERE {_q(d)} IS NULL) AS {_q('__null_' + d)}" for d in dims
    )
    any_null = " OR ".join(f"{_q(d)} IS NULL" for d in dims)
    value_expr = "NULL" if two_stage else _agg_expr(agg, raw_measure)
    sql = (
        f"{with_sql}\nSELECT count(*) AS __rows__, {per_dim}, "
        f"{value_expr} AS __metric_value__ FROM {probe_rel} WHERE {any_null}"
    )
    out = engine.run_sql(sql, list(params))
    row = out.iloc[0]
    dropped = int(row["__rows__"])
    if dropped == 0:
        return None
    return {
        "rows": dropped,
        "byDimension": {d: int(row[f"__null_{d}"]) for d in dims if int(row[f"__null_{d}"])},
        "value": None if two_stage else _num(row["__metric_value__"]),
    }


# ── pieces ───────────────────────────────────────────────────────────────────
def _measure_expr(col: str, schema: dict) -> str:
    return _norm_col(col, schema)


def percentile_fraction(agg) -> "float | None":
    """`"P90"` → 0.9. Anything that isn't a well-formed P<n> in (0, 100) → None,
    so "P0", "P100", "P900" and "PX" all fall through to "unknown aggregation"
    rather than compiling to a silently meaningless quantile."""
    if not isinstance(agg, str):
        return None
    m = _PERCENTILE_RE.match(agg)
    if not m:
        return None
    p = float(m.group(1))
    if not 0 < p < 100:
        return None
    return p / 100.0


def _agg_known(agg) -> bool:
    return agg in _AGG_SQL or percentile_fraction(agg) is not None


def _unknown_agg_msg(agg) -> str:
    return (f"unknown aggregation {agg!r} — expected one of "
            f"{', '.join(sorted(_AGG_SQL))} or a percentile P<n> (P50/P90/P95/P99)")


def _agg_expr(agg: str, measure: str) -> str:
    q = percentile_fraction(agg)
    if q is not None:
        # quantile_cont(x, p) is DuckDB's spelling of
        # PERCENTILE_CONT(p) WITHIN GROUP (ORDER BY x) — the same interpolated
        # quantile, in the plain aggregate form that composes inside a GROUP BY
        # select list and the preAggregate CTE without a second clause.
        return f"quantile_cont({measure}, {q!r})"
    fn = _AGG_SQL[agg]
    if agg == "COUNT_DISTINCT":
        return f"count(DISTINCT {measure})"
    if agg == "SUM":
        # pandas sums an all-null group to 0.0, SQL to NULL.
        return f"coalesce(sum({measure}), 0)"
    return f"{fn}({measure})"


def _where(clauses: list) -> str:
    return (" WHERE " + " AND ".join(clauses)) if clauses else ""


def _base_cte(plan: _Plan) -> "tuple[str, list]":
    cols = []
    for name, expr in plan.projected.items():
        cols.append(f"{expr} AS {_q(name)}")
    for name, expr in plan.window_fns.items():
        cols.append(f"{expr} AS {_q(name)}")
    # The scan carries an alias so a correlated subquery in one of the
    # expressions above (customer_type's lookup into dim_customer) can name the
    # OUTER row's column — unqualified, DuckDB would bind it to the subquery's
    # own table and the predicate would be a tautology. Every other expression
    # is unqualified and resolves through the alias unchanged.
    return (
        f"base AS (SELECT {', '.join(cols)} FROM {plan.src} AS {BASE_ALIAS}"
        + (plan.join_sql or "")
        + _where(plan.base_where) + ")",
        list(plan.base_params),
    )


_anchor_cache: "dict[tuple, tuple]" = _brand.scoped(dict)  # per brand
_ANCHOR_CACHE_MAX = 4096  # tiny tuples, but Ask-driven variety is unbounded


def _anchor(plan: _Plan, extra_where: list = None, extra_params: list = None) -> "str | None":
    """`str(days.max())` — the latest ISO day the window is anchored on.

    Cached per (table, file signature, base predicate, extra predicate): within
    one data version the table's latest day cannot move, and a grouped
    `baselineWindow` call asks for it 28 times.
    """
    key = (
        plan.table,
        plan.src,
        plan.join_sql or "",
        tuple(plan.base_where),
        tuple(map(str, plan.base_params)),
        tuple(extra_where or ()),
        tuple(map(str, extra_params or ())),
    )
    sig = engine.signature(plan.table)
    hit = _anchor_cache.get(key)
    if hit is not None and hit[0] == sig:
        return hit[1]
    base_sql, base_params = _base_cte(plan)
    sql = f"WITH {base_sql} SELECT max(__day) AS m FROM base" + _where(extra_where or [])
    out = engine.run_sql(sql, list(base_params) + list(extra_params or []))
    value = out["m"].iloc[0]
    value = None if value is None or (isinstance(value, float)) else str(value)
    if len(_anchor_cache) >= _ANCHOR_CACHE_MAX:
        _anchor_cache.clear()
    _anchor_cache[key] = (sig, value)
    return value


def _filter_clause(f: dict, schema: dict, plan: _Plan, strict: bool, table: str):
    col = (f or {}).get("column")
    op = (f or {}).get("op")
    val = (f or {}).get("value")
    known = col in schema or col in plan.projected or col in plan.window_fns
    if not known:
        if strict:
            raise MetricError(f"unknown filter column {col!r} on table {table!r}")
        return None, []          # ratio side that does not carry this column
    ref = _q(col)
    # valueFrom (T11, 27-Sep-2026): the IN-list lives in a column of a session
    # upload, never in the request — `WHERE sku_id IN (SELECT DISTINCT "SKU"
    # FROM upload_x WHERE "SKU" IS NOT NULL)`. Resolved in SQL so a 300-row
    # sheet never travels through the model as a transcribed list.
    if (f or {}).get("valueFrom") is not None:
        left_type = (schema.get(col) if col in schema else plan.join_types.get(col)) or ""
        if col in NORMALISED_DATE_COLS:
            left_type = "VARCHAR"    # projected as the sliced ISO string
        return _value_from_clause(f, ref, left_type), []
    # The value-free ops first — before any value-shaped reasoning below can
    # look at a `value` that was never meant to be there. NULL is NULL on every
    # column type, so neither the dateish cast nor a text cast applies.
    if op in _VALUELESS_OP_SQL:
        return f"{ref} {_VALUELESS_OP_SQL[op]}", []
    if op == "contains":
        # Case-insensitive SUBSTRING test, on the column's text form so it works
        # on ids and numbers too. DuckDB's contains() is a plain substring
        # search — no wildcard or regex metacharacters — so a value like "50%"
        # or "gift_box" matches itself literally rather than turning into a
        # LIKE pattern the caller never wrote.
        if val is None or isinstance(val, (list, dict, tuple)):
            raise MetricError("'contains' filter value must be a single string")
        return (f"contains(lower(CAST({ref} AS VARCHAR)), lower(CAST(? AS VARCHAR)))",
                [str(val)])
    raw_dateish = (col in schema and _is_dateish(schema[col])
                   and col not in NORMALISED_DATE_COLS)
    if raw_dateish and isinstance(val, str):
        # A raw DATE/TIMESTAMP column compared against an ISO string.
        #
        # This is the one place the answer deliberately stops matching the
        # retired pandas body. There, `df[col] == "2026-09-01"` did two
        # different things depending on the dtype pandas happened to read:
        # a TIMESTAMP column is datetime64, and pandas parses the string and
        # compares properly; a DATE column comes back as objects of
        # `datetime.date`, and the comparison is elementwise False, so the
        # filter silently matched NOTHING and the metric answered None. The
        # first is right, the second is a bug that answers rather than
        # raises. Cast and compare — which keeps the TIMESTAMP behaviour
        # exactly and makes the DATE case mean what it says.
        cast = "TIMESTAMP" if schema[col].startswith("TIMESTAMP") else schema[col].split("(")[0]
        if op in _OP_SQL:
            return f"{ref} {_OP_SQL[op]} CAST(? AS {cast})", [val]
        if op == "in":
            if not isinstance(val, list):
                raise MetricError("'in' filter value must be a list")
            if not val:
                return "1 = 0", []
            marks = ", ".join([f"CAST(? AS {cast})"] * len(val))
            return f"{ref} IN ({marks})", list(val)
    if op in _OP_SQL:
        return f"{ref} {_OP_SQL[op]} ?", [val]
    if op == "in":
        if not isinstance(val, list):
            raise MetricError("'in' filter value must be a list")
        if not val:
            return "1 = 0", []
        return f"{ref} IN ({', '.join(['?'] * len(val))})", list(val)
    raise MetricError(
        f"unknown filter op {op!r} — expected one of "
        f"{', '.join(sorted(list(_OP_SQL) + ['in', 'contains'] + list(_VALUELESS_OP_SQL)))}")


_NUMERIC_TYPE_PREFIXES = ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT",
                          "USMALLINT", "UINTEGER", "UBIGINT", "FLOAT", "DOUBLE", "DECIMAL")


def _value_from_clause(f: dict, ref: str, left_type: str) -> str:
    """`<ref> IN (SELECT DISTINCT <expr> FROM <upload> WHERE <expr> IS NOT NULL)`
    for a `{"column", "op": "in", "valueFrom": {"upload", "column"}}` filter.

    The upload column is cast toward the LEFT side's type where DuckDB would
    otherwise refuse or mis-compare: a numeric sheet column against a VARCHAR
    id becomes text (so 12 matches '12'); a text sheet column against a
    numeric or date column is TRY_CAST — an unparsable cell is NULL and simply
    matches nothing rather than failing the whole call. A text sheet column
    is trimmed (a stray trailing space in a cell is the commonest reason a
    real id fails to match); the universe side is never altered.

    Every rejection is a MetricError (a 400): only op "in", a live upload the
    request's owner may read, a column the upload actually has, and at most
    VALUE_FROM_MAX_DISTINCT distinct values — above that the honest form is a
    join, not an IN-list.
    """
    import uploads  # noqa: PLC0415 — main imports metric_sql; uploads is a leaf

    op = f.get("op")
    vf = f.get("valueFrom")
    if op != "in":
        raise MetricError(
            f"valueFrom is only supported with op 'in' (got {op!r}) — a filter that reads its "
            f"values from an uploaded file is a membership test")
    if f.get("value") is not None:
        raise MetricError("send either value or valueFrom on a filter, not both")
    if not isinstance(vf, dict) or not vf.get("upload") or not vf.get("column"):
        raise MetricError("valueFrom must be an object {upload: 'upload_<id>', column: '<name>'}")
    up = vf["upload"]
    if not uploads.is_upload_name(up):
        raise MetricError(f"valueFrom.upload must name an upload_ table, got {up!r}")
    try:
        uploads.resolve_upload(up)
    except uploads.UploadError as e:
        raise MetricError(str(e)) from e
    ucol = uploads.resolve_column(up, vf["column"])
    if ucol is None:
        raise MetricError(
            f"unknown column {vf['column']!r} on {up} — its columns are: "
            + ", ".join(uploads.column_names(up)))
    uschema = engine.table_schema(up) or {}
    right_type = str(uschema.get(ucol, ""))
    rel = engine.relation(up)
    expr = _q(ucol)
    left_base = left_type.split("(")[0]
    if right_type.startswith("VARCHAR"):
        expr = f"trim({expr})"
        if left_base in _NUMERIC_TYPE_PREFIXES or _is_dateish(left_type):
            expr = f"TRY_CAST({expr} AS {left_base})"
    elif left_type.startswith("VARCHAR"):
        expr = f"CAST({expr} AS VARCHAR)"
    elif _is_dateish(left_type) and _is_dateish(right_type) and left_base != right_type.split("(")[0]:
        expr = f"CAST({expr} AS {left_base})"
    n = engine.run_sql(f"SELECT count(DISTINCT {expr}) AS n FROM {rel}")["n"].iloc[0]
    n = int(n or 0)
    if n > uploads.VALUE_FROM_MAX_DISTINCT:
        raise MetricError(
            f"valueFrom {up}.{ucol} has {n:,} distinct values — the limit is "
            f"{uploads.VALUE_FROM_MAX_DISTINCT:,}; join to the upload instead of filtering by it")
    values = f"SELECT DISTINCT {expr} FROM {rel} WHERE {expr} IS NOT NULL"
    # A sheet made by a person lists stores and products by NAME; the data is
    # keyed by id. `store_id IN ('Jayanagar', ...)` matches nothing, and an
    # empty result reads as "no sales" (28-Sep-2026 switch-on run, up-04: the
    # answer only got there after the agent looked the ids up itself, 126 s).
    # For the two ids that have a name, a cell matches on either: the id as
    # written, or the name whatever its case and edge spaces.
    named = _NAMED_IDS.get(str(f.get("column")))
    if named and right_type.startswith("VARCHAR") and left_type.startswith("VARCHAR"):
        dim, id_col, name_col = named
        try:
            dim_rel = engine.relation(dim)
        except Exception:
            dim_rel = None
        if dim_rel:
            values += (
                f" UNION SELECT DISTINCT d.{_q(id_col)} FROM {dim_rel} d"
                f" WHERE lower(trim(d.{_q(name_col)})) IN"
                f" (SELECT DISTINCT lower({expr}) FROM {rel} WHERE {expr} IS NOT NULL)")
    return f"{ref} IN ({values})"


# id column -> (its dimension table, the id there, the name there)
_NAMED_IDS = {
    "store_id": ("dim_store", "store_id", "store_name"),
    "sku_id": ("dim_sku", "sku_id", "sku_name"),
    "product_id": ("dim_sku", "product_id", "product_title"),
}


def _dim_casts(table: str, names: list, schema: dict, plan: _Plan) -> dict:
    """DOUBLE-cast the integer dimensions pandas would have read as float64, so
    `5` does not become `5.0` on one engine and stay `5` on the other.

    Two conditions, both required: the column has a null somewhere (an integer
    column without nulls is int64 either way), AND the file's pandas metadata
    does NOT declare a nullable extension dtype. `fact_web_event`'s
    payment_attempt_number is exactly the second case — nullable, but written
    as `Int64`, so pandas keeps Python ints and a cast here would CREATE the
    difference it exists to remove. The first parity run found that; the
    metadata check is the fix.
    """
    # A joined integer column that did not match on every row came back from
    # pandas' left merge as float64 for the WHOLE column — the merge's own
    # NaN fill, not the file's dtype. Same rule, different cause.
    out = {n: f"CAST({_q(n)} AS DOUBLE)" for n in dict.fromkeys(names)
           if n in plan.join_cols and not plan.join_matched.get(n, True)
           and str(plan.join_types.get(n, "")) in _INT_TYPES}
    ints = [n for n in dict.fromkeys(names) if n in schema and schema[n] in _INT_TYPES]
    if not ints:
        return out
    declared = engine.pandas_dtypes(table)
    candidates = [n for n in ints if str(declared.get(n, "")).lower().startswith("float")
                  or n not in declared]
    if not candidates:
        return out
    nulls = engine.has_nulls(table, candidates)
    out.update({n: f"CAST({_q(n)} AS DOUBLE)" for n in candidates if nulls.get(n)})
    return out


def _derived_dim_expr(name: str, plan: _Plan) -> "str | None":
    """SQL for a `derive`-kind virtual dimension, or None if it is Python-only.

    `customer_type` is `virtual_dims/customer.customer_type_from_first_purchase`:
    fresh = the row's day IS that customer's `dim_customer.first_purchase_date`.
    A correlated scalar subquery over the dimension says exactly that, and
    DuckDB decorrelates it into a hash join against a 45K-row table — where the
    pre-8-Sep rule (`min(day) OVER (PARTITION BY customer_id)`) partitioned the
    whole 1M-row fact on every call. The two engines also agree on the miss: a
    customer absent from the dimension gets NULL here and NaT in pandas, and
    neither equals the row's day, so both answer 'repeat'.

    The publish step derives `first_purchase_date` as min(date) over
    `fact_customer_visit` (`semantic/dim_customer.sql`), which is what makes
    reading the dimension the same answer as scanning the fact.
    """
    if name != "customer_type":
        return None
    schema = plan.schema
    if "customer_id" not in schema or plan.date_col is None or plan.date_col not in schema:
        return None
    dim_src = engine.parquet_from("dim_customer")
    dim_schema = engine.table_schema("dim_customer")
    if dim_src is None or not dim_schema:
        return None
    if "customer_id" not in dim_schema or "first_purchase_date" not in dim_schema:
        return None
    day = _day_expr(plan.date_col, schema)
    first = _day_expr("first_purchase_date", dim_schema)
    return (
        f"CASE WHEN {day} = ("
        f"SELECT {first} FROM {dim_src} AS __dim "
        f"WHERE CAST(__dim.{_q('customer_id')} AS VARCHAR) "
        f"= CAST({BASE_ALIAS}.{_q('customer_id')} AS VARCHAR)"
        f") THEN 'fresh' ELSE 'repeat' END"
    )


def _num(v):
    """The SAME scalar coercion main._metric_num uses — one definition, in
    engine.py, so `MAX(order_date)` cannot come back as an ISO string on one
    path and a 500 on the other. Was an unconditional `float(v)`, which
    TypeError'd on any date-typed aggregate result (9-Sep)."""
    return engine.scalar_value(v)


def _rows(out, dims: list, no_rows: bool = False) -> list:
    """The grouped shape `_run_simple` returns: plain Python scalars per
    dimension, `value` as float-or-None.

    With `no_rows` (the include_zeros path) every row also carries `_noRows`:
    True where the entity had NO row in the filtered/windowed result at all.
    Underscore-prefixed by the same convention `_DIM_DECORATIONS` uses — it is
    a marker about the cell, not a value to chart, sum or group by — and set
    on EVERY row, never only the filled ones, because a ragged key set is
    rejected downstream (see main.py's _decorate_dim_rows)."""
    cols = {d: out[d].tolist() for d in dims}
    values = out["__metric_value__"].tolist()
    flags = out["__no_rows__"].tolist() if no_rows else None
    return [
        {**{d: cols[d][i] for d in dims}, "value": _num(values[i]),
         **({"_noRows": bool(flags[i])} if flags is not None else {})}
        for i in range(len(values))
    ]
