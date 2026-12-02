"""The entity graph, data-service side (docs/features/entity-graph.md).

Reads semantic/entity_graph.json — generated from the api-server's
semantic-layer/entity-graph.ts (`pnpm --filter @workspace/api-server run
gen:entity-graph`), never hand-edited — and resolves entity paths for the
derived-query compiler with the SAME rules as the TypeScript resolveJoinPath:

  * a segment is an edge name from the current table ("order", "customer",
    "first_order", "sku", "lines", "orders"), else the shortest path to a
    table that IS that entity / table;
  * the last segment is a column; when the reached table lacks it, the
    shortest path to a table that has it;
  * shortest = fewest edges, ties by edge id; a path with no one-to-many edge
    always wins over one with (a fan-out is only taken when nothing else
    reaches the target), and an entity's canonical children (an order's
    lines, edge "preferred") win over any other fan-out (an order's returns).

Tables the catalog does not serve (a brand without dim_store) are skipped, so
one graph serves every brand.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

GRAPH_PATH = Path(__file__).resolve().parent / "semantic" / "entity_graph.json"
MAX_HOPS = 4


@dataclass(frozen=True)
class Edge:
    id: str
    frm: str
    to: str
    name: str
    on: "tuple[tuple[str, str], ...]"
    cardinality: str
    where: "tuple[dict, ...]" = ()
    preferred: bool = False

    @property
    def fan_out(self) -> bool:
        return self.cardinality == "one_to_many"


@dataclass
class Graph:
    tables: "dict[str, dict]"
    edges: "list[Edge]"
    entities: "dict[str, dict]" = field(default_factory=dict)

    @classmethod
    def from_json(cls, doc: dict) -> "Graph":
        edges = [Edge(id=e["id"], frm=e["from"], to=e["to"], name=e["name"],
                      on=tuple((p["left"], p["right"]) for p in e["on"]),
                      cardinality=e["cardinality"], where=tuple(e.get("where") or ()),
                      preferred=bool(e.get("preferred")))
                 for e in doc.get("edges", [])]
        edges.sort(key=lambda e: e.id)
        return cls(tables=doc.get("tables", {}), edges=edges, entities=doc.get("entities", {}))

    def primary_key(self, table: str) -> "list[str]":
        return list((self.tables.get(table) or {}).get("primaryKey") or [])

    def unique_where(self, table: str) -> "list[dict]":
        return list((self.tables.get(table) or {}).get("uniqueWhere") or [])

    def grain_entity(self, table: str) -> "str | None":
        return ((self.tables.get(table) or {}).get("grain") or {}).get("entity")

    def out_edges(self, table: str, available: "Callable[[str], bool] | None" = None) -> "list[Edge]":
        return [e for e in self.edges if e.frm == table and (available is None or available(e.to))]


_GRAPH: "Graph | None" = None


def load(path: "Path | None" = None) -> Graph:
    """The committed graph (cached per process)."""
    global _GRAPH
    if path is not None:
        return Graph.from_json(json.loads(Path(path).read_text(encoding="utf-8")))
    if _GRAPH is None:
        _GRAPH = Graph.from_json(json.loads(GRAPH_PATH.read_text(encoding="utf-8")))
    return _GRAPH


class PathError(ValueError):
    """An entity path the graph cannot resolve."""


def _bfs(g: Graph, start: str, goal: "Callable[[str], bool]", available, max_hops: int = MAX_HOPS) -> "list[Edge] | None":
    # round 0: lookups only; 1: + an entity's canonical children (an order's
    # lines); 2: any edge
    for rnd in (0, 1, 2):
        seen = {start}
        frontier: "list[tuple[str, list[Edge]]]" = [(start, [])]
        for _ in range(max_hops):
            nxt = []
            for table, path in frontier:
                for e in g.out_edges(table, available):
                    if e.to in seen or (e.fan_out and not (rnd >= 2 or (rnd == 1 and e.preferred))):
                        continue
                    p = path + [e]
                    if goal(e.to):
                        return p
                    seen.add(e.to)
                    nxt.append((e.to, p))
            frontier = nxt
            if not frontier:
                break
    return None


def resolve(g: Graph, start: str, path: str, has_column: "Callable[[str, str], bool]",
            available: "Callable[[str], bool] | None" = None) -> "tuple[list[Edge], str]":
    """(edges from `start`, the column) for an entity path "a.b.column", or a
    bare "column" (found on the nearest table that has it, lookups first).
    Raises PathError with the reason."""
    parts = [p for p in str(path).split(".")]
    if any(not p for p in parts):
        raise PathError(f"{path!r}: a path is <relationship>.<…>.<column>, e.g. \"order.is_first_order\" "
                        "(a bare column is found along the nearest lookup)")
    segs, column = parts[:-1], parts[-1]
    if segs and (segs[0] == g.grain_entity(start) or segs[0] == start):
        segs = segs[1:]  # "customer.…" read from customer_facts: the base itself
    edges: "list[Edge]" = []
    cur = start
    for seg in segs:
        direct = next((e for e in g.out_edges(cur, available) if e.name == seg), None)
        if direct is not None:
            hop = [direct]
        else:
            home = (g.entities.get(seg) or {}).get("table")
            hop = _bfs(g, cur, lambda t, s=seg, h=home: t == s or t == h or g.grain_entity(t) == s, available)
        if not hop:
            names = sorted({e.name for e in g.out_edges(cur, available)})
            raise PathError(f"{path!r}: no relationship {seg!r} from {cur} (from {cur}: {', '.join(names) or 'none'})")
        edges += hop
        cur = hop[-1].to
    if not has_column(cur, column):
        hop = _bfs(g, cur, lambda t: has_column(t, column), available)
        if hop is None:
            raise PathError(f"{path!r}: no table reachable from {cur} has a column {column!r}")
        edges += hop
    return edges, column


def describe(start: str, edges: "list[Edge]", column: str) -> str:
    """One line: sales_line -> order_facts on txn_id=order_id (N:1) -> … for <column>."""
    short = {"many_to_one": "N:1", "one_to_one": "1:1", "one_to_many": "1:N"}
    hops = []
    for e in edges:
        on = ", ".join(l if l == r else f"{l}={r}" for l, r in e.on)
        w = "".join(f", {c['column']} = {c['value']}" for c in e.where)
        hops.append(f"-> {e.to} on {on} ({short.get(e.cardinality, e.cardinality)}{w})")
    return f"{start} {' '.join(hops)} for {column}".replace("  ", " ")
