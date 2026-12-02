"""Publish the derived tables, then republish the manifest.

    python artifacts/data-service/scripts/build_derived.py
    python artifacts/data-service/scripts/build_derived.py --dry-run
    python artifacts/data-service/scripts/build_derived.py --only agg_trading_day
    python artifacts/data-service/scripts/build_derived.py --dir <path>
    python artifacts/data-service/scripts/build_derived.py --dir <path> --changed sales_sku_day \
        --rebuild dim_sku --previous <old v3>

Incremental (`--changed`, d2c's brand refresh): only the builders that read a
changed table run — directly, or through a derived table that a run rewrote
with different bytes — in BUILDERS order; every other derived file in --dir is
kept as it is. `--rebuild` runs a builder whatever changed (d2c restores the
BASE version of a table both it and a builder write, `dim_sku` and
`dim_customer`, so the builder must run again over it). `--previous` names the
folder holding the last published output: a rebuilt table counts as changed
only if its bytes differ from the file there (without it, from the file in
--dir before the build). The result equals a full run over the same inputs.

What it writes, and from what:

    forecast_sku_day      )  derived_forecast.py + forecast_engine.py, from
    forecast_store_day    )  sales_sku_day + dim_date + dim_occasion + dim_sku
    forecast_network_day  )  (+ the drivers forecast_factors finds). FIRST: the
    forecast_network_horizon) Sales aggregates below read forecast_sku_day.
    forecast_month        )  the monthly forecast (forecast_monthly.py) and its
    forecast_month_backtest) rolling-origin backtest
    forecast_vintage/     the forward forecast just published, appended as a
                          vintage (one partition per origin day, never rewritten;
                          skipped by --dry-run and when the origin is stored)
    agg_trading_day       )
    agg_trading_hour      )  derived_sales.py + semantic/*.sql, from
    agg_trading_period    )  sales_sku_day + footfall + fact_order_line
    agg_store_league_day  )  + forecast_sku_day (+ dim_store)
    dim_customer          derived_customer.py: first_purchase_date :=
                          min(date) per customer over fact_customer_visit
    agg_inventory_day     derived_inventory.py + semantic/agg_inventory_day.sql,
                          from inventory_snapshot (latest) + dim_sku
    dim_sku               derived_facts.py: product_id / product_title /
                          product_image completed (a SKU is a product's variant;
                          legacy: product = SKU)
    order_facts           derived_facts.py + semantic/order_facts.sql, from
                          sales_line + fact_order_line: order_seq, first order,
                          discount code, UTM per order
    customer_facts        semantic/customer_facts.sql, from order_facts +
                          sales_line + dim_sku: first order facts, repeat within
                          30/60/90/180 days (NULL when right-censored)
    product_facts         semantic/product_facts.sql, from dim_sku + sales_line:
                          launch (first sale) and first-30-day units / net sales

The last four run in that order: each reads the file the one before wrote.

This is the step that replaces the lost `sales_line` intermediate: the four
Sales aggregates used to be built by `scripts/gen_aggregates.py` from a frame
that was never published, so they could not be rebuilt and had silently gone
stale behind `fix_margins.py`. `gen_aggregates.py` now calls the same
definitions, so there is one definition and this script is the publish path for
it — run it after ANY generator or fix script that touches sales, footfall,
online orders, the forecast, the store dimension or the visit fact.

Every write is atomic (temp file beside the target, then os.replace) and the
manifest is rebuilt last, exactly as `docs/features/data-manifest.md` requires
(`tests/test_manifest.py::test_committed_manifest_is_current` fails otherwise).
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
from pathlib import Path

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import derived_customer  # noqa: E402
import derived_forecast  # noqa: E402
import derived_facts  # noqa: E402
import derived_inventory  # noqa: E402
import derived_sales  # noqa: E402
import manifest as _manifest  # noqa: E402

_DEFAULT_DIR = Path(os.getenv("DATA_V3_DIR") or derived_forecast.repo_v3_default(_SERVICE))

# name -> (build callable, "what it is derived from")
BUILDERS: "dict[str, tuple]" = {
    # The demand forecast (3-Oct-2026): one engine for legacy and brand data,
    # replacing scripts/forecast_model.py (LightGBM) and the d2c exporter's own
    # "expected sales". Built first — agg_trading_day & co read forecast_sku_day.
    **{t: (lambda t=t: derived_forecast.build(t), " + ".join(derived_forecast.SOURCES[t]))
       for t in derived_forecast.TABLES},
    **{t: (lambda t=t: derived_sales.build(t), " + ".join(derived_sales.SOURCES[t]))
       for t in derived_sales.TABLES},
    derived_customer.TABLE: (derived_customer.build, " + ".join(derived_customer.SOURCES)),
    derived_inventory.TABLE: (derived_inventory.build, " + ".join(derived_inventory.SOURCES)),
    # Customer / order / product facts (2-Oct-2026). Order matters: each reads the one before.
    **{t: (lambda t=t: derived_facts.build(t), " + ".join(derived_facts.SOURCES[t]))
       for t in derived_facts.TABLES},
}


def sources_of(table: str) -> "list[str]":
    """The tables one builder reads — its BUILDERS "a + b + c" string, split.
    Each derived module's SOURCES declares everything its builder reads (the
    forecast's driver tables live in derived_forecast.SOURCES)."""
    return [t.strip() for t in BUILDERS[table][1].split("+") if t.strip()]


