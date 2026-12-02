/**
 * Ask agent / workflow — the value-discovery data-service call (agent-value-discovery, 16-Sep-2026).
 *
 * A direct `fetch` to DATA_SVC's `GET /data/v3/values/search`, the same plain
 * way table-profile-tool.ts calls the profile endpoint and metric-tool.ts's
 * executeOne calls `/data/metric` — never through the Express `/v3` proxy
 * the materializations cache wraps for immutable board/pulse payloads. A
 * value lookup is a per-question resolution step, not a payload worth
 * pinning to a data version, and the data service's own query is already
 * cheap (bounded candidate pool, see value_search.py) — a per-call fetch is
 * simpler than adding a second caching layer for a call this rare.
 *
 * Shared by two callers with different cost postures:
 *  - `workflow-value-discovery.ts` (graph.ts's `plan` node) — a short,
 *    caller-supplied `timeoutMs` so a slow data service falls through to
 *    today's behaviour rather than holding up a turn, exactly the contract
 *    table-profile-tool.ts's `fetchTableProfile` already documents.
 *  - `agent-engine.ts`'s `distinct_values` tool — no timeout (the loop's own
 *    turn/tool-call budget already bounds a stuck call).
 */
import { DATA_SVC } from "./config.js";
import { isUploadTableName, uploadSourceHeaders } from "./upload-tables.js";

/** Trailing options (T11 follow-up): the owner, for a SESSION UPLOAD table. */
export interface ValueSearchOptions {
  /**
   * The user id, for an `upload_<12hex>` table (T11): the data service
   * searches an upload's values only for its owner, so `?owner=` is added
   * when the table is an upload — the same pattern as table-profile-tool.ts.
   * Ignored for a real v3 table.
   */
  owner?: string;
}

export interface ValueSearchCandidate {
  value: string;
  /** The entity id this value resolves to, when the table declares one (e.g. sku_id for sku_name). Absent otherwise. */
  id?: string;
  /** 0..1, deterministic — see value_search.py's module docstring for the three-tier scoring rule. */
  score: number;
}

export interface ValueSearchResult {
  table: string;
  column: string;
  query: string;
  idColumn: string | null;
  isCurrentOnly: boolean;
  candidates: ValueSearchCandidate[];
  /** True when the real candidate pool exceeded the data service's cap — some real value was never scored at all. */
  truncated: boolean;
  /** Every stored value, most rows first, when the column has few enough distinct values (ALL_VALUES_MAX); null/absent otherwise or from an older data service. */
  allValues?: { value: string; rows: number }[] | null;
  /** The phrase the candidates actually contain when it differs from `query` — the singular of a plural query ("DIY block set" for "DIY block sets"); absent otherwise or from an older data service. */
  matchedPhrase?: string;
}

/**
 * Fuzzy-rank `table`.`column`'s real values against `query`. `table` is the
 * REAL v3 table name (table-profile-tool.ts's convention, not the semantic
 * table key) — callers resolve that first (rawTableName(t.realSource) for a
 * semantic table's filter column, or the rawSpec table directly).
 *
 * Returns `{ error }` rather than throwing — network failure, a non-2xx
 * response, or an empty query are all just "no ranking available" to the
 * caller, which already has its own "fall through to today's behaviour"
 * rule for exactly this shape (see workflow-value-discovery.ts and
 * agent-engine.ts's distinctValues).
 */
export async function searchValues(
  table: string,
  column: string,
  query: string,
  k?: number,
  timeoutMs?: number,
  opts?: ValueSearchOptions,
): Promise<ValueSearchResult | { error: string }> {
  const t = table.trim();
  const c = column.trim();
  const q = query.trim();
  if (!t || !c) return { error: "table and column are required" };
  if (!q) return { error: "query is required" };
  const qs = new URLSearchParams({ table: t, column: c, query: q, ...(k ? { k: String(k) } : {}) });
  if (opts?.owner && isUploadTableName(t)) qs.set("owner", opts.owner);
  let r: Response;
  try {
    const headers = await uploadSourceHeaders(opts?.owner, [t]);
    r = await fetch(`${DATA_SVC}/data/v3/values/search?${qs}`, { headers, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
  } catch (err) {
    return { error: `data service unreachable: ${String((err as Error)?.message ?? err)}` };
  }
  if (r.status === 404) {
    if (isUploadTableName(t)) return { error: `unknown upload table ${t} — it has expired or belongs to another conversation; attach the file again.` };
    return { error: `unknown v3 table ${JSON.stringify(t)}` };
  }
  if (!r.ok) {
    let detail = "";
    try {
      detail = ((await r.json()) as { detail?: string })?.detail ?? "";
    } catch {
      // best-effort — an empty detail still returns a useful HTTP-status error below
    }
    return { error: `data service returned HTTP ${r.status} for values/search(${t}.${c}, ${JSON.stringify(q)})${detail ? `: ${detail}` : ""}` };
  }
  return (await r.json()) as ValueSearchResult;
}

export interface DescribeCandidate {
  id: string;
  [column: string]: string | number | boolean | null | undefined;
}

export interface DescribeResult {
  table: string;
  idColumn: string;
  candidates: DescribeCandidate[];
}

/**
 * Distinguishing attributes for a handful of candidate ids (17-Sep-2026,
 * ask-value-discovery-wording) — `GET /data/v3/values/describe`, the same
 * plain-fetch shape as `searchValues`. Only tables with a curated
 * describe-column allowlist on the data service (today: `dim_sku`) answer
 * this; anything else 404s. Returns `{ error }` the same way `searchValues`
 * does — the caller's job (workflow-value-discovery.ts) is to fall back to
 * plain value+id when this fails or times out, never to let a description
 * lookup break the clarifying question it enriches.
 */
export async function describeCandidates(table: string, idColumn: string, ids: string[], timeoutMs?: number, opts?: ValueSearchOptions): Promise<DescribeResult | { error: string }> {
  const t = table.trim();
  const c = idColumn.trim();
  if (!t || !c || !ids.length) return { error: "table, idColumn and ids are required" };
  const qs = new URLSearchParams({ table: t, idColumn: c, ids: ids.join(",") });
  if (opts?.owner && isUploadTableName(t)) qs.set("owner", opts.owner);
  let r: Response;
  try {
    r = await fetch(`${DATA_SVC}/data/v3/values/describe?${qs}`, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined);
  } catch (err) {
    return { error: `data service unreachable: ${String((err as Error)?.message ?? err)}` };
  }
  if (!r.ok) {
    let detail = "";
    try {
      detail = ((await r.json()) as { detail?: string })?.detail ?? "";
    } catch {
      // best-effort — an empty detail still returns a useful HTTP-status error below
    }
    return { error: `data service returned HTTP ${r.status} for values/describe(${t}, ${JSON.stringify(ids)})${detail ? `: ${detail}` : ""}` };
  }
  return (await r.json()) as DescribeResult;
}
