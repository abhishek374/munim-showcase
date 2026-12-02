"""scripts/draft_tabledefs.py — the analyst pre-pass at data publish (T6).

Real DuckDB over a fixture Parquet in a temp dir: an id column, a date
column, a low-cardinality string, a free-text column and a numeric column
with -1 / 999999 placeholder codes. The drafter runs in-process with
v3.V3_DIR pointed at the temp dir (the same seam scripts/profile_table.py's
--data uses via DATA_V3_DIR) and a temp manifest + declared-list, so the
real table_profile.profile() is what classifies the columns.

Pinned here:
  - each column class lands where the munim-add-table invariants put it
    (id never a dimension, low-cardinality string a dimension, free text
    never a dimension, the date column both dateColumn and — with more than
    one row per day — a dimension, numbers never metrics on the draft);
  - the draft BODY carries no figures: no digit outside the header date and
    the date range (workflow-profile-table.ts's prompt contract);
  - the .profile.json next to it DOES carry the figures;
  - a declared table is skipped; --dry-run writes nothing; an existing
    draft without --force yields <table>.ts.md.new;
  - the schema.ts parse: TableDef-level names only, realSource mapped like
    rawTableName(), and the real schema.ts parses to a plausible set.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

import duckdb
import pytest

HERE = Path(__file__).resolve().parent
DATA_SERVICE = HERE.parent
ROOT = DATA_SERVICE.parent.parent
sys.path.insert(0, str(DATA_SERVICE))
sys.path.insert(0, str(ROOT / "scripts"))

import v3  # noqa: E402
import draft_tabledefs as dt  # noqa: E402

FIXTURE = "t_draft_fixture"
DECLARED = "t_draft_declared"
TODAY = __import__("datetime").date.today().isoformat()  # the header date the drafter stamps


@pytest.fixture(scope="module")
def universe(tmp_path_factory) -> Path:
    """A tiny data dir: the undeclared fixture, a 'declared' table, a manifest
    naming both, and a declared-list file naming the second."""
    d = tmp_path_factory.mktemp("v3")
    con = duckdb.connect()
    # 200 rows over 20 days -> ten rows per day (so the date column must also
    # be a dimension); notes are unique and long (-> text); amount carries
    # both numeric placeholder codes; category has three values.
    con.execute(
        f"""
        COPY (
          SELECT
            'LINE-' || lpad(CAST(i AS VARCHAR), 4, '0')                       AS line_id,
            DATE '2026-08-01' + CAST(i % 20 AS INTEGER)                        AS day,
            CASE i % 3 WHEN 0 THEN 'gifting' WHEN 1 THEN 'decor' ELSE 'toys' END AS category,
            'a long free text remark about this line that nobody would group by ' || CAST(i % 150 AS VARCHAR) AS note,
            CAST(CASE WHEN i % 10 = 0 THEN -1 WHEN i % 25 = 0 THEN 999999 ELSE 120.5 + i END AS DOUBLE) AS amount
          FROM range(200) t(i)
        ) TO '{(d / (FIXTURE + ".parquet")).as_posix()}' (FORMAT PARQUET)
        """
    )
    con.execute(
        f"COPY (SELECT 'S' || CAST(i AS VARCHAR) AS store_id, i * 1.5 AS x FROM range(5) t(i)) "
        f"TO '{(d / (DECLARED + '.parquet')).as_posix()}' (FORMAT PARQUET)"
    )
    (d / "manifest.json").write_text(json.dumps({
        "schemaVersion": 1,
        "tables": {
            FIXTURE: {"file": f"{FIXTURE}.parquet", "rows": 200, "source": "synthetic"},
            DECLARED: {"file": f"{DECLARED}.parquet", "rows": 5, "source": "synthetic", "layer": "dimension"},
        },
    }))
    (d / "declared.txt").write_text(f"# test declared set\n{DECLARED}\n")
    return d


@pytest.fixture
def point_v3_at(universe, monkeypatch):
    monkeypatch.setattr(v3, "V3_DIR", universe)
    return universe


def _run(universe: Path, out: Path, *extra: str) -> int:
    return dt.main([
        "--manifest", str(universe / "manifest.json"),
        "--declared-from", str(universe / "declared.txt"),
        "--out", str(out),
        *extra,
    ])


def _ts_block(text: str) -> str:
    m = re.search(r"```ts\n(.*?)```", text, flags=re.DOTALL)
    assert m, "no fenced ts block in the draft"
    return m.group(1)


def _col_line(block: str, name: str) -> str:
    line = next((ln for ln in block.splitlines() if f'name: "{name}"' in ln), None)
    assert line, f"column {name} missing from the draft's columns list"
    return line


class TestDraftFromRealProfile:
    @pytest.fixture(autouse=True)
    def _draft(self, point_v3_at, tmp_path):
        self.universe = point_v3_at
        self.out = tmp_path / "drafts"
        self.rc = _run(point_v3_at, self.out)
        self.text = (self.out / f"{FIXTURE}.ts.md").read_text(encoding="utf-8")
        self.block = _ts_block(self.text)

    def test_exit_and_files(self):
        assert self.rc == 0
        assert (self.out / f"{FIXTURE}.profile.json").exists()
        assert (self.out / "summary.md").exists()
        assert not (self.out / f"{DECLARED}.ts.md").exists(), "a declared table must be skipped"

    def test_header_says_draft(self):
        first = self.text.splitlines()[2]
        assert first.startswith("DRAFT — generated ")
        assert "NOT authoritative" in first and "munim-add-table" in first

    def test_id_column_is_a_key_and_never_a_dimension(self):
        line = _col_line(self.block, "line_id")
        assert "key candidate" in line and "never a dimension" in line
        assert 'type: "string"' in line
        dims = re.search(r"dimensions: \[(.*?)\],", self.block, flags=re.DOTALL).group(1)
        assert "line_id" not in dims
        assert 'grain: "TODO: one row per line_id"' in self.block

    def test_date_column_is_axis_and_dimension(self):
        assert 'dateColumn: "day"' in self.block
        assert "more than one row per day" in self.block
        dims = re.search(r"dimensions: \[(.*?)\],", self.block, flags=re.DOTALL).group(1)
        assert '"day"' in dims
        assert 'type: "date"' in _col_line(self.block, "day")

    def test_low_cardinality_string_is_a_dimension_with_value_names(self):
        dims = re.search(r"dimensions: \[(.*?)\],", self.block, flags=re.DOTALL).group(1)
        assert '"category"' in dims
        for v in ("gifting", "decor", "toys"):
            assert v in dims
        line = _col_line(self.block, "category")
        assert "dimension" in line and 'type: "string"' in line
        assert "enum" not in line.split("//")[0], "enum is a hand-written contract, never guessed"

    def test_free_text_is_never_a_dimension(self):
        line = _col_line(self.block, "note")
        assert "free text" in line and "never a dimension" in line
        dims = re.search(r"dimensions: \[(.*?)\],", self.block, flags=re.DOTALL).group(1)
        assert "note" not in dims

    def test_number_is_a_metric_candidate_not_a_metric(self):
        line = _col_line(self.block, "amount")
        assert 'type: "number"' in line
        assert "munim-add-metric" in line
        assert "placeholder" in line and "999999" not in line and "-1" not in line
        assert re.search(r"metrics: \[\],\s*// no metric declared", self.block)

    def test_body_has_no_figures(self):
        # Every digit in the whole file must belong to the header's date, to
        # the date range (dateMin → dateMax) or to the `data/v3` path constant.
        # Strip those and expect none.
        stripped = re.sub(r"\d{4}-\d{2}-\d{2}|data/v3", "", self.text)
        leftover = re.findall(r"\d", stripped)
        assert not leftover, f"figures leaked into the draft body: {leftover[:10]}"
        # and the two dates that remain are exactly the header date and the range
        assert set(re.findall(r"\d{4}-\d{2}-\d{2}", self.text)) == {TODAY, "2026-08-01", "2026-08-20"}

    def test_profile_json_carries_the_figures(self):
        p = json.loads((self.out / f"{FIXTURE}.profile.json").read_text(encoding="utf-8"))
        assert p["reviewerOnly"] is True
        prof = p["profile"]
        assert prof["rows"] == 200
        by = {c["name"]: c for c in prof["columns"]}
        assert by["amount"]["class"] == "metric"
        assert by["amount"]["placeholders"] == {"-1": 20, "999999": 4}
        assert "median" in by["amount"] and "nullRate" in by["note"]
        assert by["line_id"]["class"] == "identifier"
        assert by["category"]["class"] == "dimension"
        assert by["note"]["class"] == "text"

    def test_summary_lists_the_table(self):
        s = (self.out / "summary.md").read_text(encoding="utf-8")
        assert f"| {FIXTURE} |" in s
        assert DECLARED not in s
        assert "one row per line_id" in s
        assert "day, 2026-08-01 → 2026-08-20" in s

    def test_existing_draft_without_force_goes_to_new(self):
        rc = _run(self.universe, self.out)  # same out dir, second run
        assert rc == 0
        assert (self.out / f"{FIXTURE}.ts.md.new").exists()
        # the original is untouched by the second run
        assert (self.out / f"{FIXTURE}.ts.md").read_text(encoding="utf-8") == self.text

    def test_force_overwrites_in_place(self):
        (self.out / f"{FIXTURE}.ts.md").write_text("stale", encoding="utf-8")
        rc = _run(self.universe, self.out, "--force")
        assert rc == 0
        assert (self.out / f"{FIXTURE}.ts.md").read_text(encoding="utf-8") != "stale"
        assert not (self.out / f"{FIXTURE}.ts.md.new").exists()


def test_dry_run_writes_nothing(point_v3_at, tmp_path, capsys):
    out = tmp_path / "dry"
    rc = _run(point_v3_at, out, "--dry-run", "--verbose")
    assert rc == 0
    assert not out.exists()
    printed = capsys.readouterr().out
    assert f"[dry-run] {FIXTURE}:" in printed
    assert f"[manifest] 1 undeclared: {FIXTURE}" in printed


def test_tables_flag_skips_declared_and_unknown(point_v3_at, tmp_path, capsys):
    out = tmp_path / "t"
    rc = _run(point_v3_at, out, "--tables", f"{DECLARED},not_a_table")
    assert rc == 0
    assert not out.exists()
    printed = capsys.readouterr().out
    assert f"[skip] {DECLARED}: already declared" in printed
    assert "[skip] not_a_table: not in manifest.json" in printed
    assert "nothing to do" in printed


def test_profile_failure_is_reported_not_raised(point_v3_at, tmp_path):
    def boom(table, top=8):
        raise RuntimeError("no engine")

    rc = dt.run(
        manifest_path=point_v3_at / "manifest.json", schema_path=Path("unused"), out_dir=tmp_path / "f",
        tables=None, force=False, verbose=False, dry_run=False,
        declared_from=point_v3_at / "declared.txt", profile_fn=boom,
    )
    assert rc == 1
    s = (tmp_path / "f" / "summary.md").read_text(encoding="utf-8")
    assert "FAILED: no engine" in s


# ── the declared-set parse (mirror of undeclared-tables.ts) ─────────────────

SNIPPET = '''
const METRIC_TIERS = { "x.name": "core" };
export const SEMANTIC_LAYER: SemanticLayer = {
  tables: {
    // name: "in_a_comment" — must not count
    v4_trading_day: {
      name: "v4_trading_day",
      description: "has name: \\"inside a string\\" which must not count",
      realSource: "data/v3/agg_trading_day.parquet",
      columns: [{ name: "net_sales_inr", type: "number", meaning: "x" }],
      metrics: [{ name: "net_sales", label: "Net sales", spec: { kind: "simple", table: "agg_trading_day" } }],
      anomalyProfile: { name: "nested_object_name" },
    },
    stores: { name: "stores", realSource: null, columns: [], metrics: [] },
    inputs: {
      name: "v4_input_metrics",
      realSource:
        "data/v3/footfall.parquet, agg_trading_day.parquet, " +
        "dim_sku.parquet",
      columns: [], metrics: [],
    },
    lines: { name: "sales_line", realSource: "data/v3/sales_line/ (monthly Parquet partitions)", metrics: [] },
    o: { name: "order_lines", realSource: "sales_category_day", metrics: [] },
    /* name: "block_comment" */
    a: { name: "a" }, b: { name: "b" }, c: { name: "c" }, d: { name: "d" }, e: { name: "e" }, f: { name: "f" },
  },
  joinRegistry: { j: { id: "j", leftTable: "stores", rightTable: "v4_trading_day", on: "", joinType: "left", description: "name: \\"no\\"" } },
};
'''


def test_parse_declared_reads_tabledef_level_only():
    tables, notes = dt.parse_declared(SNIPPET)
    assert set(tables) == {"v4_trading_day", "stores", "v4_input_metrics", "sales_line", "order_lines", "a", "b", "c", "d", "e", "f"}
    assert tables["v4_trading_day"] == "data/v3/agg_trading_day.parquet"
    assert tables["stores"] is None
    assert tables["v4_input_metrics"].startswith("data/v3/footfall.parquet, agg_trading_day.parquet, dim_sku.parquet")
    names, _ = dt.declared_names(tables)
    assert {"agg_trading_day", "sales_line", "sales_category_day", "stores", "v4_input_metrics"} <= names
    for bad in ("net_sales", "net_sales_inr", "nested_object_name", "in_a_comment", "block_comment", "footfall", "dim_sku", "j"):
        assert bad not in names
    # the snippet's indentation is deliberately not the six-space convention -> a loud note, not a failure
    assert any("disagree" in n for n in notes)


def test_parse_declared_refuses_an_implausible_result():
    with pytest.raises(dt.SchemaParseError):
        dt.parse_declared('export const SEMANTIC_LAYER = { tables: { x: { name: "x", realSource: null } } };')
    with pytest.raises(dt.SchemaParseError):
        dt.parse_declared("nothing here")


@pytest.mark.parametrize("src,expected", [
    ("data/v3/agg_trading_day.parquet", "agg_trading_day"),
    ("data/v3/sales_line/ (monthly Parquet partitions)", "sales_line"),
    ("sales_category_day", "sales_category_day"),
    ("data\\v3\\dim_sku.CSV", "dim_sku"),
    ("data/v3/footfall.parquet, agg_trading_day.parquet", None),
    ("   ", None),
])
def test_raw_table_name_mirrors_schema_ts(src, expected):
    assert dt.raw_table_name(src) == expected


def test_real_schema_ts_parses_to_a_plausible_declared_set():
    text = dt.SCHEMA_TS.read_text(encoding="utf-8")
    tables, notes = dt.parse_declared(text)
    names, _ = dt.declared_names(tables)
    assert len(tables) >= dt.MIN_PLAUSIBLE_DECLARED
    assert not any("disagree" in n for n in notes), notes
    assert {"v4_trading_day", "agg_trading_day", "sales_line", "products", "dim_sku", "stores"} <= names
    assert "net_sales" not in names
    # the six-space heuristic and the brace walk agree on the real file
    six = set(re.findall(r'^ {6}name: "([^"]+)"', text, flags=re.MULTILINE))
    assert six == set(tables)
    # the declared set is exactly the manifest's declared subset the dry run reports
    manifest = dt.manifest_tables(dt.MANIFEST)
    undeclared = sorted(n for n in manifest if n not in names)
    assert "agg_trading_day" not in undeclared and "sales_sku_day" not in undeclared
    assert all(n in manifest for n in undeclared)