def plan(changed: "set[str]", rebuild: "set[str] | None" = None) -> "list[str]":
    """Builders that MAY have to run when `changed` tables changed, in BUILDERS
    order, assuming every builder that runs changes its output (main() prunes
    by bytes as it goes). A builder reading its own output (dim_sku, dim_customer)
    runs when that table is in `changed` — the base version was replaced."""
    rebuild = set(rebuild or ())
    dirty = set(changed)
    out = []
    for table in BUILDERS:
        if table in rebuild or dirty.intersection(sources_of(table)):
            out.append(table)
            dirty.add(table)
    return out


def _sha(path: Path) -> "str | None":
    if not path.exists():
        return None
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _describe(before, after) -> str:
    import pandas as pd

    if before is None:
        return "new"
    if len(before) != len(after):
        return f"{len(before):,} -> {len(after):,} rows"
    same = [c for c in after.columns if c in before.columns]
    moved = []
    for col in same:
        a, b = before[col], after[col]
        # NaN is not a change: `!=` says NaN differs from NaN, which made a
        # dry run report the forecast/baseline columns of an identical
        # agg_trading_day as "changed" on the 2,652 rows that carry no forecast
        # (9-Sep-2026). Same values, or both missing, is unchanged.
        try:
            av, bv = a.to_numpy(), b.to_numpy()
            differs = int(((av != bv) & ~(pd.isna(av) & pd.isna(bv))).sum())
        except Exception:
            differs = int((a.astype(str).to_numpy() != b.astype(str).to_numpy()).sum())
        if differs:
            moved.append(f"{col} {differs:,}")
    added = [c for c in after.columns if c not in before.columns]
    dropped = [c for c in before.columns if c not in after.columns]
    parts = []
    if moved:
        parts.append("changed: " + ", ".join(moved))
    if added:
        parts.append("added: " + ", ".join(added))
    if dropped:
        parts.append("dropped: " + ", ".join(dropped))
    return "; ".join(parts) or "identical"


def main() -> int:
    import pandas as pd

    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, default=_DEFAULT_DIR,
                    help="data directory (default: data/v3 or $DATA_V3_DIR)")
    ap.add_argument("--only", action="append", choices=sorted(BUILDERS),
                    help="build just this table (repeatable)")
    ap.add_argument("--dry-run", action="store_true",
                    help="build and report what would change, write nothing")
    ap.add_argument("--changed", action="append", default=None, metavar="TABLE",
                    help="incremental: this input table changed (repeatable); only "
                         "the builders it reaches run")
    # no `choices`: a caller (d2c) names the tables it restored without knowing which
    # builders this checkout has; a name with no builder is ignored
    ap.add_argument("--rebuild", action="append", default=[], metavar="TABLE",
                    help="with --changed: run this table's builder anyway (ignored if it has none)")
    ap.add_argument("--previous", type=Path, default=None,
                    help="with --changed: the last published folder, to tell a rebuilt "
                         "table that came out the same from one that changed")
    args = ap.parse_args()
    data_dir: Path = args.dir
    if not data_dir.exists():
        print(f"no such directory: {data_dir}", file=sys.stderr)
        return 2

    os.environ.setdefault("DATA_V3_DIR", str(data_dir))
    incremental = args.changed is not None
    if incremental and args.only:
        print("--changed and --only do not combine", file=sys.stderr)
        return 2
    tables = args.only or (plan(set(args.changed), set(args.rebuild)) if incremental else list(BUILDERS))
    dirty = set(args.changed or ())
    rebuild = set(args.rebuild)
    skipped = []

    for table in tables:
        build, sources = BUILDERS[table]
        path = data_dir / f"{table}.parquet"
        if incremental and table not in rebuild and not dirty.intersection(sources_of(table)):
            skipped.append(table)       # what it reads came out the same: keep its file
            continue
        ref = (args.previous / f"{table}.parquet") if args.previous else path
        ref_sha = _sha(ref) if incremental else None
        before = pd.read_parquet(path) if path.exists() else None
        frame = build()
        print(f"  {table:24s} {len(frame):>9,d} rows  <- {sources}")
        print(f"  {'':24s}           {_describe(before, frame)}")
        if not args.dry_run:
            derived_sales.write_parquet(frame, path)
            if incremental and _sha(path) != ref_sha:
                dirty.add(table)
    if incremental:
        kept = [t for t in BUILDERS if t not in tables] + skipped
        print(f"\nincremental: rebuilt {len(tables) - len(skipped)}, kept {len(kept)}"
              + (f" ({', '.join(kept)})" if kept else ""))

    if args.dry_run:
        print("\ndry run: nothing written, manifest untouched")
        return 0

    # the forecast just published, kept as a vintage (append-only, 4-Oct-2026):
    # live accuracy by days ahead is scored on these
    if any(t in derived_forecast.TABLES for t in tables):
        added = derived_forecast.append_vintage(data_dir)
        print(f"  {derived_forecast.VINTAGE_TABLE + '/':24s} "
              + (f"new vintage {added.name}" if added else "this origin is already stored (append-only)"))

    built = _manifest.build(data_dir)
    previous = _manifest.load(data_dir)
    _manifest.write(data_dir, built)
    changed = "unchanged" if previous and previous.get("version") == built["version"] else "changed"
    print(f"\nmanifest: version {built['version']} ({changed}), {len(built['tables'])} tables")
    return 0


if __name__ == "__main__":
    sys.exit(main())
