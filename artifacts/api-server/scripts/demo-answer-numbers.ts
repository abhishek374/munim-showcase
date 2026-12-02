/**
 * The numbers behind a saved demo answer, so a data change that makes an answer stale is caught
 * without an LLM call.
 *
 * A saved AskResult carries `lastMetricCalls` (the executed plan). Replaying them through
 * executeMetricCalls — the same no-LLM re-execution Ask's router uses for "same question, fresh
 * data" — gives the figures the answer's prose and table were built from. At capture time they are
 * written beside the answer as `ask/<id>.calls.json` (the baseline); `demo:refresh` replays them
 * against the current data and names every answer whose figures moved.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MetricCall, MetricResult } from "../src/features/ask/metric-tool.js";

export interface CallNumbers {
  /** The call as planned, stable-keyed. */
  call: string;
  label: string;
  status: string;
  value?: number | null;
  /** Series rows: dimension values as strings, measures as numbers. */
  rows?: Record<string, string | number | null>[];
}

/** Two figures are the same if they agree to 0.1% (formatting and float noise, not a data change). */
const TOLERANCE = 0.001;

function stableKey(call: MetricCall): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(sort(call));
}

function normaliseRows(series: Record<string, unknown>[] | undefined): CallNumbers["rows"] {
  if (!series) return undefined;
  const rows = series.map((r) =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, typeof v === "number" ? v : v === null || v === undefined ? null : String(v)]),
    ) as Record<string, string | number | null>,
  );
  const dimKey = (r: Record<string, unknown>) =>
    Object.entries(r).filter(([, v]) => typeof v !== "number").map(([k, v]) => `${k}=${v}`).sort().join("|");
  return rows.sort((a, b) => dimKey(a).localeCompare(dimKey(b)));
}

/** Replay an answer's executed calls against the current data. */
export async function numbersFor(answer: { lastMetricCalls?: MetricCall[] }): Promise<CallNumbers[]> {
  const calls = answer.lastMetricCalls ?? [];
  if (!calls.length) return [];
  const { executeMetricCalls } = await import("../src/features/ask/metric-tool.js");
  const results: MetricResult[] = await executeMetricCalls(calls, calls.length);
  return results.map((r) => ({
    call: stableKey(r.call),
    label: r.label,
    status: r.status,
    ...(r.value !== undefined ? { value: r.value } : {}),
    ...(r.series ? { rows: normaliseRows(r.series) } : {}),
  }));
}

const differ = (a: number, b: number) => Math.abs(a - b) > TOLERANCE * Math.max(Math.abs(a), Math.abs(b), 1e-9);
const fmt = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : Math.abs(n) >= 100 ? Math.round(n).toLocaleString("en-IN") : String(Math.round(n * 1000) / 1000);

/** What moved between a baseline and now, one line per change (empty = the answer still holds). */
export function compareNumbers(before: CallNumbers[], now: CallNumbers[]): string[] {
  const out: string[] = [];
  const byCall = new Map(now.map((n) => [n.call, n]));
  for (const b of before) {
    const n = byCall.get(b.call);
    if (!n) {
      out.push(`${b.label}: no longer returned`);
      continue;
    }
    if (b.status !== n.status) out.push(`${b.label}: ${b.status} → ${n.status}`);
    if (typeof b.value === "number" && typeof n.value === "number" && differ(b.value, n.value)) {
      out.push(`${b.label}: ${fmt(b.value)} → ${fmt(n.value)}`);
    }
    const br = b.rows ?? [];
    const nr = n.rows ?? [];
    if (br.length !== nr.length) {
      out.push(`${b.label}: ${br.length} rows → ${nr.length} rows`);
      continue;
    }
    let changedCells = 0;
    let example = "";
    br.forEach((row, i) => {
      for (const [k, v] of Object.entries(row)) {
        const w = nr[i]![k];
        const moved = typeof v === "number" && typeof w === "number" ? differ(v, w) : v !== w;
        if (moved) {
          changedCells++;
          if (!example) example = ` (e.g. ${k}: ${typeof v === "number" ? fmt(v) : v} → ${typeof w === "number" ? fmt(w) : w})`;
        }
      }
    });
    if (changedCells) out.push(`${b.label}: ${changedCells} figure(s) in its table changed${example}`);
  }
  return out;
}

export function baselinePath(askDir: string, id: string): string {
  return path.join(askDir, `${path.basename(id)}.calls.json`);
}

export function readBaseline(askDir: string, id: string): CallNumbers[] | null {
  const p = baselinePath(askDir, id);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as CallNumbers[]) : null;
}

export function writeBaseline(askDir: string, id: string, numbers: CallNumbers[]): void {
  writeFileSync(baselinePath(askDir, id), JSON.stringify(numbers, null, 2) + "\n");
}
