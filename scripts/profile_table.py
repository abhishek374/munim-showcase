"""Profile one data/v3 table before onboarding it into the semantic layer (skill: munim-profile-table).

    python scripts/profile_table.py <table> [--data data/v3] [--top 8] [--json out.json]

A thin CLI over artifacts/data-service/table_profile.py (agent-profile-table,
16-Sep-2026) — the SAME profiler that backs GET /data/v3/profile/<table>, the
Ask agent's runtime `profile_table` tool. Reading through the data service's
engine.relation()/table_schema() (rather than this script's own read_parquet())
means a derived or partitioned table (drop_sellthrough, sales_line) profiles
here exactly as the agent would see it, not just the plain single-file case
the old standalone version handled. Nothing is written back except --json;
no row is ever read out. Uses the data service's own duckdb/pandas/fastapi —
present in this repo's normal Python environment since the 8-Sep-2026 DuckDB
migration, so no separate venv is needed to run this.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("table")
    ap.add_argument("--data", default="data/v3")
    ap.add_argument("--top", type=int, default=8)
    ap.add_argument("--json")
    a = ap.parse_args()

    # v3.py reads DATA_V3_DIR at import time, so it must be set before the
    # data-service package is imported — same job the old script's --data did
    # for its own read_parquet() call.
    os.environ["DATA_V3_DIR"] = str(Path(a.data).resolve())
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
    import table_profile  # noqa: PLC0415 — DATA_V3_DIR must be set first, see above

    try:
        p = table_profile.profile(a.table, top=a.top)
    except table_profile.ProfileError as e:
        print(f"error: {e}", file=sys.stderr)
        raise SystemExit(1) from e

    sys.stdout.reconfigure(encoding="utf-8")
    print(table_profile.render(p))
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(p, f, indent=1, default=str)
        print(f"\nwrote {a.json}")


if __name__ == "__main__":
    main()
