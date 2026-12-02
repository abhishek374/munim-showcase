/**
 * graph.db built by the server itself (4-Oct-2026).
 *
 * `pnpm gen:knowledge-graph` was the only builder, so a deployed brand server
 * (whose brand folder arrives by volume or by POST /api/brand/refresh) had no
 * graph.db and retrieval ran on full text only. Now, on brand load at start-up
 * and after a brand refresh, the server checks the brand's graph.db and, when
 * it is missing or any node's embedded text changed, rebuilds it in the
 * background: only new or changed nodes are embedded (GEMINI_API_KEY), the
 * rest of the vectors and the row counts are carried over. Then the knowledge
 * graph is dropped so the next question re-attaches the new vectors.
 *
 * Never blocks or fails a request: until the file is written, retrieval is
 * what it was (full text, or the old vectors of unchanged nodes). Brand mode
 * only; ASK_GRAPH_DB_AUTOBUILD=off turns it off. Row counts are not profiled
 * here (that needs the data service's Python): the previous file's are kept.
 */
import { logger } from "../../lib/logger.js";
import { brandState, knownBrandIds, runWithBrand } from "../../lib/brand-context.js";
import { getBrand } from "../../lib/brand-profile.js";
import { graphDbPath, readGraphDb, type GraphDbContents } from "./graph-db.js";
import { buildGraphDb, planVectors } from "./graph-db-build.js";
import { buildKnowledgeGraph, resetKnowledgeGraph, semanticVersion, type KnowledgeGraph } from "./knowledge-graph.js";
import { embeddingsAvailable } from "./embeddings.js";

export function graphDbAutobuildEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env["ASK_GRAPH_DB_AUTOBUILD"] ?? "on").trim().toLowerCase() !== "off";
}

/**
 * Why graph.db must be rebuilt, or null when it is current: missing, the
 * graph's nodes or edges changed, or a node has no vector for its current text
 * (only counted when there is a key to embed it with).
 */
export function graphDbRebuildReason(g: KnowledgeGraph, prev: GraphDbContents | null, canEmbed: boolean): string | null {
  if (!prev) return "missing";
  if (prev.meta["semantic_version"] !== semanticVersion(g)) return "semantic layer changed";
  if (canEmbed && planVectors(g, prev).todo.length) return "nodes without a current vector";
  return null;
}

// Per brand (multi-brand): each brand's build runs and queues on its own.
const runState = brandState(() => ({ running: null as Promise<void> | null, again: false }));

async function runOnce(trigger: string): Promise<void> {
  const brand = getBrand();
  const out = brand ? graphDbPath() : null;
  if (!brand || !out) return;
  const g = buildKnowledgeGraph();
  const prev = await readGraphDb(out);
  const canEmbed = embeddingsAvailable();
  const reason = graphDbRebuildReason(g, prev, canEmbed);
  if (!reason) {
    logger.info({ trigger, out, nodes: g.nodes.size }, "graph.db: current");
    return;
  }
  if (!canEmbed && prev) {
    logger.warn({ trigger, out, reason }, "graph.db: stale but no GEMINI_API_KEY — left as is");
    return;
  }
  const started = Date.now();
  const r = await buildGraphDb({ out, brandDir: brand.dir, prev, graph: g });
  // The next question rebuilds the in-memory graph and re-attaches vectors from the new file.
  resetKnowledgeGraph();
  logger.info(
    {
      trigger,
      reason,
      out,
      nodes: r.nodes,
      embedded: r.embedded,
      reused: r.reused,
      unembedded: r.unembedded,
      estUsd: Number(r.usd.toFixed(5)),
      chars: r.chars,
      ms: Date.now() - started,
    },
    `graph.db: rebuilt — ${r.embedded} nodes embedded, ${r.reused} reused, est. $${r.usd.toFixed(4)}`,
  );
}

/**
 * Check (and if needed rebuild) the brand's graph.db in the background. Returns
 * at once; a call while a build runs queues exactly one more pass. Errors are
 * logged, never thrown. The returned promise is for tests.
 */
export function refreshGraphDbInBackground(trigger: string): Promise<void> {
  if (!graphDbAutobuildEnabled() || (process.env["VITEST"] && !process.env["ASK_GRAPH_DB_TEST_BUILD"])) return Promise.resolve();
  const st = runState();
  if (st.running) {
    st.again = true;
    return st.running;
  }
  st.running = (async () => {
    // Off the caller's tick: building the in-memory graph is synchronous work.
    await new Promise<void>((r) => setImmediate(r));
    try {
      do {
        st.again = false;
        try {
          await runOnce(trigger);
        } catch (err) {
          logger.warn({ err, trigger }, "graph.db: background build failed — retrieval stays on full text / old vectors");
        }
      } while (st.again);
    } finally {
      st.running = null;
    }
  })();
  return st.running;
}

/**
 * At start-up (multi-brand): check every brand's graph.db, one brand at a
 * time, each inside its own brand context. The demo has no brand folder, so
 * runOnce skips it.
 */
export async function refreshAllGraphDbsInBackground(trigger: string): Promise<void> {
  for (const id of knownBrandIds()) {
    await runWithBrand(id, () => refreshGraphDbInBackground(trigger));
  }
}
