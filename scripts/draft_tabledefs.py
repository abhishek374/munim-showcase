"""Analyst pre-pass at data publish: DRAFT TableDefs for every v3 table the
semantic layer has not declared (T6, tds-reading-2026-09-27-plan).

    python scripts/draft_tabledefs.py                       # every undeclared table
    python scripts/draft_tabledefs.py --dry-run --verbose   # say what would be drafted
    python scripts/draft_tabledefs.py --tables sku_cohort,dim_vendor --force

For each table in data/v3/manifest.json with no TableDef in schema.ts, run
the same profiler the Ask agent's `profile_table` tool uses
(artifacts/data-service/table_profile.py) and write, under
.agents/drafts/tabledefs/:

    <table>.ts.md          a DRAFT TableDef — figures-free, every line a TODO
                           for the reviewer (munim-add-table skill)
    <table>.profile.json   the full profile WITH its numbers (row count, null
                           rates, distinct counts, min/median/max, placeholder
                           hits) — for the reviewer's eyes, never for a prompt
    summary.md             one row per undeclared table

The draft body follows the same "metadata, not evidence" contract
workflow-profile-table.ts applies to a planner prompt: it names the grain
candidates, the date axis as a RANGE, dimension value NAMES, identifier /
text / placeholder flags — and no row count, null rate, distinct count or
numeric spread. Those live in the .profile.json only. (Column names and
dimension values are whatever the data holds; a name like `p50` keeps its
digits — the rule bars profile FIGURES, not identifiers.)

A draft is never authoritative. It never touches schema.ts; nothing in the
app reads this folder. The munim-add-table skill starts from the draft and
re-reads the profile before any line enters schema.ts.

Undeclared = the manifest's table names (exactly what GET /data/v3/tables
serves — manifest only, so a v3._DERIVED table with no file, e.g.
drop_sellthrough, is not a candidate) minus the names the semantic layer
resolves: every TableDef's `name` plus the real table behind its
`realSource`, mapped through the same rule as schema.ts's rawTableName()
(mirrored here as raw_table_name). That is undeclared-tables.ts's
declaredTableNames(), computed from schema.ts TEXT: a brace-depth walk over
the `tables: {` literal (comments and string literals skipped), reading only
the fields at TableDef depth, so a metric's or a column's `name:` is never
mistaken for a table's. --verbose prints the declared set and what was
excluded and why; if the parse looks unreliable (fewer tables than any
plausible schema.ts holds, or an indentation cross-check that disagrees) the
script refuses to guess and asks for --declared-from <file>, one table name
per line.

Hooked as the last, NON-BLOCKING step of scripts/regenerate_universe.py's
publish path: a failure there is a warning line, never a failed publish.

Needs the data service's Python (duckdb, pandas, fastapi) — the same
interpreter scripts/profile_table.py runs on. `--data` points the profiler
at a directory other than data/v3 (it sets DATA_V3_DIR before the data
service is imported, so it only applies to a fresh process; an in-process
caller — the tests — injects a `profile_fn` and patches v3.V3_DIR instead).
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parent.parent
DATA_SERVICE = ROOT / "artifacts" / "data-service"
SCHEMA_TS = ROOT / "artifacts" / "api-server" / "src" / "features" / "ask" / "semantic-layer" / "schema.ts"
MANIFEST = ROOT / "data" / "v3" / "manifest.json"
DEFAULT_OUT = ROOT / ".agents" / "drafts" / "tabledefs"

SCRIPT_REL = "scripts/draft_tabledefs.py"
# Below this many parsed TableDefs the schema.ts parse is treated as broken
# (schema.ts has declared ~30 tables since 16-Sep-2026; a real regression to
# fewer than this is not something to silently accept either).
MIN_PLAUSIBLE_DECLARED = 10
# A column whose null rate is above this is listed under notCapturedYet —
# the same 5% bar scripts/profile_table.py's `!` marker uses.
NULL_HEAVY = 0.05

ProfileFn = Callable[..., dict]


# ── The declared set (mirror of undeclared-tables.ts) ───────────────────────

def raw_table_name(real_source: str) -> "str | None":
    """Mirror of schema.ts rawTableName(): the real v3 table behind a
    TableDef.realSource. A comma means several files behind one semantic
    table — no single real table, None. A trailing parenthetical is
    stripped ("data/v3/sales_line/ (monthly Parquet partitions)"), then the
    trailing separator, then the path, then a .parquet/.csv extension."""
    if "," in real_source:
        return None
    path = re.sub(r"\s*\(.*\)\s*$", "", real_source).strip()
    path = re.sub(r"[/\\]+$", "", path)
    parts = re.split(r"[/\\]", path)
    base = parts[-1] if parts else path
    name = re.sub(r"\.(parquet|csv)$", "", base, flags=re.IGNORECASE).strip()
    return name or None


class SchemaParseError(Exception):
    """schema.ts could not be read into a declared set the script trusts."""


def _tabledef_level_tokens(text: str, start: int) -> "tuple[list[tuple[str, str]], int]":
    """Walk the object literal whose `{` is at text[start], tracking brace
    depth and skipping comments and string literals. Returns the tokens seen
    at depth 2 relative to that brace — i.e. inside each TableDef object but
    outside anything nested in it (a metric, a column, an anomalyProfile) —
    as (kind, value) pairs: ("key", "name"), ("str", "..."), ("null", ""),
    ("plus", ""), ("open", ""), ("close", ""). `open`/`close` mark each
    TableDef's own braces so a caller can tell which table a key belongs to.
    Also returns the index just past the block's closing brace."""
    assert text[start] == "{"
    tokens: list[tuple[str, str]] = []
    depth = 0
    i = start
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        # comments
        if ch == "/" and nxt == "/":
            j = text.find("\n", i)
            i = n if j < 0 else j + 1
            continue
        if ch == "/" and nxt == "*":
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        # string literals — kept only when they sit at TableDef depth
        if ch in "\"'`":
            quote = ch
            j = i + 1
            buf = []
            while j < n and text[j] != quote:
                if text[j] == "\\" and j + 1 < n:
                    buf.append(text[j + 1])
                    j += 2
                    continue
                buf.append(text[j])
                j += 1
            if depth == 2:
                tokens.append(("str", "".join(buf)))
            i = j + 1
            continue
        if ch == "{":
            depth += 1
            if depth == 2:
                tokens.append(("open", ""))
            i += 1
            continue
        if ch == "}":
            if depth == 2:
                tokens.append(("close", ""))
            depth -= 1
            i += 1
            if depth == 0:
                return tokens, i
            continue
        if depth == 2:
            if ch == "+":
                tokens.append(("plus", ""))
                i += 1
                continue
            m = re.match(r"[A-Za-z_$][A-Za-z0-9_$]*", text[i:])
            if m:
                word = m.group(0)
                k = i + len(word)
                while k < n and text[k] in " \t\r\n":
                    k += 1
                if k < n and text[k] == ":":
                    tokens.append(("key", word))
                    i = k + 1
                    continue
                if word == "null":
                    tokens.append(("null", ""))
                i = i + len(word)
                continue
        i += 1
    raise SchemaParseError("unbalanced braces in schema.ts tables block")


