/**
 * gen:knowledge-graph — build (or verify) the persisted knowledge graph,
 * graph.db (docs/features/knowledge-graph.md; graph-db.ts has the schema).
 *
 *   pnpm --filter @workspace/api-server run gen:knowledge-graph                       # legacy → artifacts/data-service/semantic/graph.db
 *   pnpm --filter @workspace/api-server run gen:knowledge-graph -- --brand <dir>      # a brand → <dir>/graph.db
 *     --env <file>     read GEMINI_API_KEY from this .env when it is not in the environment (never printed)
 *     --no-embed       write nodes, edges and full text only (no API call)
 *     --no-profile     skip the row counts (python profile_key_counts.py)
 *     --force          rebuild even when the versions match
 *     --check          exit 1 when the file is missing or stale; writes nothing
 *
 * Incremental (code-review-graph's idea, keyed on content): nothing is
 * rewritten while the semantic_version (every node's text, every edge) and
 * the data_version (overlay, business context, data files) match the file's;
 * a rebuild re-embeds only the nodes whose text changed, and keeps the row
 * counts while the data_version is unchanged.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const brandDir = arg("--brand") ? path.resolve(arg("--brand")!) : null;
if (brandDir) process.env["MUNIM_BRAND_DIR"] = brandDir;
else delete process.env["MUNIM_BRAND_DIR"];
const envFile = arg("--env");
if (!process.env["GEMINI_API_KEY"] && envFile && existsSync(envFile)) {
  const m = readFileSync(envFile, "utf-8").match(/^GEMINI_API_KEY\s*=\s*(.*)$/m);
  if (m) process.env["GEMINI_API_KEY"] = m[1]!.trim().replace(/^["']|["']$/g, "");
}

const { buildKnowledgeGraph, semanticVersion } = await import("../src/features/ask/knowledge-graph.js");
const { readGraphDb, legacyGraphDbPath } = await import("../src/features/ask/graph-db.js");
const { buildGraphDb, graphDataVersion, planVectors } = await import("../src/features/ask/graph-db-build.js");
const { embeddingsAvailable } = await import("../src/features/ask/embeddings.js");

const out = brandDir ? path.join(brandDir, "graph.db") : legacyGraphDbPath();

const g = buildKnowledgeGraph();
const semVer = semanticVersion(g);
const dataVer = graphDataVersion(brandDir);
const prev = await readGraphDb(out);
const current = prev?.meta["semantic_version"] === semVer && prev?.meta["data_version"] === dataVer;

if (flag("--check")) {
  if (!current) {
    console.error(`check:knowledge-graph — ${out} is ${prev ? "stale" : "missing"}: run gen:knowledge-graph${brandDir ? ` -- --brand ${brandDir}` : ""}`);
    process.exit(1);
  }
  console.log(`OK — ${out} matches the semantic layer and the data.`);
  process.exit(0);
}
if (current && !flag("--force")) {
  console.log(`up to date — ${out} (semantic ${semVer}, data ${dataVer}); --force to rebuild`);
  process.exit(0);
}

const { todo } = planVectors(g, prev);
if (todo.length && !flag("--no-embed") && !embeddingsAvailable()) {
  console.warn(`no GEMINI_API_KEY (pass --env <file>): ${todo.length} nodes stay without vectors — search is full text for them`);
}

// Row counts: kept while the data is unchanged, else profiled again.
let stats = prev?.meta["data_version"] === dataVer ? prev?.stats : undefined;
if ((!stats || !stats.size) && !flag("--no-profile")) {
  const py = process.env["MUNIM_PYTHON"] ?? "python";
  const script = path.resolve(process.cwd(), "../data-service/scripts/profile_key_counts.py");
  const r = spawnSync(py, [script, ...(brandDir ? ["--brand", brandDir] : [])], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) {
    const parsed = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, { rows: number; distinctKeys: Record<string, number> }>;
    const at = new Date().toISOString();
    stats = new Map(Object.entries(parsed).map(([t, s]) => [t, { rows: s.rows, distinctKeys: s.distinctKeys, profiledAt: at }]));
  } else {
    console.warn(`row counts skipped: ${py} profile_key_counts.py exited ${r.status}: ${(r.stderr ?? "").slice(-300)}`);
  }
}

const res = await buildGraphDb({ out, brandDir, prev, graph: g, embed: !flag("--no-embed"), stats: stats ?? null });
console.log(
  `wrote ${out}: ${res.nodes} nodes (${Object.entries(res.kinds).map(([k, v]) => `${k} ${v}`).join(", ")}), ${res.edges} edges; ` +
    `vectors ${res.vectors} (${res.embedded} embedded now, ${res.reused} reused); row counts ${res.stats} tables; ` +
    `embedding spend ≈ $${res.usd.toFixed(4)} (${res.chars.toLocaleString()} chars)`,
);
