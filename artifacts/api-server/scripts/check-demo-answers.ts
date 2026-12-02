/**
 * Are the demo's saved Agent answers still right for the current data? No LLM, no database.
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8187 npx tsx scripts/check-demo-answers.ts             # check all
 *   ... scripts/check-demo-answers.ts --baseline [id ...]                                     # (re)write baselines
 *
 * For each predefined question: replay the answer's executed metric calls (demo-answer-numbers.ts)
 * and compare with `ask/<id>.calls.json`, written when the answer was captured. An answer with no
 * baseline gets one now (it is assumed right until the next data change). Prints one line per
 * answer and, last, `STALE: <json array of ids>` for demo:refresh. Exit 0 = all current, 2 = some
 * stale, 1 = the check itself failed.
 */
import path from "node:path";

process.env["NODE_ENV"] = "test";
process.env["DATA_SERVICE_URL"] ??= "http://127.0.0.1:8187";
// lib/db refuses to load without a URL even though this path never queries. A dead local port:
// any accidental query fails fast here and can never reach the shared Neon database.
process.env["DATABASE_URL"] = "postgres://demo:demo@127.0.0.1:1/none";
// The executor logs Ask telemetry (e.g. rawspec gaps) to that dead database; the failures are expected
// and would drown the report, so only real errors are logged.
process.env["LOG_LEVEL"] ??= "silent";

const { askQuestions, fixturesDir } = await import("../src/features/demo/fixtures.js");
const { compareNumbers, numbersFor, readBaseline, writeBaseline } = await import("./demo-answer-numbers.js");
const { readFileSync } = await import("node:fs");

const args = process.argv.slice(2);
const baselineMode = args.includes("--baseline");
const only = args.filter((a) => !a.startsWith("--"));
const askDir = path.join(fixturesDir(), "ask");

const stale: string[] = [];
let failed = false;
for (const q of askQuestions()) {
  if (only.length && !only.includes(q.id)) continue;
  try {
    const answer = JSON.parse(readFileSync(path.join(askDir, `${q.id}.json`), "utf8"));
    const now = await numbersFor(answer);
    if (!now.length) {
      console.log(`  ? ${q.id}: the answer has no executed calls to replay — check it by eye`);
      continue;
    }
    const base = readBaseline(askDir, q.id);
    if (baselineMode || !base) {
      writeBaseline(askDir, q.id, now);
      console.log(`  = ${q.id}: baseline ${base ? "rewritten" : "written"} (${now.length} calls)`);
      continue;
    }
    const moved = compareNumbers(base, now);
    if (moved.length) {
      stale.push(q.id);
      console.log(`  ! ${q.id}: STALE`);
      for (const m of moved.slice(0, 6)) console.log(`      ${m}`);
      if (moved.length > 6) console.log(`      … and ${moved.length - 6} more`);
    } else {
      console.log(`  ✓ ${q.id}: figures unchanged`);
    }
  } catch (err) {
    failed = true;
    console.log(`  ✗ ${q.id}: could not check (${err instanceof Error ? err.message : String(err)})`);
  }
}
console.log(`STALE: ${JSON.stringify(stale)}`);
process.exit(failed ? 1 : stale.length ? 2 : 0);
