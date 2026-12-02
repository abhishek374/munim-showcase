"""Publish data/v3/manifest.json — run as the LAST step after any generator.

    python artifacts/data-service/scripts/build_manifest.py            # write
    python artifacts/data-service/scripts/build_manifest.py --check    # exit 1 if stale
    python artifacts/data-service/scripts/build_manifest.py --dir <path>

--check is the CI/pre-commit form: it rebuilds nothing, only compares the
published manifest with the files (stat-level) and prints what disagrees.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import manifest as _manifest  # noqa: E402

_DEFAULT_DIR = Path(os.getenv("DATA_V3_DIR", str(Path(__file__).resolve().parents[3] / "data" / "v3")))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, default=_DEFAULT_DIR, help="data directory (default: data/v3 or $DATA_V3_DIR)")
    ap.add_argument("--check", action="store_true", help="only verify the published manifest matches the files")
    args = ap.parse_args()
    data_dir: Path = args.dir
    if not data_dir.exists():
        print(f"no such directory: {data_dir}", file=sys.stderr)
        return 2

    if args.check:
        current = _manifest.load(data_dir)
        if current is None:
            print(f"{data_dir / _manifest.MANIFEST_NAME}: absent or unreadable")
            return 1
        problems = _manifest.check(current, data_dir)
        if problems:
            for name, why in sorted(problems.items()):
                print(f"stale: {name}: {why}")
            return 1
        print(f"manifest ok: version {current['version']} covers {len(current['tables'])} tables")
        return 0

    built = _manifest.build(data_dir)
    previous = _manifest.load(data_dir)
    target = _manifest.write(data_dir, built)
    changed = "unchanged" if previous and previous.get("version") == built["version"] else "changed"
    print(f"wrote {target}: version {built['version']} ({changed}), {len(built['tables'])} tables")
    for name, entry in built["tables"].items():
        span = f"{entry['minDate']}..{entry['maxDate']}" if entry["maxDate"] else "-"
        print(f"  {name:32s} {entry['rows']:>9,d} rows  {span}  settling {entry['settlingDays']}d")
    return 0


if __name__ == "__main__":
    sys.exit(main())
