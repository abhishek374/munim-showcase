"""Golden bodies and a golden metric grid — the regression gate that replaces
the two-engine parity harness.

While both engines existed, "is the answer right?" was answered by running the
question twice and comparing (scripts/parity.py, webflow_parity.py,
board_parity.py). With the pandas engine retired there is no second engine to
compare against, so the reference answers are COMMITTED instead: 48 board
catalog bodies captured byte for byte, and a 60-call metric grid captured
value for value, both from the last dual-engine build (dev @ 5df0e72).

    python scripts/goldens.py --capture     # rewrite the fixtures (rare)
    python scripts/goldens.py --check       # recompute and compare

`tests/test_goldens.py` is the same check as a test. Anything that changes a
number has to change a fixture in the same commit, and that diff is the
review.

The 60 calls are STORED, not re-derived: a stride sample of the full spec grid
is only deterministic while schema.ts is, and a fixture whose questions move
when the semantic layer grows is not a regression gate.

Run from artifacts/data-service.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SERVICE = _HERE.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_HERE))

FIXTURES = _SERVICE / "tests" / "fixtures"
# The bodies go in gzipped (4.9 MB -> 0.74 MB); the digest beside them is the
# part a reviewer reads, and a body diff without a digest diff is impossible.
BODIES_PATH = FIXTURES / "golden-catalog-bodies.json.gz"
DIGEST_PATH = FIXTURES / "golden-catalog-digest.json"
GRID_PATH = FIXTURES / "golden-metric-grid.json"
REGISTRY_PATH = FIXTURES / "golden-registry-grid.json"
COMPILER_PATH = FIXTURES / "golden-compiler-cases.json"

GRID_SIZE = 60

# The registry grid `scripts/board_parity.py` and `scripts/webflow_parity.py`
# used to run under both engines and compare: every metric_registry entry, no
# dimension and then each declared param as a dimension, over three windows.
REGISTRY_DATE_RANGES = [None, {"lastNDays": 7}, {"lastNDays": 30}]


# ── catalog bodies ───────────────────────────────────────────────────────────
def catalog_endpoints() -> list:
    import comparison

    return comparison.catalog_endpoints()


def collect_bodies() -> dict:
    """{endpoint: response text} for all 48, in-process through TestClient —
    the same pass `board_parity.frame_pass` made, minus the second engine."""
    import os

    os.chdir(_SERVICE)
    from fastapi.testclient import TestClient

    import main

    client = TestClient(main.app)
    out = {}
    for key in catalog_endpoints():
        r = client.get("/data/v3/" + key)
        out[key] = {"status": r.status_code, "body": r.text}
    return out


# ── the metric grid ──────────────────────────────────────────────────────────
def build_sample_calls() -> list:
    """A 60-call stride sample of the full spec grid — run ONCE, at capture
    time; the calls themselves are what gets committed."""
    import os

    os.chdir(_SERVICE)
    import main
    import comparison as parity
    from schema_specs import load_specs

    entries = load_specs()
    table_date_col = {}
    for entry in entries:
        for t in parity._tables(entry["spec"]):
            if t and t not in table_date_col:
                try:
                    table_date_col[t] = main._metric_date_col_from_cols(
                        t, main._metric_table_columns(t))
                except Exception:
                    table_date_col[t] = None
    calls = parity.build_grid(entries, table_date_col, parity.wide_dimensions(entries))
    if len(calls) <= GRID_SIZE:
        return calls
    stride = len(calls) / GRID_SIZE
    return [calls[int(i * stride)] for i in range(GRID_SIZE)]


def run_calls(calls: list) -> list:
    import os

    os.chdir(_SERVICE)
    import main
    import comparison as parity

    out = []
    for call in calls:
        try:
            value, error = main._run_spec(
                call["spec"], call["dimension"], [], call["dateRange"]), None
        except Exception as e:
            value, error = None, f"{type(e).__name__}: {e}"
        out.append({"metric": call["metric"], "label": call["label"],
                    "value": parity.digest(value), "error": error})
    return out


# ── the compiler-feature cases ───────────────────────────────────────────────
# One call per thing metric_sql.py has to get right — plain scalar, each
# aggregation, a grouped dimension, the derived `month`, a row-subset virtual
# dimension (channel), a derived one (customer_type), a windowed and an offset
# window, a preAggregate, sameWeekdayWindowDays with and without the occasion
# exclusion, baselineWindow, a ratio, an `in` filter, a nullable integer
# dimension, a timestamp-grain date column, a one-hop join.
#
# `scripts/parity.py` used to run each of these on both engines and compare.
# The list survived the harness because the COVERAGE is the value: a compiler
# change that breaks one of these fails on a named feature rather than
# somewhere in a board body.
TRADING = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM",
           "column": "net_sales_inr", "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}
SESSIONS = {"kind": "simple", "table": "fact_web_event", "aggregation": "COUNT_DISTINCT",
            "column": "munim_session_id",
            "filters": [{"column": "event_name", "op": "eq", "value": "session_start"}]}

# (label, spec, dimension, filters, dateRange)
CASES = [
    ("scalar", TRADING, [], [], None),
    ("scalar/last7d", TRADING, [], [], {"lastNDays": 7}),
    ("scalar/offset7", TRADING, [], [], {"lastNDays": 7, "offsetDays": 7}),
    ("scalar/mtd", TRADING, [], [], {"mtd": True}),
    ("by store_id", TRADING, ["store_id"], [], {"lastNDays": 28}),
    ("by date", TRADING, ["date"], [], {"lastNDays": 5}),
    ("by month", TRADING, ["month"], [], None),
    ("by virtual channel", {**TRADING, "filters": [{"column": "grain_level", "op": "eq", "value": "channel"}]},
     ["channel"], [], {"lastNDays": 7}),
    ("call filter", TRADING, [], [{"column": "store_id", "op": "eq", "value": "s1"}], {"lastNDays": 28}),
    ("AVG", {**TRADING, "aggregation": "AVG"}, ["store_id"], [], {"lastNDays": 28}),
    ("MEDIAN", {**TRADING, "aggregation": "MEDIAN"}, [], [], {"lastNDays": 28}),
    ("MAX", {**TRADING, "aggregation": "MAX"}, ["store_id"], [], {"lastNDays": 28}),
    ("COUNT", {**TRADING, "aggregation": "COUNT"}, [], [], {"lastNDays": 28}),
    ("preAggregate+MEDIAN", {**TRADING, "aggregation": "MEDIAN",
                             "preAggregate": {"groupBy": ["date"], "aggregation": "SUM"}}, [], [], {"lastNDays": 28}),
    ("sameWeekday28", {**TRADING, "aggregation": "MEDIAN",
                       "preAggregate": {"groupBy": ["date"], "aggregation": "SUM"},
                       "sameWeekdayWindowDays": 28}, [], [], None),
    ("sameWeekday28 grouped", {**TRADING, "aggregation": "MEDIAN",
                               "preAggregate": {"groupBy": ["date"], "aggregation": "SUM"},
                               "sameWeekdayWindowDays": 28}, ["store_id"], [], None),
    ("sameWeekday28 +occasions", {**TRADING, "aggregation": "MEDIAN", "includeOccasionDays": True,
                                  "preAggregate": {"groupBy": ["date"], "aggregation": "SUM"},
                                  "sameWeekdayWindowDays": 28}, [], [], None),
    ("baselineWindow=7", {**TRADING, "baselineWindow": 7}, [], [], {"lastNDays": 7}),
    ("baselineWindow=7 grouped", {**TRADING, "baselineWindow": 7}, ["store_id"], [], {"lastNDays": 7}),
    ("ratio", {"kind": "ratio", "numerator": TRADING,
               "denominator": {**TRADING, "column": "bills"}}, ["store_id"], [], {"lastNDays": 28}),
    ("sessions by device", SESSIONS, ["device_type"], [], {"lastNDays": 7}),
    ("events count", {"kind": "simple", "table": "fact_web_event", "aggregation": "COUNT", "column": "event_id"},
     ["utm_source"], [], {"lastNDays": 28}),
    ("nullable int dimension", {"kind": "simple", "table": "fact_web_event", "aggregation": "COUNT",
                                "column": "event_id"}, ["payment_attempt_number"], [], {"lastNDays": 28}),
    ("gte filter", {"kind": "simple", "table": "fact_web_event", "aggregation": "COUNT", "column": "event_id",
                    "filters": [{"column": "payment_attempt_number", "op": "gte", "value": 2}]}, [], [], {"lastNDays": 28}),
    ("customer_type", {"kind": "simple", "table": "customer_visits", "aggregation": "SUM", "column": "sales"},
     ["customer_type"], [], {"lastNDays": 30}),
    ("order lines", {"kind": "simple", "table": "fact_order_line", "aggregation": "SUM", "column": "net_sales_inr"},
     ["sales_channel"], [], {"lastNDays": 28}),
    ("returns", {"kind": "simple", "table": "fact_returns", "aggregation": "SUM", "column": "refund_value_inr"},
     ["reason_code"], [], {"lastNDays": 28}),
    ("in filter", {"kind": "simple", "table": "fact_price_change", "aggregation": "COUNT", "column": "price_change_id",
                   "filters": [{"column": "reason", "op": "in", "value": ["markdown", "cost_increase"]}]},
     ["price_type"], [], {"lastNDays": 90}),
    ("timestamp date column", {"kind": "simple", "table": "fact_site_probe_minute", "aggregation": "AVG",
                               "column": "response_time_ms"}, ["probe_type"], [], {"lastNDays": 7}),
    ("event items", {"kind": "simple", "table": "fact_web_event_item", "aggregation": "SUM", "column": "line_value",
                     "filters": [{"column": "item_action", "op": "eq", "value": "purchase"}]}, ["sku_id"], [], None),
    ("hourly", {"kind": "simple", "table": "agg_trading_hour", "aggregation": "SUM", "column": "net_sales_inr",
                "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}, ["hour"], [], {"lastNDays": 7}),
    ("boolean dimension", {"kind": "simple", "table": "agg_inventory_day", "aggregation": "SUM",
                           "column": "stock_value_inr"}, ["is_perishable"], [], None),
]

# The two shapes that used to be the compiler's standing refusal — "table is
# not a single Parquet file" was 190 of the 253 executor fallbacks on 8-Sep,
# and the only reason the pandas path could not be deleted. A derived table is
# a DuckDB view (campaign_send) or a registered frame; a CSV dimension is a
# registered frame. Both answer in SQL now, so the case list moved here, to
# the side that must NOT record a fallback. business_targets is a CSV with no
# date column, so it is asked without a window.
FORMERLY_UNCOMPILABLE = [
    ("derived table (SQL view)",
     {"kind": "simple", "table": "campaign_send", "aggregation": "SUM", "column": "converted"},
     [], [], {"lastNDays": 28}),
    ("derived table (registered frame)",
     {"kind": "simple", "table": "agg_customer_week", "aggregation": "MAX", "column": "active_loyalty_base"},
     [], [], None),
    ("csv table",
     {"kind": "simple", "table": "business_targets", "aggregation": "SUM", "column": "value"},
     [], [], None),
]


# The one-hop join, which the compiler never used to attempt at all.
JOIN_CASES = [
    ("join dim_sku category",
     {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"},
     ["category"], [], {"lastNDays": 7},
     {"table": "dim_sku", "on": "sku_id", "select": ["category"]}),
    ("join dim_store zone",
     {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"},
     ["zone"], [], {"lastNDays": 28},
     {"table": "dim_store", "on": "store_id", "select": ["zone"]}),
    ("join dim_date occasion_phase",
     {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "net_sales_inr"},
     ["occasion_phase"], [], {"lastNDays": 90},
     {"table": "dim_date", "on": "date", "select": ["occasion_phase"]}),
    # 2-Oct-2026: the product grain (a SKU is a variant) and a customer's first-order facts
    ("join dim_sku product_title",
     {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "net_sales_inr"},
     ["product_title"], [], {"lastNDays": 30},
     {"table": "dim_sku", "on": "sku_id", "select": ["product_title"]}),
    ("join customer_facts first_order_category",
     {"kind": "simple", "table": "sales_line", "aggregation": "COUNT_DISTINCT", "column": "customer_id"},
     ["first_order_category"], [], {"lastNDays": 7},
     {"table": "customer_facts", "on": "customer_id", "select": ["first_order_category"]}),
]

COMPILER_CASES = ([(label, spec, dims, filters, dr, None)
                   for label, spec, dims, filters, dr in CASES + FORMERLY_UNCOMPILABLE]
                  + list(JOIN_CASES))


def run_compiler_cases() -> list:
    import os

    os.chdir(_SERVICE)
    import engine
    import main
    import comparison as parity

    out = []
    for label, spec, dims, filters, dr, join in COMPILER_CASES:
        engine.reset_fallbacks()
        try:
            value = main._run_spec(spec, dims, filters, dr, join=join)
            error = None
        except Exception as e:
            value, error = None, f"{type(e).__name__}: {getattr(e, 'detail', None) or e}"
        out.append({"label": label, "value": parity.digest(value), "error": error,
                    "fallbacks": engine.fallbacks()})
    return out


def check_compiler() -> list:
    import comparison as parity

    fixture = json.loads(COMPILER_PATH.read_text(encoding="utf-8"))
    live = run_compiler_cases()
    bad = []
    for want, got in zip(fixture["results"], live):
        where = want["label"]
        if got["fallbacks"]:
            bad.append(f"{where}: recorded a fallback {got['fallbacks']}")
        if (want["error"] or None) != (got["error"] or None):
            bad.append(f"{where}: error {got['error']!r} vs golden {want['error']!r}")
            continue
        status, detail = parity.compare(want["value"], got["value"])
        if status == "diff":
            bad.append(f"{where}: {detail}")
    return bad


# ── the registry grid ────────────────────────────────────────────────────────
def build_registry_calls() -> list:
    """Every metric_registry entry over the same grid the two-engine harness
    swept: no dimension, then each declared param as a dimension, times three
    windows. An entry that RAISES must raise the same way — the error string
    is part of the golden."""
    import os

    os.chdir(_SERVICE)
    import metric_registry

    calls = []
    for name, entry in sorted(metric_registry.REGISTRY.items()):
        if entry.get("fn") is None:
            continue
        for dim in [None] + [[p] for p in (entry.get("params") or [])]:
            for dr in REGISTRY_DATE_RANGES:
                calls.append({"metric": name, "dimension": dim, "dateRange": dr,
                              "label": f"{dim or '-'} / {dr or 'all'}"})
    return calls


def run_registry_calls(calls: list) -> list:
    import os

    os.chdir(_SERVICE)
    import metric_registry
    import comparison as parity

    out = []
    for call in calls:
        try:
            value, err = metric_registry.run(call["metric"], call["dimension"], None,
                                             call["dateRange"])
            error = err
        except Exception as e:
            value, error = None, f"{type(e).__name__}: {getattr(e, 'detail', None) or e}"
        out.append({"metric": call["metric"], "label": call["label"],
                    "value": parity.digest(value), "error": error})
    return out


def check_registry() -> list:
    import comparison as parity

    fixture = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
    live = run_registry_calls(fixture["calls"])
    bad = []
    for want, got in zip(fixture["results"], live):
        where = f"{want['metric']} [{want['label']}]"
        if (want["error"] or None) != (got["error"] or None):
            bad.append(f"{where}: error {got['error']!r} vs golden {want['error']!r}")
            continue
        status, detail = parity.compare(want["value"], got["value"])
        if status == "diff":
            bad.append(f"{where}: {detail}")
    return bad


# ── capture / check ──────────────────────────────────────────────────────────
def _digest(bodies: dict) -> dict:
    return {
        key: {"status": v["status"], "bytes": len(v["body"].encode("utf-8")),
              "sha256": hashlib.sha256(v["body"].encode("utf-8")).hexdigest()}
        for key, v in sorted(bodies.items())
    }


def _read_bodies() -> dict:
    with gzip.open(BODIES_PATH, "rt", encoding="utf-8") as fh:
        return json.load(fh)


def capture() -> None:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    bodies = collect_bodies()
    payload = json.dumps(bodies, indent=1, sort_keys=True, default=str) + "\n"
    # mtime=0: a re-capture that changes nothing must produce no git diff.
    with gzip.GzipFile(BODIES_PATH, "wb", compresslevel=9, mtime=0) as fh:
        fh.write(payload.encode("utf-8"))
    DIGEST_PATH.write_text(json.dumps(_digest(bodies), indent=1, sort_keys=True) + "\n",
                           encoding="utf-8")
    print(f"captured {len(bodies)} catalog bodies -> {BODIES_PATH.name}")
    calls = build_sample_calls()
    results = run_calls(calls)
    GRID_PATH.write_text(
        json.dumps({"calls": calls, "results": results}, indent=1, sort_keys=True, default=str) + "\n",
        encoding="utf-8")
    print(f"captured {len(results)} metric-grid answers -> {GRID_PATH.name}")
    reg_calls = build_registry_calls()
    reg_results = run_registry_calls(reg_calls)
    REGISTRY_PATH.write_text(
        json.dumps({"calls": reg_calls, "results": reg_results}, indent=1, sort_keys=True,
                   default=str) + "\n",
        encoding="utf-8")
    print(f"captured {len(reg_results)} registry-grid answers -> {REGISTRY_PATH.name}")
    comp = run_compiler_cases()
    COMPILER_PATH.write_text(
        json.dumps({"results": comp}, indent=1, sort_keys=True, default=str) + "\n",
        encoding="utf-8")
    print(f"captured {len(comp)} compiler-feature answers -> {COMPILER_PATH.name}")


def check_bodies() -> list:
    """[] when every body is byte-identical to its golden, else the failures."""
    golden = _read_bodies()
    live = collect_bodies()
    bad = []
    for key, want in sorted(golden.items()):
        got = live.get(key)
        if got is None:
            bad.append(f"{key}: endpoint no longer served")
        elif got["status"] != want["status"]:
            bad.append(f"{key}: status {got['status']} vs golden {want['status']}")
        elif got["body"] != want["body"]:
            bad.append(f"{key}: body differs ({_first_diff(want['body'], got['body'])})")
    for key in sorted(set(live) - set(golden)):
        bad.append(f"{key}: new endpoint with no golden — re-capture")
    return bad


def check_grid() -> list:
    import comparison as parity

    fixture = json.loads(GRID_PATH.read_text(encoding="utf-8"))
    live = run_calls(fixture["calls"])
    bad = []
    for want, got in zip(fixture["results"], live):
        where = f"{want['metric']} [{want['label']}]"
        if (want["error"] or None) != (got["error"] or None):
            bad.append(f"{where}: error {got['error']!r} vs golden {want['error']!r}")
            continue
        status, detail = parity.compare(want["value"], got["value"])
        if status == "diff":
            bad.append(f"{where}: {detail}")
    return bad


def _first_diff(a: str, b: str) -> str:
    for i, (x, y) in enumerate(zip(a, b)):
        if x != y:
            return f"at byte {i}: {a[max(0, i - 40):i + 40]!r} vs {b[max(0, i - 40):i + 40]!r}"
    return f"length {len(a)} vs {len(b)}"


def main_cli() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--capture", action="store_true")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.capture:
        capture()
        return
    failures = check_bodies() + check_grid() + check_registry() + check_compiler()
    for f in failures:
        print("MISMATCH " + f)
    print(f"{len(failures)} mismatch(es)")
    raise SystemExit(1 if failures else 0)


if __name__ == "__main__":
    main_cli()
