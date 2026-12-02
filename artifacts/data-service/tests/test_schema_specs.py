"""`scripts/schema_specs.py` must be able to read the schema.ts that is
actually in the tree.

It is a development tool, not part of the request path — which is exactly why
nothing noticed when it stopped working. `anomalyProfile: { ..., target:
T.website_conversion_rate_min_pct.value / 100 }` landed in SEMANTIC_LAYER with
the anomaly gate (860ff22a); the parser read `+` between atoms and nothing
else, so `load_semantic_layer()` raised `unparsable key ... '/ 100 }'` and
took `goldens.py --capture` (build_sample_calls → load_specs) down with it.
Found 27-Sep-2026, weeks later, by somebody who needed to re-capture.

So the first test here parses the REAL file: the next construct the parser
cannot read fails in the test run, not at capture time.

Run from artifacts/data-service:
    python -m pytest tests/test_schema_specs.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_SERVICE / "scripts"))

import schema_specs  # noqa: E402
from schema_specs import _Expr, _Parser, is_literal  # noqa: E402


def _parse(src: str):
    return _Parser(src).value()


# ── the real file ────────────────────────────────────────────────────────────
def test_real_schema_ts_parses():
    layer = schema_specs.load_semantic_layer()
    tables = layer.get("tables") or {}
    assert tables, "SEMANTIC_LAYER.tables came back empty"
    for key, table in tables.items():
        assert isinstance(table.get("metrics"), list), f"{key}: metrics is not a list"


def test_real_schema_ts_specs_are_all_literal():
    """What the goldens grid and the parity sweep hand to `_run_spec` is the
    spec — so a spec the parser could only read as an expression is a call
    that cannot be made. Expressions elsewhere on a metric (a baselineRule
    template, an anomalyProfile target) are fine."""
    specs = schema_specs.load_specs()
    assert len(specs) > 100
    kinds = {s["spec"].get("kind") for s in specs}
    assert {"simple", "ratio", "registry"} <= kinds
    assert [s["name"] for s in specs if not is_literal(s["spec"])] == []


def test_real_schema_ts_arithmetic_is_read_as_an_expression():
    """The line that broke the parser, read back: present, an `_Expr`, and
    carrying its own source text rather than a number somebody computed."""
    metrics = schema_specs.load_semantic_layer()["tables"]["fact_web_event"]["metrics"]
    conversion = next(m for m in metrics if m["name"] == "website_conversion_rate")
    target = conversion["anomalyProfile"]["target"]
    assert isinstance(target, _Expr)
    assert target == "T.website_conversion_rate_min_pct.value / 100"
    assert not is_literal(conversion["anomalyProfile"])
    # the literals beside it are still literals
    assert conversion["anomalyProfile"]["kind"] == "rate"
    assert is_literal(conversion["spec"])


# ── the grammar, case by case ────────────────────────────────────────────────
@pytest.mark.parametrize("src, text", [
    ("T.a.value / 100", "T.a.value / 100"),
    ("100 - T.a.value", "100 - T.a.value"),
    ("T.a.value * 2", "T.a.value * 2"),
    ("T.a.value % 7", "T.a.value % 7"),
    ("T.a.value ** 2", "T.a.value ** 2"),
    ("T.a.value / 100 + 1", "T.a.value / 100 + 1"),
    ("T.a.value/100", "T.a.value / 100"),
    ("(T.a.value - T.b.value) / 100", "(T.a.value - T.b.value) / 100"),
    ("-T.a.value", "-T.a.value"),
    ("60 * 60", "60 * 60"),
])
def test_binary_arithmetic_is_an_expr_not_a_value(src, text):
    out = _parse(src)
    assert isinstance(out, _Expr)
    assert out == text
    assert not is_literal(out)


def test_arithmetic_inside_an_object_does_not_eat_the_next_key():
    out = _parse('{ kind: "rate", target: T.a.value / 100, sliceBy: ["device_type"] }')
    assert out["kind"] == "rate"
    assert out["target"] == "T.a.value / 100" and isinstance(out["target"], _Expr)
    assert out["sliceBy"] == ["device_type"]


def test_a_slash_that_starts_a_comment_is_still_a_comment():
    out = _parse("""{
        a: 1, // not a division
        b: T.x.value /* nor this */ / 100,
        c: 2 /* trailing */
    }""")
    assert out["a"] == 1 and out["c"] == 2
    assert out["b"] == "T.x.value / 100" and isinstance(out["b"], _Expr)


def test_literals_are_unchanged():
    out = _parse('{ n: -2, f: 1.5, neg: [-1, -0.5], s: "a" + "b" +\n "c", t: true, z: null }')
    assert out == {"n": -2, "f": 1.5, "neg": [-1, -0.5], "s": "abc", "t": True, "z": None}
    assert is_literal(out)


def test_string_plus_expression_stays_an_expression():
    """`_Expr` is a str, so `"a" + T.b` joined as strings would come back a
    plain str and read as a literal."""
    out = _parse('"at least " + T.floor.value')
    assert isinstance(out, _Expr)
    assert not is_literal(out)


def test_interpolated_template_with_arithmetic_is_one_expression():
    out = _parse("{ rule: `target ≥${100 - T.a.value}%`, next: 1 }")
    assert isinstance(out["rule"], _Expr)
    assert out["next"] == 1


def test_what_it_cannot_read_still_fails_loudly():
    with pytest.raises(ValueError):
        _parse("{ a: @ }")
