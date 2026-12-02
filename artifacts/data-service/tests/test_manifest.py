"""data/v3/manifest.json — build, check, and the dataVersion invariant.

The invariant that matters: dataVersion computed FROM the manifest equals
dataVersion computed by hashing the files, so publishing a manifest never
forces a re-warm on its own; and a file the manifest disagrees with falls
back to direct hashing (and is reported) instead of poisoning the version.
"""
import json
import os
import sys
from datetime import date, datetime, timezone
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import manifest as m  # noqa: E402
import main  # noqa: E402
import v3 as _v3  # noqa: E402


def _store(data_dir: Path, names: list[str]) -> None:
    """Rewrite the dim_store fixture with `names` — the "a file was regenerated
    without republishing the manifest" move. Parquet, like every real data/v3
    table since 8-Sep-2026."""
    pd.DataFrame({"store_id": [f"S{i + 1}" for i in range(len(names))],
                  "name": names}).to_parquet(data_dir / "dim_store.parquet", index=False)


def _seed(data_dir: Path) -> None:
    pd.DataFrame({
        "date": [date(2026, 8, 1), date(2026, 8, 3), date(2026, 8, 8)],
        "store_id": ["S1", "S2", "S1"],
        "revenue": [10.0, 20.0, 30.0],
    }).to_parquet(data_dir / "agg_trading_day.parquet", index=False)
    pd.DataFrame({
        "event_date": ["2026-07-30", "2026-08-08"],
        "event_id": ["a", "b"],
    }).to_parquet(data_dir / "fact_web_event.parquet", index=False)
    _store(data_dir, ["One", "Two"])
    pd.DataFrame({
        "campaign_id": ["c1", "c2"],
        "sent_date": ["2026-06-10", "2026-03-27"],
    }).to_parquet(data_dir / "dim_campaign.parquet", index=False)
    (data_dir / "notes.txt").write_text("not a data file", encoding="utf-8")
    # A partitioned table: one directory, one part per month (sales_line/ is
    # the real one, 9-Sep-2026). One table in the manifest, two files.
    (data_dir / "fact_lines").mkdir()
    pd.DataFrame({"date": [date(2026, 7, 30), date(2026, 7, 31)], "txn_id": ["t1", "t2"], "net": [5, 6]}
                 ).to_parquet(data_dir / "fact_lines" / "fact_lines_2026-07.parquet", index=False)
    pd.DataFrame({"date": [date(2026, 8, 1), date(2026, 8, 8), date(2026, 8, 8)], "txn_id": ["t3", "t4", "t4"], "net": [7, 8, 9]}
                 ).to_parquet(data_dir / "fact_lines" / "fact_lines_2026-08.parquet", index=False)
    # The generators' hand-off scratch is not a table, partitioned or otherwise.
    (data_dir / "_intermediate").mkdir()
    pd.DataFrame({"x": [1]}).to_parquet(data_dir / "_intermediate" / "planted.parquet", index=False)
    # data/v3 is Parquet only: a CSV is not a table, it is a mistake, and
    # the manifest must not describe one.
    (data_dir / "legacy_export.csv").write_text("x\n1\n", encoding="utf-8")


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    _seed(tmp_path)
    return tmp_path


def test_build_describes_every_data_file(data_dir):
    built = m.build(data_dir)
    assert set(built["tables"]) == {"agg_trading_day", "fact_web_event", "dim_store", "dim_campaign", "fact_lines"}
    trading = built["tables"]["agg_trading_day"]
    assert (trading["rows"], trading["dateColumn"], trading["minDate"], trading["maxDate"]) == (3, "date", "2026-08-01", "2026-08-08")
    events = built["tables"]["fact_web_event"]
    assert (events["dateColumn"], events["maxDate"]) == ("event_date", "2026-08-08")
    store = built["tables"]["dim_store"]
    assert (store["format"], store["rows"], store["dateColumn"]) == ("parquet", 2, None)
    campaign = built["tables"]["dim_campaign"]
    assert (campaign["minDate"], campaign["maxDate"]) == ("2026-03-27", "2026-06-10")
    for entry in built["tables"].values():
        assert entry["settlingDays"] == m.SETTLING_DAYS_DEFAULT == 7
        assert entry["source"] == "synthetic"
        assert len(entry["sha256"]) == 64 and entry["bytes"] > 0
    assert built["schemaVersion"] == m.SCHEMA_VERSION


