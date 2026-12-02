/**
 * WhatsApp quick-replies routing eval (docs/features/whatsapp-quick-replies.md).
 *
 * Scores every message in messages.jsonl with the production Jev request
 * (quick-router.ts scoreMessage, fallback OFF), saves the raw scores, then
 * applies `decide` at the shipped thresholds and over a sweep, and reports
 * per-route precision / recall — above all REAL QUESTIONS GIVEN A CANNED
 * REPLY, which must be ~0.
 *
 * No Ask runs. Gemini only with --fallback-probe (a few messages through the
 * flash-lite fallback). Cost: Jev ~0.01¢ a message.
 *
 *   artifacts/api-server/node_modules/.bin/tsx eval/wa-quick-replies/run.mts [--rescore] [--fallback-probe]
 *
 * Keys: TYPESAFE_API_KEY (and GEMINI_API_KEY for the probe) from the
 * environment, else read from ENV_FILES (|-separated paths) / the repo's .env files. Never printed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

function loadKey(name: string): void {
  if (process.env[name]?.trim()) return;
  const files = [...(process.env.ENV_FILES ?? "").split("|"), join(root, ".env.local"), join(root, ".env")].filter(Boolean);
  for (const f of files) {
    if (!existsSync(f)) continue;
    const m = new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(f, "utf8"));
    if (m) {
      process.env[name] = m[1]!.trim().replace(/^["']|["']$/g, "");
      return;
    }
  }
}

interface Item { id: string; text: string; pending: string | null; expected: string }
interface Scored extends Item { scores: unknown; ms: number; cents: number; failure?: string }

const args = new Set(process.argv.slice(2));
const items: Item[] = readFileSync(join(here, "messages.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const scoresFile = join(here, "scores.jsonl");

loadKey("TYPESAFE_API_KEY");
const { scoreMessage, decide, THRESHOLDS } = await import("../../artifacts/api-server/src/features/whatsapp-cloud/quick-router.ts");
const { summarizeUsage } = await import("../../artifacts/api-server/src/features/ask/llm-usage.ts");
type Scores = NonNullable<Awaited<ReturnType<typeof scoreMessage>>["scores"]>;

let scored: Scored[];
if (!args.has("--rescore") && existsSync(scoresFile)) {
  scored = readFileSync(scoresFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
} else {
  if (!process.env.TYPESAFE_API_KEY) throw new Error("TYPESAFE_API_KEY not found");
  scored = [];
  const queue = [...items];
  const worker = async () => {
    for (let it = queue.shift(); it; it = queue.shift()) {
      const r = await scoreMessage({ message: it.text, pending: it.pending }, { fallback: null });
      scored.push({ ...it, scores: r.scores, ms: r.ms, cents: summarizeUsage(r.usage).estimatedCostCents, ...(r.failure ? { failure: r.failure } : {}) });
    }
  };
  // Two at a time: latency is measured per call, and the breaker is per process.
  await Promise.all([worker(), worker()]);
  scored.sort((a, b) => a.id.localeCompare(b.id));
  writeFileSync(scoresFile, scored.map((s) => JSON.stringify(s)).join("\n") + "\n");
}

function label(d: ReturnType<typeof decide>): string {
  return d.kind === "static" ? `static:${d.entry}` : d.kind;
}

function evaluate(t: typeof THRESHOLDS) {
  const rows = scored.map((s) => ({ ...s, got: label(decide(s.scores as Scores | null, !!s.pending, t)) }));
  const isReal = (e: string) => e === "ask" || e === "queue" || e === "repeat" || e === "correction";
  const canned = (g: string) => g.startsWith("static:") || g === "status" || g === "cancel";
  const realCanned = rows.filter((r) => isReal(r.expected) && canned(r.got));
  const exact = rows.filter((r) => r.got === r.expected).length;
  // Static family (any static:*) — a wrong static entry is still a canned reply, counted separately.
  const routes = [...new Set(rows.flatMap((r) => [r.expected, r.got]))].sort();
  const per = routes.map((rt) => {
    const tp = rows.filter((r) => r.got === rt && r.expected === rt).length;
    const pred = rows.filter((r) => r.got === rt).length;
    const act = rows.filter((r) => r.expected === rt).length;
    return { route: rt, n: act, precision: pred ? tp / pred : null, recall: act ? tp / act : null };
  });
  // A question that is NOT a correction merged into the running one: the costly error (must be ~0).
  const wronglyMerged = rows.filter((r) => r.got === "correction" && r.expected !== "correction");
  return { rows, realCanned, exact, per, wronglyMerged };
}

const pct = (x: number | null) => (x === null ? "  -  " : `${(x * 100).toFixed(0).padStart(3)}%`);
const failures = scored.filter((s) => !s.scores);
const ms = scored.filter((s) => s.scores).map((s) => s.ms).sort((a, b) => a - b);
const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] ?? 0;
const cents = scored.reduce((a, s) => a + s.cents, 0);

console.log(`messages ${scored.length}  jev failures ${failures.length}`);
console.log(`latency ms  p50 ${q(0.5)}  p90 ${q(0.9)}  max ${ms[ms.length - 1] ?? 0}`);
console.log(`cost  total ${cents.toFixed(3)}¢  per message ${(cents / Math.max(1, scored.length)).toFixed(4)}¢`);

const shipped = evaluate(THRESHOLDS);
console.log(`\nshipped thresholds ${JSON.stringify(THRESHOLDS)}`);
console.log(`exact ${shipped.exact}/${scored.length}   REAL QUESTIONS CANNED: ${shipped.realCanned.length}   WRONGLY MERGED AS CORRECTIONS: ${shipped.wronglyMerged.length}`);
for (const r of shipped.realCanned) console.log(`  !! ${r.id} "${r.text}" pending=${!!r.pending} → ${r.got}`);
for (const r of shipped.wronglyMerged) console.log(`  !! merged ${r.id} "${r.text}" (expected ${r.expected})`);
console.log("\nroute                       n   precision  recall");
for (const p of shipped.per) console.log(`${p.route.padEnd(26)} ${String(p.n).padStart(3)}    ${pct(p.precision)}     ${pct(p.recall)}`);
console.log("\nmisroutes:");
for (const r of shipped.rows.filter((r) => r.got !== r.expected)) console.log(`  ${r.id} "${r.text}"${r.pending ? " [pending]" : ""}  expected ${r.expected} got ${r.got}`);

console.log("\nsweep (STATIC_MIN × DQ_VETO): exact / real-canned");
for (const sm of [0.4, 0.5, 0.6, 0.7, 0.8]) {
  const line = [0.3, 0.4, 0.5, 0.6, 0.7].map((dq) => {
    const e = evaluate({ ...THRESHOLDS, STATIC_MIN: sm, DQ_VETO: dq });
    return `dq${dq}: ${e.exact}/${e.realCanned.length}`;
  });
  console.log(`  static ${sm}  ${line.join("   ")}`);
}

console.log("\nsweep CORRECTION_MIN: correction precision / recall / wrongly merged");
for (const cm of [0.5, 0.6, 0.7, 0.8, 0.9]) {
  const e = evaluate({ ...THRESHOLDS, CORRECTION_MIN: cm });
  const c = e.per.find((p) => p.route === "correction");
  console.log(`  correction_min ${cm}  precision ${pct(c?.precision ?? null)}  recall ${pct(c?.recall ?? null)}  merged ${e.wronglyMerged.length}  real-canned ${e.realCanned.length}`);
}

if (args.has("--fallback-probe")) {
  loadKey("GEMINI_API_KEY");
  const { geminiFallbackRouter, parseScores } = await import("../../artifacts/api-server/src/features/whatsapp-cloud/quick-router.ts");
  const probe = ["m001", "m010", "m081", "m089", "m103", "m146", "m150", "m160", "m163", "m175", "m185", "m206"].map((id) => items.find((i) => i.id === id)!).filter(Boolean);
  console.log("\nfallback probe (flash-lite):");
  let fbCents = 0;
  for (const it of probe) {
    const t0 = Date.now();
    const fb = await geminiFallbackRouter({ message: it.text, pending: it.pending });
    const s = fb.answers ? parseScores(fb.answers, it.pending, "fallback") : null;
    if (fb.usage) fbCents += summarizeUsage([fb.usage]).estimatedCostCents;
    console.log(`  ${it.id} "${it.text}" expected ${it.expected} got ${label(decide(s, !!it.pending))} (${Date.now() - t0} ms)${fb.error ? ` error ${fb.error}` : ""}`);
  }
  console.log(`  fallback cost ${(fbCents / probe.length).toFixed(4)}¢ a message`);
}
