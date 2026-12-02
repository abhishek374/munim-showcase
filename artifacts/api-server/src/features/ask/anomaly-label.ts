/**
 * "Anomalous" and "normal range" are traced like numbers (founder, 5-Oct-2026,
 * Munim Ask batch-4 r1 on PilotStore, data to 1 Oct 2026).
 *
 * r1's answer said "an anomalous 12.6% surge in order volume" and "average
 * bill value remained within normal range". The anomaly check that ran in that
 * answer was on net sales (29.9% over its expected value); nothing checked
 * order volume or AOV against a normal range. A label like that is a figure's
 * claim: it stands only when the executed-call record holds a check on the
 * metric the clause is about, with a verdict that agrees.
 *
 * The record (checksOf): the anomaly gate's evidence and triage verdict
 * (state.gate, investigation.gate), and the RCA premise check
 * (investigation.anomalyCheck, on the investigation's primary metric, and on
 * each secondary investigation's). The clause's metric: the executed results
 * whose figures the clause states. A clause with a label and no check behind
 * its metric — or a verdict the other way — loses the label: "an anomalous
 * 12.6% surge" → "a 12.6% surge", "remained within normal range, dipping" →
 * "moved, dipping". The figures stay. Code-built lines are left alone.
 */
import type { MetricResult } from "./metric-tool.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { rupeesShort } from "./reading-lines.js";
import type { Investigation } from "./rca-engine.js";
import type { GateOutcome } from "./anomaly-gate.js";

/** A check that ran on one metric, and what it found (null: checked, verdict mixed — either label stands). */
export interface AnomalyCheckRecord {
  metric: string;
  anomalous: boolean | null;
  /** Where the record comes from: the gate's verdict, the RCA premise check, or a declared driver's own check. */
  source?: "gate" | "premise" | "driver";
  /** What the check measured, when the record holds it — for the "Checked:" line. */
  name?: string;
  observed?: number | null;
  expected?: number | null;
  deviationPct?: number | null;
  /** The baseline the check chose and the noise band it held the deviation against (the gate, or a gate-judged driver). */
  baseline?: string | null;
  bandPct?: number | null;
}

/** "sales_sku_day.sku_net_sales" → "net_sales"; "v4_trading_day.avg_bill_value" → "avg_bill_value". */
export function measureKey(metric: string): string {
  return metric
    .replace(/^.*\./, "")
    .replace(/^(?:sku|line|order|category|store|network)_/, "")
    .toLowerCase();
}

function gateRecord(g: GateOutcome | null | undefined): AnomalyCheckRecord | null {
  if (!g?.evidence?.metric || g.evidence.status !== "ok") return null;
  const v = g.triage?.verdict;
  if (!v || v === "not-applicable") return null;
  const scope = g.evidence.scope as { observed?: number | null; expected?: number | null; deviationPct?: number | null; baseline?: { chosen?: string; noiseBandPct?: number } } | null;
  return {
    metric: g.evidence.metric,
    anomalous: v === "anomaly" || v === "severe" ? true : v === "not-an-anomaly" ? false : null,
    source: "gate",
    name: g.evidence.displayName,
    observed: scope?.observed ?? null,
    expected: scope?.expected ?? null,
    deviationPct: scope?.deviationPct ?? null,
    baseline: scope?.baseline?.chosen ?? null,
    bandPct: typeof scope?.baseline?.noiseBandPct === "number" ? Number(scope.baseline.noiseBandPct.toFixed(1)) : null,
  };
}

/** A gate baseline's name in words: "trailing_7" → "trailing 7 days", "seasonal" → "seasonal". */
export function baselineWords(b: string): string {
  const m = /^trailing_(\d+)$/.exec(b);
  if (m) return `trailing ${m[1]} days`;
  return b.replace(/_/g, " ");
}