def parse_declared(schema_text: str) -> "tuple[dict[str, str | None], list[str]]":
    """{TableDef name: realSource or None} from schema.ts text, plus notes for
    --verbose. Raises SchemaParseError when the result is not trustworthy."""
    notes: list[str] = []
    # Since c9c9a336 (brand folder) the exported SEMANTIC_LAYER is
    # applyBrandOverlay(... BASE_SEMANTIC_LAYER ...); the `tables: {` literal
    # lives in BASE_SEMANTIC_LAYER, declared above the export. Prefer it, and
    # fall back to the export for the older single-literal layout.
    anchor = schema_text.find("const BASE_SEMANTIC_LAYER")
    if anchor < 0:
        anchor = schema_text.find("export const SEMANTIC_LAYER")
    if anchor < 0:
        raise SchemaParseError("no `export const SEMANTIC_LAYER` in schema.ts")
    m = re.compile(r"\btables\s*:\s*\{").search(schema_text, anchor)
    if not m:
        raise SchemaParseError("no `tables: {` after SEMANTIC_LAYER in schema.ts")
    tokens, _end = _tabledef_level_tokens(schema_text, m.end() - 1)

    tables: dict[str, str | None] = {}
    cur_name: str | None = None
    cur_source: "str | None" = None
    saw_source = False
    idx = 0
    while idx < len(tokens):
        kind, val = tokens[idx]
        if kind == "open":
            cur_name, cur_source, saw_source = None, None, False
        elif kind == "close":
            if cur_name:
                tables[cur_name] = cur_source
                if not saw_source:
                    notes.append(f"{cur_name}: no realSource field parsed — only its own name counts as declared")
            else:
                notes.append("a TableDef object with no parsable `name:` was skipped")
        elif kind == "key" and val == "name":
            if idx + 1 < len(tokens) and tokens[idx + 1][0] == "str":
                cur_name = tokens[idx + 1][1]
                idx += 1
        elif kind == "key" and val == "realSource":
            saw_source = True
            j = idx + 1
            parts: list[str] = []
            if j < len(tokens) and tokens[j][0] == "null":
                cur_source = None
                idx = j
            else:
                while j < len(tokens) and tokens[j][0] in ("str", "plus"):
                    if tokens[j][0] == "str":
                        parts.append(tokens[j][1])
                    j += 1
                cur_source = "".join(parts) if parts else None
                idx = j - 1
        idx += 1

    if len(tables) < MIN_PLAUSIBLE_DECLARED:
        raise SchemaParseError(
            f"parsed only {len(tables)} TableDef(s) from schema.ts — below the plausible floor "
            f"({MIN_PLAUSIBLE_DECLARED}); pass --declared-from <file> instead"
        )
    # Cross-check against the indentation convention schema.ts has always
    # followed (TableDef fields at six spaces). A disagreement is a parse
    # smell worth a loud note, not a failure — indentation is a convention,
    # the brace walk is the rule.
    six = re.findall(r'^ {6}name: "([^"]+)"', schema_text, flags=re.MULTILINE)
    if set(six) != set(tables):
        only_indent = sorted(set(six) - set(tables))
        only_parse = sorted(set(tables) - set(six))
        notes.append(
            "WARNING: the brace-depth parse and the six-space indentation heuristic disagree — "
            f"indent-only: {only_indent or '—'}; parse-only: {only_parse or '—'}. "
            "Check the declared set below by eye (or pass --declared-from)."
        )
    return tables, notes


