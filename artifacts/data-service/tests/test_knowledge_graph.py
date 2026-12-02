"""knowledge_graph.py reads the graph.db the TypeScript side writes (schema:
artifacts/api-server/src/features/ask/graph-db.ts). A tiny file is built here
with the same schema, so the test needs neither node nor the API."""
import json
import sqlite3

import knowledge_graph as kg

SCHEMA = """
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, tbl TEXT NOT NULL, text TEXT NOT NULL,
  functions TEXT NOT NULL, computable INTEGER, data TEXT, text_hash TEXT NOT NULL);
CREATE TABLE edges (src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL);
CREATE VIRTUAL TABLE nodes_fts USING fts5(id UNINDEXED, kind UNINDEXED, label, text, tokenize = 'porter unicode61');
CREATE TABLE embeddings (node_id TEXT PRIMARY KEY, text_hash TEXT NOT NULL, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL);
CREATE TABLE table_stats (tbl TEXT PRIMARY KEY, rows INTEGER NOT NULL, distinct_keys TEXT NOT NULL, profiled_at TEXT NOT NULL, data_version TEXT NOT NULL);
"""

NODES = [
    ("table:customer_facts", "table", "customer_facts", "customer_facts", "one row per customer first order repeat", ["customers"], None),
    ("metric:customer_facts.repeat_rate", "metric", "customer_facts.repeat_rate", "customer_facts", "repeat rate lifetime customers who placed a second order", ["customers"], 1),
    ("metric:order_facts.avg_order_value", "metric", "order_facts.avg_order_value", "order_facts", "average order value net sales per order", ["sales"], 1),
    ("convention:as_of", "convention", "convention as of", "", "as of anchors on the latest day of data", [], None),
]


def _build(path):
    con = sqlite3.connect(path)
    con.executescript(SCHEMA)
    con.execute("INSERT INTO meta VALUES ('semantic_version', 'abc')")
    for (i, k, label, t, text, fns, comp) in NODES:
        con.execute("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?)", (i, k, label, t, text, json.dumps(fns), comp, None, "h"))
        con.execute("INSERT INTO nodes_fts VALUES (?,?,?,?)", (i, k, label.replace("_", " ").replace(".", " "), text))
    con.execute("INSERT INTO edges VALUES ('table:customer_facts', 'metric:customer_facts.repeat_rate', 'has_metric')")
    con.execute("INSERT INTO table_stats VALUES ('customer_facts', 9214, ?, '2026-10-04', 'd1')", (json.dumps({"customer_id": 9214}),))
    con.commit()
    con.close()


def test_search_neighbors_and_stats(tmp_path):
    p = tmp_path / "graph.db"
    _build(p)
    g = kg.open_graph(p)
    assert g is not None
    assert g.meta()["semantic_version"] == "abc"
    hits = g.search("repeat rate of customers", kinds=["metric"], limit=2)
    assert hits[0]["id"] == "metric:customer_facts.repeat_rate"
    assert hits[0]["functions"] == ["customers"] and hits[0]["computable"] is True
    # The function filter puts the question's function first.
    assert g.search("order value", kinds=["metric"], functions=["customers"], limit=3)[0]["id"] in {"metric:order_facts.avg_order_value"}
    assert [n["id"] for n in g.neighbors("table:customer_facts")] == ["metric:customer_facts.repeat_rate"]
    assert g.table_stats("customer_facts") == {"rows": 9214, "distinctKeys": {"customer_id": 9214}, "profiledAt": "2026-10-04"}
    assert g.table_stats("nope") is None
    g.close()


def test_open_graph_missing(tmp_path):
    assert kg.open_graph(tmp_path / "none.db") is None