def test_partitioned_table_is_one_entry_with_parts(data_dir):
    built = m.build(data_dir)
    lines = built["tables"]["fact_lines"]
    assert lines["file"] == "fact_lines/"
    assert [p["file"] for p in lines["partitions"]] == [
        "fact_lines/fact_lines_2026-07.parquet", "fact_lines/fact_lines_2026-08.parquet"]
    assert (lines["rows"], lines["dateColumn"], lines["minDate"], lines["maxDate"]) == (5, "date", "2026-07-30", "2026-08-08")
    assert lines["bytes"] == sum(p["bytes"] for p in lines["partitions"])
    assert len(lines["sha256"]) == 64 and all(len(p["sha256"]) == 64 for p in lines["partitions"])
    assert m.entry_files(lines) == [p["file"] for p in lines["partitions"]]
    assert m.entry_files(built["tables"]["dim_store"]) == ["dim_store.parquet"]
    # check() sees the parts, not the directory; a rewritten or missing part is reported by its own name
    m.write(data_dir, built)
    assert m.check(built, data_dir) == {}
    pd.DataFrame({"date": [date(2026, 7, 30)], "txn_id": ["t1"], "net": [5]}
                 ).to_parquet(data_dir / "fact_lines" / "fact_lines_2026-07.parquet", index=False)
    (data_dir / "fact_lines" / "fact_lines_2026-08.parquet").unlink()
    pd.DataFrame({"date": [date(2026, 9, 1)], "txn_id": ["t9"], "net": [1]}
                 ).to_parquet(data_dir / "fact_lines" / "fact_lines_2026-09.parquet", index=False)
    assert m.check(built, data_dir) == {
        "fact_lines/fact_lines_2026-07.parquet": "size",
        "fact_lines/fact_lines_2026-08.parquet": "missing",
        "fact_lines/fact_lines_2026-09.parquet": "unlisted",
    }
    # a new part changes the table's version, and so the data plane's
    assert m.build(data_dir)["tables"]["fact_lines"]["sha256"] != lines["sha256"]
    assert m.build(data_dir)["version"] != built["version"]


def test_version_depends_on_content_not_on_when(data_dir):
    a = m.build(data_dir, generated_at=datetime(2026, 9, 8, tzinfo=timezone.utc))
    b = m.build(data_dir, generated_at=datetime(2026, 9, 9, tzinfo=timezone.utc))
    assert a["version"] == b["version"]
    _store(data_dir, ["One", "Two", "Three"])
    assert m.build(data_dir)["version"] != a["version"]


def test_write_is_atomic_and_load_round_trips(data_dir):
    built = m.build(data_dir)
    target = m.write(data_dir, built)
    assert target.name == m.MANIFEST_NAME
    assert not [p for p in data_dir.iterdir() if p.name.startswith(".manifest-")]
    assert m.load(data_dir) == json.loads(target.read_text(encoding="utf-8")) == built
    assert m.check(built, data_dir) == {}
    assert m.is_current(data_dir)


def test_check_reports_size_missing_unlisted(data_dir):
    built = m.build(data_dir)
    m.write(data_dir, built)
    _store(data_dir, ["One"])
    (data_dir / "fact_web_event.parquet").unlink()
    pd.DataFrame({"x": [1]}).to_parquet(data_dir / "new_table.parquet", index=False)
    assert m.check(built, data_dir) == {
        "dim_store.parquet": "size",
        "fact_web_event.parquet": "missing",
        "new_table.parquet": "unlisted",
    }
    assert not m.is_current(data_dir)


def test_load_rejects_wrong_schema(data_dir):
    (data_dir / m.MANIFEST_NAME).write_text(json.dumps({"schemaVersion": 99, "tables": {}}), encoding="utf-8")
    assert m.load(data_dir) is None
    (data_dir / m.MANIFEST_NAME).write_text("{not json", encoding="utf-8")
    assert m.load(data_dir) is None


@pytest.fixture
def service_on(data_dir, monkeypatch):
    monkeypatch.setattr(main, "_DATA_V3_DIR", data_dir)
    monkeypatch.setattr(main, "_file_content_hash_cache", {})
    monkeypatch.setattr(main, "_manifest_state", {"manifest": None, "stale": {}})
    monkeypatch.setattr(main, "_version_cache", {"version": None, "computed_at": None, "business_date": None, "ts": 0.0})
    monkeypatch.setenv("COMPUTE_VERSION", "test-compute")
    return data_dir


def test_data_version_identical_with_and_without_manifest(service_on):
    without, bd_without = main._compute_data_version()
    assert main._manifest_state["manifest"] is None
    m.write(service_on, m.build(service_on))
    with_manifest, bd_with = main._compute_data_version()
    assert with_manifest == without
    assert main._manifest_state["manifest"] is not None and main._manifest_state["stale"] == {}
    # business date comes from the manifest when trusted, and agrees with the footer read
    assert bd_with == "2026-08-08" == bd_without


