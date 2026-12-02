/**
 * Ask v2 retrieval (step 4) — text embeddings for the knowledge graph.
 *
 * Gemini's embedding model over REST (no SDK surface needed): nodes are
 * embedded at BUILD time (scripts/gen-knowledge-graph.ts writes them into
 * graph.db) and a question once per question at run time (cached in memory,
 * keyed by the exact text). The key is GEMINI_API_KEY — never logged, never
 * echoed. Cost is counted from the characters sent (≈ 4 chars a token) so a
 * script can print what it spent.
 */
import { createHash } from "node:crypto";

export const EMBED_MODEL = process.env["ASK_EMBED_MODEL"] ?? "gemini-embedding-001";
export const EMBED_DIMS = Number(process.env["ASK_EMBED_DIMS"] ?? 768);
/** US$ per 1M input tokens (gemini-embedding-001 list price). */
export const EMBED_PRICE_PER_M = 0.15;

export type EmbedTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

/** What this process has spent on embeddings (estimated from characters). */
export const embedSpend = { calls: 0, texts: 0, chars: 0, usd: 0 };

export function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function apiKey(): string | null {
  const k = process.env["GEMINI_API_KEY"]?.trim();
  return k ? k : null;
}

export function embeddingsAvailable(): boolean {
  return apiKey() !== null;
}

function normalise(v: number[]): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  const s = n > 0 ? 1 / Math.sqrt(n) : 0;
  return Float32Array.from(v, (x) => x * s);
}

/**
 * How long to wait after a 429 in a patient (bulk) build: Gemini's own
 * RetryInfo delay when the body carries one ("retryDelay": "23s"), else a
 * doubling wait capped at a minute. Each text in a batch counts against the
 * per-minute request quota, so a graph.db build of ~1,700 nodes in one burst
 * hits it (munim-dev, 4-Oct-2026), and a 0.5-4 s backoff never recovers.
 */
export function patientDelayMs(body: string, attempt: number): number {
  const m = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  const hinted = m ? Math.ceil(Number(m[1]) * 1000) + 1000 : 0;
  return Math.min(65_000, Math.max(hinted, 5_000 * 2 ** attempt));
}

async function batch(texts: string[], task: EmbedTask, model: string, dims: number, key: string, patient = false): Promise<Float32Array[]> {
  const body = JSON.stringify({
    requests: texts.map((t) => ({ model: `models/${model}`, content: { parts: [{ text: t }] }, taskType: task, outputDimensionality: dims })),
  });
  let last = "";
  const attempts = patient ? 8 : 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body,
    });
    if (r.ok) {
      const j = (await r.json()) as { embeddings?: { values?: number[] }[] };
      const out = (j.embeddings ?? []).map((e) => normalise(e.values ?? []));
      if (out.length !== texts.length) throw new Error(`embeddings: ${out.length} vectors for ${texts.length} texts`);
      const chars = texts.reduce((a, t) => a + t.length, 0);
      embedSpend.calls++;
      embedSpend.texts += texts.length;
      embedSpend.chars += chars;
      embedSpend.usd += (chars / 4 / 1e6) * EMBED_PRICE_PER_M;
      return out;
    }
    const text = await r.text();
    last = `${r.status} ${text.slice(0, 200)}`;
    if (r.status !== 429 && r.status < 500) break;
    const wait = patient && r.status === 429 ? patientDelayMs(text, attempt) : 500 * 2 ** attempt;
    await new Promise((res) => setTimeout(res, wait));
  }
  throw new Error(`embeddings: ${model} failed: ${last}`);
}

/**
 * Embed many texts (batches of 100). Throws when there is no key or the API fails.
 * `patient`: a bulk build off the request path (graph.db) that waits out a
 * per-minute quota instead of failing; a question's embedding stays fast.
 */
export async function embedTexts(texts: string[], task: EmbedTask, opts: { model?: string; dims?: number; patient?: boolean } = {}): Promise<Float32Array[]> {
  const key = apiKey();
  if (!key) throw new Error("embeddings: GEMINI_API_KEY is not set");
  const model = opts.model ?? EMBED_MODEL;
  const dims = opts.dims ?? EMBED_DIMS;
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += 100) out.push(...(await batch(texts.slice(i, i + 100), task, model, dims, key, opts.patient)));
  return out;
}

// ── The question's vector, once per question ─────────────────────────────────

const QUERY_CACHE = new Map<string, Float32Array>();
const QUERY_CACHE_MAX = 500;

/** The cached vector of a query text (set by embedQuery), or undefined. */
export function cachedQueryVector(text: string): Float32Array | undefined {
  return QUERY_CACHE.get(text);
}

/** Seed the cache (tests, the eval's on-disk cache). */
export function putQueryVector(text: string, v: Float32Array): void {
  if (QUERY_CACHE.size >= QUERY_CACHE_MAX) QUERY_CACHE.delete(QUERY_CACHE.keys().next().value!);
  QUERY_CACHE.set(text, v);
}

/** Embed a question (or a rewritten question) once; later calls hit the cache. */
export async function embedQuery(text: string): Promise<Float32Array> {
  const hit = QUERY_CACHE.get(text);
  if (hit) return hit;
  const [v] = await embedTexts([text], "RETRIEVAL_QUERY");
  putQueryVector(text, v!);
  return v!;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}
