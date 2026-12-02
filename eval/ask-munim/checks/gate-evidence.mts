/**
 * The anomaly gate's scope verdict for one metric over one or more windows,
 * with NO LLM call (one data-service call per window): observed, expected,
 * deviation, the decision band, the baseline the backtest chose, and — with
 * ASK_GATE_REGIMES=on — the regime "normal" was measured in.
 *
 *   # env as rca-evidence.sh sets it, from artifacts/api-server:
 *   node --import tsx ../../eval/ask-munim/checks/gate-evidence.mts --repo <checkout> \
 *     --table fact_order --metric orders --windows 2026-09-01:2026-09-07,2026-08-05:2026-08-11
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1]] : [])).filter((p) => p.length),
) as Record<string, string>;
for (const need of ["repo", "table", "metric", "windows"]) if (!args[need]) throw new Error(`--${need} is required`);

const { profileMetric, callGateService } = (await import(
  pathToFileURL(join(args.repo!, "artifacts/api-server/src/features/ask/anomaly-gate.ts")).href
)) as {
  profileMetric: (table: string, metric: string) => unknown;
  callGateService: (primary: unknown, profile: unknown, dateRange: unknown, dimension: string[]) => Promise<any>;
};

const profile = profileMetric(args.table!, args.metric!);
if (!profile) throw new Error(`no profile for ${args.table}.${args.metric}`);
const r1 = (v: unknown): string => (typeof v === "number" ? (Math.abs(v) >= 100 ? String(Math.round(v)) : v.toFixed(1)) : "—");
console.log(`GATE ${args.table}.${args.metric} · regimes=${process.env.ASK_GATE_REGIMES ?? "off"}`);
for (const w of args.windows!.split(",")) {
  const [start, end] = w.split(":");
  const res = await callGateService({ table: args.table, metric: args.metric }, profile, { start, end }, []);
  if (res.status !== "ok") {
    console.log(`${start}→${end}: ${res.status} ${res.reason ?? ""}`);
    continue;
  }
  const s = res.scope;
  const b = s.baseline ?? {};
  const cands = Object.entries(b.candidates ?? {})
    .map(([k, c]: [string, any]) => `${k} ${r1(c.expected)}${c.errorPct != null ? ` (err ${c.errorPct.toFixed(1)}%, ${c.points} pts)` : ""}`)
    .join(" · ");
  const reg = res.regime
    ? ` · regime from ${res.regime.start} (${res.regime.days} d, ${r1(res.regime.levelBefore)}→${r1(res.regime.levelAfter)}/day, ${res.regime.applied ? "APPLIED" : "too new"})`
    : "";
  console.log(
    `${start}→${end}: observed ${r1(s.observed)} vs expected ${r1(s.expected)} (${s.deviationPct != null ? s.deviationPct.toFixed(1) : "—"}%) · band ±${b.noiseBandPct != null ? b.noiseBandPct.toFixed(1) : "—"}% · ${s.flagged ? "FLAGGED" : "not flagged"} · ${b.chosen}${reg}`,
  );
  console.log(`    ${cands}`);
}
process.exit(0);
