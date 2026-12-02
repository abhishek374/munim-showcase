"""Every DuckDB connection in the data service is capped (duck.py): an uncapped one froze prod on 12-Nov-2026."""
import pathlib
import re

import duck

DATA = pathlib.Path(__file__).resolve().parents[1]


def test_connect_sets_the_memory_cap_and_spill_folder():
    con = duck.connect()
    try:
        limit = con.execute("SELECT current_setting('memory_limit')").fetchone()[0]
        threads = con.execute("SELECT current_setting('threads')").fetchone()[0]
        spill = con.execute("SELECT current_setting('temp_directory')").fetchone()[0]
    finally:
        con.close()
    assert limit.replace(" ", "").upper().startswith(("488.2MIB", "512.0MIB", "512MB", "488.2MB")), limit
    assert int(threads) == duck.THREADS
    assert spill.replace("\\", "/").endswith("duckdb-spill")


def test_no_service_code_opens_duckdb_without_the_cap():
    bare = []
    for p in DATA.rglob("*.py"):
        rel = p.relative_to(DATA).as_posix()
        if rel.startswith(("tests/", "tools/", ".venv/")) or rel == "duck.py":
            continue
        if re.search(r"duckdb\.connect\(", p.read_text(encoding="utf8")):
            bare.append(rel)
    assert bare == [], f"use duck.connect() instead of duckdb.connect() in: {bare}"