def test_stale_file_falls_back_to_hashing_and_is_reported(service_on):
    m.write(service_on, m.build(service_on))
    trusted_version, _ = main._compute_data_version()
    # Regenerate one file without republishing the manifest.
    _store(service_on, ["One", "Two", "Three"])
    main._file_content_hash_cache.clear()
    stale_version, _ = main._compute_data_version()
    assert stale_version != trusted_version
    assert main._manifest_state["stale"] == {"dim_store.parquet": "size"}
    # ...and equals what a manifest-less service computes for the same bytes.
    (service_on / m.MANIFEST_NAME).unlink()
    main._file_content_hash_cache.clear()
    plain_version, _ = main._compute_data_version()
    assert plain_version == stale_version


def test_version_endpoint_exposes_per_table_versions(service_on):
    m.write(service_on, m.build(service_on))
    body = main.data_version(force=True)
    assert body["manifest"]["stale"] == {}
    assert body["manifest"]["settlingDaysDefault"] == 7
    assert set(body["tables"]) == {"agg_trading_day", "fact_web_event", "dim_store", "dim_campaign", "fact_lines"}
    assert body["tables"]["fact_lines"]["rows"] == 5 and body["tables"]["fact_lines"]["maxDate"] == "2026-08-08"
    events = body["tables"]["fact_web_event"]
    assert events == {
        "version": m.load(service_on)["tables"]["fact_web_event"]["sha256"][:16],
        "rows": 2, "dateColumn": "event_date", "maxDate": "2026-08-08",
        "settlingDays": 7, "source": "synthetic",
        # the data layer, from layers.py (fact_web_event is raw; nothing derives it)
        "layer": "raw", "derivedFrom": [], "refresh": "hourly",
    }
    # A stale table is dropped from `tables` so nobody keys a cache on a wrong version.
    _store(service_on, ["One"])
    body = main.data_version(force=True)
    assert body["manifest"]["stale"] == {"dim_store.parquet": "size"}
    assert "dim_store" not in body["tables"] and "fact_web_event" in body["tables"]


def test_a_csv_is_not_a_data_file(data_dir):
    """One format (8-Sep-2026): `scripts/csv_to_parquet.py` converted the last
    thirteen CSVs, so a `.csv` under the data dir is not a table the manifest
    describes and not a file `dataVersion` folds in. `test_v3_holds_no_csv` is
    the other half — that none exists in the committed directory."""
    assert (data_dir / "legacy_export.csv").exists()
    assert [m.rel_name(p, data_dir) for p in m.data_files(data_dir)] == [
        "agg_trading_day.parquet", "dim_campaign.parquet", "dim_store.parquet",
        "fact_lines/fact_lines_2026-07.parquet", "fact_lines/fact_lines_2026-08.parquet",
        "fact_web_event.parquet",
    ]
    assert "legacy_export" not in m.build(data_dir)["tables"]


def test_v3_holds_no_csv():
    """The committed data directory is Parquet only."""
    if not _v3.V3_DIR.exists():
        pytest.skip("no data/v3 in this checkout")
    assert sorted(p.name for p in _v3.V3_DIR.glob("*.csv")) == []


def test_date_columns_agree_with_executor():
    shared = set(m.DATE_COLUMNS) & set(main.METRIC_DATE_COLUMNS)
    assert shared, "expected overlap between manifest.DATE_COLUMNS and main.METRIC_DATE_COLUMNS"
    for table in shared:
        assert m.DATE_COLUMNS[table] == main.METRIC_DATE_COLUMNS[table], table


def test_table_files_is_the_file_list_seam():
    assert _v3.table_files("no_such_table_xyz") == []
    assert _v3.table_files("_intermediate") == []
    if _v3.table_path("agg_trading_day") and _v3.table_path("agg_trading_day").exists():
        assert _v3.table_files("agg_trading_day") == [_v3.table_path("agg_trading_day")]
    if (_v3.V3_DIR / "sales_line").is_dir():
        # The first partitioned table: no single path, a sorted part list,
        # a signature over the parts, a DuckDB list literal, and a refusal
        # to become a pandas frame.
        import engine  # noqa: PLC0415
        files = _v3.table_files("sales_line")
        assert _v3.table_path("sales_line") is None
        assert len(files) > 1 and files == sorted(files)
        assert all(p.parent == _v3.V3_DIR / "sales_line" and p.suffix == ".parquet" for p in files)
        assert _v3.has_table("sales_line")
        assert _v3.table_signature("sales_line") is not None
        assert engine.parquet_source("sales_line").startswith("['") and engine.parquet_source("sales_line").endswith("']")
        with pytest.raises(_v3.TableTooLargeForPandas):
            _v3.get_table("sales_line")


def test_committed_manifest_is_current():
    """The manifest in the repo must describe the committed data files —
    regenerate with scripts/build_manifest.py after any generator run."""
    if not _v3.V3_DIR.exists() or not (_v3.V3_DIR / m.MANIFEST_NAME).exists():
        pytest.skip("no data/v3 with a manifest in this checkout")
    published = m.load(_v3.V3_DIR)
    assert published is not None
    assert m.check(published, _v3.V3_DIR) == {}
