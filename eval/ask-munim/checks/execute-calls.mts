/**
 * Run metric calls through the executor with no model in the loop — the
 * ground truth a switch-test answer is compared against. The same function
 * the graph's executeMetrics node calls, against DATA_SERVICE_URL.
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8097 ASK_PLAN_DEPENDENT_STEPS=on \
 *     node --env-file=<MAIN>/.env --env-file-if-exists=<MAIN>/.env.local --import tsx \
 *     eval/ask-munim/checks/execute-calls.mts <calls.json>
 *
 * calls.json: { "<name>": [ MetricCall, ... ], ... }. Prints, per name, each
 * call's status, label and rows (value or series).
 */
import { readFileSync } from "node:fs";
import { executeMetricCalls } from "../../../artifacts/api-server/src/features/ask/metric-tool.js";

const sets = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Record<string, unknown[]>;
const out: Record<string, unknown> = {};
for (const [name, calls] of Object.entries(sets)) {
  const results = await executeMetricCalls(calls as never);
  out[name] = results.map((r: any) => ({
    status: r.status,
    label: r.label,
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.resolvedFrom ? { resolvedFrom: r.resolvedFrom } : {}),
    ...(r.value !== undefined ? { value: r.value } : {}),
    ...(r.series ? { rows: r.series.length, series: r.series.slice(0, 80) } : {}),
  }));
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
