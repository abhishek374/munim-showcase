"""Generate the api-server's `business-targets.generated.ts` from
`data/v3/business_targets`.

    pnpm --filter @workspace/api-server run gen:targets
    python artifacts/data-service/scripts/gen_business_targets_ts.py --check

This was `artifacts/api-server/scripts/gen-business-targets.ts` until
8-Sep-2026, and it lived in the api-server because the table was a CSV a
`readFileSync` + `split(",")` could parse. `scripts/csv_to_parquet.py` made
data/v3 Parquet only, and node has no Parquet reader in this repo's dependency
set, so the generator moved to the side of the fence that owns readers of
data/v3. Nothing else about it changed: same table, same shape, same output
file, byte for byte.

(That CSV parser also carried a Windows CRLF workaround, because a
`core.autocrlf` checkout put a `\\r` on the last column of every row and
silently dropped `description` from the generated file. Parquet has no line
endings, so the workaround has nothing to work around.)

What the file is for: schema.ts's `baselineRule` prose interpolates from
`BUSINESS_TARGETS`, so the declared thresholds and the prose Ask Munim reads
cannot drift. `business-targets.test.ts` is the drift guard.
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

TABLE = "business_targets"
OUT_PATH = (_REPO / "artifacts" / "api-server" / "src" / "features" / "ask"
            / "semantic-layer" / "business-targets.generated.ts")

# The order and types the TS interface declares. `value_high` is the only
# nullable one; a missing value is `null`, never NaN and never 0.
COLUMNS = ["target_key", "metric_table", "metric_name", "comparator", "value",
           "value_high", "unit", "scope", "description"]

HEADER = """/**
 * GENERATED FILE — do not hand-edit. Source: data/v3/business_targets.parquet
 * Regenerate: pnpm --filter @workspace/api-server run gen:targets
 */

export interface BusinessTarget {
  target_key: string;
  metric_table: string;
  metric_name: string;
  comparator: "lte" | "gte" | "lt" | "gt" | "eq" | "band";
  value: number;
  value_high: number | null;
  unit: string;
  scope: string;
  description: string;
}

export const BUSINESS_TARGETS: Record<string, BusinessTarget> = """


def _number(value):
    """A float, rendered the way `JSON.stringify` renders the `Number()` the TS
    generator produced: 90.0 is `90`, 2.5 stays `2.5`. Python's json module
    would write `90.0` and every regeneration would rewrite the whole file."""
    import math

    if value is None or (isinstance(value, float) and math.isnan(value)):
        return None
    f = float(value)
    return int(f) if f.is_integer() else f


def render() -> str:
    import v3

    frame = v3.get_table(TABLE)
    missing = [c for c in COLUMNS if c not in frame.columns]
    if missing:
        raise SystemExit(f"{TABLE} is missing column(s): {', '.join(missing)}")

    by_key: "dict[str, dict]" = {}
    for row in frame[COLUMNS].to_dict("records"):
        rec = {c: (_number(row[c]) if c in ("value", "value_high") else str(row[c]))
               for c in COLUMNS}
        by_key[rec["target_key"]] = rec
    # json.dumps with ensure_ascii=False matches JSON.stringify: the source
    # rows carry en-dashes and ₹, and \\uXXXX escapes would be a whole-file diff.
    body = json.dumps(by_key, indent=2, ensure_ascii=False)
    return f"{HEADER}{body};\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, help="data directory (default: data/v3 or $DATA_V3_DIR)")
    ap.add_argument("--check", action="store_true",
                    help="exit 1 if the committed file is not what this would write")
    args = ap.parse_args()
    if args.dir:
        os.environ["DATA_V3_DIR"] = str(args.dir.resolve())

    text = render()
    if args.check:
        current = OUT_PATH.read_text(encoding="utf-8") if OUT_PATH.exists() else None
        if current == text:
            print(f"business-targets.generated.ts is current ({text.count(chr(10))} lines)")
            return 0
        print(f"STALE: {OUT_PATH} does not match {TABLE} — run gen:targets", file=sys.stderr)
        return 1
    OUT_PATH.write_text(text, encoding="utf-8", newline="\n")
    print(f"Wrote {text.count('target_key') - 1} business targets to "
          f"{OUT_PATH.relative_to(_REPO).as_posix()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
