/**
 * The data note (9-Oct-2026, ASK_DATA_INCIDENT_NOTE, default off). When an
 * answer read a table over days that d2c's data incident register says are
 * wrong — a partial pull, a missing day, a spike the history does not explain
 * — it adds ONE short code-built line, shaped like the settling line:
 *
 *   Data note: Sessions for 30 Sep–1 Oct are incomplete — 6 of 24 hours were
 *   read on 30 Sep (suspected, not yet confirmed).
 *
 * The incidents come from the brand folder's data_incidents.json (written by
 * d2c's exporter beside capabilities.json) through the data service's
 * GET /data/incidents, per brand. The line is code-built from the register's
 * own figures, never by the LLM; it is added after validation and starts with
 * a code-line prefix, so the shipped-text checks treat it as code-built.
 * Only for an incident whose days overlap a window this turn executed (main,
 * comparison or step window) AND whose Munim tables include a table the turn
 * read; resolved incidents are left out.
 *
 * The same flag also adds the open incidents (one short line each) to the
 * standing context the planner and the answer read (pipeline-steps.ts
 * loadContextStep), so the answer may mention them and the validator grounds
 * their figures like the rest of the data snapshot.
 *
 * Off: no fetch, no context line, no note — answers are byte-identical.
 */
import { logger } from "../../lib/logger.js";
import { currentBrandId } from "../../lib/brand-context.js";
import { DATA_SVC } from "./config.js";
import type { MetricResult } from "./metric-tool.js";

export interface DataIncident {
  id: string;
  table: string;
  metric: string | null;
  kind: "gap" | "partial" | "spike" | "drop" | "outage" | "late";
  date_from: string;
  date_to: string;
  grain?: string | null;
  status?: string | null;
  cause?: string | null;
  resolved_at?: string | null;
  munim_tables: string[];
  magnitude: {
    observed?: number | null;
    expected?: number | null;
    pct?: number | null;
    missing_units?: number | null;
    unit?: string | null;
    day?: string | null;
  };
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(["gap", "partial", "spike", "drop", "outage", "late"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const TTL_MS = 60_000;

/** The body of GET /data/incidents → the open, well-formed incidents of `brandId` (others dropped). */
export function parseIncidents(body: unknown, brandId: string): DataIncident[] {
  const b = body as { brandId?: unknown; incidents?: unknown } | null;
  if (!b || b.brandId !== brandId || !Array.isArray(b.incidents)) return [];
  return (b.incidents as DataIncident[]).filter(
    (i) =>
      !!i &&
      KINDS.has(i.kind) &&
      ISO.test(String(i.date_from)) &&
      ISO.test(String(i.date_to)) &&
      i.date_from <= i.date_to &&
      Array.isArray(i.munim_tables) &&
      !i.resolved_at &&
      i.status !== "dismissed",
  );
}

const cache = new Map<string, { at: number; rows: DataIncident[] }>();

/** Test seam. */
export function clearIncidentCache(): void {
  cache.clear();
}

/** The current brand's open incidents, cached a minute per brand. Never throws. */
export async function fetchDataIncidents(fetcher: typeof fetch = fetch, now = Date.now()): Promise<DataIncident[]> {
  const brand = currentBrandId();
  const hit = cache.get(brand);
  if (hit && now - hit.at < TTL_MS) return hit.rows;
  let rows: DataIncident[] = [];
  try {
    const r = await fetcher(`${DATA_SVC}/data/incidents`, { signal: AbortSignal.timeout(5000) });
    rows = r.ok ? parseIncidents(await r.json(), brand) : [];
  } catch (err) {
    logger.info({ err: String((err as Error)?.message ?? err) }, "data-incident-note: incidents unavailable — no data note");
    return [];
  }
  if (cache.size > 100) cache.clear();
  cache.set(brand, { at: now, rows });
  return rows;
}

const dayWords = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
const rangeWords = (a: string, b: string) =>
  a === b ? dayWords(a) : a.slice(0, 7) === b.slice(0, 7) ? `${Number(a.slice(8, 10))}–${dayWords(b)}` : `${dayWords(a)}–${dayWords(b)}`;
const num = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n).toLocaleString("en-IN") : null);

function subject(i: DataIncident): string {
  const m = (i.metric ?? i.table).replace(/_/g, " ");
  return m.charAt(0).toUpperCase() + m.slice(1);
}

/** One incident in one sentence, every figure from the register. */
export function incidentSentence(i: DataIncident): string {
  const g = i.magnitude ?? {};
  const when = rangeWords(i.date_from, i.date_to);
  const on = g.day && ISO.test(g.day) ? dayWords(g.day) : null;
  const obs = num(g.observed);
  const exp = num(g.expected);
  const hours = g.unit === "hours";
  let s: string;
  switch (i.kind) {
    case "partial":
      s = `${subject(i)} for ${when} are incomplete${hours && obs && exp && on ? ` — ${obs} of ${exp} hours were read on ${on}` : ""}`;
      break;
    case "gap":
      s = `${subject(i)} for ${when} are missing${hours ? " — no hours were read" : exp ? ` — 0 against about ${exp} a day` : ""}`;
      break;
    case "spike":
    case "drop":
      s = `${subject(i)} on ${when} include ${i.kind === "spike" ? "a spike" : "a drop"}${obs && exp && on ? ` — ${obs} on ${on} against about ${exp} a day` : ""}`;
      break;
    default:
      s = `${subject(i)} for ${when} may be incomplete (${i.kind === "late" ? "arrived late" : "source outage"})`;
  }
  if (i.cause) s += `; cause: ${i.cause}`;
  if (!i.status || i.status === "suspected") s += " (suspected, not yet confirmed)";
  return `${s}.`;
}

/** Every table name a call read: its table, a raw spec's table, a derived query's from/to tables. */
export function tablesRead(gathered: Pick<MetricResult, "call" | "status">[]): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "from" || k === "to" || k === "table") && typeof x === "string") out.add(x);
      else walk(x);
    }
  };
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    if (r.call.table) out.add(r.call.table);
    if (r.call.rawSpec?.table) out.add(r.call.rawSpec.table);
    if (r.call.derived) walk(r.call.derived);
  }
  return out;
}

