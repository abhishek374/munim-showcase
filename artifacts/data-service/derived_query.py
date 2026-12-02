"""Derived queries — the custom-formula and free-join executor (spec kind "derived").

A dictionary metric is one reviewed computation; a rawSpec is one table, one
aggregation. Neither can say "units per order on orders over ₹500, by
category", "the days between a customer's first and second order" or "net
sales of orders that contained both a bottle and a key holder". A derived
query can, without letting a model write SQL:

  {"kind": "derived", "query": {
     "steps": [<step>, ...],         # 1..MAX_STEPS, each one becomes a CTE
     "output": "<step name>"}}       # optional, default the last step

  step = {
    "name":      "<identifier>",                       # unique, not a table name
    "from":      "<real v3 table | earlier step>",
    "dateRange": {...},                                # only on a real dated table — the
                                                       # same grammar as /data/metric, anchored
                                                       # on that table's latest day
    "paths":     ["order.is_first_order", {"path": "customer.first_order.product_title",
                   "as": "first_product"}],          # entity paths: the system writes the
                                                       # joins (entity_graph.py); real table only
    "pairs":     {"group": "<order col>", "item": "<item col>"},   # basket pairs (instead of
                                                       # joins/paths): rows (group, item_a, item_b)
    "joins":     [{"to": "<table | earlier step>",
                   "on": ["key", ...] | ["a=b", ...] | [{"left": "a", "right": "b"}],
                   "type": "left" | "inner",
                   "select": ["col" | {"column": "c", "as": "alias"}],
                   "where": [<cond on the right side>]}],
    "compute":   [{"name": "n", "expr": <expr>}],      # row-level columns
    "where":     [<cond>],                             # row filter
    "groupBy":   ["col", ...],
    "measures":  [{"name": "n", "agg": "SUM", "column": "c" | "expr": <expr>,
                   "where": [<cond>]}],                # conditional aggregate
    "having":    [<cond over groupBy + measure names>],
    "window":    [{"name": "n", "fn": "ROW_NUMBER", "column": "c", "offset": 1,
                   "partitionBy": ["c"], "orderBy": ["c" | {"column": "c", "desc": true}]}],
    "select":    [{"name": "n", "expr": <expr>}],      # after group/window: ratios etc.
    "keep":      ["col", ...],                         # projection
    "orderBy":   [...], "limit": N }

  cond = {"column": "c" | "expr": <expr>, "op": eq|ne|gt|gte|lt|lte|in|not_in|contains|
          is_null|is_not_null|between, "value": v | [a, b] | [list],
          "valueFrom": {"step": "<earlier step>", "column": "c"},   # semi/anti-join
          "ref": <expr>}                                            # compare to a column/expr
  expr = "column" | number | true/false | {"value": "text"} |
         {"fn": "<allow-listed>", "args": [...]} | {"op": "+|-|*|/", "args": [a, b]} |
         {"if": [<cond>], "then": e, "else": e}

Guardrails — why this is safe to hand a planner:
  * no SQL text from the caller: every identifier is checked against the
    relation it reads (a real table's own schema, or the columns an earlier
    step produced) and quoted; every value is a positional `$n` binding;
  * only tables this data service serves (v3.has_table — in brand mode, the
    brand folder and nothing else); session uploads are refused;
  * an allow-listed function and aggregation set, bounded step/join/item
    counts and expression depth;
  * read-only by construction (one SELECT), RAWSPEC_TIMEOUT_S wall clock via
    engine.time_budget, and DERIVED_MAX_ROWS output rows with the true count
    reported;
  * a join must be unique on its key on the right side — checked before the
    query runs — so a join can never fan out and silently multiply a SUM; a
    join to the step's own source (a self-join) needs BOTH sides unique;
  * an entity path through a one-to-many relationship (an order's lines)
    expands the step deliberately: one row per base row and distinct path
    value, from a table with a primary key, one such relationship per step,
    reported in meta.fanOut;
  * pairs (the only many-to-many): input unique on (group, item), each
    unordered pair once (item_a < item_b), COUNT / COUNT_DISTINCT of the group
    only, and at most DERIVED_MAX_PAIRS pairs (checked before the query runs);
  * unknown keys are rejected, never ignored (an orderBy "direction" is read;
    anything else is an error);
  * deterministic: window functions order by every in-scope column after the
    caller's own order, and the output is ordered.

The response carries `meta.columns` — every output column with its
definition — so the answer can say what each figure is and the validator
traces every figure to these rows (the api-server prints them in the
GATHERED REAL DATA block like any other result).
"""
from __future__ import annotations

import difflib
import hashlib
import math
import os
import re
from dataclasses import dataclass, field
from datetime import date as Date, datetime as DateTime
from typing import Any, Callable

import entity_graph
from date_window import DateRangeError, normalize_date_range, resolve_window, window_meta
from virtual_dims.dates import week_ending_sql

# 12 by default (ASK_DERIVED_MAX_STEPS; the api-server reads the same name).
# The first cut used 8 — the executor's per-plan call cap, borrowed as a
# round number, not a measured limit. Every step is one CTE of ONE statement,
# and the statement (join checks included) runs under the RAWSPEC_TIMEOUT_S
# wall clock, so the step count bounds the size of what a planner may write,
# not the cost of running it. A first-order / later-order question with a
# percentage and a by-group split takes 6-8 steps, leaving no room for one
# more filter or join at 8.
MAX_STEPS = max(1, int(os.getenv("ASK_DERIVED_MAX_STEPS", "12")))
MAX_JOINS = 3
MAX_ITEMS = 16
MAX_EXPR_DEPTH = 6
MAX_IN_VALUES = 500
DERIVED_MAX_ROWS = int(os.getenv("DERIVED_MAX_ROWS", "5000"))
DERIVED_MAX_PAIRS = int(os.getenv("DERIVED_MAX_PAIRS", "5000000"))

_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
_ISO_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")

AGGREGATIONS = {"SUM", "AVG", "MIN", "MAX", "COUNT", "COUNT_DISTINCT", "MEDIAN", "BOOL_OR", "BOOL_AND", "STDDEV"}
_PCT = re.compile(r"^P([1-9][0-9]?)$")
WINDOW_FNS = {"ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE",
              "SUM", "AVG", "COUNT", "MIN", "MAX"}
