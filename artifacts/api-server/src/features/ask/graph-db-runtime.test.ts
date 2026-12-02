/**
 * graph.db built at run time (graph-db-runtime.ts, graph-db-build.ts): when a
 * rebuild is due, that only new or changed nodes are embedded, and that the
 * background build writes the brand's file and re-attaches vectors. The
 * embedding API is replaced by a fake (no network, no key).
 *
 *   pnpm --filter @workspace/api-server exec vitest run src/features/ask/graph-db-runtime.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const embedCalls = vi.hoisted(() => [] as string[][]);
vi.mock("./embeddings.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./embeddings.js")>();
  return {
    ...real,
    embeddingsAvailable: () => true,
    embedTexts: vi.fn(async (texts: string[]) => {
      embedCalls.push(texts);
      return texts.map((t) => {
        const v = new Float32Array(real.EMBED_DIMS);
        v[t.length % real.EMBED_DIMS] = 1;
        return v;
      });
    }),
  };
});

import { buildKnowledgeGraph, embedText, knowledgeGraph, prepareRetrieval, resetKnowledgeGraph } from "./knowledge-graph.js";
import { readGraphDb, resetGraphDb } from "./graph-db.js";
import { putQueryVector } from "./embeddings.js";
import { buildGraphDb } from "./graph-db-build.js";
import { graphDbRebuildReason, refreshGraphDbInBackground } from "./graph-db-runtime.js";
import { resetBrandCache } from "../../lib/brand-profile.js";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "graphdb-rt-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  embedCalls.length = 0;
  resetKnowledgeGraph();
  resetGraphDb();
  resetBrandCache();
  for (const k of ["MUNIM_BRAND_DIR", "MUNIM_GRAPH_DB", "ASK_GRAPH_DB_TEST_BUILD", "ASK_RETRIEVAL_TEST_DB", "ASK_GRAPH_DB_AUTOBUILD"]) delete process.env[k];
});

describe("graph.db incremental build", () => {
  it("embeds every node once, then only the node whose text changed", async () => {
    const out = path.join(tmp, "inc.db");
    const g = buildKnowledgeGraph();
    expect(graphDbRebuildReason(g, null, true)).toBe("missing");

    const first = await buildGraphDb({ out, brandDir: null, prev: null, graph: g, stats: null });
    expect(first.embedded).toBe(g.nodes.size);
    expect(first.reused).toBe(0);
    const prev = await readGraphDb(out);
    expect(prev?.vectors.size).toBe(g.nodes.size);
    expect(graphDbRebuildReason(g, prev, true)).toBeNull();

    // One node's text changes: the graph is stale, and only that node is re-embedded.
    const g2 = buildKnowledgeGraph();
    const node = [...g2.nodes.values()].find((n) => n.kind === "metric")!;
    node.text += " (changed)";
    expect(graphDbRebuildReason(g2, prev, true)).toBe("semantic layer changed");
    embedCalls.length = 0;
    const second = await buildGraphDb({ out, brandDir: null, prev, graph: g2, stats: null });
    expect(second.embedded).toBe(1);
    expect(second.reused).toBe(g2.nodes.size - 1);
    expect(embedCalls.flat()).toEqual([embedText(node)]);
  });

  it("a file without vectors is current only when there is no key to embed with", async () => {
    const out = path.join(tmp, "novec.db");
    const g = buildKnowledgeGraph();
    await buildGraphDb({ out, brandDir: null, prev: null, graph: g, embed: false, stats: null });
    const prev = await readGraphDb(out);
    expect(prev?.vectors.size).toBe(0);
    expect(graphDbRebuildReason(g, prev, false)).toBeNull();
    expect(graphDbRebuildReason(g, prev, true)).toBe("nodes without a current vector");
  });
});

describe("refreshGraphDbInBackground", () => {
  function brandCopy(name: string): string {
    const dir = path.join(tmp, name);
    cpSync(path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify"), dir, { recursive: true });
    return dir;
  }

  it("does nothing outside brand mode", async () => {
    process.env["ASK_GRAPH_DB_TEST_BUILD"] = "1";
    await refreshGraphDbInBackground("test");
    expect(embedCalls).toHaveLength(0);
  });

  it("does nothing with ASK_GRAPH_DB_AUTOBUILD=off", async () => {
    process.env["ASK_GRAPH_DB_TEST_BUILD"] = "1";
    process.env["ASK_GRAPH_DB_AUTOBUILD"] = "off";
    process.env["MUNIM_BRAND_DIR"] = brandCopy("brand-off");
    await refreshGraphDbInBackground("test");
    expect(existsSync(path.join(process.env["MUNIM_BRAND_DIR"], "graph.db"))).toBe(false);
  });

  it("builds a missing graph.db in the brand folder, then the next question uses its vectors; a second pass embeds nothing", async () => {
    process.env["ASK_GRAPH_DB_TEST_BUILD"] = "1";
    process.env["ASK_RETRIEVAL_TEST_DB"] = "1";
    const dir = brandCopy("brand-build");
    process.env["MUNIM_BRAND_DIR"] = dir;
    // Retrieval before the file exists: full text only, and no error.
    expect(await prepareRetrieval("net sales last week")).toBe(false);

    const pending = refreshGraphDbInBackground("test");
    // A second trigger while the first runs queues one more pass, it does not start another build.
    void refreshGraphDbInBackground("test-again");
    await pending;
    const file = path.join(dir, "graph.db");
    expect(existsSync(file)).toBe(true);
    const stored = await readGraphDb(file);
    expect(stored?.vectors.size).toBe(knowledgeGraph().nodes.size);
    expect(embedCalls.flat()).toHaveLength(knowledgeGraph().nodes.size);

    // The next question re-attaches vectors from the new file (its own vector
    // seeded: the fake replaces embedTexts for callers outside embeddings.ts only).
    putQueryVector("net sales last week", stored!.vectors.values().next().value!.vec);
    expect(await prepareRetrieval("net sales last week")).toBe(true);
    expect(knowledgeGraph().embedded).toBe(knowledgeGraph().nodes.size);

    embedCalls.length = 0;
    await refreshGraphDbInBackground("test-current");
    expect(embedCalls).toHaveLength(0);
  });
});
