/**
 * v3 tables with no TableDef (agent-profile-table, 16-Sep-2026).
 *
 * The agent engine's TABLE INDEX (agent-engine.ts's tableIndex()) lists only
 * SEMANTIC_LAYER.tables — a v3 table the semantic layer has not declared has
 * no entry there and is otherwise invisible to the agent: describe_table and
 * distinct_values both resolve through SEMANTIC_LAYER.tables, so the only
 * tool that can reach an undeclared table is profile_table, and only if the
 * agent knows its name. This module names what data/v3/manifest.json has
 * that the semantic layer doesn't — one line for the agent's prompt
 * (undeclaredTablesLine), and the raw list for the WORKFLOW planner's own
 * profile_table use (undeclaredTableNames — workflow-profile-table.ts picks
 * candidates from it by name overlap with a semantic-layer gap).
 *
 * The underlying fetch must stay out of the request path for both engines:
 * agent-engine.ts's tableIndex() runs inside agentSystemPrompt(), whose
 * output is the explicitly-cached static prefix, so it must stay synchronous;
 * the workflow's plan node already pays for one or two LLM calls and must not
 * also wait on a discovery fetch it will use on the rare gap turn only. So
 * this is warmed once, out of band, from loadContextStep (pipeline-steps.ts)
 * — the one place a real turn already awaits the data service before
 * building the prompt (getStoreListContext / stores.ts does the same thing
 * for the STORES block). A unit test that calls tableIndex() /
 * agentSystemPrompt() / the workflow's plan node directly, without going
 * through loadContextStep, never triggers a fetch and sees an empty
 * line/list — deterministic, so none of the existing sync tests needed to
 * change.
 */
import { DATA_SVC } from "./config.js";
import { rawTableName, SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { brandState } from "../../lib/brand-context.js";

// Per brand (multi-brand): each brand's v3 has its own tables.
const state = brandState(() => ({ cache: undefined as string[] | undefined, warming: undefined as Promise<void> | undefined }));

/** Every table name the semantic layer already resolves — its own name, and the real table behind its realSource. Exported so a caller (workflow-profile-table.ts) can classify a rawSpec/invalidRef table the same way. */
export function declaredTableNames(): Set<string> {
  const names = new Set<string>();
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    names.add(t.name);
    const raw = t.realSource ? rawTableName(t.realSource) : null;
    if (raw) names.add(raw);
  }
  return names;
}

async function fetchUndeclared(): Promise<string[]> {
  const r = await fetch(`${DATA_SVC}/data/v3/tables`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body: unknown = await r.json();
  if (!Array.isArray(body)) throw new Error("not a list");
  const declared = declaredTableNames();
  return body.map(String).filter((n) => !declared.has(n)).sort();
}

/** Fire-and-forget: populate the cache once per process. Safe to call repeatedly (a no-op once warm or warming). */
export function warmUndeclaredTables(): void {
  const st = state();
  if (st.cache !== undefined || st.warming) return;
  st.warming = fetchUndeclared()
    .then((names) => {
      st.cache = names;
    })
    .catch(() => {
      st.cache = []; // best-effort — both callers still work with nothing to name
    })
    .finally(() => {
      st.warming = undefined;
    });
}

/** The undeclared v3 table names (possibly []), or [] before the first warm has resolved. */
export function undeclaredTableNames(): string[] {
  return state().cache ?? [];
}

/** The agent TABLE INDEX's one-line rendering of undeclaredTableNames(), or "" when there is nothing to name. */
export function undeclaredTablesLine(): string {
  const names = undeclaredTableNames();
  return names.length ? `UNDECLARED v3 tables (no TableDef — open with profile_table, never describe_table): ${names.join(", ")}` : "";
}

/** Test-only: forget the cached list so a test can control warmUndeclaredTables's next call. */
export function resetUndeclaredTablesCache(): void {
  const st = state();
  st.cache = undefined;
  st.warming = undefined;
}
