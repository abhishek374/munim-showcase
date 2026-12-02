/**
 * Ask v2 retrieval (step 4) — the knowledge graph persisted as SQLite.
 *
 * One `graph.db` per brand (in the brand folder, next to semantic_overlay.json)
 * and one for legacy (artifacts/data-service/semantic/graph.db, next to
 * entity_graph.json). Built by `pnpm --filter @workspace/api-server run
 * gen:knowledge-graph [-- --brand <dir>]`; read by this module (TypeScript,
 * node:sqlite — no dependency) and by artifacts/data-service/knowledge_graph.py.
 *
 *   meta         key → value: semantic_version, data_version, embed_model, embed_dims, built_at, mode
 *   nodes        id, kind, label, tbl, text, functions (JSON), computable, data (JSON), text_hash
 *   edges        src, dst, rel
 *   nodes_fts    FTS5 over label + text (porter) — the Python side's full-text search
 *   embeddings   node_id, text_hash, model, dims, vec (float32 BLOB, unit length)
 *   table_stats  tbl, rows, distinct_keys (JSON column → distinct count), profiled_at, data_version
 *
 * Incremental, the way code-review-graph keys files on their hash: a rebuild
 * is skipped when the semantic_version (every node's text and every edge)
 * and the data_version (the overlay and the data files) are unchanged; a
 * rebuild re-embeds only nodes whose text_hash changed; row counts are kept
 * while the data_version is unchanged.
 *
 * Run time: the live semantic layer stays the source of truth. The in-memory
 * graph (knowledge-graph.ts) is always built from it; graph.db supplies the
 * vectors of the nodes whose text_hash still matches, and the row counts.
 * A missing or stale file degrades to full-text search, never to an error.
 */
import { brandMode, brandState } from "../../lib/brand-context.js";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { getBrand } from "../../lib/brand-profile.js";

