/**
 * eval:retrieval — the knowledge graph's retrieval eval (Ask v2 step 4).
 * No Ask run: it measures only whether search puts the right metrics, tables
 * and gotchas near the top for every known question and its paraphrases.
 *
 *   pnpm --filter @workspace/api-server run eval:retrieval -- --brand C:/munim-brands-v2/t_pilot --env <Munim .env>
 *   pnpm --filter @workspace/api-server run eval:retrieval -- --env <Munim .env>          # legacy
 *     --no-router   skip the router-model call for functions + searchTerms (cached in router-predictions.json)
 *     --baseline <git ref>   today's knowledge-graph.ts to compare against (default feat/ask-roles)
 *
 * Questions and gold: eval/ask-munim/retrieval/questions.jsonl (build_questions.py).
 * Needs graph.db built first (gen:knowledge-graph). Spend: the questions' embeddings
 * (cached in cache/) and one small router-model call per question (cached); printed.
 *
 * Measures recall@5, recall@10 and MRR per kind (metrics, tables, gotchas) for
 *   today (the pre-step-4 BM25 code, run from git) · bm25 · embed · hybrid,
 * each without and with the router's function tags, plus the rewrite and
 * oracle-function variants. Writes results-<mode>.md and results-<mode>.json.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const arg = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const brandDir = arg("--brand") ? path.resolve(arg("--brand")!) : null;
if (brandDir) process.env["MUNIM_BRAND_DIR"] = brandDir;
else delete process.env["MUNIM_BRAND_DIR"];
const envFile = arg("--env");
if (!process.env["GEMINI_API_KEY"] && envFile && existsSync(envFile)) {
  const m = readFileSync(envFile, "utf-8").match(/^GEMINI_API_KEY\s*=\s*(.*)$/m);
  if (m) process.env["GEMINI_API_KEY"] = m[1]!.trim().replace(/^["']|["']$/g, "");
}
const useRouter = !argv.includes("--no-router");
const baselineRef = arg("--baseline") ?? "feat/ask-roles";
const MODE = brandDir ? `brand-${path.basename(brandDir)}` : "legacy";

const ASK = path.resolve(process.cwd(), "src/features/ask");
const EVAL = path.resolve(process.cwd(), "../../eval/ask-munim/retrieval");
const CACHE = path.join(EVAL, "cache");
mkdirSync(CACHE, { recursive: true });

const kg = await import("../src/features/ask/knowledge-graph.js");
const { readGraphDb, graphDbPath } = await import("../src/features/ask/graph-db.js");
const emb = await import("../src/features/ask/embeddings.js");
const { ROLES_FUNCTION_LINE, ROLES_SEARCH_TERMS_LINE } = await import("../src/features/ask/router-roles.js");
const { BUSINESS_FUNCTIONS, parseFunctions } = await import("../src/features/ask/business-functions.js");
type BusinessFunction = (typeof BUSINESS_FUNCTIONS)[number];

// ── Questions ────────────────────────────────────────────────────────────────

interface GoldGotcha { t: string; has: string }
interface Bank { id: string; source: string; question: string; functions: BusinessFunction[]; gold: { metrics: string[]; tables: string[]; gotchas: GoldGotcha[] }; paraphrases: string[] }
interface Query { id: string; base: string; text: string; paraphrase: boolean; functions: BusinessFunction[]; gold: { metrics: string[]; tables: string[]; gotchas: string[] } }

const g = kg.knowledgeGraph();
const bank = readFileSync(path.join(EVAL, "questions.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Bank);
const gotchaIds = (gg: GoldGotcha[]) =>
  gg.flatMap((x) => [...g.nodes.values()].filter((n) => n.kind === "gotcha" && (x.t === "brand" ? n.table === "brand" : n.data?.["semantic"] === x.t) && n.text.includes(x.has)).map((n) => n.id));
const queries: Query[] = bank.flatMap((b) => {
  const gold = {
    metrics: b.gold.metrics.filter((m) => g.nodes.get(`metric:${m}`)?.computable),
    tables: b.gold.tables.filter((t) => g.nodes.has(`table:${t}`)),
    gotchas: [...new Set(gotchaIds(b.gold.gotchas))],
  };
  return [b.question, ...b.paraphrases].map((text, i) => ({ id: i ? `${b.id}~p${i}` : b.id, base: b.id, text, paraphrase: i > 0, functions: b.functions, gold }));
});

// ── Vectors: graph.db's, and the questions' (cached on disk) ─────────────────

const dbFile = graphDbPath();
const db = dbFile ? await readGraphDb(dbFile) : null;
if (!db?.vectors.size) throw new Error(`no graph.db with vectors for ${MODE} — run gen:knowledge-graph first`);
const attached = kg.attachStoredVectors(g, db.vectors);
console.log(`${MODE}: ${g.nodes.size} nodes, ${attached} with vectors (${dbFile})`);

const vecCacheFile = path.join(CACHE, `query-vectors-${emb.EMBED_MODEL}-${emb.EMBED_DIMS}.json`);
const vecCache: Record<string, string> = existsSync(vecCacheFile) ? JSON.parse(readFileSync(vecCacheFile, "utf-8")) : {};
async function ensureQueryVectors(texts: string[]): Promise<void> {
  const missing = [...new Set(texts)].filter((t) => !vecCache[t]);
  if (missing.length) {
    const vs = await emb.embedTexts(missing, "RETRIEVAL_QUERY");
    missing.forEach((t, i) => (vecCache[t] = Buffer.from(vs[i]!.buffer).toString("base64")));
    writeFileSync(vecCacheFile, JSON.stringify(vecCache));
  }
  for (const t of texts) {
    const b = Buffer.from(vecCache[t]!, "base64");
    emb.putQueryVector(t, new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice());
  }
}

// ── The router's functions and searchTerms (the new router section, alone) ───

const ROUTER_MODEL = process.env["ROUTER_MODEL"] ?? "gemini-3.5-flash-lite";
const routerFile = path.join(EVAL, "router-predictions.json");
const routerCache: Record<string, { functions: BusinessFunction[]; searchTerms: string }> = existsSync(routerFile) ? JSON.parse(readFileSync(routerFile, "utf-8")) : {};
const routerSpend = { calls: 0, inTok: 0, outTok: 0, usd: 0 };
async function routerPredict(q: string): Promise<{ functions: BusinessFunction[]; searchTerms: string }> {
  const hit = routerCache[q];
  if (hit) return hit;
  const system = `You read a store owner's question about their online store's data (Shopify orders, customers, products, discounts, UTM, refunds) and return JSON with exactly these keys:\n${ROLES_FUNCTION_LINE}\n${ROLES_SEARCH_TERMS_LINE}`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: q }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: { type: "object", properties: { functions: { type: "array", items: { type: "string", enum: [...BUSINESS_FUNCTIONS] } }, searchTerms: { type: "string" } }, required: ["functions", "searchTerms"] },
    },
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${ROUTER_MODEL}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": process.env["GEMINI_API_KEY"]!, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 1000 * 2 ** attempt));
        continue;
      }
      throw new Error(`router ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
    const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } };
    const u = j.usageMetadata ?? {};
    const outTok = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
    routerSpend.calls++;
    routerSpend.inTok += u.promptTokenCount ?? 0;
    routerSpend.outTok += outTok;
    routerSpend.usd += ((u.promptTokenCount ?? 0) * 0.3 + outTok * 2.5) / 1e6;
    const parsed = JSON.parse(j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "{}") as Record<string, unknown>;
    const out = { functions: parseFunctions(parsed["functions"]), searchTerms: String(parsed["searchTerms"] ?? "").trim().slice(0, 160) };
    routerCache[q] = out;
    writeFileSync(routerFile, JSON.stringify(routerCache, null, 1));
    return out;
  }
  throw new Error("router: retries exhausted");
}

const predicted = new Map<string, { functions: BusinessFunction[]; searchTerms: string }>();
if (useRouter) for (const q of queries) predicted.set(q.text, await routerPredict(q.text));
await ensureQueryVectors([...queries.map((q) => q.text), ...queries.filter((q) => predicted.get(q.text)?.searchTerms).map((q) => kg.queryText(q.text, predicted.get(q.text)!.searchTerms))]);

// ── Today's code (the pre-step-4 knowledge-graph.ts, from git) ───────────────

async function loadBaseline(): Promise<{ metricCandidates: (q: string, n: number) => { table: string; metric: string }[]; retrieveForQuestion: (q: string) => { tables: string[] } } | null> {
  try {
    const src = execFileSync("git", ["show", `${baselineRef}:artifacts/api-server/src/features/ask/knowledge-graph.ts`], { encoding: "utf-8", cwd: process.cwd() });
    const rewritten = src.replace(/from "\.\/([^"]+)\.js"/g, (_m, p: string) => `from ${JSON.stringify(pathToFileURL(path.join(ASK, `${p}.ts`)).href)}`);
    const file = path.join(os.tmpdir(), `kg-baseline-${process.pid}.ts`);
    writeFileSync(file, rewritten);
    try {
      return (await import(pathToFileURL(file).href)) as never;
    } finally {
      rmSync(file, { force: true });
    }
  } catch (e) {
    console.warn(`baseline ${baselineRef} not loaded: ${(e as Error).message.slice(0, 200)}`);
    return null;
  }
}
const baseline = await loadBaseline();

// ── Configurations ───────────────────────────────────────────────────────────

interface Config { key: string; label: string; mode?: "bm25" | "embed" | "hybrid"; fn?: "router" | "gold"; fnMode?: "boost" | "narrow"; terms?: boolean; today?: boolean }
const CONFIGS: Config[] = [
  { key: "today", label: "(a0) today: v1 BM25 code, v1 nodes", today: true },
  { key: "a", label: "(a) BM25", mode: "bm25" },
  { key: "a+f", label: "(a) BM25 + function tags", mode: "bm25", fn: "router" },
  { key: "b", label: "(b) embeddings", mode: "embed" },
  { key: "b+f", label: "(b) embeddings + function tags", mode: "embed", fn: "router" },
  { key: "c", label: "(c) hybrid (RRF)", mode: "hybrid" },
  { key: "c+f", label: "(c) hybrid + function tags", mode: "hybrid", fn: "router" },
  { key: "a+t", label: "BM25 + rewrite", mode: "bm25", terms: true },
  { key: "a+f+t", label: "BM25 + function tags + rewrite", mode: "bm25", fn: "router", terms: true },
  { key: "b+t", label: "embeddings + rewrite", mode: "embed", terms: true },
  { key: "b+f+t", label: "embeddings + function tags + rewrite", mode: "embed", fn: "router", terms: true },
  { key: "c+t", label: "hybrid + rewrite", mode: "hybrid", terms: true },
  { key: "c+f+t", label: "hybrid + function tags + rewrite", mode: "hybrid", fn: "router", terms: true },
  { key: "c+F", label: "hybrid + GOLD function tags (oracle)", mode: "hybrid", fn: "gold" },
  { key: "c+fn", label: "hybrid + function tags, narrow", mode: "hybrid", fn: "router", fnMode: "narrow" },
  { key: "c+fn+t", label: "hybrid + function tags, narrow + rewrite", mode: "hybrid", fn: "router", fnMode: "narrow", terms: true },
];

type Kind = "metrics" | "tables" | "gotchas";
interface Score { r5: number; r10: number; mrr: number }
function score(list: string[], gold: string[]): Score {
  const set = new Set(gold);
  const hit = (k: number) => list.slice(0, k).filter((x) => set.has(x)).length / gold.length;
  const first = list.findIndex((x) => set.has(x));
  return { r5: hit(5), r10: hit(10), mrr: first < 0 ? 0 : 1 / (first + 1) };
}

function rank(c: Config, q: Query): Record<Kind, string[] | null> {
  if (c.today) {
    if (!baseline) return { metrics: null, tables: null, gotchas: null };
    return {
      metrics: baseline.metricCandidates(q.text, 20).map((m) => `${m.table}.${m.metric}`),
      tables: baseline.retrieveForQuestion(q.text).tables,
      gotchas: null, // v1 had no gotcha nodes
    };
  }
  const p = predicted.get(q.text);
  const functions = c.fn === "gold" ? q.functions : c.fn === "router" ? p?.functions ?? [] : [];
  const hints = { mode: c.mode!, functionMode: c.fnMode ?? "boost", ...(functions.length ? { functions } : {}), ...(c.terms && p?.searchTerms ? { terms: p.searchTerms } : {}) } as const;
  return {
    metrics: kg.metricCandidates(q.text, 20, hints).map((m) => `${m.table}.${m.metric}`),
    tables: kg.retrieveForQuestion(q.text, hints).tables,
    gotchas: kg.searchKnowledge(q.text, { kinds: ["gotcha"], limit: 20, ...hints }).map((h) => h.node.id),
  };
}

const KINDS: Kind[] = ["metrics", "tables", "gotchas"];
type Agg = Record<Kind, { s: Score; n: number }> & { all: Score };
function aggregate(rows: { q: Query; s: Partial<Record<Kind, Score>> }[]): Agg {
  const out = {} as Agg;
  for (const k of KINDS) {
    const xs = rows.map((r) => r.s[k]).filter((x): x is Score => !!x);
    const avg = (f: keyof Score) => (xs.length ? xs.reduce((a, x) => a + x[f], 0) / xs.length : NaN);
    out[k] = { s: { r5: avg("r5"), r10: avg("r10"), mrr: avg("mrr") }, n: xs.length };
  }
  const present = KINDS.filter((k) => !Number.isNaN(out[k].s.r5));
  const mean = (f: keyof Score) => present.reduce((a, k) => a + out[k].s[f], 0) / Math.max(1, present.length);
  out.all = { r5: mean("r5"), r10: mean("r10"), mrr: mean("mrr") };
  return out;
}

const results: Record<string, { all: Agg; orig: Agg; para: Agg; perQuery: Record<string, Partial<Record<Kind, Score>>> }> = {};
for (const c of CONFIGS) {
  if (c.fn === "router" && !useRouter) continue;
  const rows = queries.map((q) => {
    const r = rank(c, q);
    const s: Partial<Record<Kind, Score>> = {};
    for (const k of KINDS) if (r[k] && q.gold[k].length) s[k] = score(r[k]!, q.gold[k]);
    return { q, s };
  });
  results[c.key] = {
    all: aggregate(rows),
    orig: aggregate(rows.filter((r) => !r.q.paraphrase)),
    para: aggregate(rows.filter((r) => r.q.paraphrase)),
    perQuery: Object.fromEntries(rows.map((r) => [r.q.id, r.s])),
  };
}

// ── Report ───────────────────────────────────────────────────────────────────

const f = (x: number) => (Number.isNaN(x) ? "—" : x.toFixed(3));
const lines: string[] = [];
const nOrig = queries.filter((q) => !q.paraphrase).length;
lines.push(`# Retrieval eval — ${MODE}`, "");
lines.push(`${queries.length} queries: ${nOrig} known questions + ${queries.length - nOrig} paraphrases written for this eval. Graph: ${g.nodes.size} nodes, ${attached} with ${emb.EMBED_MODEL} vectors (${emb.EMBED_DIMS}d). Function tags and rewrite from ${useRouter ? `${ROUTER_MODEL} (the router's new section, alone)` : "—"}.`, "");
lines.push(`Gold items in this mode: metrics on ${results["a"]!.all.metrics.n}, tables on ${results["a"]!.all.tables.n}, gotchas on ${results["a"]!.all.gotchas.n} queries.`, "");
lines.push("| Config | metrics R@5 | R@10 | MRR | tables R@5 | R@10 | MRR | gotchas R@5 | R@10 | MRR | **mean R@5** | **R@10** | **MRR** |");
lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const c of CONFIGS) {
  const r = results[c.key];
  if (!r) continue;
  const a = r.all;
  lines.push(`| ${c.label} | ${KINDS.map((k) => `${f(a[k].s.r5)} | ${f(a[k].s.r10)} | ${f(a[k].s.mrr)}`).join(" | ")} | **${f(a.all.r5)}** | **${f(a.all.r10)}** | **${f(a.all.mrr)}** |`);
}
lines.push("", "Originals vs paraphrases (mean over the three kinds; today's mean is over metrics and tables only):", "");
lines.push("| Config | originals R@5 | R@10 | MRR | paraphrases R@5 | R@10 | MRR |", "|---|---|---|---|---|---|---|");
for (const c of CONFIGS) {
  const r = results[c.key];
  if (!r) continue;
  lines.push(`| ${c.label} | ${f(r.orig.all.r5)} | ${f(r.orig.all.r10)} | ${f(r.orig.all.mrr)} | ${f(r.para.all.r5)} | ${f(r.para.all.r10)} | ${f(r.para.all.mrr)} |`);
}
if (useRouter) {
  const ok = queries.filter((q) => (predicted.get(q.text)?.functions ?? []).some((x) => q.functions.includes(x))).length;
  const first = queries.filter((q) => q.functions.includes(predicted.get(q.text)?.functions[0] as BusinessFunction)).length;
  lines.push("", `Router function tags vs gold: first function in gold on ${first}/${queries.length}; any overlap on ${ok}/${queries.length}.`);
}
lines.push("", `Spend this run: embeddings ≈ $${emb.embedSpend.usd.toFixed(4)} (${emb.embedSpend.texts} texts), router ≈ $${routerSpend.usd.toFixed(4)} (${routerSpend.calls} calls, ${routerSpend.inTok} in / ${routerSpend.outTok} out tokens). Cached calls cost nothing.`);
const md = lines.join("\n");
console.log(md);
writeFileSync(path.join(EVAL, `results-${MODE}.md`), `${md}\n`);
writeFileSync(path.join(EVAL, `results-${MODE}.json`), JSON.stringify({ mode: MODE, configs: CONFIGS, results }, null, 1));