def declared_names(tables: "dict[str, str | None]") -> "tuple[set[str], list[str]]":
    """undeclared-tables.ts declaredTableNames(): each TableDef's name plus
    raw_table_name(realSource). Returns the set and per-table notes."""
    names: set[str] = set()
    notes: list[str] = []
    for name, src in tables.items():
        names.add(name)
        if src is None:
            notes.append(f"{name}: realSource null — declares only itself")
            continue
        raw = raw_table_name(src)
        if raw is None:
            notes.append(f"{name}: realSource names several files ({src[:60]}…) — no single real table, declares only itself")
        elif raw != name:
            notes.append(f"{name}: also declares real table {raw} (realSource {src})")
    for name, src in tables.items():
        if src is not None:
            raw = raw_table_name(src)
            if raw:
                names.add(raw)
    return names, notes


def load_declared_from(path: Path) -> set[str]:
    names = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            names.add(line)
    return names


def manifest_tables(manifest_path: Path) -> "dict[str, dict]":
    m = json.loads(manifest_path.read_text(encoding="utf-8"))
    tables = m.get("tables") if isinstance(m, dict) else None
    if not isinstance(tables, dict):
        raise SystemExit(f"{manifest_path}: no 'tables' object")
    return tables


# ── Draft rendering (figures-free) ──────────────────────────────────────────

def column_type(ctype: str) -> str:
    """DuckDB type → semantic ColumnType. `enum` is never guessed: per
    schema.ts a declared enum is a hand-written CONTRACT, the reviewer's call."""
    lt = ctype.lower()
    if "date" in lt or "timestamp" in lt:
        return "date"
    if "bool" in lt:
        return "boolean"
    if any(k in lt for k in ("int", "double", "float", "decimal", "hugeint")):
        return "number"
    return "string"