// node:sqlite is loaded lazily: an older runtime (or a test that never
// touches the file) does not pay for it, and its experimental warning is
// printed only when a graph.db is actually opened.
type Sqlite = typeof import("node:sqlite");
let sqliteMod: Sqlite | null | undefined;
async function sqlite(): Promise<Sqlite | null> {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    sqliteMod = await import("node:sqlite");
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

export interface GraphDbNode {
  id: string;
  kind: string;
  label: string;
  table: string;
  text: string;
  functions: string[];
  computable?: boolean;
  data?: Record<string, unknown>;
  textHash: string;
}

export interface GraphDbEdge {
  from: string;
  to: string;
  rel: string;
}

export interface StoredVector {
  hash: string;
  vec: Float32Array;
}

export interface TableStats {
  rows: number;
  /** key column → distinct non-null values. */
  distinctKeys: Record<string, number>;
  profiledAt: string;
}

export interface GraphDbContents {
  meta: Record<string, string>;
  vectors: Map<string, StoredVector>;
  stats: Map<string, TableStats>;
  embedModel: string | null;
  embedDims: number | null;
}

/** Where this process's graph.db lives: the brand folder, or the legacy semantic folder. */
export function graphDbPath(): string | null {
  const brand = getBrand();
  // Multi-brand: a brand's graph.db is ALWAYS its own folder's; the override
  // (evals, tests) only ever replaces the demo's (or the single brand's).
  const override = process.env["MUNIM_GRAPH_DB"]?.trim();
  if (override && (!brand || brandMode() !== "multi")) return override;
  if (brand) return path.join(brand.dir, "graph.db");
  for (const p of [
    path.resolve(process.cwd(), "artifacts/data-service/semantic/graph.db"),
    path.resolve(process.cwd(), "../data-service/semantic/graph.db"),
    path.resolve(process.cwd(), "../../artifacts/data-service/semantic/graph.db"),
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** The legacy file's path for a writer (it may not exist yet), from the api-server or repo root. */
export function legacyGraphDbPath(): string {
  const fromApi = path.resolve(process.cwd(), "../data-service/semantic");
  const dir = existsSync(fromApi) ? fromApi : path.resolve(process.cwd(), "artifacts/data-service/semantic");
  return path.join(dir, "graph.db");
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, tbl TEXT NOT NULL, text TEXT NOT NULL,
  functions TEXT NOT NULL, computable INTEGER, data TEXT, text_hash TEXT NOT NULL);
CREATE INDEX nodes_kind ON nodes(kind);
CREATE TABLE edges (src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL);
CREATE INDEX edges_src ON edges(src);
CREATE INDEX edges_dst ON edges(dst);
CREATE VIRTUAL TABLE nodes_fts USING fts5(id UNINDEXED, kind UNINDEXED, label, text, tokenize = 'porter unicode61');
CREATE TABLE embeddings (node_id TEXT PRIMARY KEY, text_hash TEXT NOT NULL, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL);
CREATE TABLE table_stats (tbl TEXT PRIMARY KEY, rows INTEGER NOT NULL, distinct_keys TEXT NOT NULL, profiled_at TEXT NOT NULL, data_version TEXT NOT NULL);
`;

function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function fromBlob(b: Uint8Array): Float32Array {
  // Copy: the blob's buffer may not be 4-byte aligned.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
}

/** Read a graph.db: meta, the stored vectors and the row counts. null when absent or unreadable. */
export async function readGraphDb(file: string): Promise<GraphDbContents | null> {
  if (!existsSync(file)) return null;
  const sq = await sqlite();
  if (!sq) return null;
  let db: InstanceType<Sqlite["DatabaseSync"]> | null = null;
  try {
    db = new sq.DatabaseSync(file, { readOnly: true });
    const meta: Record<string, string> = {};
    for (const r of db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]) meta[r.key] = r.value;
    const vectors = new Map<string, StoredVector>();
    let embedModel: string | null = null;
    let embedDims: number | null = null;
    for (const r of db.prepare("SELECT node_id, text_hash, model, dims, vec FROM embeddings").all() as { node_id: string; text_hash: string; model: string; dims: number; vec: Uint8Array }[]) {
      vectors.set(r.node_id, { hash: r.text_hash, vec: fromBlob(r.vec) });
      embedModel ??= r.model;
      embedDims ??= r.dims;
    }
    const stats = new Map<string, TableStats>();
    for (const r of db.prepare("SELECT tbl, rows, distinct_keys, profiled_at FROM table_stats").all() as { tbl: string; rows: number; distinct_keys: string; profiled_at: string }[]) {
      stats.set(r.tbl, { rows: Number(r.rows), distinctKeys: JSON.parse(r.distinct_keys) as Record<string, number>, profiledAt: r.profiled_at });
    }
    return { meta, vectors, stats, embedModel, embedDims };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export interface WriteGraphDb {
  meta: Record<string, string>;
  nodes: GraphDbNode[];
  edges: GraphDbEdge[];
  vectors: Map<string, StoredVector>;
  embedModel: string;
  embedDims: number;
  /** Row counts to carry over (the previous file's, while the data is unchanged). */
  stats?: Map<string, TableStats>;
  statsDataVersion?: string;
}

/** Write a fresh graph.db atomically (a temp file, then rename). */
export async function writeGraphDb(file: string, w: WriteGraphDb): Promise<void> {
  const sq = await sqlite();
  if (!sq) throw new Error("graph-db: node:sqlite is not available in this runtime (Node 22.13+ needed)");
  const tmp = `${file}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  const db = new sq.DatabaseSync(tmp);
  try {
    db.exec(SCHEMA);
    db.exec("BEGIN");
    const m = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(w.meta)) m.run(k, v);
    const n = db.prepare("INSERT INTO nodes (id, kind, label, tbl, text, functions, computable, data, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const f = db.prepare("INSERT INTO nodes_fts (id, kind, label, text) VALUES (?, ?, ?, ?)");
    for (const x of w.nodes) {
      n.run(x.id, x.kind, x.label, x.table, x.text, JSON.stringify(x.functions), x.computable === undefined ? null : x.computable ? 1 : 0, x.data ? JSON.stringify(x.data) : null, x.textHash);
      f.run(x.id, x.kind, x.label.replace(/[_.=]/g, " "), x.text);
    }
    const e = db.prepare("INSERT INTO edges (src, dst, rel) VALUES (?, ?, ?)");
    for (const x of w.edges) e.run(x.from, x.to, x.rel);
    const v = db.prepare("INSERT INTO embeddings (node_id, text_hash, model, dims, vec) VALUES (?, ?, ?, ?, ?)");
    for (const [id, sv] of w.vectors) v.run(id, sv.hash, w.embedModel, w.embedDims, toBlob(sv.vec));
    const s = db.prepare("INSERT INTO table_stats (tbl, rows, distinct_keys, profiled_at, data_version) VALUES (?, ?, ?, ?, ?)");
    for (const [t, st] of w.stats ?? []) s.run(t, st.rows, JSON.stringify(st.distinctKeys), st.profiledAt, w.statsDataVersion ?? "");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  rmSync(file, { force: true });
  renameSync(tmp, file);
}

// ── Run-time reads (once per process per file) ───────────────────────────────

// Per brand (multi-brand): one brand's row counts and vectors never reach another's prompt.
const loadedState = brandState(() => ({ v: null as { file: string | null; mtime: number; contents: GraphDbContents | null } | null }));

/** The current brand's (or legacy) graph.db contents, read once; null when there is none. */
export async function loadGraphDb(): Promise<GraphDbContents | null> {
  const file = graphDbPath();
  const mtime = file && existsSync(file) ? statSync(file).mtimeMs : 0;
  const st = loadedState();
  const loaded = st.v;
  if (loaded && loaded.file === file && loaded.mtime === mtime) return loaded.contents;
  const contents = file ? await readGraphDb(file) : null;
  st.v = { file, mtime, contents };
  return contents;
}

/** The row counts read at start-up (loadGraphDb), synchronously; undefined before the read or when there are none. */
export function tableStatsSync(table: string): TableStats | undefined {
  return loadedState().v?.contents?.stats.get(table);
}

/** Test hook. */
export function resetGraphDb(): void {
  loadedState().v = null;
}
