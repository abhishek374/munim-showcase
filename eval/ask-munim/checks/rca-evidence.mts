/**
 * The RCA engine's evidence for one metric and window, with NO LLM call: the
 * fixed pass (headline, locate, scans, drills, hypotheses, verification) is
 * code and data-service calls only. Prints the block the answer prompt would
 * be given, so two flag settings can be compared for free before any Ask run.
 *
 *   # env as run-brand-eval.sh sets it (DATABASE_URL local, MUNIM_BRAND_DIR,
 *   # DATA_SERVICE_URL) plus the flags under test, then from artifacts/api-server:
 *   node --import tsx ../../eval/ask-munim/checks/rca-evidence.mts --repo <checkout> \
 *     --question "Why did sales jump in July?" --table fact_order --metric net_sales \
 *     --start 2026-07-01 --end 2026-07-31 [--filters '[{"column":"x","op":"eq","value":"y"}]']
 *
 * No gate outcome is passed, so the engine runs its v1 premise check; steering
 * is off (it is the only LLM step in the subgraph).
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1]] : [])).filter((p) => p.length),
) as Record<string, string>;
for (const need of ["repo", "question", "table", "metric", "start", "end"]) if (!args[need]) throw new Error(`--${need} is required`);

const at = (rel: string): string => pathToFileURL(join(args.repo!, "artifacts/api-server/src/features/ask", rel)).href;
const { runRcaInvestigation, investigationBlock } = (await import(at("rca-engine.ts"))) as {
  runRcaInvestigation: (q: string, plan: unknown, onEvent?: (stage: string, detail?: string) => void, opts?: unknown) => Promise<unknown>;
  investigationBlock: (inv: unknown) => string;
};

const call = {
  table: args.table,
  metric: args.metric,
  dateRange: { start: args.start, end: args.end },
  ...(args.filters ? { filters: JSON.parse(args.filters) } : {}),
};
const plan = { metricCalls: [call], intent: "causal", reasoning: "rca-evidence check" };
const events: string[] = [];
const t0 = Date.now();
const inv = await runRcaInvestigation(args.question!, plan, (stage, detail) => events.push(`${stage}${detail ? `: ${detail}` : ""}`), { steer: false });
console.log(`FLAGS key-drivers=${process.env.ASK_RCA_KEY_DRIVERS ?? "off"} change-points=${process.env.ASK_RCA_CHANGE_POINTS ?? "off"} events=${process.env.ASK_RCA_EVENTS ?? "off"} · ${Date.now() - t0} ms · ${events.length} stage events`);
console.log(events.map((e) => `  · ${e}`).join("\n"));
console.log("");
console.log(inv ? investigationBlock(inv) : "(no investigation — the engine returned null)");
if (args.json && inv) console.log(`\nJSON ${JSON.stringify(inv)}`);
process.exit(0);