/** Every anomaly check the executed-call record holds for this answer. */
export function checksOf(args: { gate?: GateOutcome | null; investigation?: Investigation | null }): AnomalyCheckRecord[] {
  const out: AnomalyCheckRecord[] = [];
  const g = gateRecord(args.gate);
  if (g) out.push(g);
  const walk = (inv: Investigation | null | undefined) => {
    if (!inv) return;
    const ig = gateRecord(inv.gate);
    if (ig) out.push(ig);
    if (inv.anomalyCheck && inv.primaryMetric) {
      const a = inv.anomalyCheck;
      out.push({ metric: inv.primaryMetric, anomalous: !!a.isAnomalous, source: "premise", observed: a.observed, expected: a.expected, deviationPct: a.deviationPct });
    }
    // a declared driver (orders, AOV) measured against its own baseline carries its own verdict
    for (const d of inv.driverChecks ?? []) {
      if (d.status === "ok" && typeof d.anomalous === "boolean") out.push({ metric: d.metric, anomalous: d.anomalous, source: "driver", name: d.displayName, observed: d.current, expected: d.expected ?? null, deviationPct: d.deviationPct ?? null, baseline: d.baseline ?? null, bandPct: d.bandPct ?? null });
    }
    for (const s of inv.secondaries ?? []) walk(s);
  };
  walk(args.investigation);
  return out;
}

/** A label that calls a figure out of the ordinary, or inside its normal range. */
const ABNORMAL = /\b(?:an?\s+)?(?:anomalous(?:ly)?|abnormal(?:ly)?|unusual(?:ly)?)\s+|\b(?:outside|above|below|beyond)\s+(?:the\s+|its\s+|a\s+)?(?:normal|usual|expected|typical)\s+range\b/i;
const NORMAL = /\b(?:within|inside|in line with|in)\s+(?:the\s+|its\s+|a\s+)?(?:normal|usual|expected|typical)\s+range\b/i;
const CODE_PARA = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

const numbers = (text: string) => [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ""))).filter(Number.isFinite);
const same = (n: number, v: number) => Math.abs(n - v) < 0.005 * Math.max(1, Math.abs(v)) || Math.round(v) === n || Math.round(v * 10) / 10 === n;

/** The metrics whose executed figures a clause states (a figure of 10 or more, so a "7 days" is no metric's). */
function clauseMetrics(clause: string, gathered: Pick<MetricResult, "call" | "status" | "value" | "series">[]): Set<string> {
  const nums = numbers(clause).filter((n) => n >= 10);
  const out = new Set<string>();
  for (const r of gathered) {
    if (r.status !== "ok" || !r.call.metric) continue;
    const figs: number[] = [];
    if (typeof r.value === "number") figs.push(r.value);
    for (const row of r.series ?? []) for (const k of ["value", "prior"]) if (typeof row[k] === "number") figs.push(row[k] as number);
    if (nums.some((n) => figs.some((f) => same(n, f)))) out.add(measureKey(`${r.call.table}.${r.call.metric}`));
  }
  return out;
}

const article = (next: string) => (/^(?:[aeiou]|8|11|18|8\d)/i.test(next) ? "an" : "a");

/** The clause without its label: the adjective dropped (the article fixed), a range phrase after a verb read as "moved". */
function unlabel(clause: string): string {
  let out = clause.replace(/\b(an?)\s+(?:anomalous(?:ly)?|abnormal(?:ly)?|unusual(?:ly)?)\s+(\S)/gi, (_m, art: string, next: string) => {
    const a = article(next);
    return `${art[0] === "A" ? a[0]!.toUpperCase() + a.slice(1) : a} ${next}`;
  });
  out = out.replace(/\b(?:anomalous(?:ly)?|abnormal(?:ly)?|unusual(?:ly)?)\s+/gi, "");
  out = out.replace(/\b(?:remained|remains|stayed|stays|was|were|is|are|sat|sits)\s+(?:within|inside|in line with|in|outside|above|below|beyond)\s+(?:the\s+|its\s+|a\s+)?(?:normal|usual|expected|typical)\s+range\b/gi, "moved");
  out = out.replace(/,?\s*(?:within|inside|in line with|outside|above|below|beyond)\s+(?:the\s+|its\s+|a\s+)?(?:normal|usual|expected|typical)\s+range\b/gi, "");
  return out;
}

/**
 * The answer with every "anomalous" / "normal range" label that no executed
 * anomaly check supports taken out of its clause; `removed` lists them.
 */
