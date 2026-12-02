/**
 * Ask agent — the `profile_table` tool's data-service call (agent-profile-table, 16-Sep-2026).
 *
 * A direct `fetch` to DATA_SVC, the same plain way metric-tool.ts's executeOne
 * calls `/data/metric` — never through the Express `/v3` proxy
 * (analytics/routes/v3.ts), which the materializations cache wraps for
 * immutable board/pulse payloads keyed on the data version. A profile is
 * metadata the agent reads once per question, not a payload worth pinning to
 * a snapshot, so it bypasses that cache entirely and is never cached here
 * either — GET /data/v3/profile/<table> on the data service is cheap (bounded
 * scans, see table_profile.py) and its answer can only go stale across a data
 * publish, which a per-call fetch already handles for free.
 */
import { capabilityGatedColumnSpec } from "./capability-gate.js";
import { DATA_SVC } from "./config.js";
import { isUploadTableName, uploadSourceHeaders } from "./upload-tables.js";

/** Options form of fetchTableProfile's trailing arguments (T11 adds `owner`). */
export interface TableProfileOptions {
  top?: number;
  timeoutMs?: number;
  /**
   * The user id, for a SESSION UPLOAD table (upload_<12hex>, T11): the data
   * service profiles an upload only for its owner, so `?owner=` is added
   * when the table is an upload. Ignored for a real v3 table.
   */
  owner?: string;
}

export interface TableProfileColumn {
  name: string;
  type: string;
  class: "identifier" | "dimension" | "metric" | "date" | "text" | "boolean";
  nullRate: number;
  distinct: number;
  min?: number | string | null;
  median?: number | string | null;
  max?: number | string | null;
  trueRate?: number;
  topValues?: { value: string; count: number }[];
  placeholders?: Record<string, number> | string[];
  note?: string;
}

export interface TableProfile {
  table: string;
  rows: number;
  sampled: boolean;
  sampleNote?: string;
  dateColumn: string | null;
  dateMin?: string | null;
  dateMax?: string | null;
  missingDays?: number | null;
  grainCandidates: string[];
  dimensions: string[];
  identifiers: string[];
  text: string[];
  columns: TableProfileColumn[];
}

/**
 * A real v3 table's profile, or `{ error }` — a 404 (unknown table) is turned
 * into a hint pointing back at the TABLE INDEX's undeclared-tables line and
 * describe_table's rawSpecTable, the two ways the agent is meant to learn a
 * real table name in the first place.
 *
 * `timeoutMs`, when given, bounds the request (AbortSignal.timeout) — the
 * agent tool leaves it unset (its own loop-level budget already bounds a
 * stuck call); the workflow's profile-then-replan (workflow-profile-table.ts)
 * sets a short one, since it must fall through to today's behaviour rather
 * than hang a turn on a slow data service.
 */
export async function fetchTableProfile(
  table: string,
  topOrOpts?: number | TableProfileOptions,
  timeoutMsArg?: number,
): Promise<TableProfile | { error: string }> {
  // Backward compatible: (table, top?, timeoutMs?) as before, or
  // (table, { top?, timeoutMs?, owner? }) — the agent's profile_table /
  // describe_table caller passes `{ owner }` for an upload_ name.
  const o: TableProfileOptions = typeof topOrOpts === "object" && topOrOpts ? topOrOpts : { top: topOrOpts as number | undefined, timeoutMs: timeoutMsArg };
  const top = o.top;
  const timeoutMs = o.timeoutMs ?? timeoutMsArg;
  const t = table.trim();
  if (!t) return { error: "table is required" };
  const params = new URLSearchParams();
  if (top) params.set("top", String(top));
  if (o.owner && isUploadTableName(t)) params.set("owner", o.owner);
  const qs = params.size ? `?${params.toString()}` : "";
  let r: Response;
  try {
    const headers = await uploadSourceHeaders(o.owner, [t]);
    r = await fetch(`${DATA_SVC}/data/v3/profile/${encodeURIComponent(t)}${qs}`, { headers, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
  } catch (err) {
    return { error: `data service unreachable: ${String((err as Error)?.message ?? err)}` };
  }
  if (r.status === 404) {
    if (isUploadTableName(t)) {
      return { error: `unknown upload table ${t} — it has expired or belongs to another conversation; attach the file again.` };
    }
    return {
      error: `Unknown v3 table "${t}" — not in data/v3/manifest.json and not a table the data service knows. Use a name from the TABLE INDEX's undeclared-tables line, or a rawSpecTable from describe_table.`,
    };
  }
  if (r.status === 403 && isUploadTableName(t)) {
    return { error: `upload table ${t} is not yours to read — attach the file to this conversation to use it.` };
  }
  if (!r.ok) {
    return { error: `data service returned HTTP ${r.status} for profile_table(${t})` };
  }
  return maskGatedColumns((await r.json()) as TableProfile);
}

/**
 * Brand mode: a column that backs only gated metrics (capability-gate.ts)
 * keeps its name, type and null rate, but not its values — a profile's
 * median of agg_trading_day.gross_margin_pct is the gated margin by another
 * door. A no-op in legacy mode, where nothing is gated.
 */
export function maskGatedColumns(profile: TableProfile): TableProfile {
  if (!Array.isArray(profile?.columns)) return profile;
  let masked = false;
  const columns = profile.columns.map((c) => {
    const gated = capabilityGatedColumnSpec([profile.table], { column: c.name });
    if (!gated || gated.kind !== "not_computable") return c;
    masked = true;
    const { min: _min, median: _median, max: _max, topValues: _top, ...keep } = c;
    return { ...keep, note: `values withheld: ${gated.reason} Needs: ${gated.unblockedBy}` };
  });
  return masked ? { ...profile, columns } : profile;
}
