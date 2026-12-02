"""Read the semantic layer's metric specs out of schema.ts — without Node.

The 186 metric specs (`kind: "simple" | "ratio" | "registry" | ...`) live in
`artifacts/api-server/src/features/ask/semantic-layer/schema.ts` as a plain
TypeScript object literal. The data service never sees that file at runtime
(the api-server POSTs each spec to `/data/metric`), but the DuckDB parity
harness needs the WHOLE list, and a worktree has no `node_modules` to run
`tsx` with (`munim-worktree-env`). So: a small JS-value parser over the
`SEMANTIC_LAYER = { ... }` literal, which is data — no computed keys. What is
NOT a literal there (a `T.foo.value` reference, an interpolated template,
arithmetic such as `T.foo.value / 100`) is READ, never evaluated: it comes
back as an `_Expr` holding its own source text.

Brand folders (MUNIM_BRAND_DIR, 2-Oct-2026) moved the literal to
`BASE_SEMANTIC_LAYER`; `SEMANTIC_LAYER` is now that base passed through the
brand overlay, which is the identity in legacy mode. The base marks what is
true only of the legacy PilotStore universe with two helpers, and this parser
reads them the way legacy mode evaluates them — so what it returns is the
legacy layer, the one the goldens and the parity grid pin:

    legacyOr(legacy, neutral)   -> legacy
    legacyOnly(a, b, ...)       -> [a, b, ...]   (spread into arrays with `...`,
                                                  or `.join("")` into a string)

Any other call is kept as an `_Expr` of its source text.

Used by `scripts/parity.py` and `tests/test_duckdb_parity.py`. Nothing in the
service imports it; it is a development tool, not part of the request path.

    python scripts/schema_specs.py            # summary counts
    python scripts/schema_specs.py --json out.json
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parent.parent.parent
SCHEMA_TS = Path(
    os.getenv(
        "SEMANTIC_SCHEMA_TS",
        str(_REPO / "artifacts" / "api-server" / "src" / "features" / "ask" / "semantic-layer" / "schema.ts"),
    )
)


class _Expr(str):
    """Anything that was not a literal, kept as its source text: an identifier
    or member expression (`T.foo`), an interpolated template, or arithmetic
    between atoms (`T.foo.value / 100`, `100 - T.bar.value`).

    Subclasses str so a stray one in a spec is still comparable and printable,
    but `is_literal()` below can tell it apart.
    """


def _is_string_literal(value) -> bool:
    # `_Expr` IS a str; joining one to a string with `+` would hand back a
    # plain str and the expression would read as a literal from then on.
    return isinstance(value, str) and not isinstance(value, _Expr)


def is_literal(value) -> bool:
    if isinstance(value, _Expr):
        return False
    if isinstance(value, dict):
        return all(is_literal(v) for v in value.values())
    if isinstance(value, list):
        return all(is_literal(v) for v in value)
    return True


class _Parser:
    """Just enough JavaScript to read an object literal made only of data."""

    def __init__(self, text: str, pos: int = 0):
        self.s = text
        self.i = pos

    # ── lexing helpers ────────────────────────────────────────────────────
    def _skip(self) -> None:
        s, n = self.s, len(self.s)
        while self.i < n:
            c = s[self.i]
            if c in " \t\r\n":
                self.i += 1
            elif s.startswith("//", self.i):
                j = s.find("\n", self.i)
                self.i = n if j < 0 else j + 1
            elif s.startswith("/*", self.i):
                j = s.find("*/", self.i)
                self.i = n if j < 0 else j + 2
            else:
                return

    def _string(self) -> str:
        quote = self.s[self.i]
        self.i += 1
        out = []
        while True:
            c = self.s[self.i]
            if c == "\\":
                nxt = self.s[self.i + 1]
                out.append(
                    {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "0": "\0"}.get(nxt, nxt)
                )
                self.i += 2
                continue
            if c == quote:
                self.i += 1
                return "".join(out)
            out.append(c)
            self.i += 1

    _NUM = re.compile(r"-?(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)")
    _IDENT = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*")

    # `**` first: it must not be read as two `*`.
    _BINARY_OPS = ("**", "+", "-", "*", "/", "%")

    def _binary_op(self) -> str | None:
        """The arithmetic operator at the cursor, or None. Called after
        `_skip()`, so a `/` here is a division — `//` and `/*` are comments
        and are already behind the cursor."""
        for op in self._BINARY_OPS:
            if self.s.startswith(op, self.i):
                return op
        return None

    # ── values ────────────────────────────────────────────────────────────
    def value(self):
        out = self._atom()
        while True:
            self._skip()
            op = self._binary_op() if self.i < len(self.s) else None
            if op is None:
                return out
            self.i += len(op)
            rhs = self._atom()
            if op == "+" and _is_string_literal(out) and _is_string_literal(rhs):
                # Long prose in this file is written as "a" + "b" across lines.
                out = out + rhs
            else:
                # Arithmetic is read, not evaluated: the source text in order,
                # so operator precedence never has to be decided here.
                out = _Expr(f"{out} {op} {rhs}")

    def _atom(self):
        self._skip()
        c = self.s[self.i]
        if c == "{":
            return self.obj()
        if c == "[":
            return self.arr()
        if c in "\"'":
            return self._string()
        if c == "(":
            self.i += 1
            inner = self.value()
            self._skip()
            if self.s[self.i] != ")":
                raise ValueError(f"expected ')' at {self.i}: {self.s[self.i:self.i + 40]!r}")
            self.i += 1
            return _Expr(f"({inner})") if isinstance(inner, _Expr) else inner
        if c == "`":
            # Template literal. Interpolation would make it an expression;
            # nothing under SEMANTIC_LAYER uses one, so keep it simple.
            j = self.s.index("`", self.i + 1)
            raw = self.s[self.i + 1 : j]
            self.i = j + 1
            return _Expr(raw) if "${" in raw else raw
        m = self._NUM.match(self.s, self.i)
        if m:
            self.i = m.end()
            txt = m.group(0).replace("_", "")
            return float(txt) if ("." in txt or "e" in txt or "E" in txt) else int(txt, 0)
        if c in "-+":
            # unary sign on something that is not a number literal: `-T.foo`
            self.i += 1
            return _Expr(f"{c}{self._atom()}")
        m = self._IDENT.match(self.s, self.i)
        if m:
            self.i = m.end()
            word = m.group(0)
            if word == "true":
                return True
            if word == "false":
                return False
            if word in ("null", "undefined"):
                return None
            if self._peek() == "(":
                return self._postfix(self._call(word))
            return _Expr(word)
        raise ValueError(f"unparsable value at {self.i}: {self.s[self.i:self.i + 40]!r}")

    # ── calls (the legacy-overlay helpers) ────────────────────────────────
    def _peek(self) -> str:
        self._skip()
        return self.s[self.i] if self.i < len(self.s) else ""

    def _args(self) -> list:
        self.i += 1  # (
        args = []
        while True:
            self._skip()
            if self.s[self.i] == ")":
                self.i += 1
                return args
            args.append(self.value())
            self._skip()
            if self.s[self.i] == ",":
                self.i += 1

    def _call(self, name: str):
        """`legacyOr` / `legacyOnly` as legacy mode evaluates them; any other call
        is read, not evaluated."""
        args = self._args()
        if name == "legacyOr" and len(args) == 2:
            return args[0]
        if name == "legacyOnly":
            return list(args)
        return _Expr(f"{name}({', '.join(str(a) for a in args)})")

    def _postfix(self, value):
        """`.join("")` on a legacyOnly() list (prose appended to a string)."""
        while self._peek() == "." and self.s.startswith(".join(", self.i):
            self.i += len(".join")
            args = self._args()
            sep = args[0] if args else ","
            if isinstance(value, list) and all(_is_string_literal(v) for v in value) and _is_string_literal(sep):
                value = sep.join(value)
            else:
                value = _Expr(f"{value}.join({sep!r})")
        return value

    def arr(self) -> list:
        self.i += 1  # [
        out = []
        while True:
            self._skip()
            if self.s[self.i] == "]":
                self.i += 1
                return out
            if self.s.startswith("...", self.i):
                self.i += 3
                spread = self.value()
                if isinstance(spread, list):
                    out.extend(spread)
                else:
                    out.append(_Expr(f"...{spread}"))
            else:
                out.append(self.value())
            self._skip()
            if self.s[self.i] == ",":
                self.i += 1

    def obj(self) -> dict:
        self.i += 1  # {
        out: dict = {}
        while True:
            self._skip()
            c = self.s[self.i]
            if c == "}":
                self.i += 1
                return out
            if c in "\"'":
                key = self._string()
            elif c == "[":
                # computed key — not used in this file, but do not silently
                # mis-parse one if it ever appears
                raise ValueError(f"computed key at {self.i}")
            else:
                m = self._IDENT.match(self.s, self.i)
                if not m:
                    raise ValueError(f"unparsable key at {self.i}: {self.s[self.i:self.i + 40]!r}")
                key = m.group(0)
                self.i = m.end()
            self._skip()
            assert self.s[self.i] == ":", f"expected ':' at {self.i}"
            self.i += 1
            out[key] = self.value()
            self._skip()
            if self.s[self.i] == ",":
                self.i += 1


def _parse_const(text: str, name: str):
    m = re.search(rf"export const {re.escape(name)}\s*(?::[^=]*)?=\s*", text)
    if not m:
        raise ValueError(f"{name} not found in schema.ts")
    return _Parser(text, m.end()).value()


def load_semantic_layer(path: Path | None = None) -> dict:
    """The legacy semantic layer: the `SEMANTIC_LAYER` literal, or — since brand
    folders — the `BASE_SEMANTIC_LAYER` literal it is built from (the brand
    overlay is the identity in legacy mode; see the module docstring)."""
    text = (path or SCHEMA_TS).read_text(encoding="utf-8")
    layer = _parse_const(text, "SEMANTIC_LAYER")
    if isinstance(layer, dict):
        return layer
    m = re.search(r"(?:export )?const BASE_SEMANTIC_LAYER\s*(?::[^=]*)?=\s*", text)
    if not m:
        raise ValueError("SEMANTIC_LAYER is not a literal and there is no BASE_SEMANTIC_LAYER in schema.ts")
    return _Parser(text, m.end()).value()


def load_specs(path: Path | None = None) -> list[dict]:
    """One entry per declared metric:

        {semanticTable, name, spec, dimensions, dateColumn, realSource}

    `dimensions` is the semantic table's declared groupBy list — what the
    parity grid sweeps.
    """
    layer = load_semantic_layer(path)
    out: list[dict] = []
    for key, table in (layer.get("tables") or {}).items():
        dims = [d for d in (table.get("dimensions") or []) if isinstance(d, str)]
        for metric in table.get("metrics") or []:
            spec = metric.get("spec")
            if not isinstance(spec, dict):
                continue
            out.append(
                {
                    "semanticTable": key,
                    "name": metric.get("name"),
                    "spec": spec,
                    "dimensions": dims,
                    "dateColumn": table.get("dateColumn"),
                    "realSource": table.get("realSource"),
                }
            )
    return out


def main() -> None:
    import argparse
    from collections import Counter

    ap = argparse.ArgumentParser()
    ap.add_argument("--json", help="write the extracted specs to this file")
    args = ap.parse_args()

    specs = load_specs()
    kinds = Counter(s["spec"].get("kind") for s in specs)
    print(f"{SCHEMA_TS}")
    print(f"{len(specs)} metrics across {len({s['semanticTable'] for s in specs})} semantic tables")
    for kind, n in kinds.most_common():
        print(f"  {kind:<16} {n}")
    bad = [s["name"] for s in specs if not is_literal(s["spec"])]
    if bad:
        print(f"  NON-LITERAL specs (parser could not fully read): {bad}")
    if args.json:
        Path(args.json).write_text(json.dumps(specs, indent=2), encoding="utf-8")
        print(f"wrote {args.json}")


if __name__ == "__main__":
    main()
