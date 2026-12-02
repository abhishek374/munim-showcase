"""Read the knowledge graph's graph.db (Ask v2 retrieval, step 4).

The TypeScript side builds it (`pnpm --filter @workspace/api-server run
gen:knowledge-graph [-- --brand <dir>]`, schema in
artifacts/api-server/src/features/ask/graph-db.ts): nodes (tables, columns,
metrics, values, joins, gotchas, sample questions, aliases, business context,
conventions, unblockers) with business-function tags, edges, an FTS5 index,
Gemini embeddings and per-table row counts. This module is the Python reader:
full-text search, nodes and neighbours, and the row counts — no embedding
call is made here.

    import knowledge_graph as kg
    g = kg.open_graph()                  # the brand's (MUNIM_BRAND_DIR) or legacy graph.db, or None
    g.search("repeat rate by first product", kinds=["metric"], limit=5)
    g.table_stats("customer_facts")      # {"rows": 9214, "distinctKeys": {...}, "profiledAt": ...}
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
from pathlib import Path

_SERVICE = Path(__file__).resolve().parent
LEGACY_PATH = _SERVICE / "semantic" / "graph.db"


def graph_path() -> Path:
    """The brand folder's graph.db when MUNIM_BRAND_DIR is set, else the legacy one."""
    override = (os.getenv("MUNIM_GRAPH_DB") or "").strip()
    if override:
        return Path(override)
    brand = (os.getenv("MUNIM_BRAND_DIR") or "").strip()
    return Path(brand) / "graph.db" if brand else LEGACY_PATH


class Graph:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._con = sqlite3.connect(f"file:{self.path.as_posix()}?mode=ro", uri=True, check_same_thread=False)
        self._con.row_factory = sqlite3.Row

    def close(self) -> None:
        self._con.close()

    def meta(self) -> "dict[str, str]":
        return {r["key"]: r["value"] for r in self._con.execute("SELECT key, value FROM meta")}

    @staticmethod
    def _node(r: sqlite3.Row) -> dict:
        return {
            "id": r["id"], "kind": r["kind"], "label": r["label"], "table": r["tbl"], "text": r["text"],
            "functions": json.loads(r["functions"]),
            "computable": None if r["computable"] is None else bool(r["computable"]),
            "data": json.loads(r["data"]) if r["data"] else None,
        }

    def node(self, node_id: str) -> "dict | None":
        r = self._con.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
        return self._node(r) if r else None

    def search(self, query: str, kinds: "list[str] | None" = None, limit: int = 10, functions: "list[str] | None" = None) -> "list[dict]":
        """FTS5 BM25 over label + text (porter stemming), best first. Each hit carries `score` (higher is better).
        `functions` keeps the nodes of those business functions (and neutral ones) first."""
        words = [w for w in re.findall(r"[A-Za-z0-9]+", query.lower()) if len(w) > 1]
        if not words:
            return []
        match = " OR ".join(f'"{w}"' for w in words)
        sql = "SELECT n.*, -bm25(nodes_fts) AS score FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.id WHERE nodes_fts MATCH ?"
        params: list = [match]
        if kinds:
            sql += f" AND n.kind IN ({','.join('?' * len(kinds))})"
            params += kinds
        sql += " ORDER BY score DESC, n.id LIMIT ?"
        params.append(max(limit * 4, limit) if functions else limit)
        hits = [{**self._node(r), "score": r["score"]} for r in self._con.execute(sql, params)]
        if functions:
            fs = set(functions)
            fits = [h for h in hits if not h["functions"] or fs & set(h["functions"])]
            if len(fits) >= min(limit, 3):
                hits = fits + [h for h in hits if h not in fits]
        return hits[:limit]

    def neighbors(self, node_id: str, kinds: "list[str] | None" = None) -> "list[dict]":
        rows = self._con.execute(
            "SELECT n.* FROM edges e JOIN nodes n ON n.id = CASE WHEN e.src = ? THEN e.dst ELSE e.src END "
            "WHERE e.src = ? OR e.dst = ?", (node_id, node_id, node_id)).fetchall()
        seen, out = set(), []
        for r in rows:
            if r["id"] in seen or (kinds and r["kind"] not in kinds):
                continue
            seen.add(r["id"])
            out.append(self._node(r))
        return out

    def table_stats(self, table: str) -> "dict | None":
        r = self._con.execute("SELECT rows, distinct_keys, profiled_at FROM table_stats WHERE tbl = ?", (table,)).fetchone()
        return {"rows": int(r["rows"]), "distinctKeys": json.loads(r["distinct_keys"]), "profiledAt": r["profiled_at"]} if r else None


def open_graph(path: "Path | str | None" = None) -> "Graph | None":
    """The graph.db for this process (or `path`); None when it does not exist."""
    p = Path(path) if path else graph_path()
    return Graph(p) if p.exists() else None
