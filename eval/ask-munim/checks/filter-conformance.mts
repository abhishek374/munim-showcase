/**
 * Filter conformance — the contract check for the WHOLE semantic layer.
 *
 * One invariant, applied to every (table, metric, dimension) triple the layer
 * declares:
 *
 *     value of M filtered to D = x   ==   value of M in group x when M is
 *                                          grouped by D
 *
 * The grouped run IS the expectation, so nothing is hardcoded and the check
 * keeps working as metrics are added. A metric that silently ignores its
 * filter returns the same number for every x and fails here — which is how
 * dead_stock_value, gmroi, turns, aged_pct, days_of_cover, stockout_rate and
 * inventory_to_sales_index were found.
 *
 * An honest refusal (NOT_COMPUTABLE / error) is NOT a failure — a metric that
 * cannot be sliced should say so. Silence is the failure mode.
 *
 * Run:  DATA_SERVICE_URL=http://localhost:8091 npx tsx eval/ask-munim/checks/filter-conformance.ts
 */
import { SEMANTIC_LAYER } from "../../../artifacts/api-server/src/features/ask/semantic-layer/schema.js";
import { executeMetricCalls, type MetricCall } from "../../../artifacts/api-server/src/features/ask/metric-tool.js";

type Verdict = "FAIL-filter" | "FAIL-dimension" | "MISMATCH" | "PASS" | "refused" | "skip-no-groups";
interface Row { table: string; metric: string; kind: string; dim: string; verdict: Verdict; detail: string }

/** Dimensions that identify an entity — the ones a filter is normally about. */
const PREFERRED = ["store_id", "category", "campaign_id", "drop_id", "channel", "age_bucket", "sku_id"];
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005);
const one = async (c: MetricCall) => (await executeMetricCalls([c]))[0]!;

async function checkTriple(table: string, metric: string, kind: string, dim: string): Promise<Row> {
  const base = { table, metric } as MetricCall;
  const grouped = await one({ ...base, dimension: [dim] });
  const r = (v: Verdict, detail: string): Row => ({ table, metric, kind, dim, verdict: v, detail });

  // A metric asked to GROUP BY a dimension must return one row per group. One
  // that answers with a bare scalar has thrown the dimension away — the same
  // silent failure as a dropped filter, one step earlier. Confirm by checking
  // it also ignores the filter, so the report says which.
  if (grouped.status === "ok" && !grouped.series?.length) {
    const [fa, fb] = await Promise.all([
      one({ ...base, filters: [{ column: dim, op: "eq", value: "s2" }] }),
      one({ ...base, filters: [{ column: dim, op: "eq", value: "s10" }] }),
    ]);
    const same = fa.status === "ok" && fb.status === "ok" && near(Number(fa.value), Number(fb.value));
    return r(
      "FAIL-dimension",
      `grouped by ${dim} returned a scalar (${Number(grouped.value).toFixed(0)}), not a series` +
        (same ? ` — and filtering to two stores gives the same ${Number(fa.value).toFixed(0)} both times` : ""),
    );
  }
  if (grouped.status !== "ok" || !grouped.series?.length) {
    return r("refused", `grouped: ${grouped.status}${grouped.reason ? ` — ${grouped.reason.slice(0, 50)}` : ""}`);
  }
  // Keep the RAW group key for the filter round-trip — stringifying a boolean
  // or numeric key (is_perishable=true → "true") filters on a value that
  // matches nothing and misreports the metric as refusing.
  const groups = grouped.series
    .map((s) => ({ key: s[dim] as string | number | boolean, value: Number(s["value"]) }))
    .filter((g) => g.key != null && String(g.key) !== "undefined" && Number.isFinite(g.value));
  const distinct = [...new Map(groups.map((g) => [g.value, g])).values()];
  if (groups.length < 2 || distinct.length < 2) return r("skip-no-groups", `${groups.length} group(s)`);

  const [a, b] = [distinct[0]!, distinct[distinct.length - 1]!];
  const [fa, fb] = await Promise.all([
    one({ ...base, filters: [{ column: dim, op: "eq", value: a.key }] }),
    one({ ...base, filters: [{ column: dim, op: "eq", value: b.key }] }),
  ]);
  if (fa.status !== "ok" || fb.status !== "ok") {
    return r("refused", `filtered: ${fa.status}/${fb.status} — ${(fa.reason ?? fb.reason ?? "").slice(0, 45)}`);
  }
  const [va, vb] = [Number(fa.value), Number(fb.value)];
  if (!Number.isFinite(va) || !Number.isFinite(vb)) return r("refused", `filtered returned non-numeric`);

  if (near(va, vb) && !near(a.value, b.value)) {
    return r("FAIL-filter", `${dim}=${a.key}→${va.toFixed(0)} and ${dim}=${b.key}→${vb.toFixed(0)} are equal, but grouped says ${a.value.toFixed(0)} vs ${b.value.toFixed(0)}`);
  }
  if (near(va, a.value) && near(vb, b.value)) return r("PASS", `${dim}=${a.key}→${va.toFixed(0)} ✓  ${dim}=${b.key}→${vb.toFixed(0)} ✓`);
  return r("MISMATCH", `filtered ${va.toFixed(0)}/${vb.toFixed(0)} vs grouped ${a.value.toFixed(0)}/${b.value.toFixed(0)}`);
}

const rows: Row[] = [];
for (const t of Object.values(SEMANTIC_LAYER.tables) as unknown as {
  name: string; hidden?: boolean; dimensions?: string[]; metrics: { name: string; spec?: { kind?: string } }[];
}[]) {
  if (t.hidden) continue;
  // Every declared dimension, not just the likeliest one. A metric can honour
  // store_id and drop category on the floor; testing one dimension per table
  // would call that a pass. Entity-ish dimensions first so the report leads
  // with the slice a user would actually ask for.
  const dims = [...(t.dimensions ?? [])].sort(
    (a, b) => (PREFERRED.indexOf(a) + 1 || 99) - (PREFERRED.indexOf(b) + 1 || 99),
  );
  if (!dims.length) continue;
  for (const m of t.metrics ?? []) {
    const kind = m.spec?.kind ?? "unknown";
    if (kind === "not_computable") continue;
    for (const dim of dims) {
      try {
        rows.push(await checkTriple(t.name, m.name, kind, dim));
      } catch (err) {
        rows.push({ table: t.name, metric: m.name, kind, dim, verdict: "refused", detail: `threw: ${String((err as Error)?.message).slice(0, 50)}` });
      }
    }
  }
}

const order: Verdict[] = ["FAIL-filter", "FAIL-dimension", "MISMATCH", "PASS", "refused", "skip-no-groups"];
rows.sort((x, y) => order.indexOf(x.verdict) - order.indexOf(y.verdict) || x.table.localeCompare(y.table));
console.log("verdict".padEnd(15), "kind".padEnd(9), "table.metric".padEnd(42), "dim".padEnd(12), "detail");
console.log("-".repeat(150));
for (const x of rows) console.log(x.verdict.padEnd(15), x.kind.padEnd(9), `${x.table}.${x.metric}`.padEnd(42), x.dim.padEnd(12), x.detail);

const tally: Record<string, number> = {};
for (const x of rows) tally[x.verdict] = (tally[x.verdict] ?? 0) + 1;
console.log("\n" + JSON.stringify(tally, null, 1));
const failed = rows.filter((x) => x.verdict.startsWith("FAIL") || x.verdict === "MISMATCH").length;
console.log(failed ? `\n${failed} metric(s) silently ignore or mis-apply their filter.` : "\nAll checked metrics honour their filter.");
process.exit(failed ? 1 : 0);
