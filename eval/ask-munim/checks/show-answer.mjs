/**
 * Print what one transcript did, for reading by eye: the plan's calls, the
 * executor's trace, the answer and its table.
 *
 *   node eval/ask-munim/checks/show-answer.mjs <run>/<arm> <id> [<id> ...]
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...ids] = process.argv.slice(2);
for (const id of ids) {
  const t = JSON.parse(readFileSync(join(dir, "transcripts", `${id}.json`), "utf8"));
  const r = t.turns[0].response;
  console.log(`\n===== ${id} [${t.arm}] ${t.question}`);
  for (const [i, c] of (r.lastMetricCalls ?? []).entries()) console.log(`  call ${i}: ${JSON.stringify(c)}`);
  for (const x of r.trace ?? []) console.log(`  trace ${x.tool} ${x.ok === false ? "FAILED" : "ok"}: ${String(x.args ?? "").slice(0, 200)}${x.note ? ` — ${String(x.note).slice(0, 200)}` : ""}`);
  if (r.agent) console.log(`  agent: ${JSON.stringify(r.agent).slice(0, 300)}`);
  console.log(`  findings: ${JSON.stringify(r.review?.validatorFindings ?? r.iterations?.findings ?? []).slice(0, 400)}`);
  console.log(`  ANSWER: ${String(r.answer ?? r.error ?? "").replace(/\s+/g, " ").slice(0, 1400)}`);
  if (r.tableData) console.log(`  TABLE: ${JSON.stringify(r.tableData).slice(0, 1600)}`);
}
