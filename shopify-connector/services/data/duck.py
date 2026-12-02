"""The one way to open DuckDB in the data service: every connection gets a memory cap and a spill folder.

Each `duckdb.connect()` is its own in-memory database with its own memory limit, and DuckDB's
default limit is 80% of the machine. On prod's 2 GB machine, which also runs the API and its
embedded Postgres, one uncapped connection took all free memory on 12-Nov-2026 and froze the
machine (no swap, because a machine that suspends when idle cannot have swap). With a cap, a big
query spills to disk or fails with an error, and the machine stays up.

`DUCKDB_MEMORY_LIMIT` (default 512MB) and `DUCKDB_THREADS` (default 2) override the defaults.
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

import duckdb

from tenancy import sql_path

MEMORY_LIMIT = os.environ.get("DUCKDB_MEMORY_LIMIT", "512MB")
THREADS = int(os.environ.get("DUCKDB_THREADS", "2"))
SPILL_DIR = Path(tempfile.gettempdir()) / "duckdb-spill"


def connect() -> duckdb.DuckDBPyConnection:
    """A new in-memory DuckDB connection with the memory cap, thread count and spill folder set."""
    con = duckdb.connect()
    con.execute(f"SET memory_limit = '{MEMORY_LIMIT}'; SET threads = {THREADS}; "
                f"SET temp_directory = '{sql_path(SPILL_DIR)}';")
    return con