type Win = { start: string | null; end: string | null };

function windowsRead(gathered: Pick<MetricResult, "status" | "window" | "compareWindow" | "stepWindows">[]): Win[] {
  return gathered
    .filter((r) => r.status === "ok")
    .flatMap((r) => [r.window, r.compareWindow, ...(r.stepWindows ?? [])])
    .filter((w): w is Win => !!w && !!w.start && !!w.end);
}

/** The incidents this turn's executed windows and tables overlap. */
export function overlappingIncidents(
  incidents: DataIncident[],
  gathered: Pick<MetricResult, "call" | "status" | "window" | "compareWindow" | "stepWindows">[],
): DataIncident[] {
  const tables = tablesRead(gathered);
  const wins = windowsRead(gathered);
  if (!tables.size || !wins.length) return [];
  return incidents
    .filter((i) => i.munim_tables.some((t) => tables.has(t)))
    .filter((i) => wins.some((w) => i.date_from <= w.end! && i.date_to >= w.start!))
    .sort((a, b) => a.date_from.localeCompare(b.date_from) || a.id.localeCompare(b.id));
}

/** The "Data note:" line for these incidents (at most three), or null. */
export function dataNoteText(incidents: DataIncident[]): string | null {
  if (!incidents.length) return null;
  return `Data note: ${incidents.slice(0, 3).map(incidentSentence).join(" ")}`;
}

/** The note for this answer, or null (flag checked by the caller). Never throws. */
export async function dataIncidentNote(
  answer: string,
  gathered: Pick<MetricResult, "call" | "status" | "window" | "compareWindow" | "stepWindows">[],
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  if (!answer || /^Data note:/m.test(answer)) return null;
  const rows = await fetchDataIncidents(fetcher);
  return dataNoteText(overlappingIncidents(rows, gathered));
}

/** The standing-context block (one short line per open incident), or "" when there is none. */
export function incidentContextBlock(incidents: DataIncident[]): string {
  if (!incidents.length) return "";
  const lines = incidents
    .slice(0, 10)
    .map((i) => `- ${incidentSentence(i)} [tables: ${i.munim_tables.join(", ")}]`);
  return [
    "DATA INCIDENTS (recorded problems in the source data; when an answer reads these tables over these days, say those days' figures are affected — code adds a 'Data note:' line, never write one yourself):",
    ...lines,
  ].join("\n");
}