_NEEDS_COLUMN = {"LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE", "SUM", "AVG", "MIN", "MAX"}
_ORDER_SENSITIVE = {"ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD", "FIRST_VALUE", "LAST_VALUE"}
OPS = {"eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "is_null", "is_not_null", "between"}
_CMP = {"eq": "=", "ne": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
_ARITH = {"+": "+", "-": "-", "*": "*", "/": "/", "add": "+", "sub": "-", "mul": "*", "div": "/"}


class DerivedQueryError(ValueError):
    """A query the grammar or the data cannot run — the caller's mistake (HTTP 400)."""


class UnknownColumn(DerivedQueryError):
    """A name the relation does not carry. The step that raised it adds the
    exact fix (`_Compiler.step`): most rejections in the 2-Oct agent runs were
    a name used before the part of the step that makes it (cm04 grouped by a
    measure name), or a column of another table used without a join."""

    def __init__(self, msg: str, column: str, where: str):
        super().__init__(msg)
        self.column = column
        self.where = where


def _day(sql: str) -> str:
    """Any date-ish expression (DATE, TIMESTAMP, ISO text) as a DATE."""
    return f"CAST(substr(CAST({sql} AS VARCHAR), 1, 10) AS DATE)"


# name -> (min args, max args, builder(args_sql, ctx) -> sql, words)
def _fn_table() -> dict:
    return {
        "date_diff_days": (2, 2, lambda a, c: f"date_diff('day', {_day(a[0])}, {_day(a[1])})", "days from {0} to {1}"),
        "add_days": (2, 2, lambda a, c: f"({_day(a[0])} + CAST({a[1]} AS INTEGER))", "{0} plus {1} days"),
        "day_of_week": (1, 1, lambda a, c: f"isodow({_day(a[0])})", "ISO weekday of {0} (1 = Monday)"),
        "is_weekend": (1, 1, lambda a, c: f"(isodow({_day(a[0])}) IN (6, 7))", "{0} falls on a Saturday or Sunday"),
        "month": (1, 1, lambda a, c: f"strftime({_day(a[0])}, '%Y-%m')", "month of {0}"),
        "week": (1, 1, lambda a, c: week_ending_sql(a[0]), "week (ending Saturday) of {0}"),
        "year": (1, 1, lambda a, c: f"year({_day(a[0])})", "year of {0}"),
        "date": (1, 1, lambda a, c: _day(a[0]), "date of {0}"),
        "edge_date": (0, 0, lambda a, c: c.edge_sql(), "the latest day on record"),
        "abs": (1, 1, lambda a, c: f"abs({a[0]})", "|{0}|"),
        "round": (1, 2, lambda a, c: f"round({a[0]}, {a[1] if len(a) > 1 else '0'})", "{0} rounded"),
        "coalesce": (2, 6, lambda a, c: f"coalesce({', '.join(a)})", "first non-empty of {all}"),
        "nullif": (2, 2, lambda a, c: f"nullif({a[0]}, {a[1]})", "{0} (empty when equal to {1})"),
        "least": (2, 6, lambda a, c: f"least({', '.join(a)})", "smallest of {all}"),
        "greatest": (2, 6, lambda a, c: f"greatest({', '.join(a)})", "largest of {all}"),
        "lower": (1, 1, lambda a, c: f"lower(CAST({a[0]} AS VARCHAR))", "{0} in lower case"),
        "upper": (1, 1, lambda a, c: f"upper(CAST({a[0]} AS VARCHAR))", "{0} in upper case"),
        "to_number": (1, 1, lambda a, c: f"TRY_CAST({a[0]} AS DOUBLE)", "{0} as a number"),
    }


_FNS = _fn_table()


@dataclass
class Catalog:
    """What the compiler may read. The default (`v3_catalog`) is the data
    service's own engine; tests pass an in-memory DuckDB one."""
    is_table: Callable[[str], bool]
    relation: Callable[[str], str]
    columns: Callable[[str], "dict[str, str] | None"]
    date_column: Callable[[str, "list[str]"], "str | None"]
    latest_day: Callable[[str], "str | None"]
    # The entity graph entity paths resolve on (None = the committed
    # semantic/entity_graph.json); tests pass a small one.
    graph: "entity_graph.Graph | None" = None


@dataclass
class _Rel:
    """The columns a relation exposes: name -> (duckdb type or '', definition)."""
    cols: "dict[str, tuple[str, str]]"
    where: str  # 'table x' / 'step y' — for error messages

    def has(self, c: str) -> bool:
        return c in self.cols

    def need(self, c: Any, what: str) -> str:
        if not isinstance(c, str) or not c:
            raise DerivedQueryError(f"{what}: a column name is required")
        if c not in self.cols:
            have = ", ".join(sorted(self.cols)[:40])
            close = difflib.get_close_matches(c, list(self.cols), n=3, cutoff=0.6)
            near = f" — did you mean {' / '.join(repr(x) for x in close)}?" if close else ""
            raise UnknownColumn(f"{what}: unknown column {c!r} in {self.where}{near} (available: {have})", c, self.where)
        return c


@dataclass
class Compiled:
    sql: str
    params: list
    output: str
    columns: "list[dict]"
    window: "dict | None"
    edge: "str | None"
    tables: "list[str]"
    windows: "list[dict]" = field(default_factory=list)  # every windowed step's window
    join_checks: "list[tuple[str, str]]" = field(default_factory=list)  # (description, sql)
    size_checks: "list[tuple[str, str, int]]" = field(default_factory=list)  # (description, sql, cap)
    paths: "list[str]" = field(default_factory=list)     # each resolved entity path, one line
    fan_out: "list[str]" = field(default_factory=list)   # each deliberate expansion, one line


def _q(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


def _ident(v: Any, what: str) -> str:
    if not isinstance(v, str) or not _IDENT.match(v):
        raise DerivedQueryError(f"{what}: {v!r} is not a valid name (letters, digits, underscore; not starting with a digit)")
    return v


def _is_identity(expr: Any, name: str) -> bool:
    """`{"name": "x", "expr": "x"}` (or {"column": "x"}): the column itself, unchanged."""
    return expr == name or (isinstance(expr, dict) and len(expr) == 1 and expr.get("column") == name)


# Where a key a join needs actually lives, for the tables whose shape keeps
# sending a planner the wrong way (2-Oct J3: customer_facts joined to dim_sku on
# sku_id, twice). Keyed (the step's `from` table, the missing key).
_FIRST_ORDER_PRODUCTS = (
    "customer_facts is one row per CUSTOMER and has no product columns. A customer's first-order PRODUCTS come "
    "from the order lines: a step from \"sales_line\" with joins [{\"to\": \"order_facts\", \"on\": [\"txn_id=order_id\"], "
    "\"select\": [\"is_first_order\"]}, {\"to\": \"dim_sku\", \"on\": [\"sku_id\"], \"where\": [{\"column\": \"is_current\", "
    "\"op\": \"eq\", \"value\": true}], \"select\": [\"product_title\"]}, {\"to\": \"customer_facts\", \"on\": [\"customer_id\"], "
    "\"select\": [\"orders_count\"]}] and where is_first_order eq 1; then a step grouping by customer_id, product_title "
    "(one row per customer and product, MAX(orders_count)); then a step grouping by product_title (COUNT customers, "
    "COUNT where orders_count gte 2)")
_ORDER_PRODUCTS = (
    "order_facts is one row per ORDER and has no product columns. Products of an order come from its lines: a step "
    "from \"sales_line\" joined to order_facts on [\"txn_id=order_id\"] (for is_first_order / order_seq / discount_code / "
    "utm_source) and to dim_sku on [\"sku_id\"] where is_current eq true (for product_title / category)")
_PATH_HINTS: "dict[tuple[str, str], str]" = {
    **{("customer_facts", k): _FIRST_ORDER_PRODUCTS for k in ("sku_id", "product_id", "product_title", "txn_id", "line_id")},
    **{("order_facts", k): _ORDER_PRODUCTS for k in ("sku_id", "product_id", "product_title", "line_id")},
}


def _list(v: Any, what: str, cap: int = MAX_ITEMS) -> list:
    if v is None:
        return []
    if not isinstance(v, list):
        raise DerivedQueryError(f"{what} must be a list")
    if len(v) > cap:
        raise DerivedQueryError(f"{what}: at most {cap} entries")
    return v


class _Compiler:
    def __init__(self, query: dict, catalog: Catalog):
        self.query = query
        self.cat = catalog
        self.params: list = []
        self.steps: "dict[str, _Rel]" = {}
        self.ctes: "list[str]" = []
        self.tables: "list[str]" = []
        self.window: "dict | None" = None
        # every windowed step's resolved window, in step order (batch-1 f03:
        # the answer's window line names the compared months, not only the first)
        self.windows: "list[dict]" = []
        self._edge: "str | None" = None
        self._edge_param: "int | None" = None
        self.join_checks: "list[tuple[str, str]]" = []
        self.size_checks: "list[tuple[str, str, int]]" = []
        self.path_notes: "list[str]" = []
        self.fan_notes: "list[str]" = []
        self.orders: "dict[str, str]" = {}
        self.roots: "dict[str, str | None]" = {}

    # ── values ──────────────────────────────────────────────────────────
    def param(self, v: Any) -> str:
        if isinstance(v, bool) or v is None or isinstance(v, (int, float, str)):
            if isinstance(v, float) and not math.isfinite(v):
                raise DerivedQueryError("a value must be a finite number")
            if isinstance(v, str) and len(v) > 500:
                raise DerivedQueryError("a text value is longer than 500 characters")
            self.params.append(v)
            return f"${len(self.params)}"
        raise DerivedQueryError(f"unsupported value {v!r} — a number, text or true/false")

    def edge(self) -> str:
        if self._edge is None:
            for t in self.tables:
                cols = self.cat.columns(t) or {}
                if self.cat.date_column(t, list(cols)):
                    self._edge = self.cat.latest_day(t)
                    if self._edge:
                        break
        if not self._edge:
            raise DerivedQueryError("edge_date(): none of the query's tables has a date column")
        return self._edge

    def edge_sql(self) -> str:
        if self._edge_param is None:
            self.edge()
            self.params.append(self._edge)
            self._edge_param = len(self.params)
        return f"CAST(${self._edge_param} AS DATE)"

    # ── expressions ─────────────────────────────────────────────────────
    def expr(self, e: Any, rel: _Rel, what: str, depth: int = 0) -> "tuple[str, str]":
        """(sql, words) for an expression over `rel`."""
        if depth > MAX_EXPR_DEPTH:
            raise DerivedQueryError(f"{what}: expression nested deeper than {MAX_EXPR_DEPTH}")
        if isinstance(e, str):
            c = rel.need(e, what)
            return _q(c), c
        if isinstance(e, bool) or isinstance(e, (int, float)):
            return self.param(e), str(e)
        if not isinstance(e, dict):
            raise DerivedQueryError(f"{what}: cannot read expression {e!r}")
        if "value" in e and len(e) == 1:
            return self.param(e["value"]), repr(e["value"])
        if "column" in e and len(e) == 1:
            return self.expr(e["column"], rel, what, depth + 1)
        if "if" in e:
            conds = _list(e["if"] if isinstance(e["if"], list) else [e["if"]], f"{what}.if")
            csql, cw = self.conds(conds, rel, f"{what}.if")
            t_sql, t_w = self.expr(e.get("then"), rel, what, depth + 1)
            if "else" in e:
                f_sql, f_w = self.expr(e["else"], rel, what, depth + 1)
            else:
                f_sql, f_w = "NULL", "empty"
            return f"(CASE WHEN {csql} THEN {t_sql} ELSE {f_sql} END)", f"{t_w} if {cw}, else {f_w}"
        if "op" in e:
            op = _ARITH.get(str(e["op"]).lower())
            args = _list(e.get("args"), f"{what}.args", 2)
            if op is None or len(args) != 2:
                raise DerivedQueryError(f"{what}: op must be one of + - * / with exactly two args")
            a, aw = self.expr(args[0], rel, what, depth + 1)
            b, bw = self.expr(args[1], rel, what, depth + 1)
            if op == "/":
                # Safe division: a zero denominator reads empty, never Infinity.
                return f"(CAST({a} AS DOUBLE) / NULLIF(CAST({b} AS DOUBLE), 0))", f"({aw} ÷ {bw})"
            return f"({a} {op} {b})", f"({aw} {op} {bw})"
        if "fn" in e:
            name = str(e["fn"]).lower()
            args = _list(e.get("args"), f"{what}.args", 6)
            if name in _ARITH and len(args) == 2:
                return self.expr({"op": name, "args": args}, rel, what, depth)
            if name in _CMP or name in ("and", "or", "not"):
                return self._bool_fn(name, args, rel, what, depth)
            spec = _FNS.get(name)
            if spec is None:
                raise DerivedQueryError(
                    f"{what}: function {name!r} is not allowed — allowed: {', '.join(sorted(_FNS))}, "
                    "eq/ne/gt/gte/lt/lte/and/or/not, and op + - * /")
            lo, hi, build, words = spec
            if not lo <= len(args) <= hi:
                raise DerivedQueryError(f"{what}: {name} takes {lo}–{hi} arguments")
            parts = [self.expr(a, rel, what, depth + 1) for a in args]
            sqls = [p[0] for p in parts]
            ws = [p[1] for p in parts]
            text = words.replace("{all}", ", ".join(ws))
            for i, w in enumerate(ws):
                text = text.replace("{" + str(i) + "}", w)
            return build(sqls, self), text
        raise DerivedQueryError(f"{what}: cannot read expression {e!r}")

    def _bool_fn(self, name: str, args: list, rel: _Rel, what: str, depth: int) -> "tuple[str, str]":
        parts = [self.expr(a, rel, what, depth + 1) for a in args]
        if name == "not":
            if len(parts) != 1:
                raise DerivedQueryError(f"{what}: not takes one argument")
            return f"(NOT {parts[0][0]})", f"not {parts[0][1]}"
        if name in ("and", "or"):
            if len(parts) < 2:
                raise DerivedQueryError(f"{what}: {name} takes two or more arguments")
            return "(" + f" {name.upper()} ".join(p[0] for p in parts) + ")", f" {name} ".join(p[1] for p in parts)
        if len(parts) != 2:
            raise DerivedQueryError(f"{what}: {name} takes two arguments")
        return f"({parts[0][0]} {_CMP[name]} {parts[1][0]})", f"{parts[0][1]} {_CMP[name]} {parts[1][1]}"

    # ── conditions ──────────────────────────────────────────────────────
    def conds(self, conds: list, rel: _Rel, what: str) -> "tuple[str, str]":
        out, words = [], []
        for i, c in enumerate(conds):
            s, w = self.cond(c, rel, f"{what}[{i}]")
            out.append(s)
            words.append(w)
        return " AND ".join(out) if out else "TRUE", " and ".join(words)

    def cond(self, c: Any, rel: _Rel, what: str) -> "tuple[str, str]":
        if not isinstance(c, dict):
            raise DerivedQueryError(f"{what}: a condition is an object with column/expr, op and value")
        op = c.get("op")
        if op not in OPS:
            raise DerivedQueryError(f"{what}: op must be one of {', '.join(sorted(OPS))}")
        if "expr" in c:
            lhs, lw = self.expr(c["expr"], rel, what)
        else:
            col = rel.need(c.get("column"), what)
            lhs, lw = _q(col), col
        # A value written as an ISO day compares as a DATE on both sides — the
        # column may be a DATE, a TIMESTAMP or ISO text (dim_sku.launch_date).
        raw = c.get("value")
        probe = raw if isinstance(raw, list) else [raw]
        dated = bool(probe) and all(isinstance(x, str) and _ISO_DAY.match(x) for x in probe)

        def lit(v: Any) -> str:
            p = self.param(v)
            return f"CAST({p} AS DATE)" if dated else p

        lhs_cmp = _day(lhs) if dated else lhs
        if op == "is_null":
            return f"({lhs} IS NULL)", f"{lw} is empty"
        if op == "is_not_null":
            return f"({lhs} IS NOT NULL)", f"{lw} is present"
        if "valueFrom" in c:
            if op not in ("in", "not_in"):
                raise DerivedQueryError(f"{what}: valueFrom works with op in / not_in only")
            vf = c["valueFrom"]
            if not isinstance(vf, dict):
                raise DerivedQueryError(f"{what}: valueFrom is {{\"step\": <earlier step>, \"column\": <column>}}")
            step = vf.get("step")
            if step not in self.steps:
                raise DerivedQueryError(f"{what}: valueFrom names {step!r}, which is not an earlier step")
            src_col = self.steps[step].need(vf.get("column"), f"{what}.valueFrom")
            sub = f"SELECT {_q(src_col)} FROM {_q('s_' + step)} WHERE {_q(src_col)} IS NOT NULL"
            # NOT IN over a subquery with NULLs matches nothing — the IS NOT
            # NULL above is what makes an anti-join mean what it says.
            neg = "NOT " if op == "not_in" else ""
            return f"({lhs} {neg}IN ({sub}))", f"{lw} {'not ' if neg else ''}in step {step}'s {src_col}"
        if "ref" in c:
            if op not in _CMP:
                raise DerivedQueryError(f"{what}: ref compares with eq/ne/gt/gte/lt/lte only")
            rhs, rw = self.expr(c["ref"], rel, what)
            return f"({lhs} {_CMP[op]} {rhs})", f"{lw} {_CMP[op]} {rw}"
        v = c.get("value")
        if op in _CMP:
            if isinstance(v, (list, dict)):
                raise DerivedQueryError(f"{what}: {op} takes one value")
            return f"({lhs_cmp} {_CMP[op]} {lit(v)})", f"{lw} {_CMP[op]} {v}"
        if op in ("in", "not_in"):
            vals = v if isinstance(v, list) else [v]
            if not vals or len(vals) > MAX_IN_VALUES:
                raise DerivedQueryError(f"{what}: {op} takes 1–{MAX_IN_VALUES} values (or a valueFrom step)")
            neg = "NOT " if op == "not_in" else ""
            return f"({lhs_cmp} {neg}IN ({', '.join(lit(x) for x in vals)}))", f"{lw} {'not ' if neg else ''}in {vals[:5]}{'…' if len(vals) > 5 else ''}"
        if op == "contains":
            if not isinstance(v, str) or not v:
                raise DerivedQueryError(f"{what}: contains takes a non-empty text value")
            return f"(CAST({lhs} AS VARCHAR) ILIKE '%' || {self.param(v)} || '%')", f"{lw} contains {v!r}"
        if op == "between":
            if not isinstance(v, list) or len(v) != 2:
                raise DerivedQueryError(f"{what}: between takes [low, high]")
            return f"({lhs_cmp} BETWEEN {lit(v[0])} AND {lit(v[1])})", f"{lw} between {v[0]} and {v[1]}"
        raise DerivedQueryError(f"{what}: unsupported op {op!r}")  # pragma: no cover

    # ── relations ───────────────────────────────────────────────────────
    def source(self, name: Any, what: str) -> "tuple[str, _Rel, bool]":
        """(sql, rel, is_real_table)."""
        if not isinstance(name, str) or not name:
            raise DerivedQueryError(f"{what}: a table or earlier step is required")
        if name in self.steps:
            return _q("s_" + name), self.steps[name], False
        if name.startswith("upload_"):
            raise DerivedQueryError(f"{what}: session uploads are not available to a derived query")
        if not _IDENT.match(name) or not self.cat.is_table(name):
            raise DerivedQueryError(f"{what}: unknown table or step {name!r}")
        cols = self.cat.columns(name)
        if not cols:
            raise DerivedQueryError(f"{what}: table {name!r} has no readable columns")
        if name not in self.tables:
            self.tables.append(name)
        rel = _Rel({c: (t, f"{name}.{c}") for c, t in cols.items()}, f"table {name}")
        return self.cat.relation(name), rel, True

    # Inside one step the parts run in this order; a name is usable only after
    # the part that makes it.
    _ORDER = "joins -> compute -> where -> groupBy/measures -> having -> window -> select -> keep/orderBy"

    def step(self, s: Any, index: int) -> None:
        """Compile one step; an unknown column is re-raised with the exact fix."""
        state: dict = {"phase": "from", "pre_group": None}
        try:
            self._step(s, index, state)
        except UnknownColumn as e:
            fix = self._fix_for(e.column, s, state) if isinstance(s, dict) else ""
            raise DerivedQueryError(f"{e} — FIX: {fix}" if fix else str(e)) from None

    def _fix_for(self, col: str, s: dict, state: dict) -> str:
        """The exact repair for a column a step could not find, or ''."""
        name = s.get("name")
        phase = state.get("phase")
        made_by: "list[str]" = []
        for sec in ("compute", "measures", "window", "select"):
            for item in s.get(sec) or []:
                if isinstance(item, dict) and item.get("name") == col:
                    made_by.append(sec)
        for j in s.get("joins") or []:
            for it in (j.get("select") or []) if isinstance(j, dict) else []:
                out = it if isinstance(it, str) else (it.get("as") or it.get("column")) if isinstance(it, dict) else None
                if out == col:
                    made_by.append("joins")
        if made_by:
            sec = made_by[0]
            if phase == "joins":
                return (f"{col!r} is not on the step's own 'from' ({s.get('from')!r}): a join's 'on' keys are columns "
                        f"of 'from' and of the joined table — make {col!r} in an EARLIER step and read from (or join) "
                        f"that step")
            if sec in ("measures", "window", "select") and phase in ("groupBy", "where", "compute"):
                return (f"{col!r} is made by this step's {sec}, which runs AFTER {phase} (order inside a step: "
                        f"{self._ORDER}). To group or filter by it, make it a row-level column in 'compute' "
                        f"(an expr over real columns), or group/filter in a NEXT step with \"from\": \"{name}\"")
            if sec == "select" and phase == "window":
                return (f"{col!r} is made by this step's select, which runs after window — make it in 'compute' "
                        f"if it is row-level, or window over it in a next step with \"from\": \"{name}\"")
        pre = state.get("pre_group")
        if pre is not None and col in pre and phase in ("having", "window", "select", "keep", "orderBy"):
            return (f"after groupBy only the groupBy columns and the measures remain — add {col!r} to groupBy, or "
                    f"carry it as a measure, e.g. {{\"name\": \"{col}\", \"agg\": \"MAX\", \"column\": \"{col}\"}}")
        frm = s.get("from")
        root = frm if isinstance(frm, str) and frm not in self.steps else self.roots.get(frm) if isinstance(frm, str) else None
        if (root or "", col) in _PATH_HINTS:
            return _PATH_HINTS[(root or "", col)]
        homes = [("step", n) for n, rel in self.steps.items() if rel.has(col) and n != s.get("from")]
        homes += [("table", t) for t in self.tables if t != s.get("from") and col in (self.cat.columns(t) or {})]
        if homes:
            kind, src = homes[0]
            return (f"{col!r} is a column of {kind} {src!r}, not of {s.get('from')!r} — join it in: "
                    f"\"joins\": [{{\"to\": \"{src}\", \"on\": [\"<a key both carry>\"], \"select\": [\"{col}\"]}}] "
                    f"(the right side must be unique on the key), or read from {kind} {src!r}")
        return ""

    def _step(self, s: Any, index: int, state: dict) -> None:
        what = f"step {index + 1}"
        if not isinstance(s, dict):
            raise DerivedQueryError(f"{what}: a step is an object")
        name = _ident(s.get("name"), f"{what}.name")
        what = f"step {name!r}"
        if name in self.steps:
            raise DerivedQueryError(f"{what}: step names must be unique")
        if self.cat.is_table(name):
            raise DerivedQueryError(f"{what}: a step may not be named like the table {name!r}")
        unknown = set(s) - {"name", "from", "dateRange", "joins", "paths", "pairs", "compute", "where", "groupBy",
                            "measures", "having", "window", "select", "keep", "orderBy", "limit", "description"}
        if unknown:
            raise DerivedQueryError(f"{what}: unknown field(s) {', '.join(sorted(unknown))}")
        from_sql, base, real = self.source(s.get("from"), f"{what}.from")
        from_name = s.get("from")
        # The real table this step's rows ultimately come from (a step read
        # from an earlier step inherits that step's) — for _PATH_HINTS.
        root = from_name if real else self.roots.get(from_name)
        self.roots[name] = root

        # 1. joins (explicit), then entity paths — or pairs, which replace both
        state["phase"] = "joins"
        if s.get("pairs") is not None:
            q, cols = self._pairs(s, what, from_sql, base, from_name)
            state["pairs_group"] = s["pairs"]["group"]
        else:
            q, cols = self._joins(s, what, from_sql, base, from_name, real, root)
        rel = _Rel(cols, f"step {name}")

        # 2. compute (row level)
        state["phase"] = "compute"
        comp = _list(s.get("compute"), f"{what}.compute")
        if comp:
            parts = []
            for ci, c in enumerate(comp):
                cw = f"{what}.compute[{ci}]"
                if not isinstance(c, dict):
                    raise DerivedQueryError(f"{cw}: {{name, expr}}")
                n = _ident(c.get("name"), f"{cw}.name")
                if n in rel.cols and _is_identity(c.get("expr"), n):
                    continue  # {"name": "x", "expr": "x"} — x is already here
                if n in rel.cols:
                    raise DerivedQueryError(f"{cw}: column {n!r} already exists — it is already in the step; use it as is, or name the new column differently")
                sql, words = self.expr(c.get("expr"), rel, cw)
                parts.append(f"{sql} AS {_q(n)}")
                rel.cols[n] = ("", words)
            if parts:
                q = f"SELECT *, {', '.join(parts)} FROM ({q}) AS t"

        # 3. where + dateRange
        state["phase"] = "where"
        filters = []
        dr = s.get("dateRange")
        if dr:
            if not real:
                raise DerivedQueryError(f"{what}: dateRange applies only to a step that reads a real table — window the first step")
            try:
                ndr = normalize_date_range(dr)
            except DateRangeError as e:
                raise DerivedQueryError(f"{what}.dateRange: {e}") from e
            dcol = self.cat.date_column(from_name, list(base.cols))
            if not dcol or dcol not in base.cols:
                raise DerivedQueryError(f"{what}: table {from_name!r} has no date column to window")
            latest = self.cat.latest_day(from_name)
            win = resolve_window(latest, ndr) if latest and ndr else None
            if win:
                if win[0]:
                    filters.append(f"{_day(_q(dcol))} >= CAST({self.param(win[0])} AS DATE)")
                if win[1]:
                    filters.append(f"{_day(_q(dcol))} <= CAST({self.param(win[1])} AS DATE)")
                meta_w = window_meta(latest, ndr)
                if self.window is None:
                    self.window = meta_w
                if meta_w:
                    self.windows.append({"step": s.get("name"), **meta_w})
        w_sql, _ = self.conds(_list(s.get("where"), f"{what}.where"), rel, f"{what}.where")
        if w_sql != "TRUE":
            filters.append(w_sql)
        if filters:
            q = f"SELECT * FROM ({q}) AS t WHERE {' AND '.join(filters)}"

        # 4. group + measures, then having
        state["phase"] = "groupBy"
        state["pre_group"] = set(rel.cols)
        group = [rel.need(g, f"{what}.groupBy") for g in _list(s.get("groupBy"), f"{what}.groupBy")]
        measures = _list(s.get("measures"), f"{what}.measures")
        if group or measures:
            new_cols: "dict[str, tuple[str, str]]" = {g: rel.cols[g] for g in group}
            parts = [_q(g) for g in group]
            for mi, m in enumerate(measures):
                mw = f"{what}.measures[{mi}]"
                if not isinstance(m, dict):
                    raise DerivedQueryError(f"{mw}: {{name, agg, column|expr, where?}}")
                n = _ident(m.get("name"), f"{mw}.name")
                if n in new_cols:
                    raise DerivedQueryError(f"{mw}: column {n!r} already exists")
                pg = state.get("pairs_group")
                if pg is not None:
                    agg = str(m.get("agg") or m.get("aggregation") or "").upper()
                    col = m.get("column")
                    if agg not in ("COUNT", "COUNT_DISTINCT") or "expr" in m or col not in (None, "*", pg)                             or (agg == "COUNT_DISTINCT" and col != pg):
                        raise DerivedQueryError(
                            f"{mw}: after pairs only COUNT / COUNT_DISTINCT of {pg!r} are allowed (a measure from one "
                            f"side would be counted once per pair) — compare an order measure by joining it back in a "
                            f"next step")
                sql, words = self.measure(m, rel, mw)
                parts.append(f"{sql} AS {_q(n)}")
                per = f" per {', '.join(group)}" if group else ""
                new_cols[n] = ("", f"{words}{per} over {from_name}")
            q = f"SELECT {', '.join(parts)} FROM ({q}) AS t" + (f" GROUP BY {', '.join(_q(g) for g in group)}" if group else "")
            rel = _Rel(new_cols, f"step {name}")
            state["phase"] = "having"
            h_sql, _ = self.conds(_list(s.get("having"), f"{what}.having"), rel, f"{what}.having")
            if h_sql != "TRUE":
                q = f"SELECT * FROM ({q}) AS t WHERE {h_sql}"
        elif s.get("having"):
            raise DerivedQueryError(f"{what}: having needs groupBy or measures")

        # 5. window
        state["phase"] = "window"
        wins = _list(s.get("window"), f"{what}.window")
        if wins:
            parts = []
            # Every window reads the step's rows as they were before this
            # block — a window column cannot feed a sibling in the same SELECT.
            before = _Rel(dict(rel.cols), rel.where)
            for wi, w in enumerate(wins):
                ww = f"{what}.window[{wi}]"
                sql, n, words = self.window_fn(w, before, ww)
                if n in rel.cols:
                    raise DerivedQueryError(f"{ww}: column {n!r} already exists")
                parts.append(f"{sql} AS {_q(n)}")
                rel.cols[n] = ("", words)
            q = f"SELECT *, {', '.join(parts)} FROM ({q}) AS t"

        # 6. select (post-aggregate columns)
        state["phase"] = "select"
        sel = _list(s.get("select"), f"{what}.select")
        if sel:
            parts = []
            for si, c in enumerate(sel):
                cw = f"{what}.select[{si}]"
                if not isinstance(c, dict):
                    raise DerivedQueryError(f"{cw}: {{name, expr}}")
                n = _ident(c.get("name"), f"{cw}.name")
                if n in rel.cols and _is_identity(c.get("expr"), n):
                    continue  # selecting a column the step already has: a no-op, not a clash
                if n in rel.cols:
                    raise DerivedQueryError(f"{cw}: column {n!r} already exists — it is already in the step; use it as is (\"keep\" projects), or name the new column differently")
                sql, words = self.expr(c.get("expr"), rel, cw)
                parts.append(f"{sql} AS {_q(n)}")
                rel.cols[n] = ("", words)
            if parts:
                q = f"SELECT *, {', '.join(parts)} FROM ({q}) AS t"

        # 7. keep / orderBy / limit
        state["phase"] = "keep"
        keep = [rel.need(k, f"{what}.keep") for k in _list(s.get("keep"), f"{what}.keep", 40)]
        if keep:
            q = f"SELECT {', '.join(_q(k) for k in keep)} FROM ({q}) AS t"
            rel = _Rel({k: rel.cols[k] for k in keep}, f"step {name}")
        state["phase"] = "orderBy"
        order, _ = self.order(s.get("orderBy"), rel, f"{what}.orderBy")
        self.orders[name] = order
        limit = s.get("limit")
        if order:
            q += f" ORDER BY {order}"
        if limit is not None:
            if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= DERIVED_MAX_ROWS:
                raise DerivedQueryError(f"{what}.limit: 1–{DERIVED_MAX_ROWS}")
            if not order:
                q += " ORDER BY ALL"
            q += f" LIMIT {int(limit)}"
        self.steps[name] = rel
        self.ctes.append(f"{_q('s_' + name)} AS ({q})")

    def _joins(self, s: dict, what: str, from_sql: str, base: _Rel, from_name: str, real: bool,
               root: "str | None") -> "tuple[str, dict]":
        """The step's FROM clause with its explicit joins and entity paths:
        (sql, columns)."""
        cols = dict(base.cols)
        select_parts = ["b.*"]
        join_sql: "list[str]" = []
        # output column -> (alias, right column) for every column a join of
        # this step brought in: a later join may use it as its left key (a
        # chain, as SQL reads one)
        joined: "dict[str, tuple[str, str]]" = {}
        for ji, j in enumerate(_list(s.get("joins"), f"{what}.joins", MAX_JOINS)):
            jw = f"{what}.joins[{ji}]"
            if not isinstance(j, dict):
                raise DerivedQueryError(f"{jw}: a join is an object")
            extra = set(j) - {"to", "on", "type", "select", "where"}
            if extra:
                raise DerivedQueryError(f"{jw}: unknown field(s) {', '.join(sorted(extra))} — a join is {{to, on, type?, select, where?}}")
            r_sql, r_rel, _ = self.source(j.get("to"), f"{jw}.to")
            on = _list(j.get("on"), f"{jw}.on", 4)
            if not on:
                raise DerivedQueryError(f"{jw}: on is required — the key column(s) both sides share")
            # The commonest join mistake (2-Oct jn01-ag, two of three
            # rejections): ["first_order_id", "txn_id"] meant as left = right.
            # A string list names keys BOTH sides carry; name the exact fix.
            strs = [k for k in on if isinstance(k, str) and "=" not in k]
            if len(strs) == 2 == len(on) and base.has(strs[0]) and not r_rel.has(strs[0]) \
                    and r_rel.has(strs[1]) and not base.has(strs[1]):
                raise DerivedQueryError(
                    f"{jw}.on: {strs!r} lists two different names, but each entry is a key BOTH sides carry — "
                    f"FIX: to join {s.get('from')}.{strs[0]} to {j.get('to')}.{strs[1]} write \"on\": [\"{strs[0]}={strs[1]}\"]")

            def left_ref(k: Any, w: str) -> "tuple[str, str]":
                """(sql, name) of a left key: a column of `from`, or one an
                earlier join of this step brought in (a chain)."""
                if isinstance(k, str) and not base.has(k) and k in joined:
                    alias_k, rc_k = joined[k]
                    return f"{alias_k}.{_q(rc_k)}", k
                c = base.need(k, w)
                return f"b.{_q(c)}", c

            pairs: "list[tuple[str, str, str]]" = []  # (left sql, left name, right column)
            for k in on:
                if isinstance(k, str) and "=" in k:
                    # "left=right": keys named differently on the two sides —
                    # the string form of {left, right}, which a function
                    # schema of strings can carry.
                    left, _, right = (x.strip() for x in k.partition("="))
                    lsql, lname = left_ref(left, f"{jw}.on.left")
                    pairs.append((lsql, lname, r_rel.need(right, f"{jw}.on.right")))
                elif isinstance(k, str):
                    on_left = base.has(k) or k in joined
                    if on_left != r_rel.has(k):
                        side, other = (f"{s.get('from')!r}", f"{j.get('to')!r}") if on_left else (f"{j.get('to')!r}", f"{s.get('from')!r}")
                        hint = _PATH_HINTS.get((root or "", k)) if not on_left else None
                        raise DerivedQueryError(
                            f"{jw}.on: {k!r} is a column of {side} but not of {other} — "
                            + (f"FIX: {hint}" if hint else
                               f"FIX: a plain key must exist on both sides; when the names differ write \"left=right\" "
                               f"(left = a column of {s.get('from')!r}, right = a column of {j.get('to')!r}), "
                               f"e.g. \"txn_id=order_id\"; or let the system join: \"paths\": [\"<relationship>.<column>\"]"))
                    lsql, lname = left_ref(k, f"{jw}.on")
                    pairs.append((lsql, lname, r_rel.need(k, f"{jw}.on")))
                elif isinstance(k, dict):
                    lsql, lname = left_ref(k.get("left"), f"{jw}.on.left")
                    pairs.append((lsql, lname, r_rel.need(k.get("right"), f"{jw}.on.right")))
                else:
                    raise DerivedQueryError(f"{jw}: on entries are column names or {{left, right}}")
            jtype = str(j.get("type") or "left").lower()
            if jtype not in ("left", "inner"):
                raise DerivedQueryError(f"{jw}: type is left or inner")
            sel = _list(j.get("select"), f"{jw}.select")
            if not sel:
                raise DerivedQueryError(f"{jw}: select the column(s) the join brings in")
            # A join's `where` means "only the rows that match" (3-Oct, Ask
            # v2): on a LEFT join every other row would stay, with the joined
            # columns empty — 2-Oct J3 r2/r3: a join to order_facts "where
            # is_first_order = 1" kept every order's lines, so the repeat rate
            # by first product counted products bought on ANY order. Any
            # `where` makes the join INNER unless "type": "left" is explicit.
            if not j.get("type") and _list(j.get("where"), f"{jw}.where"):
                jtype = "inner"
            alias = f"j{ji}"
            right_cols = []
            for item in sel:
                if isinstance(item, str):
                    rc, out = item, item
                elif isinstance(item, dict):
                    rc, out = item.get("column"), item.get("as") or item.get("column")
                else:
                    raise DerivedQueryError(f"{jw}: select entries are column names or {{column, as}}")
                r_rel.need(rc, f"{jw}.select")
                _ident(out, f"{jw}.select")
                if out in cols and any(out == ln and rc == rcol for _, ln, rcol in pairs):
                    # The join key itself, named the same on both sides: SQL
                    # USING keeps ONE copy, and so does this — the left value
                    # is already in the step (2-Oct J3: three rejections of
                    # "customer_id already exists" for a key the join matched on).
                    continue
                if out in cols:
                    raise DerivedQueryError(f"{jw}: column {out!r} already exists — give it another name with {{\"column\": {rc!r}, \"as\": \"...\"}}")
                right_cols.append((rc, out))
                cols[out] = (r_rel.cols[rc][0], f"{r_rel.cols[rc][1]} via {j.get('to')} on {', '.join(p[1] for p in pairs)}")
                select_parts.append(f"{alias}.{_q(rc)} AS {_q(out)}")
                joined[out] = (alias, rc)
            r_where, _ = self.conds(_list(j.get("where"), f"{jw}.where"), r_rel, f"{jw}.where")
            keys = ", ".join(_q(p[2]) for p in pairs)
            needed = list(dict.fromkeys([p[2] for p in pairs] + [rc for rc, _ in right_cols]))
            right = f"(SELECT {', '.join(_q(c) for c in needed)} FROM {r_sql} WHERE {r_where})"
            not_null = " AND ".join(f"{_q(p[2])} IS NOT NULL" for p in pairs)
            self.join_checks.append((
                f"{jw}: {j.get('to')} is not unique on ({', '.join(p[2] for p in pairs)})",
                f"SELECT count(*) - count(DISTINCT ({keys})) AS dup FROM {right} AS r WHERE {not_null}",
            ))
            if j.get("to") == from_name:
                # A self-join is one-to-one only when BOTH sides are unique on
                # the keys (each aggregated to them first); otherwise it is a
                # many-to-many, which only `pairs` does safely.
                lk = [ln for _, ln, _ in pairs if base.has(ln)]
                if len(lk) == len(pairs):
                    lkeys = ", ".join(_q(c) for c in lk)
                    self.join_checks.append((
                        f"{jw}: a self-join of {from_name!r} needs BOTH sides unique on ({', '.join(lk)}) — aggregate "
                        f"to the key in an earlier step, or use \"pairs\" for items bought together; {from_name} "
                        f"is not unique on the left",
                        f"SELECT count(*) - count(DISTINCT ({lkeys})) AS dup FROM {from_sql} AS r WHERE "
                        + " AND ".join(f"{_q(c)} IS NOT NULL" for c in lk),
                    ))
            on_sql = " AND ".join(f"{lsql} = {alias}.{_q(r)}" for lsql, _, r in pairs)
            join_sql.append(f"{'LEFT' if jtype == 'left' else 'INNER'} JOIN {right} AS {alias} ON {on_sql}")
        base_cols = set(cols)
        distinct = self._paths(s, what, from_name, real, root, cols, select_parts, join_sql, base_cols)
        q = f"SELECT {'DISTINCT ' if distinct else ''}{', '.join(select_parts)} FROM {from_sql} AS b {' '.join(join_sql)}"
        return q, cols

    def _graph(self) -> "entity_graph.Graph":
        return self.cat.graph if self.cat.graph is not None else entity_graph.load()

    def _paths(self, s: dict, what: str, from_name: str, real: bool, root: "str | None", cols: dict,
               select_parts: "list[str]", join_sql: "list[str]", base_cols: "set[str]") -> bool:
        """Compile the step's entity paths into joins (LEFT, each edge's
        where applied, every many-to-one side checked unique). Returns True
        when a path crossed a one-to-many relationship: the step's rows are
        then one per base row and distinct path value (SELECT DISTINCT)."""
        paths = _list(s.get("paths"), f"{what}.paths")
        if not paths:
            return False
        if not real:
            raise DerivedQueryError(
                f"{what}.paths: entity paths start from a REAL table — put them on the step that reads "
                f"{root or 'the table'!r}, then read that step")
        g = self._graph()

        def has_col(t: str, c: str) -> bool:
            return self.cat.is_table(t) and c in (self.cat.columns(t) or {})

        hop_alias: "dict[tuple, tuple[str, _Rel]]" = {}
        fan: "set[tuple]" = set()
        added: "list[str]" = []
        for pi, p in enumerate(paths):
            pw = f"{what}.paths[{pi}]"
            if isinstance(p, str):
                path, out = p, None
            elif isinstance(p, dict):
                extra = set(p) - {"path", "as"}
                if extra:
                    raise DerivedQueryError(f"{pw}: unknown field(s) {', '.join(sorted(extra))} — a path is \"a.b.column\" or {{path, as}}")
                path, out = p.get("path"), p.get("as")
            else:
                raise DerivedQueryError(f"{pw}: a path is \"a.b.column\" or {{path, as}}")
            if not isinstance(path, str) or not path:
                raise DerivedQueryError(f"{pw}: a path is \"<relationship>.<…>.<column>\", e.g. \"order.is_first_order\"")
            try:
                edges, column = entity_graph.resolve(g, from_name, path, has_col, self.cat.is_table)
            except entity_graph.PathError as e:
                raise DerivedQueryError(f"{pw}: {e}") from None
            out = _ident(out or column, f"{pw}.as")
            prev = "b"
            src_rel: "_Rel | None" = None
            prefix: tuple = ()
            for e in edges:
                prefix += (e.id,)
                if prefix not in hop_alias:
                    alias = f"p{len(hop_alias)}"
                    r_sql, r_rel, _ = self.source(e.to, pw)
                    r_where, _ = self.conds(list(e.where), r_rel, f"{pw}.where")
                    for _, r in e.on:
                        r_rel.need(r, pw)
                    on_sql = " AND ".join(f"{prev}.{_q(l)} = {alias}.{_q(r)}" for l, r in e.on)
                    join_sql.append(f"LEFT JOIN (SELECT * FROM {r_sql} WHERE {r_where}) AS {alias} ON {on_sql}")
                    if e.fan_out:
                        fan.add(prefix)
                    else:
                        keys = ", ".join(_q(r) for _, r in e.on)
                        nn = " AND ".join(f"{_q(r)} IS NOT NULL" for _, r in e.on)
                        self.join_checks.append((
                            f"{pw}: {e.to} is not unique on ({', '.join(r for _, r in e.on)}) — the entity graph "
                            f"says {e.id} is {e.cardinality}; the data disagrees",
                            f"SELECT count(*) - count(DISTINCT ({keys})) AS dup FROM (SELECT * FROM {r_sql} WHERE {r_where}) AS r WHERE {nn}",
                        ))
                    hop_alias[prefix] = (alias, r_rel)
                prev, src_rel = hop_alias[prefix]
            if src_rel is None:
                if out == column:
                    continue  # the base's own column: nothing to add
                src_rel = _Rel({c: v for c, v in cols.items() if c in base_cols}, f"table {from_name}")
            src_rel.need(column, pw)
            if out in cols:
                raise DerivedQueryError(f"{pw}: column {out!r} already exists — name it: {{\"path\": {path!r}, \"as\": \"...\"}}")
            note = entity_graph.describe(from_name, edges, column)
            cols[out] = (src_rel.cols[column][0], f"{src_rel.cols[column][1]} via {note}")
            select_parts.append(f"{prev}.{_q(column)} AS {_q(out)}")
            self.path_notes.append(f"{out} = {note}")
            added.append(out)
        if len(fan) > 1:
            raise DerivedQueryError(
                f"{what}.paths: more than one one-to-many relationship in one step ({', '.join(sorted(p[-1] for p in fan))}) "
                "would cross-multiply rows — expand one per step and combine the steps")
        if fan:
            if not g.primary_key(from_name):
                raise DerivedQueryError(
                    f"{what}.paths: {from_name!r} has no primary key in the entity graph, so a one-to-many path "
                    "cannot be expanded safely — start from the table the path's rows belong to")
            hop = next(iter(fan))[-1]
            self.fan_notes.append(
                f"step {s.get('name')!r}: {hop} is one-to-many, so the step has one row per {from_name} row and "
                f"distinct {', '.join(added)} — a {g.grain_entity(from_name) or 'row'} counts once per value")
            return True
        return False

    def _pairs(self, s: dict, what: str, from_sql: str, base: _Rel, from_name: str) -> "tuple[str, dict]":
        """Basket pairs: rows (group, item_a, item_b), each unordered pair of
        distinct items sharing a group once."""
        pw = f"{what}.pairs"
        if s.get("joins") or s.get("paths"):
            raise DerivedQueryError(f"{pw}: pairs replaces joins and paths — bring the item in an earlier step (one row "
                                    "per order and item), then pair that step")
        pr = s.get("pairs")
        if not isinstance(pr, dict) or set(pr) != {"group", "item"}:
            raise DerivedQueryError(f"{pw}: pairs is {{\"group\": <the basket column, e.g. order>, \"item\": <the item column>}}")
        gcol = base.need(pr["group"], f"{pw}.group")
        icol = base.need(pr["item"], f"{pw}.item")
        if gcol == icol:
            raise DerivedQueryError(f"{pw}: group and item must be different columns")
        nn = f"{_q(gcol)} IS NOT NULL AND {_q(icol)} IS NOT NULL"
        src = f"(SELECT {_q(gcol)}, {_q(icol)} FROM {from_sql} AS r WHERE {nn})"
        self.join_checks.append((
            f"{pw}: {from_name} is not unique on ({gcol}, {icol}) — group it by ({gcol}, {icol}) in an earlier step "
            "so each item counts once per basket",
            f"SELECT count(*) - count(DISTINCT ({_q(gcol)}, {_q(icol)})) AS dup FROM {src} AS r",
        ))
        self.size_checks.append((
            f"{pw}: {from_name} makes too many pairs — narrow it first (a window, a category, the top items)",
            f"SELECT coalesce(sum(n * (n - 1) / 2), 0) AS pairs FROM (SELECT count(*) AS n FROM {src} AS r GROUP BY {_q(gcol)}) AS t",
            DERIVED_MAX_PAIRS,
        ))
        q = (f"SELECT a.{_q(gcol)} AS {_q(gcol)}, a.{_q(icol)} AS item_a, z.{_q(icol)} AS item_b "
             f"FROM {src} AS a JOIN {src} AS z ON a.{_q(gcol)} = z.{_q(gcol)} AND a.{_q(icol)} < z.{_q(icol)}")
        t = base.cols[icol][0]
        cols = {
            gcol: base.cols[gcol],
            "item_a": (t, f"{base.cols[icol][1]} — the first of a pair bought together (item_a < item_b)"),
            "item_b": (t, f"{base.cols[icol][1]} — the second of the pair"),
        }
        self.fan_notes.append(f"step {s.get('name')!r}: pairs of {icol} per {gcol}, each unordered pair once")
        return q, cols


    def measure(self, m: dict, rel: _Rel, what: str) -> "tuple[str, str]":
        agg = str(m.get("agg") or m.get("aggregation") or "").upper()
        pct = _PCT.match(agg)
        if agg not in AGGREGATIONS and not pct:
            raise DerivedQueryError(f"{what}: agg must be one of {', '.join(sorted(AGGREGATIONS))} or P<n>")
        if "expr" in m:
            arg, aw = self.expr(m["expr"], rel, what)
        elif m.get("column") not in (None, "*"):
            c = rel.need(m.get("column"), what)
            arg, aw = _q(c), c
        elif agg == "COUNT":
            arg, aw = "*", "rows"
        else:
            raise DerivedQueryError(f"{what}: {agg} needs a column or expr")
        if pct:
            sql = f"quantile_cont({arg}, {int(pct.group(1)) / 100})"
        elif agg == "COUNT_DISTINCT":
            sql = f"count(DISTINCT {arg})"
        elif agg == "MEDIAN":
            sql = f"median({arg})"
        elif agg == "STDDEV":
            sql = f"stddev_samp({arg})"
        else:
            sql = f"{agg.lower()}({arg})"
        words = f"{agg}({aw})"
        conds = _list(m.get("where"), f"{what}.where")
        if conds:
            csql, cw = self.conds(conds, rel, f"{what}.where")
            sql = f"{sql} FILTER (WHERE {csql})"
            words += f" where {cw}"
            if agg in ("SUM", "COUNT", "COUNT_DISTINCT"):
                sql = f"coalesce({sql}, 0)"
        return sql, words

    def window_fn(self, w: Any, rel: _Rel, what: str) -> "tuple[str, str, str]":
        if not isinstance(w, dict):
            raise DerivedQueryError(f"{what}: {{name, fn, column?, partitionBy?, orderBy}}")
        n = _ident(w.get("name"), f"{what}.name")
        if n in rel.cols:
            raise DerivedQueryError(f"{what}: column {n!r} already exists")
        fn = str(w.get("fn") or "").upper()
        if fn not in WINDOW_FNS:
            raise DerivedQueryError(f"{what}: fn must be one of {', '.join(sorted(WINDOW_FNS))}")
        part = [rel.need(p, f"{what}.partitionBy") for p in _list(w.get("partitionBy"), f"{what}.partitionBy")]
        order, used = self.order(w.get("orderBy"), rel, f"{what}.orderBy")
        if fn in _ORDER_SENSITIVE and not order:
            raise DerivedQueryError(f"{what}: {fn} needs orderBy (e.g. the date column) so the result is reproducible")
        if order:
            # Ties are broken by every other column in scope: same input, same row numbers.
            rest = [c for c in rel.cols if c not in set(part) | set(used)]
            if rest:
                order += ", " + ", ".join(_q(c) for c in rest)
        arg = ""
        words_arg = ""
        if fn in _NEEDS_COLUMN:
            c = rel.need(w.get("column"), f"{what}.column")
            arg, words_arg = _q(c), c
        elif fn == "COUNT":
            arg, words_arg = (_q(rel.need(w["column"], f"{what}.column")), w["column"]) if w.get("column") else ("*", "rows")
        if fn in ("LAG", "LEAD"):
            off = w.get("offset", 1)
            if not isinstance(off, int) or isinstance(off, bool) or not 1 <= off <= 100:
                raise DerivedQueryError(f"{what}.offset: 1–100")
            arg += f", {int(off)}"
        over = []
        if part:
            over.append("PARTITION BY " + ", ".join(_q(p) for p in part))
        if order:
            over.append("ORDER BY " + order)
        frame = " ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING" if fn in ("FIRST_VALUE", "LAST_VALUE") and order else ""
        sql = f"{fn.lower()}({arg}) OVER ({' '.join(over)}{frame})"
        words = f"{fn}({words_arg})" + (f" per {', '.join(part)}" if part else "") + (f" ordered by {w.get('orderBy')}" if order else "")
        return sql, n, words

    def order(self, spec: Any, rel: _Rel, what: str) -> "tuple[str, list[str]]":
        out, used = [], []
        for o in _list(spec, what, 8):
            if isinstance(o, str):
                desc = o.startswith("-")  # "-col" is the short form of {"column": col, "desc": true}
                col = o[1:] if desc else o
                used.append(rel.need(col, what))
                out.append(_q(col) + (" DESC" if desc else ""))
            elif isinstance(o, dict):
                extra = set(o) - {"column", "desc", "direction"}
                if extra:
                    raise DerivedQueryError(
                        f"{what}: unknown key(s) {', '.join(sorted(extra))} — an entry is \"col\", \"-col\", "
                        f"{{\"column\": c, \"desc\": true}} or {{\"column\": c, \"direction\": \"asc\" | \"desc\"}}")
                desc = o.get("desc")
                if desc is not None and not isinstance(desc, bool):
                    raise DerivedQueryError(f"{what}: desc is true or false, not {desc!r}")
                direction = o.get("direction")
                if direction is not None:
                    d = str(direction).strip().lower()
                    if d not in ("asc", "desc", "ascending", "descending"):
                        raise DerivedQueryError(f"{what}: direction is \"asc\" or \"desc\", not {direction!r}")
                    d_desc = d.startswith("desc")
                    if desc is not None and desc != d_desc:
                        raise DerivedQueryError(f"{what}: desc {desc} contradicts direction {direction!r} — give one")
                    desc = d_desc
                used.append(rel.need(o.get("column"), what))
                out.append(_q(o["column"]) + (" DESC" if desc else ""))
            else:
                raise DerivedQueryError(f"{what}: entries are column names or {{column, desc}}")
        return ", ".join(out), used

    def compile(self) -> Compiled:
        q = self.query
        if not isinstance(q, dict):
            raise DerivedQueryError("query must be an object with steps")
        steps = _list(q.get("steps"), "steps", MAX_STEPS)
        if not steps:
            raise DerivedQueryError(f"steps: 1–{MAX_STEPS} steps are required")
        for i, s in enumerate(steps):
            self.step(s, i)
        out = q.get("output") or steps[-1].get("name")
        if out not in self.steps:
            raise DerivedQueryError(f"output names {out!r}, which is not a step")
        rel = self.steps[out]
        columns = [{"name": c, "definition": d} for c, (_, d) in rel.cols.items()]
        # The output step's own order when it has one (a ranking reads top
        # first), every column after it — the rows come back in one order.
        own = self.orders.get(out) or ""
        order = own + (", " if own else "") + ", ".join(_q(c) for c in rel.cols)
        sql = (f"WITH {', '.join(self.ctes)} "
               f"SELECT *, count(*) OVER () AS __total FROM {_q('s_' + out)} ORDER BY {order} LIMIT {DERIVED_MAX_ROWS}")
        return Compiled(sql=sql, params=self.params, output=out, columns=columns, window=self.window,
                        windows=list(self.windows), edge=self._edge, tables=list(self.tables), join_checks=self.join_checks,
                        size_checks=self.size_checks, paths=self.path_notes, fan_out=self.fan_notes)

    def check_prefix(self) -> str:
        return f"WITH {', '.join(self.ctes)} " if self.ctes else ""


def compile_query(query: dict, catalog: Catalog) -> "tuple[Compiled, _Compiler]":
    comp = _Compiler(query, catalog)
    return comp.compile(), comp


def _jsonable(v: Any) -> Any:
    import numpy as np  # noqa: PLC0415
    import pandas as pd  # noqa: PLC0415

    if v is None or v is pd.NaT:
        return None
    if isinstance(v, pd.Timestamp):
        return v.date().isoformat() if v == v.normalize() else v.isoformat()
    if isinstance(v, np.datetime64):
        return _jsonable(pd.Timestamp(v))
    if isinstance(v, np.generic):
        v = v.item()
    if isinstance(v, float):
        return None if not math.isfinite(v) else round(v, 4)
    if isinstance(v, DateTime):
        return v.date().isoformat() if v.time() == DateTime.min.time() else v.isoformat()
    if isinstance(v, Date):
        return v.isoformat()
    if isinstance(v, (bool, int, str)):
        return v
    try:
        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    return str(v)


def shape_key(query: dict) -> str:
    """A stable hash of the query's SHAPE — names, columns, functions; no values.
    The api-server keys the proposed-metric ledger on the same idea."""
    def strip(x: Any) -> Any:
        if isinstance(x, dict):
            return {k: ("?" if k in ("value", "dateRange", "limit", "offset") else strip(v)) for k, v in sorted(x.items())}
        if isinstance(x, list):
            return [strip(v) for v in x]
        return x
    return hashlib.sha256(repr(strip(query)).encode()).hexdigest()[:12]


def execute(query: dict, catalog: Catalog, run_sql: Callable[[str, list], Any]) -> dict:
    """Compile, check the joins, run. Returns the /data/metric body."""
    compiled, comp = compile_query(query, catalog)
    prefix = comp.check_prefix()
    for desc, check in compiled.join_checks:
        df = run_sql(prefix + check, compiled.params)
        dup = df.iloc[0, 0] if len(df) else 0
        if dup and int(dup) > 0:
            raise DerivedQueryError(
                f"{desc} ({int(dup)} duplicate key rows) — a join must match at most one row per key; "
                "group that side by the key in an earlier step, or add a where on the join (e.g. is_current = true)")
    for desc, check, cap in compiled.size_checks:
        df = run_sql(prefix + check, compiled.params)
        n = df.iloc[0, 0] if len(df) else 0
        if n is not None and int(n) > cap:
            raise DerivedQueryError(f"{desc} ({int(n):,} pairs, the limit is {cap:,})")
    df = run_sql(compiled.sql, compiled.params)
    total = int(df["__total"].iloc[0]) if len(df) else 0
    df = df.drop(columns=["__total"])
    rows = [{c: _jsonable(v) for c, v in zip(df.columns, rec)} for rec in df.itertuples(index=False, name=None)]
    meta = {
        "derived": True,
        "columns": compiled.columns,
        "tables": compiled.tables,
        "shape": shape_key(query),
        "window": compiled.window,
        "rows": total,
    }
    if len(compiled.windows) > 1:
        meta["windows"] = compiled.windows
    if compiled.edge:
        meta["edge"] = compiled.edge
    if compiled.paths:
        meta["paths"] = compiled.paths
    if compiled.fan_out:
        meta["fanOut"] = compiled.fan_out
    if total > len(rows):
        meta["truncated"] = True
        meta["totalRows"] = total
    body: dict = {"status": "ok", "meta": meta}
    numeric = [c for c in df.columns if rows and isinstance(rows[0].get(c), (int, float)) and not isinstance(rows[0].get(c), bool)]
    if len(rows) == 1 and len(df.columns) == 1 and numeric:
        body["value"] = rows[0][df.columns[0]]
    else:
        body["series"] = rows
    return body


def v3_catalog() -> Catalog:
    """The data service's own tables — v3.has_table is the allowlist (in brand
    mode the brand folder only), engine.table_schema the column list."""
    import engine  # noqa: PLC0415
    import v3  # noqa: PLC0415
    import main  # noqa: PLC0415 — the date-column map lives there

    def is_table(t: str) -> bool:
        return isinstance(t, str) and not t.startswith("upload_") and v3.has_table(t)

    return Catalog(
        is_table=is_table,
        relation=engine.relation,
        columns=engine.table_schema,
        date_column=main._metric_date_col_from_cols,
        latest_day=lambda t: main._metric_latest_day(t),
    )
