"""Read an already-REDUCED frame from a v3 table's Parquet file.

`metric_sql.py` compiles the declarative `simple`/`ratio` specs. This module is
the other half: the Python builders behind the board routes and the metric
registry, which do not have a spec to compile but do have the same problem —
`v3.get_table("sales_sku_day")` decodes 545,772 rows for the process lifetime
so a route can group them into forty.

The pattern every builder follows (see `metrics/web_flow.py`'s
`_fol_window_totals` for the original of it):

    rows = sql_reduce.frame(
        "inventory latest snapshot", "inventory_snapshot",
        lambda inv: (f"SELECT ... FROM read_parquet({inv}) WHERE ...", params))

Until 8-Sep-2026 that call could return None, meaning "run the pandas body
below" — the whole-table decode the statement was compiled from, kept as the
contract while both engines existed. The pandas bodies are gone and so is the
None: a failure here raises, because a service with one engine has nowhere to
fall back TO, and a silent second answer is worse than a 500.

Three rules this helper exists to keep:

1. **The SQL is one statement** (a CTE pipeline counts) that returns a frame
   small enough to finish in pandas — a few thousand rows. A builder that
   selects the whole table through DuckDB has moved the decode, not removed it.
2. **The result has pandas' dtypes.** `denullify` below is not cosmetic: the
   board bodies these builders feed were numpy-backed, and a nullable `Int64`
   surviving arithmetic changes `3.0` to `3` on the wire.
3. **Values travel as `?` bindings.** A filter value reaching the SQL text is
   how a board query becomes an injection. Only the `read_parquet(...)` source
   — which this module supplies, already quoted by `engine.parquet_source` —
   is interpolated.
"""

from __future__ import annotations

import logging
from typing import Callable, Sequence

import pandas as pd

log = logging.getLogger("sql_reduce")


def sources(tables: "str | Sequence[str]") -> "list[str]":
    """`read_parquet` arguments for `tables`.

    Every builder in this service reads Parquet facts, so this stays the
    narrow Parquet-only resolver rather than `engine.relation` — asking for a
    derived table here is a mistake worth an exception, not a silent view.
    """
    import engine  # lazy: engine imports v3, and v3 imports this module

    names = [tables] if isinstance(tables, str) else list(tables)
    out = []
    for name in names:
        src = engine.parquet_source(name)
        if src is None:
            raise RuntimeError(
                f"sql_reduce: {name!r} is not a single Parquet file — a builder must read a "
                f"published fact, or go through engine.relation() explicitly")
        out.append(src)
    return out


def frame(what: str, tables: "str | Sequence[str]",
          build: Callable[..., "tuple[str, Sequence]"]) -> "pd.DataFrame":
    """The reduced frame. Raises if the statement cannot run.

    `what` is the builder's name in the log. `tables` is the v3 table (or
    tables) the statement reads; `build` receives one already-quoted
    `read_parquet` argument per table, in that order, and returns
    `(sql, params)`.
    """
    import engine

    sql, params = build(*sources(tables))
    try:
        return denullify(engine.run_sql(sql, params))
    except Exception as e:
        # No pandas body to catch this any more, so it propagates. Named, so
        # the 500 says which builder rather than only which SQL.
        log.error("sql_reduce: %s failed (%s)", what, e)
        raise RuntimeError(f"sql_reduce: {what} failed: {e}") from e


def denullify(df: "pd.DataFrame") -> "pd.DataFrame":
    """Give a DuckDB result the dtypes pandas' own pipeline would have produced.

    `duckdb.df()` returns pandas' NULLABLE extension dtypes (`Int64`, `Float64`,
    `boolean`) for any column that contains a NULL. The pandas bodies these
    builders replace are numpy-backed throughout, and the difference is visible
    all the way out to the wire: a nullable `Int64` survives arithmetic as
    `Int64`, so a rupee value serialises as `3` where the board has always sent
    `3.0`, and `bool` becomes `boolean` whose `pd.NA` is not `False`.

    So: an integer column with a null becomes `float64` — which is precisely
    what `pd.read_parquet` + a left merge would have given — and one without
    keeps its integer width. This runs on every reduced read, not per call
    site, because "the pandas answer is the contract" includes its dtypes.
    """
    if df is None or not len(df.columns):
        return df
    for col in df.columns:
        dtype = df[col].dtype
        name = str(dtype)
        if not isinstance(dtype, pd.api.extensions.ExtensionDtype):
            continue
        has_na = bool(df[col].isna().any())
        if name.startswith(("Int", "UInt")):
            df[col] = df[col].astype("float64") if has_na else df[col].astype(name.lower())
        elif name.startswith("Float"):
            df[col] = df[col].astype(name.lower())
        elif name == "boolean":
            df[col] = df[col].astype(object) if has_na else df[col].astype(bool)
    return df


def in_list(values: "Sequence") -> "tuple[str, list]":
    """`("(?, ?, ?)", [...])` for an IN clause — the values stay bindings.

    An empty collection has no valid SQL spelling, so it becomes `(NULL)`,
    which matches nothing: the same answer pandas' `.isin([])` gives.
    """
    vals = list(values)
    if not vals:
        return "(NULL)", []
    return "(" + ", ".join("?" for _ in vals) + ")", vals
