"""
Apply gen_v3_dimensions.SKU_VERSION_EVENTS to an existing dim_sku.csv in place.

dim_sku (`products` in the semantic layer) has always carried SCD2 columns
(valid_from/valid_to/is_current/change_reason) but every row had
is_current=true — the columns existed, nothing ever exercised them (3-Sep
fix). gen_v3_dimensions.py's build_dim_sku() now applies SKU_VERSION_EVENTS
when it builds the catalogue from scratch, so a from-scratch regen is
already SCD2-correct.

This script exists because data/v3/dim_sku.parquet is NOT reproducible by
re-running gen_v3_dimensions.py with today's seed: the checked-in catalogue
has drifted from the generator since it was first produced (sku_name,
category, cost, mrp/list_price for the existing rows don't match a fresh
run — most visibly, sku_name and image_path were hand/AI-curated after the
fact, and image_path doesn't exist in the generator's model at all). Blindly
re-running the generator over the live file would silently rewrite every
SKU's name, price and cost, not just the handful meant to be versioned.

So: read the live file, and for exactly the SKUs named in
SKU_VERSION_EVENTS, close out the existing row and insert a new current row
with the event's attribute changes — using each SKU's OWN real values as the
base, not freshly-generated ones. Every other row, and every other column of
the affected rows (sku_name, image_path, launch_date, vendor_id, ...), is
left untouched. Idempotent-unsafe by design: re-running against an already-
patched file fails the is_unique assert rather than double-applying.

Run: python fix_dim_sku_scd2.py --out data/v3
"""
from __future__ import annotations

import argparse
import sys
from datetime import timedelta
from pathlib import Path

import pandas as pd

from _tables import read_table, table_path, write_table


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/v3")
    out = Path(ap.parse_args().out)

    sys.path.insert(0, str(Path(__file__).parent))
    from gen_v3_dimensions import SKU_VERSION_EVENTS  # noqa: E402

    path = table_path(out, "dim_sku")
    df = read_table(out, "dim_sku")
    assert df.sku_id.is_unique, (
        f"{path} already has more than one row for some SKU — already patched?"
    )
    missing = set(SKU_VERSION_EVENTS) - set(df.sku_id)
    assert not missing, f"event SKU(s) missing from {path}: {missing}"

    max_sk = int(df.sku_sk.max())
    new_rows = []
    for sku_id, (change_date, apply_fn, reason) in SKU_VERSION_EVENTS.items():
        i = df.index[df.sku_id == sku_id][0]
        base = df.loc[i].to_dict()
        changed = dict(base)
        changed.update(apply_fn(base))

        # Close out the existing row. change_reason stays "initial" — that's
        # still an accurate description of why this (now historical) row
        # exists.
        df.at[i, "valid_to"] = (change_date - timedelta(days=1)).isoformat()
        df.at[i, "is_current"] = False

        max_sk += 1
        changed["sku_sk"] = max_sk
        changed["valid_from"] = change_date.isoformat()
        changed["valid_to"] = "9999-12-31"
        changed["is_current"] = True
        changed["change_reason"] = reason
        new_rows.append(changed)

    result = pd.concat([df, pd.DataFrame(new_rows)], ignore_index=True)
    assert list(result.columns) == list(df.columns)
    write_table(out, "dim_sku", result)

    print(f"patched {path}: {len(result)} rows, {result.sku_id.nunique()} distinct SKUs")
    cols = ["sku_id", "category", "unit_cost", "mrp", "list_price", "price_band",
            "valid_from", "valid_to", "is_current", "change_reason"]
    versioned = result[result.sku_id.isin(SKU_VERSION_EVENTS)].sort_values(["sku_id", "valid_from"])
    print(versioned[cols].to_string())


if __name__ == "__main__":
    main()
