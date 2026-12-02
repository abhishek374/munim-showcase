"""Estimate a GraphQL document's *requested* cost the way Shopify does, offline.

Shopify rejects a single query whose requested cost exceeds 1,000 points
(MAX_COST_EXCEEDED) and charges the bucket by it, so page sizes are chosen from this
estimate, the fixture store enforces it, and a test pins every document under the cap.

Shopify's documented rules (shopify.dev/docs/api/usage/limits#cost-calculation):
scalars and enums 0, objects 1, a connection 2 + first x (cost of one node), a
mutation 10. Nested connections multiply, which is why `orders(first: 100)` with
`lineItems(first: 50)` is impossible. Inline fragments are summed (conservative: only
one member of a union is ever returned). `pageInfo` is part of the connection's 2.
"""
from __future__ import annotations

import re
from typing import Any

MAX_QUERY_COST = 1000
_TOKEN = re.compile(r'"(?:[^"\\]|\\.)*"|\.\.\.|[{}():,!\[\]=@$]|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*')
# Selections that are plumbing, not objects: `edges` is free, `node`/`nodes` cost 1 each.
_FREE = {"edges", "pageInfo", "__typename"}


def _tokens(doc: str) -> list[str]:
    doc = re.sub(r"#[^\n]*", "", doc)
    return _TOKEN.findall(doc)


class _Parser:
    def __init__(self, doc: str, variables: dict[str, Any]):
        self.t = _tokens(doc)
        self.i = 0
        self.vars = variables or {}

    def peek(self) -> str | None:
        return self.t[self.i] if self.i < len(self.t) else None

    def take(self) -> str:
        tok = self.t[self.i]
        self.i += 1
        return tok

    def args(self) -> dict[str, Any]:
        """Parse `( name: value, ... )`, keeping first/last as ints."""
        out: dict[str, Any] = {}
        depth = 0
        name = None
        while True:
            tok = self.take()
            if tok == "(":
                depth += 1
                continue
            if tok == ")":
                depth -= 1
                if depth == 0:
                    return out
                continue
            if depth == 1 and self.peek() == ":" and name is None:
                name = tok
                self.take()
                val = self.take()
                if val == "$":
                    val = self.vars.get(self.take())
                elif val in ("[", "{"):
                    # skip a list / object literal
                    close = "]" if val == "[" else "}"
                    nest = 1
                    while nest:
                        x = self.take()
                        nest += x == val
                        nest -= x == close
                    val = None
                out[name] = val
                name = None

    def selection_cost(self) -> int:
        """Cost of a `{ ... }` selection set (the opening brace is next)."""
        assert self.take() == "{"
        total = 0
        while self.peek() != "}":
            tok = self.take()
            if tok == "...":
                if self.peek() == "on":
                    self.take()
                    self.take()                     # type name
                total += self.selection_cost() if self.peek() == "{" else 0
                continue
            field = tok
            if self.peek() == ":":                  # alias
                self.take()
                field = self.take()
            args = self.args() if self.peek() == "(" else {}
            while self.peek() == "@":               # directives
                self.take()
                self.take()
                if self.peek() == "(":
                    self.args()
            if self.peek() != "{":
                continue                            # scalar / enum
            inner = self.selection_cost()
            n = args.get("first") or args.get("last")
            if field in _FREE and field != "pageInfo":
                total += inner
            elif field == "pageInfo":
                pass
            elif n is not None:
                try:
                    n = int(n)
                except (TypeError, ValueError):
                    n = 1
                total += 2 + n * inner
            else:
                total += 1 + inner
        self.take()
        return total


def requested_cost(doc: str, variables: dict[str, Any] | None = None) -> int:
    p = _Parser(doc, variables or {})
    kind = None
    while p.peek() is not None and p.peek() != "{":
        tok = p.take()
        if kind is None and tok in ("query", "mutation"):
            kind = tok
        if tok == "(":
            p.i -= 1
            p.args()
    if p.peek() is None:
        return 0
    cost = p.selection_cost()
    if kind == "mutation":
        cost += 10
    return cost


def largest_page(doc: str, variables: dict[str, Any], var: str = "first", *, cap: int = 250, budget: int = 900) -> int:
    """The biggest `$var` that keeps the document's requested cost within budget."""
    lo, hi = 1, cap
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if requested_cost(doc, {**variables, var: mid}) <= budget:
            lo = mid
        else:
            hi = mid - 1
    return lo
