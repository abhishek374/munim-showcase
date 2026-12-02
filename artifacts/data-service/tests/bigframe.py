"""A whole v3 table as a pandas frame — for TESTS, said out loud.

`v3.get_table` refuses a table at or over `v3.PANDAS_ROW_LIMIT` (100,000
rows) since 8-Sep-2026: nothing in the service may park a fact in
`_V3Cache` for the process lifetime, because reducing it in SQL is always
available and always cheaper.

A test is the exception, and only for one reason: several of these tests
check a metric against an INDEPENDENT recomputation, and "independent" means
not going through the same reduced statement the metric used. Reading the
whole file to do that is the point of the check.

So this exists rather than a weaker guard, and it goes through
`engine.relation` rather than `v3.get_table`: nothing is cached, the frame is
freed when the test's reference drops, and the call site reads as the
deliberate thing it is.
"""
from __future__ import annotations

import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import engine  # noqa: E402
import v3  # noqa: E402


def whole(table: str) -> pd.DataFrame:
    """Every row and column of `table`, uncached."""
    if v3.frame_signature(table) is None and v3.table_path(table) is None:
        raise AssertionError(f"unknown v3 table {table!r}")
    return engine.run_sql(f"SELECT * FROM {engine.relation(table)}")