def guess_layer(table: str, profile: dict, entry: "dict | None") -> "tuple[str, str]":
    """(layer, how) — the manifest's layer (layers.py, the one declaration)
    when the entry carries one, else a guess from the name and shape."""
    if entry and entry.get("layer") in ("raw", "intermediate", "aggregate", "dimension"):
        return entry["layer"], "from data/v3/manifest.json (layers.py) — confirm, do not assume"
    if table.startswith(("dim_", "bridge_")) or table.endswith(("_targets", "targets")):
        return "dimension", "GUESS from the name"
    if table.startswith("agg_") or table.startswith("forecast_"):
        return "aggregate", "GUESS from the name"
    if table.startswith("fact_") or not profile.get("dateColumn"):
        return ("raw" if table.startswith("fact_") else "dimension"), "GUESS from the name/shape"
    return "intermediate", "GUESS from the shape (dated, not an agg_/fact_ name)"


def _placeholder_flag(col: dict) -> "str | None":
    ph = col.get("placeholders")
    if not ph:
        return None
    if isinstance(ph, dict):  # numeric codes → never print the codes (figures rule)
        return "numeric placeholder code(s) present — treat as data, not absence; see the .profile.json"
    return "placeholder values seen: " + ", ".join(str(v) for v in ph)


def _date_str(v) -> str:
    return str(v)[:10] if v is not None else "?"


def draft_plan(table: str, profile: dict, entry: "dict | None") -> dict:
    """Everything the renderers need, figures-free: the reviewer-facing
    decisions the draft proposes, so summary.md and the .ts.md agree."""
    cols = profile.get("columns", [])
    by_class: dict[str, list[str]] = {}
    for c in cols:
        by_class.setdefault(c["class"], []).append(c["name"])
    grain_candidates = list(profile.get("grainCandidates") or [])
    cls_of = {c["name"]: c["class"] for c in cols}
    # A string/date column unique per row is a key candidate; a NUMBER unique
    # per row (a sales figure on a small table) is a coincidence, not a key.
    # A column NAMED like a date the profiler did not type as one (a DATE
    # committed as VARCHAR — dim_campaign.sent_date is the standing case):
    # neither a key nor an identifier for the draft's purposes, a warning.
    date_named = [
        c["name"] for c in cols
        if c["class"] != "date" and re.search(r"(^|_)(date|day|dt|week_ending|from|to|at)$", c["name"])
    ]
    key_candidates = [n for n in grain_candidates if cls_of.get(n) in ("identifier", "date") and n not in date_named]
    numeric_uniques = [n for n in grain_candidates if cls_of.get(n) == "metric"]
    date_col = profile.get("dateColumn")
    identifiers = [n for n in by_class.get("identifier", []) if n not in grain_candidates and n not in date_named]
    dims = list(profile.get("dimensions") or [])

    # skill munim-add-table #3: the date column joins `dimensions` when the
    # table has more than one row per day (decided from the profile's
    # counts here; the counts themselves stay out of the draft).
    date_in_dims = False
    if date_col and profile.get("dateMin") and profile.get("dateMax"):
        try:
            span = (_dt.date.fromisoformat(_date_str(profile["dateMax"])) - _dt.date.fromisoformat(_date_str(profile["dateMin"]))).days + 1
            days = max(1, span - int(profile.get("missingDays") or 0))
            date_in_dims = int(profile.get("rows") or 0) > days
        except ValueError:
            date_in_dims = True

    if key_candidates:
        grain = f"one row per {key_candidates[0]}"
        if len(key_candidates) > 1:
            grain += f" (alternative keys: {', '.join(key_candidates[1:])})"
        grain_note = "single-column key candidate(s) from the profile — confirm which one is the key"
        if numeric_uniques:
            grain_note += f"; numeric columns that also happen to be unique per row (not keys): {', '.join(numeric_uniques)}"
    else:
        keys = [n for n in (identifiers + dims) if n != date_col][:3]
        combo = " × ".join(keys + ([date_col] if date_col else [])) or "?"
        grain = f"a combination — likely {combo}"
        grain_note = "no single column is unique per row; the grain is a combination — name it"
        if numeric_uniques:
            grain_note += f" (numeric columns unique per row are not keys: {', '.join(numeric_uniques)})"

    layer, layer_how = guess_layer(table, profile, entry)
    null_heavy = [c["name"] for c in cols if float(c.get("nullRate") or 0) > NULL_HEAVY]
    dimensions = ([date_col] if date_in_dims else []) + [d for d in dims if d != date_col]
    if date_col:
        date_axis = f"{date_col}, {_date_str(profile.get('dateMin'))} → {_date_str(profile.get('dateMax'))}"
        if profile.get("missingDays"):
            date_axis += " (the series has gaps — a lastNDays window includes them as zero)"
    else:
        date_axis = "none"
    return {
        "table": table,
        "file": (entry or {}).get("file") or f"{table}.parquet",
        "grain": grain,
        "grainNote": grain_note,
        "dateColumn": date_col,
        "dateInDims": date_in_dims,
        "dateAxis": date_axis,
        "layer": layer,
        "layerHow": layer_how,
        "derivedFrom": list((entry or {}).get("derivedFrom") or []),
        "refresh": (entry or {}).get("refresh"),
        "dimensions": dimensions,
        "identifiers": identifiers,
        "grainCandidates": grain_candidates,
        "keyCandidates": key_candidates,
        "numericUniques": numeric_uniques,
        "dateNamed": date_named,
        "textColumns": list(by_class.get("text", [])),
        "nullHeavy": null_heavy,
        "sampled": bool(profile.get("sampled")),
    }