export function anomalyLabelRepair(
  answer: string,
  gathered: Pick<MetricResult, "call" | "status" | "value" | "series">[],
  checks: AnomalyCheckRecord[],
): { answer: string; removed: string[]; kept: AnomalyCheckRecord[] } {
  if (!ABNORMAL.test(answer) && !NORMAL.test(answer)) return { answer, removed: [], kept: [] };
  const removed: string[] = [];
  const kept: AnomalyCheckRecord[] = [];
  const paras = answer.split(/\n{2,}/).map((para) => {
    if (CODE_PARA.test(para.trim())) return para;
    return para
      .split(/(?<=[.!?])\s+/)
      .map((sentence) =>
        sentence
          .split(/(,\s+|;\s+|\s+(?:while|whereas|but)\s+)/)
          .map((clause) => {
            const abnormal = ABNORMAL.test(clause);
            const normal = !abnormal && NORMAL.test(clause);
            if (!abnormal && !normal) return clause;
            // the clause's own figures, else its sentence's ("remained within normal range, dipping from ₹448 to ₹435")
            const own = clauseMetrics(clause, gathered);
            const metrics = own.size ? own : clauseMetrics(sentence, gathered);
            const agrees = (c: AnomalyCheckRecord) => c.anomalous === null || c.anomalous === abnormal;
            const backing = (metrics.size ? checks.filter((c) => metrics.has(measureKey(c.metric))) : checks).filter(agrees);
            if (backing.length) {
              kept.push(...backing);
              return clause;
            }
            removed.push(clause.trim());
            return unlabel(clause);
          })
          .join(""),
      )
      .join(" ");
  });
  return { answer: paras.join("\n\n"), removed, kept };
}

/**
 * "Checked: Bills 955 against an expected 691 (+38.2%, outside its normal
 * range); Average Bill Value ₹435 against an expected ₹472.83 (−8%, within its
 * normal range)." — the check behind each label the answer kept, so the label
 * reads with its evidence. Only a driver's check: the gate's own verdict is
 * already said in plain words with its expected value (owner-text.ts
 * plainGateVerdict). Null when no kept driver check carries its figures.
 */
export function anomalyEvidenceLine(kept: AnomalyCheckRecord[], answer = "", all: AnomalyCheckRecord[] = kept): string | null {
  const seen = new Set<string>();
  // Round 6 (r1): the baseline the primary was judged against; a driver judged against another one says so
  const primaryBaseline = all.find((c) => c.source === "gate" && c.baseline)?.baseline ?? null;
  const parts: string[] = [];
  for (const c of kept) {
    const k = measureKey(c.metric);
    if (c.source !== "driver" || seen.has(k) || typeof c.observed !== "number" || typeof c.expected !== "number") continue;
    seen.add(k);
    const [table, metric] = c.metric.includes(".") ? c.metric.split(".") : ["", c.metric];
    const def = SEMANTIC_LAYER.tables[table!]?.metrics.find((m) => m.name === metric);
    const name = (c.name ?? def?.displayName ?? metric!).replace(/\s*\([^)]*\)\s*$/, "");
    const money = /₹|inr/i.test(`${def?.unit ?? ""} ${c.name ?? ""} ${def?.displayName ?? ""}`);
    const fig = (v: number) => (money ? (Math.abs(v) >= 1e5 ? rupeesShort(v) : `₹${(Math.round(v * 100) / 100).toLocaleString("en-IN")}`) : Math.round(v).toLocaleString("en-IN"));
    const bits = [
      typeof c.deviationPct === "number" ? `${c.deviationPct > 0 ? "+" : c.deviationPct < 0 ? "−" : ""}${Math.abs(c.deviationPct)}%` : "",
      c.anomalous === null ? "" : c.anomalous ? "outside its normal range" : "within its normal range",
    ].filter(Boolean);
    const own = !!c.baseline && c.baseline !== primaryBaseline;
    if (own) {
      const dev = typeof c.deviationPct === "number" ? `${c.deviationPct > 0 ? "+" : c.deviationPct < 0 ? "−" : ""}${Math.abs(c.deviationPct)}%` : "";
      const band = typeof c.bandPct === "number" ? `±${c.bandPct}%` : "";
      const range = c.anomalous === null ? "" : `${c.anomalous ? "outside" : "within"} ${band ? `its ${band} normal range` : "its normal range"}`;
      const tail = [baselineWords(c.baseline!), dev, range].filter(Boolean).join(", ");
      parts.push(`${name} ${fig(c.observed)} against its own baseline of ${fig(c.expected)} (${tail})`);
      continue;
    }
    parts.push(`${name} ${fig(c.observed)} against an expected ${fig(c.expected)}${bits.length ? ` (${bits.join(", ")})` : ""}`);
  }
  if (!parts.length) return null;
  const line = `Checked: ${parts.join("; ")}.`;
  return answer.includes(line) ? null : line;
}
