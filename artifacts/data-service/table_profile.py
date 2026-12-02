"""Profile one v3 table: grain candidates, date axis + gaps, per-column class,
null rates, placeholder values, numeric spread (agent-profile-table, 16-Sep-2026).

Moved out of scripts/profile_table.py (the munim-profile-table skill's
developer CLI) so the SAME logic backs GET /data/v3/profile/<table> — the Ask
agent's runtime `profile_table` tool, for a table the semantic layer has no
TableDef for yet (agent-engine.ts's describe_table only sees declared tables;
a brand-new v3 table is otherwise invisible to the agent). scripts/profile_table.py
now calls this module too, so a developer profiling a table before writing its
TableDef sees exactly what the agent would see.

Reads through engine.relation() / engine.table_schema() — the SAME resolution
the metric executor uses — rather than a raw read_parquet(), so a table with
no single file (drop_sellthrough, sku_weekly_sales: v3._DERIVED) or more than
one (sales_line: partitioned) profiles correctly, not just the plain
single-parquet case the old standalone script handled. `v3.has_table` is the
allowlist: the same one /data/metric enforces (main.py's "one universe" note).

SUMMARIES ONLY. No row is ever returned — every figure here is table/column
METADATA (row count, null rate, distinct count, a low-cardinality column's top
values, a numeric column's min/median/max, placeholder hits), the same class
of fact describe_table already returns. agent-engine.ts's profile_table
dispatch carries no `gathered` MetricResult, exactly like describe_table, so
none of this ever lands in the evidence ledger a business figure is cited
from — see that file's runTool switch.

Bounded cost: a table over LARGE_TABLE_ROWS is windowed to its latest
SAMPLE_WINDOW_DAYS days by its date column before any column is scanned (the
date axis itself — min/max/missing-days — is still read from the FULL table:
one column, cheap, and worth getting exactly right). The response's `sampled`
/ `sampleNote` say so. `top` (a dimension's most frequent values) is capped at
TOP_MAX regardless of what was asked.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engine  # noqa: E402 — path set immediately above, for standalone (scripts/) callers
import manifest as _manifest  # noqa: E402
import uploads as _uploads  # noqa: E402
import v3 as _v3  # noqa: E402

# Numeric placeholder codes and string placeholder tokens a generator or a
# real source both commonly use for "no value" — distinct from a genuine
# null, which null_rate already reports. Deliberately the same list
# scripts/profile_table.py's PLACEHOLDERS set has always flagged, split by
# type so a numeric column isn't compared against "n/a" and vice versa.
PLACEHOLDER_NUMBERS: tuple[float, ...] = (0, -1, 999999)
PLACEHOLDER_STRINGS = {"", "n/a", "na", "none", "null", "tbd", "test", "unknown", "xxx", "-", "—"}

# A table at or above this row count is windowed before any column scan — see
# module docstring. 300K: comfortably above every registered/derived table
# (all < v3.PANDAS_ROW_LIMIT = 100K) and comfortably below the smallest
# partitioned fact (fact_order_line, 621K), so the boundary only ever affects
# the tables it's meant to.
LARGE_TABLE_ROWS = 300_000
SAMPLE_WINDOW_DAYS = 90
# Top-N values reported for a low-cardinality dimension; capped independent of
# what a caller asks for (the runtime tool's `top` argument, or --top on the
# CLI) so a bug or a bad prompt can't turn this into a value dump.
TOP_MAX = 10


class ProfileError(Exception):
    """`table` does not resolve in the v3 universe (v3.has_table is false).

    Callers map this to their own "unknown table" response — main.py's route
    to a 404, scripts/profile_table.py to a plain stderr message.
    """


def _scalar(sql: str, params: "list | tuple | None" = None):
    df = engine.run_sql(sql, params)
    return df.iloc[0, 0] if len(df) else None


def _row(sql: str, params: "list | tuple | None" = None) -> tuple:
    df = engine.run_sql(sql, params)
    return tuple(df.iloc[0]) if len(df) else ()


def _rows(sql: str, params: "list | tuple | None" = None) -> list:
    df = engine.run_sql(sql, params)
    return list(df.itertuples(index=False, name=None))


def _is_temporal(ctype: str) -> bool:
    lt = ctype.lower()
    return "date" in lt or "timestamp" in lt


def _is_numeric(ctype: str) -> bool:
    lt = ctype.lower()
    return any(k in lt for k in ("int", "double", "float", "decimal", "hugeint"))


def _is_boolean(ctype: str) -> bool:
    return "bool" in ctype.lower()


def _manifest_entry(table: str) -> "dict | None":
    m = _manifest.load(_v3.V3_DIR)
    return (m or {}).get("tables", {}).get(table)


def _profile_column(src: str, name: str, ctype: str, scan_rows: int, top: int) -> dict:
    """One column's summary over `src` (the possibly-sampled relation)."""
    q = engine.quote_ident(name)
    nulls, distinct = _row(f"SELECT COUNT(*) FILTER (WHERE {q} IS NULL), COUNT(DISTINCT {q}) FROM {src}")
    nulls, distinct = int(nulls or 0), int(distinct or 0)
    col: dict = {
        "name": name,
        "type": ctype,
        "nullRate": round(nulls / scan_rows, 4) if scan_rows else 0.0,
        "distinct": distinct,
    }
    if _is_temporal(ctype):
        col["class"] = "date"
    elif _is_boolean(ctype):
        col["class"] = "boolean"
        t = int(_scalar(f"SELECT COUNT(*) FILTER (WHERE {q}) FROM {src}") or 0)
        col["trueRate"] = round(t / scan_rows, 4) if scan_rows else 0.0
    elif _is_numeric(ctype):
        col["class"] = "metric"
        mn, med, mx = _row(f"SELECT MIN({q}), MEDIAN({q}), MAX({q}) FROM {src}")
        col.update({"min": engine.scalar_value(mn), "median": engine.scalar_value(med), "max": engine.scalar_value(mx)})
        hits: dict[str, int] = {}
        for ph in PLACEHOLDER_NUMBERS:
            c = int(_scalar(f"SELECT COUNT(*) FILTER (WHERE {q} = ?) FROM {src}", [ph]) or 0)
            if c:
                hits[str(ph)] = c
        if hits:
            col["placeholders"] = hits
        if distinct == scan_rows and scan_rows > 1:
            col["grainCandidate"] = True
        elif distinct <= 50 and not any(k in ctype.lower() for k in ("float", "double", "decimal")):
            # A small integer with a handful of distinct values (rank, flag,
            # a count of 1-5) reads as a dimension, not a measure — flagged,
            # not reclassified: the "class" vocabulary this endpoint promises
            # (identifier/dimension/metric/date/text/boolean) has no separate
            # slot for it, and it IS still a number.
            col["note"] = "low-cardinality integer — may be a dimension/flag, not a measure"
    else:
        top_rows = _rows(f"SELECT {q}, COUNT(*) c FROM {src} WHERE {q} IS NOT NULL GROUP BY 1 ORDER BY c DESC LIMIT {top}")
        avg_len = float(_scalar(f"SELECT AVG(LENGTH(CAST({q} AS VARCHAR))) FROM {src} WHERE {q} IS NOT NULL") or 0)
        placeholder_hits = sorted({str(v) for v, _ in top_rows if str(v).strip().lower() in PLACEHOLDER_STRINGS})
        if distinct == scan_rows and scan_rows > 1:
            col["class"] = "identifier"
            col["grainCandidate"] = True
        elif distinct <= 100:
            col["class"] = "dimension"
            col["topValues"] = [{"value": str(v), "count": int(c)} for v, c in top_rows[:top]]
        elif avg_len > 30:
            col["class"] = "text"
        else:
            # High-cardinality but short (a code, a short free-form id) —
            # still an identifier in the promised vocabulary, just not one
            # that is unique per row in THIS (possibly sampled) scan.
            col["class"] = "identifier"
        if placeholder_hits:
            col["placeholders"] = placeholder_hits
    return col