def _ts_str(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def render_draft(table: str, profile: dict, entry: "dict | None", today: str) -> str:
    plan = draft_plan(table, profile, entry)
    cols = profile.get("columns", [])
    lines: list[str] = []
    lines.append(f"# DRAFT TableDef — {table}")
    lines.append("")
    lines.append(
        f"DRAFT — generated {today} by {SCRIPT_REL} from a profile; NOT authoritative; "
        "every line must be reviewed before it enters schema.ts (munim-add-table skill)."
    )
    lines.append("")
    lines.append(f"- Source file: `data/v3/{plan['file']}` (manifest source: {(entry or {}).get('source', '?')})")
    lines.append(f"- Layer: `{plan['layer']}` — {plan['layerHow']}")
    lines.append(f"- Grain: {plan['grain']} — {plan['grainNote']}")
    lines.append(f"- Date axis: {plan['dateAxis']}")
    if plan["sampled"]:
        lines.append("- Profiled over a recent sample (large table) — column classes come from that window, not the full history")
    lines.append(f"- Figures (row count, null rates, distinct counts, spread, placeholder hits): `{table}.profile.json`, reviewer-only")
    lines.append("")
    lines.append("```ts")
    lines.append(f"// DRAFT — not authoritative. Generated {today} by {SCRIPT_REL}. Review every line; the")
    lines.append("// munim-add-table checklist (all real columns, real realSource, dateColumn also a dimension")
    lines.append("// when there is more than one row per day, enumValues only for a genuine contract) is the bar, not this file.")
    lines.append(f"{table}: {{")
    lines.append(f"  name: {_ts_str(table)},")
    desc = f"TODO: business meaning of this table. Source file data/v3/{plan['file']}."
    if plan["derivedFrom"]:
        desc += f" Derived from {', '.join(plan['derivedFrom'])} (per manifest lineage) — say so explicitly (munim-add-table, the derived-table item)."
    lines.append(f"  description: {_ts_str(desc)},")
    lines.append(f"  grain: {_ts_str('TODO: ' + plan['grain'])}, // {plan['grainNote']}")
    lines.append(f"  useWhen: {_ts_str('TODO: when to pick this table over its neighbours; what it knows and does not know.')},")
    lines.append(f"  realSource: {_ts_str('data/v3/' + plan['file'])},")
    if plan["dateColumn"]:
        why = "also listed under dimensions: more than one row per day" if plan["dateInDims"] else "one row per day — no need to also list it as a dimension"
        if plan["layer"] == "dimension":
            why += "; on a dimension table a date is usually an attribute, not a time axis — consider null"
        lines.append(f"  dateColumn: {_ts_str(plan['dateColumn'])}, // {why}")
    else:
        why = "no date/timestamp column in the profile — snapshot or dimension table"
        if plan["dateNamed"]:
            why += f"; but {', '.join(plan['dateNamed'])} is named like a date and typed otherwise — a date stored as text?"
        lines.append(f"  dateColumn: null, // {why}")
    if plan["dimensions"]:
        lines.append("  dimensions: [")
        for d in plan["dimensions"]:
            c = next((x for x in cols if x["name"] == d), None)
            if c and c.get("class") == "dimension":
                values = ", ".join(v["value"] for v in (c.get("topValues") or []))
                lines.append(f"    {_ts_str(d)}, // values: {values or '(none seen)'}")
            else:
                lines.append(f"    {_ts_str(d)}, // the date axis — day-by-day breakdowns")
        lines.append("  ],")
    else:
        lines.append("  dimensions: [], // no low-cardinality string column profiled — confirm before leaving empty")
    lines.append("  columns: [")
    for c in cols:
        name, ctype, cls = c["name"], c["type"], c["class"]
        notes: list[str] = []
        if name in plan["dateNamed"]:
            notes.append(f"WARNING: named like a date but typed {ctype} — a date stored as text? The profiler did not take it as the date axis; cast it in the generator or declare it deliberately")
        elif name in plan["keyCandidates"]:
            notes.append("id — unique per row, a key candidate; never a dimension")
        elif name in plan["numericUniques"]:
            notes.append("number — unique per row in the profile (coincidence, not a key); a metric candidate via munim-add-metric")
        elif cls == "identifier":
            notes.append("id — high-cardinality; never a dimension")
        elif cls == "dimension":
            notes.append("dimension — values: " + (", ".join(v["value"] for v in (c.get("topValues") or [])) or "(none seen)"))
        elif cls == "text":
            notes.append("free text — never a dimension; a `contains` filter at most")
        elif cls == "date":
            notes.append("date axis" if name == plan["dateColumn"] else "a second date column — not the table's date axis")
        elif cls == "boolean":
            notes.append("boolean flag — a filter; add to dimensions only if grouped by")
        elif cls == "metric":
            notes.append("number — a metric candidate; declare it through munim-add-metric, never here")
            if c.get("note"):
                notes.append("WARNING: low-cardinality integer — may be a rank/flag/dimension, not a measure")
        ph = _placeholder_flag(c)
        if ph:
            notes.append("WARNING: " + ph)
        if name in plan["nullHeavy"]:
            notes.append("null-heavy — decide exclude/count/surface in the metric formula")
        lines.append(
            f"    {{ name: {_ts_str(name)}, type: {_ts_str(column_type(ctype))}, meaning: \"TODO\" }}, // {ctype}; "
            + "; ".join(notes)
        )
    lines.append("  ],")
    lines.append("  metrics: [], // no metric declared — every number must go through munim-add-metric")
    lines.append(f"  layer: {_ts_str(plan['layer'])}, // {plan['layerHow']}")
    if plan["derivedFrom"]:
        lines.append(f"  derivedFrom: [{', '.join(_ts_str(d) for d in plan['derivedFrom'])}], // per manifest lineage (layers.py)")
    if plan["refresh"]:
        lines.append(f"  refresh: {_ts_str(plan['refresh'])}, // per manifest")
    gotchas: list[str] = []
    if plan["nullHeavy"]:
        gotchas.append(f"notCapturedYet: null-heavy columns — {', '.join(plan['nullHeavy'])}")
    if plan["textColumns"]:
        gotchas.append(f"free-text columns, never dimensions — {', '.join(plan['textColumns'])}")
    if plan["identifiers"]:
        gotchas.append(f"identifier columns, never dimensions — {', '.join(plan['identifiers'])}")
    if plan["dateNamed"]:
        gotchas.append(f"date-named columns typed as text, not taken as the date axis — {', '.join(plan['dateNamed'])}")
    if not plan["dateColumn"]:
        gotchas.append("no date axis — a snapshot/dimension; dateRange filters do not apply")
    if any(_placeholder_flag(c) for c in cols):
        gotchas.append("placeholder values present — data, not absence; name them in a filter or a gotcha")
    gotchas.append("every table is still source: synthetic — say so where a figure would mislead")
    lines.append("  // gotchas / notCapturedYet — from the profile; keep only the traps that actually bite:")
    lines.append("  gotchas: [")
    for g in gotchas:
        lines.append(f"    {_ts_str('TODO: ' + g)},")
    lines.append("  ],")
    lines.append("  sampleQuestions: [\"TODO: two or three, phrased the way a store owner asks\"],")
    lines.append("},")
    lines.append("```")
    lines.append("")
    lines.append("Next: `python scripts/profile_table.py " + table + "` to re-read the figures, then the munim-add-table checklist.")
    return "\n".join(lines) + "\n"


def render_summary(rows: "list[dict]", today: str, dry_run: bool) -> str:
    lines = [
        "# Undeclared v3 tables — draft TableDefs",
        "",
        f"Generated {today} by {SCRIPT_REL}. DRAFTS ONLY — nothing here is authoritative; see README.md.",
        "",
        "| table | layer | grain | date axis | draft |",
        "|---|---|---|---|---|",
    ]
    for r in rows:
        lines.append(f"| {r['table']} | {r.get('layer', '?')} | {r.get('grain', '?')} | {r.get('dateAxis', '?')} | {r['status']} |")
    if dry_run:
        lines.append("")
        lines.append("(dry run — nothing was written)")
    return "\n".join(lines) + "\n"


# ── Orchestration ───────────────────────────────────────────────────────────

def default_profile_fn(data_dir: "str | None") -> ProfileFn:
    if data_dir:
        os.environ["DATA_V3_DIR"] = str(Path(data_dir).resolve())
    sys.path.insert(0, str(DATA_SERVICE))
    import table_profile  # noqa: PLC0415 — DATA_V3_DIR must be set first

    return table_profile.profile


def resolve_declared(schema_path: Path, declared_from: "Path | None", verbose: bool) -> set[str]:
    if declared_from:
        names = load_declared_from(declared_from)
        if verbose:
            print(f"[declared] {len(names)} names from {declared_from}")
        return names
    text = schema_path.read_text(encoding="utf-8")
    try:
        tables, notes = parse_declared(text)
    except SchemaParseError as e:
        raise SystemExit(f"[declared] schema.ts parse not trusted: {e}") from e
    names, more = declared_names(tables)
    if verbose:
        print(f"[declared] {len(tables)} TableDefs parsed from {schema_path.relative_to(ROOT) if schema_path.is_relative_to(ROOT) else schema_path}; "
              f"{len(names)} declared table names (TableDef names + real tables behind realSource)")
        for n in notes + more:
            print(f"[declared]   {n}")
        print("[declared]   set: " + ", ".join(sorted(names)))
    return names


def run(
    *,
    manifest_path: Path,
    schema_path: Path,
    out_dir: Path,
    tables: "list[str] | None",
    force: bool,
    verbose: bool,
    dry_run: bool,
    declared_from: "Path | None",
    profile_fn: "ProfileFn | None",
    data_dir: "str | None" = None,
    top: int = 8,
    today: "str | None" = None,
) -> int:
    today = today or _dt.date.today().isoformat()
    declared = resolve_declared(schema_path, declared_from, verbose)
    manifest = manifest_tables(manifest_path)
    all_undeclared = sorted(n for n in manifest if n not in declared)
    if verbose:
        skipped = sorted(n for n in manifest if n in declared)
        print(f"[manifest] {len(manifest)} tables; {len(skipped)} declared (skipped): {', '.join(skipped)}")
        print(f"[manifest] {len(all_undeclared)} undeclared: {', '.join(all_undeclared) or '—'}")

    if tables:
        wanted = []
        for t in tables:
            if t in declared:
                print(f"[skip] {t}: already declared in the semantic layer")
            elif t not in manifest:
                print(f"[skip] {t}: not in {manifest_path.name} (only published tables are drafted)")
            else:
                wanted.append(t)
    else:
        wanted = all_undeclared

    if not wanted:
        print("[draft] nothing to do — no undeclared tables" + (" among --tables" if tables else ""))
        return 0

    profile_fn = profile_fn or default_profile_fn(data_dir)
    rows: list[dict] = []
    failed = 0
    if not dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)
    for table in wanted:
        entry = manifest.get(table)
        draft_path = out_dir / f"{table}.ts.md"
        profile_path = out_dir / f"{table}.profile.json"
        existed = draft_path.exists()
        target = draft_path if (force or not existed) else out_dir / f"{table}.ts.md.new"
        try:
            profile = profile_fn(table, top=top)
        except Exception as e:  # noqa: BLE001 — one bad table must not stop the others
            failed += 1
            print(f"[draft] {table}: profile failed — {e}")
            rows.append({"table": table, "status": f"FAILED: {e}"})
            continue
        plan = draft_plan(table, profile, entry)
        body = render_draft(table, profile, entry, today)
        if dry_run:
            status = f"would write {target.name}" + (" (draft exists; use --force to overwrite)" if target != draft_path else "")
            print(f"[dry-run] {table}: layer {plan['layer']}; grain {plan['grain']}; date axis {plan['dateAxis']}; {status}")
        else:
            target.write_text(body, encoding="utf-8")
            profile_path.write_text(
                json.dumps({"generatedAt": today, "generatedBy": SCRIPT_REL, "reviewerOnly": True, "profile": profile},
                           indent=1, default=str),
                encoding="utf-8",
            )
            status = f"wrote {target.name}" + (" — existing draft kept; review the .new" if target != draft_path else "")
            if verbose or target != draft_path:
                print(f"[draft] {table}: {status}")
        rows.append({"table": table, "layer": plan["layer"], "grain": plan["grain"], "dateAxis": plan["dateAxis"], "status": status})

    summary = render_summary(rows, today, dry_run)
    if dry_run:
        print(f"[dry-run] would write {out_dir / 'summary.md'} ({len(rows)} rows); nothing written")
    else:
        (out_dir / "summary.md").write_text(summary, encoding="utf-8")
        print(f"[draft] {len(rows) - failed} draft(s) under {out_dir}; summary.md updated" + (f"; {failed} failed" if failed else ""))
    return 1 if failed else 0


