// shape-latency-run.mjs — reshape run-latency.mjs transcripts (single-turn, per config) into the run-bank
// layout judge.workflow.js and summarize-run.mjs read: runs/<RUN>/<config>/transcripts/<id>.json.
// Usage (repo root): node eval/ask-munim/checks/shape-latency-run.mjs <RUN> [<run-dir prefix>] [<bank,bank,...>]
//   banks default to latency-10,model-routing-6 (the routing experiment); pass e.g. gap-fixes-20 for another run.
// Reshape the routing experiment's run-latency transcripts (single-turn) into the
// run-bank layout judge.workflow.js and summarize-run.mjs expect:
//   runs/2026-09-10-routing/<config>/transcripts/<id>.json  = { id, category, engine, turns: [{question, elapsedMs, response}] }
// Also prints the judge args file (transcripts + rubric) to feed the Workflow.
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const wt = process.cwd(); // run from the repo root
const runs = join(wt, "eval/ask-munim/runs");
const RUN = process.argv[2] ?? "2026-09-10-routing"; const PREFIX = process.argv[3] ?? RUN; const out = join(runs, RUN);
const BANKS = (process.argv[4] ?? "latency-10,model-routing-6").split(",").map((b) => b.trim()).filter(Boolean);
const banks = {};
for (const f of BANKS) for (const l of readFileSync(join(wt, `eval/ask-munim/questions/${f}.jsonl`), "utf-8").split("\n").filter(Boolean)) { const q = JSON.parse(l); banks[q.id] = q; }
const all = [];
for (const d of readdirSync(runs)) {
  const m = new RegExp(`^${PREFIX}-([ABC])-(${BANKS.join("|")})$`).exec(d);
  if (!m) continue;
  const cfg = { A: "A-pro", B: "B-flash", C: "C-routed" }[m[1]];
  const tdir = join(runs, d, "transcripts");
  if (!existsSync(tdir)) continue;
  for (const f of readdirSync(tdir)) {
    const t = JSON.parse(readFileSync(join(tdir, f), "utf-8"));
    const q = banks[t.id] ?? {};
    const shaped = { id: t.id, category: q.category ?? "unknown", engine: cfg, notes: q.notes,
      turns: [{ question: t.question, elapsedMs: t.elapsedMs, httpStatus: t.httpStatus, chainEndedEarly: t.chainEndedEarly, response: t.response ?? { failed: true, failureReason: t.chainEndedEarly } }] };
    mkdirSync(join(out, cfg, "transcripts"), { recursive: true });
    writeFileSync(join(out, cfg, "transcripts", `${t.id}.json`), JSON.stringify(shaped, null, 2));
    all.push(shaped);
  }
}
const rubric = readFileSync(join(wt, "eval/ask-munim/skills/evaluator/SKILL.md"), "utf-8");
const argsPath = join(out, "judge-args.json");
writeFileSync(argsPath, JSON.stringify({ transcripts: all, evaluatorPrompt: rubric, judgeModel: "sonnet" }));
console.log(`shaped ${all.length} transcripts into ${out} (per config: ${JSON.stringify(Object.fromEntries(["A-pro","B-flash","C-routed"].map((c) => [c, all.filter((t) => t.engine === c).length])))}); judge args -> ${argsPath}`);
