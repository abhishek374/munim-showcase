"""Build the value dictionary (value_dictionary.py) and write it where Ask reads it.

    python artifacts/data-service/scripts/build_value_dictionary.py                 # legacy: data/v3 -> value-dictionary.generated.ts
    python artifacts/data-service/scripts/build_value_dictionary.py --check         # exit 1 if that file is stale
    python artifacts/data-service/scripts/build_value_dictionary.py --brand <dir>   # a brand folder: refresh semantic_overlay.json
                                                                                     # column_values / column_value_counts / value_aliases

Legacy reads every Parquet file and partitioned directory in data/v3 plus the
SQL views (order_facts). A brand folder's overlay is normally written by the d2c
exporter at export (munim_context/value_dictionary.py, the same algorithm); this
refreshes one without re-exporting. Pure DuckDB, no LLM.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SERVICE = _HERE.parent
_REPO = _SERVICE.parents[1]
sys.path.insert(0, str(_SERVICE))

OUT_PATH = (_REPO / "artifacts" / "api-server" / "src" / "features" / "ask" / "semantic-layer"
            / "value-dictionary.generated.ts")
# The legacy TS file lists at most this many values per column (counts for the
# rest are not needed in a prompt; findValues reads the head).
LEGACY_MAX_LISTED = 300

HEADER = """/**
 * GENERATED FILE — do not hand-edit. Source: every string column in data/v3 with
 * at most {max_distinct} distinct values (ids, dates and images excluded), read by
 * artifacts/data-service/value_dictionary.py. Regenerate:
 *   python artifacts/data-service/scripts/build_value_dictionary.py
 * Keyed "<real table>.<column>". VALUE_COUNTS: stored value -> rows (the {listed}
 * most frequent per column). VALUE_GROUPS: canonical spelling -> every stored
 * spelling (case / plural / typo clusters and curated synonyms).
 */
"""


def sources(data_dir: Path) -> "dict[str, str]":
    import engine
    import v3

    out: dict[str, str] = {}
    for p in sorted(data_dir.glob("*.parquet")):
        out[p.stem] = f"read_parquet('{p.as_posix()}')"
    for d in sorted(x for x in data_dir.iterdir() if x.is_dir() and x.name[0] not in "_."):
        if any(d.glob("*.parquet")):
            out[d.name] = f"read_parquet('{d.as_posix()}/*.parquet')"
    for t in sorted(v3.SQL_VIEWS):
        if t not in out and v3.has_table(t):
            try:
                out[t] = engine.relation(t)
            except Exception as exc:  # noqa: BLE001
                print(f"  skip {t}: {exc}", file=sys.stderr)
    return out


def build(data_dir: Path) -> dict:
    import engine
    import value_dictionary as vd

    con = engine.connection()
    return vd.collect(con, sources(data_dir))


def render_ts(d: dict) -> str:
    counts = {k: {v: c for v, c in vs[:LEGACY_MAX_LISTED]} for k, vs in sorted(d["values"].items())}
    body = (HEADER.format(max_distinct=1000, listed=LEGACY_MAX_LISTED)
            + "\nexport const VALUE_COUNTS: Record<string, Record<string, number>> = "
            + json.dumps(counts, indent=1, ensure_ascii=False) + ";\n"
            + "\nexport const VALUE_GROUPS: Record<string, Record<string, string[]>> = "
            + json.dumps(dict(sorted(d["groups"].items())), indent=1, ensure_ascii=False) + ";\n")
    return body


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brand", type=Path, help="a brand folder (has v3/ and semantic_overlay.json)")
    ap.add_argument("--dir", type=Path, help="legacy data directory (default data/v3)")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.brand:
        brand = args.brand.resolve()
        os.environ["MUNIM_BRAND_DIR"] = str(brand)
        os.environ["DATA_V3_DIR"] = str(brand / "v3")
        import value_dictionary as vd

        d = build(brand / "v3")
        path = brand / "semantic_overlay.json"
        overlay = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"version": 1}
        new = vd.overlay_update(overlay, d)
        path.write_text(json.dumps(new, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"wrote {path}: {len(new['column_values'])} columns, "
              f"{sum(len(g) for g in new['value_aliases'].values())} alias groups")
        return 0
    data_dir = (args.dir or Path(os.getenv("DATA_V3_DIR", str(_REPO / "data" / "v3")))).resolve()
    os.environ["DATA_V3_DIR"] = str(data_dir)
    text = render_ts(build(data_dir))
    if args.check:
        cur = OUT_PATH.read_text(encoding="utf-8").replace("\r\n", "\n") if OUT_PATH.exists() else None
        if cur == text:
            print("OK — value-dictionary.generated.ts matches data/v3.")
            return 0
        print(f"STALE: {OUT_PATH} — run scripts/build_value_dictionary.py", file=sys.stderr)
        return 1
    OUT_PATH.write_text(text, encoding="utf-8", newline="\n")
    print(f"wrote {OUT_PATH} ({len(text):,} chars)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
