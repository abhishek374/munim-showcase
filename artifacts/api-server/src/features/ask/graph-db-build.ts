/**
 * Building graph.db — shared by `gen:knowledge-graph` (scripts/gen-knowledge-graph.ts)
 * and the server's background build (graph-db-runtime.ts).
 *
 * Incremental on content: a node's vector is reused while its embedded text
 * hashes the same (and the embedding model is unchanged); only new or changed
 * nodes are sent to the embedding API.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { buildKnowledgeGraph, embedText, semanticVersion, type KnowledgeGraph } from "./knowledge-graph.js";
import { writeGraphDb, type GraphDbContents, type StoredVector, type TableStats } from "./graph-db.js";
import { EMBED_DIMS, EMBED_MODEL, embedSpend, embedTexts, embeddingsAvailable, textHash } from "./embeddings.js";

/** The data a graph describes: the brand's overlay, context and data files (names, sizes), or legacy data/v3's. */
export function graphDataVersion(brandDir: string | null): string {
  const h = createHash("sha256");
  const v3 = brandDir ? path.join(brandDir, "v3") : path.resolve(process.env["DATA_V3_DIR"] ?? path.resolve(process.cwd(), "../../data/v3"));
  if (brandDir) {
    for (const f of ["semantic_overlay.json", "business_context.md", "capabilities.json", "brand.json"]) {
      const p = path.join(brandDir, f);
      if (existsSync(p)) h.update(`${f}\n`).update(readFileSync(p));
    }
  }
  const walk = (dir: string, rel = ""): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, `${rel}${name}/`);
      else h.update(`${rel}${name}:${st.size}\n`);
    }
  };
  walk(v3);
  return h.digest("hex").slice(0, 16);
}

/** Split the graph's nodes into vectors to keep (text unchanged) and nodes to embed. */
export function planVectors(g: KnowledgeGraph, prev: GraphDbContents | null): {
  keep: Map<string, StoredVector>;
  todo: { id: string; hash: string; text: string }[];
} {
  const keep = new Map<string, StoredVector>();
  const todo: { id: string; hash: string; text: string }[] = [];
  const sameModel = prev?.embedModel === EMBED_MODEL && prev?.embedDims === EMBED_DIMS;
  for (const n of g.nodes.values()) {
    const text = embedText(n);
    const hash = textHash(text);
    const old = sameModel ? prev?.vectors.get(n.id) : undefined;
    if (old && old.hash === hash) keep.set(n.id, old);
    else todo.push({ id: n.id, hash, text });
  }
  return { keep, todo };
}

export interface BuildGraphDbOptions {
  out: string;
  brandDir: string | null;
  /** The file as it is now (readGraphDb), or null. */
  prev: GraphDbContents | null;
  /** Default: a fresh buildKnowledgeGraph(). */
  graph?: KnowledgeGraph;
  /** false = write nodes, edges and full text only (no API call). Default true. */
  embed?: boolean;
  /** Row counts to write; null = none; default (undefined): the previous file's. */
  stats?: Map<string, TableStats> | null;
}

export interface BuildGraphDbResult {
  out: string;
  nodes: number;
  edges: number;
  kinds: Record<string, number>;
  vectors: number;
  embedded: number;
  reused: number;
  /** Nodes left without a vector (no key, or --no-embed). */
  unembedded: number;
  stats: number;
  /** Estimated embedding spend of this build (≈ 4 characters a token). */
  usd: number;
  chars: number;
}

/** Embed what changed and write graph.db (atomically). Throws when the embedding API fails. */
export async function buildGraphDb(o: BuildGraphDbOptions): Promise<BuildGraphDbResult> {
  const g = o.graph ?? buildKnowledgeGraph();
  const dataVer = graphDataVersion(o.brandDir);
  const { keep, todo } = planVectors(g, o.prev);
  const vectors = new Map(keep);
  const before = { usd: embedSpend.usd, chars: embedSpend.chars };
  let embedded = 0;
  if (todo.length && o.embed !== false && embeddingsAvailable()) {
    const vecs = await embedTexts(todo.map((t) => t.text), "RETRIEVAL_DOCUMENT", { patient: true });
    todo.forEach((t, i) => vectors.set(t.id, { hash: t.hash, vec: vecs[i]! }));
    embedded = todo.length;
  }
  const stats = o.stats === undefined ? o.prev?.stats : (o.stats ?? undefined);
  // Row counts belong to the data they were profiled on: keep that version
  // when they are carried over from a file built on other data.
  const statsDataVersion = o.stats ? dataVer : (o.prev?.meta["data_version"] ?? dataVer);
  const kinds: Record<string, number> = {};
  for (const n of g.nodes.values()) kinds[n.kind] = (kinds[n.kind] ?? 0) + 1;
  await writeGraphDb(o.out, {
    meta: {
      semantic_version: semanticVersion(g),
      data_version: dataVer,
      mode: o.brandDir ? "brand" : "legacy",
      brand_dir: o.brandDir ?? "",
      embed_model: EMBED_MODEL,
      embed_dims: String(EMBED_DIMS),
      built_at: new Date().toISOString(),
      nodes: String(g.nodes.size),
      edges: String(g.edges.length),
    },
    nodes: [...g.nodes.values()].map((n) => ({
      id: n.id,
      kind: n.kind,
      label: n.label,
      table: n.table,
      text: n.text,
      functions: n.functions,
      ...(n.computable !== undefined ? { computable: n.computable } : {}),
      ...(n.data ? { data: n.data } : {}),
      textHash: textHash(embedText(n)),
    })),
    edges: g.edges,
    vectors,
    embedModel: EMBED_MODEL,
    embedDims: EMBED_DIMS,
    ...(stats && stats.size ? { stats, statsDataVersion } : {}),
  });
  return {
    out: o.out,
    nodes: g.nodes.size,
    edges: g.edges.length,
    kinds,
    vectors: vectors.size,
    embedded,
    reused: keep.size,
    unembedded: g.nodes.size - vectors.size,
    stats: stats?.size ?? 0,
    usd: embedSpend.usd - before.usd,
    chars: embedSpend.chars - before.chars,
  };
}