def profile(table: str, top: int = 8) -> dict:
    """Profile one v3 table — or a live session upload the scoped owner may
    read (uploads.py; main.py's route binds the owner and checks it first).
    Raises ProfileError for a name neither knows."""
    if not _v3.has_table(table) and not _uploads.is_live(table):
        raise ProfileError(f"Unknown v3 table {table!r}")
    top = max(1, min(int(top or 8), TOP_MAX))
    schema = engine.table_schema(table)
    if not schema:
        raise ProfileError(f"Unknown v3 table {table!r}")
    src = engine.relation(table)
    entry = _manifest_entry(table)
    total_rows = int(entry["rows"]) if entry and entry.get("rows") is not None else int(_scalar(f"SELECT COUNT(*) FROM {src}") or 0)

    date_col = next((name for name, ctype in schema.items() if _is_temporal(ctype)), None)

    sampled = False
    sample_note = None
    scan_src = src
    scan_rows = total_rows
    if total_rows > LARGE_TABLE_ROWS:
        if date_col:
            qcol = engine.quote_ident(date_col)
            max_date = entry.get("maxDate") if entry else None
            if not max_date:
                max_date = _scalar(f"SELECT MAX(CAST({qcol} AS DATE)) FROM {src}")
            max_date = str(max_date)[:10]
            scan_src = (
                f"(SELECT * FROM {src} WHERE CAST({qcol} AS DATE) >= "
                f"(DATE '{max_date}' - INTERVAL '{SAMPLE_WINDOW_DAYS} days'))"
            )
            scan_rows = int(_scalar(f"SELECT COUNT(*) FROM {scan_src}") or 0)
            sampled = True
            sample_note = (
                f"{total_rows:,} rows total — column stats below are over the latest "
                f"{SAMPLE_WINDOW_DAYS} days by {date_col} ({scan_rows:,} rows), not the full history"
            )
        else:
            scan_rows = min(total_rows, LARGE_TABLE_ROWS)
            scan_src = f"(SELECT * FROM {src} LIMIT {scan_rows})"
            sampled = True
            sample_note = (
                f"{total_rows:,} rows total and no date column to window by — column stats "
                f"below are over the first {scan_rows:,} rows only"
            )

    columns: list[dict] = []
    grain_candidates: list[str] = []
    dimensions: list[str] = []
    identifiers: list[str] = []
    text_cols: list[str] = []
    for name, ctype in schema.items():
        col = _profile_column(scan_src, name, ctype, scan_rows, top)
        columns.append(col)
        if col.pop("grainCandidate", False):
            grain_candidates.append(name)
        if col["class"] == "dimension":
            dimensions.append(name)
        elif col["class"] == "identifier":
            identifiers.append(name)
        elif col["class"] == "text":
            text_cols.append(name)

    out: dict = {
        "table": table,
        "rows": total_rows,
        "sampled": sampled,
        "dateColumn": date_col,
        "grainCandidates": grain_candidates,
        "dimensions": dimensions,
        "identifiers": identifiers,
        "text": text_cols,
        "columns": columns,
    }
    if sample_note:
        out["sampleNote"] = sample_note
    if date_col:
        qcol = engine.quote_ident(date_col)
        # The date axis itself is read from the FULL table, sampled or not —
        # one column, one pass, and the span/gap count is the one thing here
        # a developer or the agent must not be misled about by the sample.
        dmin, dmax, distinct_days = _row(f"SELECT MIN({qcol}), MAX({qcol}), COUNT(DISTINCT CAST({qcol} AS DATE)) FROM {src}")
        out["dateMin"] = engine.scalar_value(dmin)
        out["dateMax"] = engine.scalar_value(dmax)
        if dmin is not None and dmax is not None and total_rows:
            span = _scalar(
                "SELECT DATEDIFF('day', CAST(? AS DATE), CAST(? AS DATE)) + 1",
                [str(dmin)[:10], str(dmax)[:10]],
            )
            out["missingDays"] = max(0, int(span) - int(distinct_days))
        else:
            out["missingDays"] = None
    return out