def main(argv: "list[str] | None" = None, profile_fn: "ProfileFn | None" = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tables", default=None, help="comma-separated table names to draft (default: every undeclared table)")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="output folder (default: %(default)s)")
    ap.add_argument("--force", action="store_true", help="overwrite an existing <table>.ts.md (default: write <table>.ts.md.new)")
    ap.add_argument("--verbose", action="store_true", help="print the declared set, exclusions and per-table decisions")
    ap.add_argument("--dry-run", action="store_true", help="profile and report; write nothing")
    ap.add_argument("--manifest", default=str(MANIFEST), help="manifest.json to take table names from (default: %(default)s)")
    ap.add_argument("--schema", default=str(SCHEMA_TS), help="schema.ts to parse the declared set from")
    ap.add_argument("--declared-from", default=None, metavar="FILE",
                    help="skip the schema.ts parse; read declared table names from FILE (one per line, # comments)")
    ap.add_argument("--data", default=None, help="data directory for the profiler (sets DATA_V3_DIR; default data/v3)")
    ap.add_argument("--top", type=int, default=8, help="dimension values named per column (capped by the profiler)")
    a = ap.parse_args(argv)
    tables = [t.strip() for t in a.tables.split(",") if t.strip()] if a.tables else None
    return run(
        manifest_path=Path(a.manifest),
        schema_path=Path(a.schema),
        out_dir=Path(a.out),
        tables=tables,
        force=a.force,
        verbose=a.verbose,
        dry_run=a.dry_run,
        declared_from=Path(a.declared_from) if a.declared_from else None,
        profile_fn=profile_fn,
        data_dir=a.data,
        top=a.top,
    )


if __name__ == "__main__":
    raise SystemExit(main())
