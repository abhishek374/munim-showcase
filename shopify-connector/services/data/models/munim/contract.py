"""The table contract with Munim's readers: names, columns and types of Munim's v3 folder.

`munim_v3_schema.json` is a snapshot of every table in Munim's own `data/v3` (what its
readers are written against). Refresh it when Munim's tables change:

    python -m models.munim.contract --munim-v3 "<Munim>/data/v3"

The contract test checks the export against it (every reference column present with a
compatible type) and, when a Munim checkout is present, that the snapshot is still current.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import duckdb
import duck

from tenancy import sql_path

SCHEMA_FILE = Path(__file__).resolve().parent / "munim_v3_schema.json"
_INTEGER = {"TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT"}


def table_sources(v3_dir: Path) -> dict[str, str]:
    """{table: duckdb source} for every table file (and partitioned directory) in a v3 folder."""
    out = {}
    for p in sorted(v3_dir.iterdir()):
        if p.name[0] in "._":
            continue
        if p.is_file() and p.suffix == ".parquet":
            out[p.stem] = f"read_parquet('{sql_path(p)}', hive_partitioning = false)"
        elif p.is_dir() and any(p.glob("*.parquet")):
            out[p.name] = f"read_parquet('{sql_path(p)}/*.parquet', hive_partitioning = false)"
    return out


def schema_of(v3_dir: Path) -> dict[str, list[list[str]]]:
    con = duck.connect()
    try:
        return {t: [[c[0], c[1]] for c in con.execute(f"DESCRIBE SELECT * FROM {src}").fetchall()]
                for t, src in table_sources(v3_dir).items()}
    finally:
        con.close()


def compatible(ref: str, ours: str, column: str) -> bool:
    """Same type, or a money column Munim stores as integer rupees that the export keeps in
    paise as DOUBLE (Munim's readers sum and cast these)."""
    if ref == ours:
        return True
    if ref in _INTEGER and ours == "DOUBLE" and (column.endswith("_inr") or column in {
            "unit_cost", "mrp", "list_price", "sales", "value_inr"}):
        return True
    if ref in _INTEGER and ours in _INTEGER:
        return True
    return False


def check(v3_dir: Path, reference: dict | None = None) -> list[str]:
    """Problems with the export at v3_dir against the reference schema: a missing column or an
    incompatible type in any table the export wrote. Empty list = contract holds."""
    ref = reference if reference is not None else json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
    ours = schema_of(v3_dir)
    problems = []
    for table, cols in ours.items():
        if table not in ref:
            continue
        have = dict((c, t) for c, t in cols)
        for col, rtype in ref[table]:
            if col not in have:
                problems.append(f"{table}.{col}: missing (Munim has {rtype})")
            elif not compatible(rtype, have[col], col):
                problems.append(f"{table}.{col}: {have[col]} where Munim has {rtype}")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--munim-v3", type=Path)
    ap.add_argument("--munim-semantic", type=Path,
                    help="<Munim>/artifacts/data-service/semantic: refresh munim_metric_sources.json")
    args = ap.parse_args()
    if args.munim_v3:
        SCHEMA_FILE.write_text(json.dumps(schema_of(args.munim_v3), indent=1) + "\n", encoding="utf-8")
        print(f"wrote {SCHEMA_FILE}")
    if args.munim_semantic:
        dst = Path(__file__).resolve().parent / "munim_metric_sources.json"
        dst.write_text((args.munim_semantic / "metric_sources.json").read_text(encoding="utf-8"), encoding="utf-8")
        print(f"wrote {dst}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