def render(p: dict) -> str:
    """Text rendering for the CLI — same shape scripts/profile_table.py has
    always printed, so the munim-profile-table skill's "read the output in
    this order" instructions still apply unchanged."""
    lines = [f"# {p['table']} — {p['rows']:,} rows, {len(p['columns'])} columns", ""]
    if p.get("sampleNote"):
        lines.append(f"SAMPLED: {p['sampleNote']}")
    if p["dateColumn"]:
        gaps = f", {p['missingDays']} missing days" if p.get("missingDays") else ""
        lines.append(f"date axis: {p['dateColumn']} ({p['dateMin']} → {p['dateMax']}{gaps})")
    else:
        lines.append("date axis: none (snapshot or dimension table)")
    lines.append(f"grain candidates (unique per row): {', '.join(p['grainCandidates']) or 'none — the grain is a combination'}")
    lines.append(f"dimensions (≤100 distinct): {', '.join(p['dimensions']) or 'none'}")
    lines.append(f"identifiers: {', '.join(p['identifiers']) or 'none'}   text: {', '.join(p['text']) or 'none'}")
    lines.append("")
    lines.append(f"{'column':<28} {'type':<12} {'class':<12} {'null%':>6} {'distinct':>9}  detail")
    for c in p["columns"]:
        cls = c["class"]
        if cls == "date":
            detail = ""
        elif cls == "metric":
            detail = f"min {c['min']} · median {c['median']} · max {c['max']}"
            if c.get("placeholders"):
                detail += f" · PLACEHOLDERS: {c['placeholders']}"
            if c.get("note"):
                detail += f" · {c['note']}"
        elif cls == "boolean":
            detail = f"true {c['trueRate']:.1%}"
        elif cls == "dimension":
            detail = "top: " + ", ".join(f"{v['value']} ({v['count']})" for v in c.get("topValues", [])[:5])
            if c.get("placeholders"):
                detail += f"  PLACEHOLDERS: {c['placeholders']}"
        else:
            detail = f"PLACEHOLDERS: {c['placeholders']}" if c.get("placeholders") else ""
        flag = " !" if c["nullRate"] > 0.05 else "  "
        lines.append(f"{c['name']:<28} {c['type'][:12]:<12} {cls:<12} {c['nullRate'] * 100:>5.1f}%{flag}{c['distinct']:>8}  {detail}")
    lines.append("")
    lines.append("! = null rate over 5%. Next: decide the grain, name the metrics (numbers) and dimensions (categoricals),")
    lines.append("then follow .claude/skills/munim-add-table/SKILL.md.")
    return "\n".join(lines)
