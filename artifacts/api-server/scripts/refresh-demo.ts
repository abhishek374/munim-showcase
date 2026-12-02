/**
 * Refresh the public demo's frozen fixtures after the sample data or a board changes.
 *
 *   pnpm --filter @workspace/api-server run demo:refresh              # boards + card (free)
 *   pnpm --filter @workspace/api-server run demo:refresh -- --answers stale # re-capture only answers whose figures moved
 *   pnpm --filter @workspace/api-server run demo:refresh -- --answers       # re-capture every answer (LLM spend, asks first)
 *   ... -- --answers stale --yes                                      # skip the spend prompt
 *   ... -- --add "trading/day?grain=network,meta"                     # record new board requests
 *
 * Needs a data service reading THIS checkout's data/v3 (DATA_SERVICE_URL, default
 * http://127.0.0.1:8187). What it does:
 *   1. Boards: re-reads every recorded board payload (demo-fixtures/v3/index.json) from the data
 *      service and rewrites the ones that changed. Tenant names/links are scrubbed on write.
 *   2. Card: re-renders the Morning Brief (scripts/render-demo-pulse.ts).
 *   3. Answer check (always, free): replays each saved answer's metric calls with no LLM and names
 *      every answer whose figures no longer match the data (scripts/check-demo-answers.ts).
 *   4. Answers (--answers [stale] only): re-captures through the real Ask pipeline
 *      (scripts/capture-demo-answers.ts): the stale ones, or all. Spends LLM money and writes ledger
 *      rows to the database in the main checkout's .env/.env.local, so it states the estimate and asks.
 * No database is touched by steps 1-3.
 *
 * A board tile that now asks for data that was never recorded: the web test
 * features/demo/demo-fixtures.test.tsx names each missing request; pass them to --add (comma
 * separated, exactly as the test prints them) and they are recorded before the refresh.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env["DEMO_RECORD"] = "1"; // lets fixtures.recordV3 write; refused under NODE_ENV=production
process.env["DATA_SERVICE_URL"] ??= "http://127.0.0.1:8187";
if (process.env["NODE_ENV"] === "production") {
  console.error("refresh-demo refuses to run with NODE_ENV=production");
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, "..");
const args = process.argv.slice(2);
const answersAt = args.indexOf("--answers");
const withAnswers = answersAt >= 0;
const onlyStale = withAnswers && args[answersAt + 1] === "stale";
const assumeYes = args.includes("--yes");
const addAt = args.indexOf("--add");
const toAdd = addAt >= 0 ? (args[addAt + 1] ?? "").split(",").map((k) => k.trim()).filter(Boolean) : [];
const CENTS_PER_ANSWER = 8; // measured 28-Sep-2026: 60.8 cents over 11 runs, most under 9

const base = process.env["DATA_SERVICE_URL"]!.replace(/\/$/, "");
const { v3Keys, readV3, recordV3, askQuestions } = await import("../src/features/demo/fixtures.js");

// ── 1. Boards ────────────────────────────────────────────────────────────────
try {
  const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (err) {
  console.error(`The data service at ${base} is not answering (${err instanceof Error ? err.message : err}). Start it on this checkout's data first.`);
  process.exit(1);
}

let changed = 0;
let same = 0;
const failed: string[] = [];
for (const key of [...new Set([...toAdd, ...v3Keys()])]) {
  const [sub, query] = key.split("?");
  try {
    const r = await fetch(`${base}/data/v3/${sub}${query ? `?${query}` : ""}`, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) {
      failed.push(`${key} (HTTP ${r.status})`);
      continue;
    }
    const before = readV3(key);
    if (!before) console.log(`  + ${key} (new)`);
    recordV3(key, Buffer.from(await r.arrayBuffer()));
    const after = readV3(key);
    if (before && after && before.equals(after)) same++;
    else changed++;
  } catch (err) {
    failed.push(`${key} (${err instanceof Error ? err.message : err})`);
  }
}
console.log(`boards: ${changed} changed, ${same} unchanged, ${failed.length} failed`);
for (const f of failed) console.log(`  ✗ ${f} — kept the old file`);

// ── 2. Card ──────────────────────────────────────────────────────────────────
// Run a sibling script through tsx's CLI with this Node, no shell: paths with spaces (the main
// checkout's) stay one argument on every platform.
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const tsx = (script: string, nodeFlags: string[] = [], scriptArgs: string[] = [], capture = false) =>
  spawnSync(process.execPath, [tsxCli, ...nodeFlags, script, ...scriptArgs], {
    cwd: apiDir,
    stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    env: { ...process.env, DEMO_RECORD: "0" },
  });
const card = tsx("scripts/render-demo-pulse.ts");
console.log(card.status === 0 ? "card: re-rendered" : "card: FAILED (see above) — kept the old file");

// ── 3. Answer check (free: replays the saved answers' metric calls, no LLM) ──
console.log("\nanswer check (no LLM):");
const check = tsx("scripts/check-demo-answers.ts", [], [], true);
const checkOut = String(check.stdout ?? "");
process.stdout.write(checkOut.split("\n").filter((l) => l.startsWith("  ")).join("\n") + "\n");
const staleLine = checkOut.split("\n").find((l) => l.startsWith("STALE:"));
const stale: string[] = staleLine ? (JSON.parse(staleLine.slice(6).trim()) as string[]) : [];
if (check.status === 1 || !staleLine) console.log("answers: the check itself failed (see above)");
else if (stale.length) console.log(`answers: ${stale.length} STALE — ${stale.join(", ")}. Re-capture them: demo:refresh -- --answers stale`);
else console.log("answers: every saved answer's figures still match the data");

// ── 4. Answers (opt-in, spends money) ──
const toCapture = onlyStale ? stale : askQuestions().map((q) => q.id);
if (withAnswers && onlyStale && !toCapture.length) {
  console.log("answers: nothing stale to re-capture");
} else if (withAnswers) {
  // A starting question re-asks its FOLLOW_UPS follow-ups too (capture-demo-answers.ts): count them.
  const FOLLOW_UPS = 2;
  const n = toCapture.reduce(
    (sum, id) => sum + 1 + (id.includes("--") ? 0 : FOLLOW_UPS - toCapture.filter((c) => c.startsWith(`${id}--`)).length),
    0,
  );
  const estimate = n * CENTS_PER_ANSWER;
  console.log(`\nanswers: ${n} question(s) × ~${CENTS_PER_ANSWER} US cents ≈ ${estimate} cents (~₹${Math.round(estimate * 0.84)}) of LLM spend,`);
  console.log("plus one ledger row per question in the database the main checkout's .env.local points at.");
  let go = assumeYes;
  if (!go) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    go = /^y(es)?$/i.test((await rl.question("Re-capture the answers? [y/N] ")).trim());
    rl.close();
  }
  if (go) {
    // The main checkout holds the secrets (a worktree has no .env by design).
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: apiDir, encoding: "utf8" }).trim();
    const main = path.resolve(apiDir, common, "..");
    const res = tsx(
      "scripts/capture-demo-answers.ts",
      [`--env-file=${path.join(main, ".env")}`, `--env-file=${path.join(main, ".env.local")}`],
      toCapture,
    );
    console.log(res.status === 0 ? "answers: re-captured" : "answers: FAILED (see above)");
  } else {
    console.log("answers: skipped");
  }
} else {
  console.log("answers: not re-captured (--answers stale or --answers; spends LLM money)");
}

console.log("\nNext: run the demo fixture test (web) — it names any board request with no recorded file:");
console.log("  cd artifacts/web && npx vitest run src/features/demo/demo-fixtures.test.tsx");
process.exit(failed.length || card.status || check.status === 1 ? 1 : 0);
