# v3 table dtypes (generator scripts)

## The format rule: Parquet, and only Parquet

`data/v3` holds Parquet files. CSV is not a served format — not for a
"small, hand-inspectable" dimension, not for a hand-tuned targets file, not
for a generator's intermediate. Enforced, not just asked for:
`v3._v3_path` resolves `<table>.parquet` and nothing else, `_V3Cache` calls
`pd.read_parquet` unconditionally, `semantic_sql.source()` emits only
`read_parquet(...)`, `manifest.data_files` scans only `.parquet`, and
`tests/test_manifest.py::test_v3_holds_no_csv` fails if one appears.

A generator reads and writes those tables through `scripts/_tables.py`
(`read_table` / `write_table`) rather than naming a suffix. A file a generator
hands to a later script and nobody serves goes in `_tables.intermediates(out)`
— `<out>/_intermediate/`, gitignored and invisible to the manifest.

This landed 8-Sep-2026. Thirteen CSVs were converted in place by
`artifacts/data-service/scripts/csv_to_parquet.py`, which wrote each table
from the exact pandas frame the service already had and refused to finish
unless the round trip preserved every value and dtype AND DuckDB DESCRIBEd
the new `read_parquet(...)` identically to the frame it used to copy in. Five
more files were deleted because nothing read them. The reasons the mixed
universe cost something, all of them measured rather than aesthetic:

- **Two dtype authorities.** `pd.read_csv` guessed one set of dtypes for the
  pandas readers; `read_csv_auto` guessed its own for SQL. Every divergence
  was a changed answer with no test naming it, which is why
  `engine.relation()` used to copy the pandas frame into DuckDB for these
  tables instead of reading them.
- **Line endings.** `data/v3/* -text` exists because the CSVs were LF in the
  index and CRLF in a Windows working copy: a Windows-built manifest called
  every one of them stale on Fly, and the same commit computed different
  `dataVersion`s on the two platforms. Parquet has no line endings.
- **Lossy round trips.** A CSV write threw away the dtype and the next read
  guessed it back — which is why `dim_date` was already exempted so its
  nullable `Int64` would survive.

## The freshness rule

After any `scripts/gen_*.py` / `fix_*.py` / `rollup_*.py` run, republish the
DERIVED tables and the manifest:
`python artifacts/data-service/scripts/build_derived.py`. That rebuilds the four
Sales aggregates and `dim_customer.first_purchase_date` from the published
tables they are defined against, then republishes `manifest.json` itself (see
`docs/features/derived-sales-tables.md` and `docs/features/data-manifest.md`;
the test suite fails on a stale manifest, and on an aggregate that disagrees
with the fact it is derived from). When nothing derived changed,
`python artifacts/data-service/scripts/build_manifest.py` alone is enough.

Skipping this is exactly how `agg_trading_day` spent weeks 15% away from
`sales_sku_day`: `fix_margins.py` said "then re-run gen_aggregates.py" and
nobody did.

## The dtype rule

When a `scripts/gen_*.py` (or `fix_*.py`/`rollup_*.py`) script writes a new
column to a `data/v3/*.parquet` table, check its cardinality before it goes
to disk: if a string column repeats a small set of values across many more
rows than that (an enum, a category, a status, an id that's genuinely
many-to-one — session→client, line-item→order), cast it to pandas'
`category` dtype before the `.to_parquet()` call. Don't leave it as plain
`object` and find out later, from a memory investigation, that it should
have been categorical all along.

This is a *generation-time* decision, not a read-time one — pyarrow rounds
the dtype through parquet's own dictionary encoding, so `pd.read_parquet()`
on the other end gets the compact form back automatically. Nothing that
reads the table needs to change; the fix lives entirely in the script that
writes it.

## Why this matters (measured, not estimated)

