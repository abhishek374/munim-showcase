# `data/v3/manifest.json` — the data plane's version vector

Phase 1 step 1 of [the data architecture](../design/data-architecture-2026-09.md)
(§5.3 Storage, §6). Landed 8-Sep-2026, code only: the files still live in
the repo and the image; the manifest is what lets them leave later without
a second change to the service.

## What it is

One JSON file next to the data, derived from the files, never hand-edited.
It describes **Parquet files only** — since 8-Sep-2026 that is every file in
`data/v3` (`docs/features/v3-table-dtypes.md`), so a `.csv` under the data
directory is not a table the manifest names, not bytes `dataVersion` folds in,
and not a name `v3._v3_path` resolves. `test_a_csv_is_not_a_data_file` pins
that; `test_v3_holds_no_csv` pins that none exists.

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-09-08T04:19:25Z",
  "settlingDaysDefault": 7,
  "version": "b5e30bad…",            // sha256 over (file, sha256) per table
  "tables": {
    "fact_web_event": {
      "file": "fact_web_event.parquet", "format": "parquet",
      "bytes": 52011234, "sha256": "…",
      "rows": 3339877, "dateColumn": "event_date",
      "minDate": "2026-04-11", "maxDate": "2026-08-08",
      "settlingDays": 7, "source": "synthetic"
    }
  }
}
```

`settlingDays` is §0 decision 2 (7 for every source, published per table so
the refresh planner and effective-version keys read it, never a constant).
`source` is which pipeline produced the table — everything is `synthetic`
until a real source lands; a reconciliation report keys on it.
`snapshot: true` (published for every table in `layers.SNAPSHOTS` —
`inventory_snapshot` and `agg_stockout_day` as of 16-Sep-2026) marks a
semi-additive table: rows are an entity's state on a day, so measures add
across entities, never across dates. `/data/metric` reads ONE snapshot for
such a call when it has no date dimension/filter — the latest when it has no
`dateRange`, the latest inside its `dateRange` otherwise (`main._snapshot_call`,
`date_window.snapshot_date_range`) — and echoes `meta.latestSnapshot`. With
`topKByChange`, each of the two windows reads its own latest snapshot, so a
ranked change is stock now vs stock N days ago. schema.ts `TableDef.snapshot`
mirrors it for whichever of these also has a semantic TableDef (`pnpm
check:layers` holds the two equal where one exists); `agg_stockout_day` has
none today; `drop_daily` is snapshot-shaped but deliberately excluded — see
the comment above `layers.SNAPSHOTS`.

## Who writes it, who reads it

- **Writers**: `artifacts/data-service/scripts/build_manifest.py`, run as the
  last step after any `scripts/gen_*.py` / `fix_*.py` / `rollup_*.py`, and
  `artifacts/data-service/scripts/build_derived.py`, which publishes the
  derived tables and then calls the same `build` + `write`. Nothing else writes
  it. Both write atomically (temp file, `os.replace`) — the publish discipline
  the bucket layout will use. `--check` verifies without writing (exit 1 when
  stale); `tests/test_manifest.py::test_committed_manifest_is_current` runs
  the same check in the suite, so a regenerated table without a republished
  manifest fails CI rather than serving quietly.

  The normal order after touching sales data is: the generator or fix script,
  then `build_derived.py` (which rebuilds the four Sales aggregates and
  `dim_customer.first_purchase_date` from the published tables and republishes
  the manifest itself — see
  [derived-sales-tables.md](derived-sales-tables.md)). `build_manifest.py`
  alone is enough when nothing derived changed. For the full ordered chain
  (facts → margins → visits → forecast → inventory → aggregates → targets →
  stockout → manifest) and the one safe entry point that runs it into a
  scratch copy and compares before anything touches `data/v3`, see
  [derived-sales-tables.md, "Regenerating the universe"](derived-sales-tables.md#regenerating-the-universe)
  and `scripts/regenerate_universe.py`.
- **Reader**: `main._compute_data_version` takes each file's sha256 from the
  manifest instead of re-hashing bytes, and `businessDate` from
  `agg_trading_day.maxDate`. `GET /data/version` additionally returns
  `manifest {version, generatedAt, settlingDaysDefault, stale}` and
  `tables {name: {version, rows, dateColumn, maxDate, settlingDays, source}}`.
  Nothing in the api-server reads the new fields yet.
- **Seam for scanners**: `v3.table_files(table) -> list[Path]` is what a
  file-scanning reader (pyarrow dataset, DuckDB `read_parquet`) should call.
  Today it is `[table_path(table)]`; when facts become one partition per
  day it becomes the partition list and callers need no change.

## Two invariants, both tested

1. **`dataVersion` is identical with and without the manifest.** Same inputs
   (`v3/<file>` + sha256 per file + compute version), so publishing,
   regenerating or deleting the manifest never forces a full re-warm of the
   materialization cache by itself. `manifest.json` is not a data file and
   is not hashed.
2. **A file the manifest disagrees with is hashed directly and reported.**
   Staleness is judged by size, not mtime (`git checkout` and `docker COPY`
   rewrite mtimes). A stale file appears under `/data/version
   manifest.stale` and is dropped from `tables`, so nobody keys a cache on a
   wrong per-table version; `dataVersion` still reflects the real bytes.

## What it deliberately does not do yet

- No bucket. Files stay in git and in the image (`COPY data/v3/` in the
  Dockerfile) until Phase 1's bucket step; the manifest's shape is already
  the bucket's index.
- No second format. It described 18 CSVs alongside the Parquet until
  8-Sep-2026, five of which nothing read (three generator intermediates and
  two dimensions with no consumer) and were deleted; the other thirteen were
  converted in place by `artifacts/data-service/scripts/csv_to_parquet.py`
  and the CSV branches — `_csv_entry`, `_V3Cache`'s `pd.read_csv`,
  `semantic_sql`'s `read_csv_auto`, `_v3_path`'s `.csv` convention — went
  with them. 50 tables became 45.
- Day partitions: not yet, but **partitioned tables are** (9-Sep-2026).
  `data/v3/<table>/<part>.parquet` is one table: `manifest.data_files` scans
  one level of subdirectories (a name starting with `_` or `.` is not a
  table — `_intermediate/` is the generators' scratch), `build` emits one
  entry per table with `file: "<table>/"`, `partitions: [{file, bytes,
  sha256, rows, minDate, maxDate}, …]`, summed rows/bytes, the union date
  span and a `sha256` over the parts' digests; `check` and `dataVersion`
  work per part, named by their relative path (`sales_line/sales_line_2026-08.parquet`).
  `v3.table_files` returns the sorted part list and `engine.parquet_source`
  a DuckDB list literal. `sales_line/` (19 monthly parts, 4.8M rows) is the
  first; a single-file table's manifest entry and dataVersion input are
  byte-for-byte what they were, so publishing the first partitioned table
  moved no other table's version.
- The api-server's version poller still compares `dataVersion` only; the
  per-table versions are for the effective-version cache keys of Phase 1
  step 2.