`fact_web_event` (3.3M rows) loaded as plain `object` dtype cost **2.56GB**
in pandas — a ~47x blowup over its 55MB on-disk parquet size — because
columns like `event_name` (9 distinct values), `device_type` (2),
`client_id` (674K distinct over 3.3M rows, ~5x repetition) each stored a
full Python string object per row instead of a small per-row code into a
shared dictionary. Casting the repeated-value columns to `category` cut it
to **733MB** (3.7x). Applied the same way to 5 more tables the same day —
`forecast_sku_day` 207.7MB→36.7MB, `sales_sku_day` 103.8MB→42.6MB,
`fact_customer_visit` (then `_customer_visits`) 164.6MB→57.9MB, `inventory_snapshot` 136.3MB→52.4MB,
`comms_send` 85.5MB→19.6MB in pandas memory, no value changes, no on-disk
size increase worth mentioning.

This was also the proximate cause of a real production incident: two
`munim-data-dev` machines OOM-crashed repeatedly (`shared-cpu-1x:2048MB`)
the day this table shipped, because the new tables' in-memory footprint —
never audited for dtype before going live — pushed the process well past
its memory ceiling under real concurrent load. The machines were scaled up
(`shared-cpu-2x:4096MB`) as the immediate fix; the dtype fix is what
actually addresses the cause rather than just buying more headroom.

## Canonical example

`scripts/gen_web_flow.py`'s `_categorize(df, cols)` helper (search for its
definition — full docstring with the measured numbers above) is called on
each output DataFrame right before its own `.to_parquet()` call, once every
downstream step in the SAME script that still needs the plain-object frame
has already run (category dtype round-trips fine through parquet, but
there's no reason for the rest of a generator script to carry it while
still computing derived tables from it).

## How to decide which columns qualify

For each `object`-dtype (string) column a generator is about to write,
check `df[col].nunique()` against `len(df)`:

- **Clear yes**: `nunique` is small in absolute terms (a handful to a few
  hundred) regardless of row count — status/kind/category/label columns,
  enums, anything you'd naturally describe as "one of a fixed set of
  things" (`event_name`, `device_type`, `payment_gateway`, `sales_channel`).
- **Usually yes**: `nunique / len(df)` is well under ~0.3 — an id column
  that's genuinely many-to-one against the table's own grain (a session id
  on an event-grain table, an order id on a line-item-grain table,
  `client_id` on a per-event table). These often carry the *biggest* memory
  win of all, since they tend to be long strings (UUIDs, composite keys)
  repeated many times, not just short enum labels.
- **No**: the column is at or near 1:1 with rows — the table's own primary
  key (`event_id`, `line_item_id`), or a genuinely free-text field. A
  dictionary buys nothing when there's nothing to deduplicate, and costs a
  small amount of category-metadata overhead for no return.
- **Skip entirely, regardless of column cardinality**: a table under ~1MB
  on disk. The win is real but not worth the churn at that size — go
  looking here only when a table is at least a few MB, ideally tens of MB
  or more, or has row counts in the hundreds of thousands.

## A trap to know about: `observed=False`

Casting a `groupby`/`pivot_table` KEY column to `category` changes pandas'
default behaviour: `observed=False` (the default, changing to `True` in a
future pandas version — this project will still be on the old default for a
while) makes the operation return the full cross-product of every category
value, not just the ones that actually co-occur in the data. Found live,
2026-09-04: making `sales_sku_day`'s `store_id`/`sku_id` categorical
inflated a downstream `inventory_snapshot` build from 748,440 to 751,680
phantom rows — real code, real bug, not a hypothetical.

**Whenever a category-dtype cast touches a column that's ALSO used as a
groupby or pivot_table key anywhere downstream** (in the same script or a
script that reads this table later), audit those call sites and add
`observed=True` explicitly. Don't assume it's someone else's problem because
you only touched the generator — the dtype change is what exposes the
latent bug in the consuming code, even though the consuming code was
"wrong" (relying on the default) before you got there too.

## When NOT to apply this

Don't categorize a column that's already numeric, boolean, or a proper
date/datetime dtype — this is about strings specifically. Don't categorize
a column on a table under ~1MB. Don't categorize a column that's genuinely
close to 1:1 with rows. And don't skip the `observed=True` audit above just
because the dtype change itself was clean — the two are separate risks that
happen to share a trigger.
