/**
 * Pulse config durable store.
 *
 * Source of truth is Postgres (`pulse_config` table), not a module-level Map.
 * On first access the registry tiles are seeded once (missing rows only —
 * saved rows are never overwritten), and every mutation is written through so
 * config survives an API-server restart.
 *
 * A small in-memory cache holds the current snapshot to keep routes simple;
 * `_testResetStore()` drops it so the next read reloads from the DB (used to
 * simulate a restart in tests and to make the store reloadable on handoff).
 */
import { brandState } from "../../lib/brand-context.js";
import { snapshotKeyPrefix } from "../materializations/board-catalog.js";
import { pool } from "@workspace/db";
import { METRICS_REGISTRY, type ReportSpec } from "../ask/semantic-layer/metrics-registry.js";

const TABLE = "pulse_config";

// Per brand (multi-brand): one brand's edited tile specs never configure
// another's. A brand's rows carry its key namespace in the id column
// (`brand:<id>:R1`); the demo's ids are unchanged.
const state = brandState(() => ({ cache: null as Map<string, ReportSpec> | null }));
const dbId = (id: string): string => snapshotKeyPrefix() + id;
function ownRowsSql(): string {
  const p = snapshotKeyPrefix();
  return p ? `left(id, ${p.length}) = '${p}'` : `id NOT LIKE 'brand:%'`;
}

async function ensureTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      "id" text PRIMARY KEY,
      "spec" jsonb NOT NULL,
      "updated_at" timestamp with time zone NOT NULL DEFAULT now()
    )
  `);
}

/**
 * Load the full config snapshot, seeding registry defaults that are missing.
 * Saved rows (an edited registry tile) take precedence and are never reseeded.
 */
async function load(): Promise<Map<string, ReportSpec>> {
  const st = state();
  if (st.cache) return st.cache;
  await ensureTable();
  const { rows } = await pool.query<{ id: string; spec: ReportSpec }>(
    `SELECT id, spec FROM ${TABLE} WHERE ${ownRowsSql()}`,
  );
  const map = new Map<string, ReportSpec>();
  const prefix = snapshotKeyPrefix();
  for (const row of rows) map.set(row.id.slice(prefix.length), row.spec);

  const missing: ReportSpec[] = [];
  for (const [id, spec] of Object.entries(METRICS_REGISTRY)) {
    if (!map.has(id)) {
      const full = { ...spec };
      map.set(id, full);
      missing.push(full);
    }
  }
  for (const spec of missing) {
    await pool.query(
      `INSERT INTO ${TABLE} (id, spec) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [dbId(spec.id), JSON.stringify(spec)],
    );
  }

  st.cache = map;
  return map;
}

export async function getAllTiles(): Promise<ReportSpec[]> {
  return Array.from((await load()).values());
}

export async function getTile(id: string): Promise<ReportSpec | undefined> {
  return (await load()).get(id);
}

export async function saveTile(id: string, spec: ReportSpec): Promise<void> {
  await pool.query(
    `INSERT INTO ${TABLE} (id, spec, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO UPDATE SET spec = EXCLUDED.spec, updated_at = now()`,
    [dbId(id), JSON.stringify(spec)],
  );
  (await load()).set(id, spec);
}

export async function deleteTile(id: string): Promise<boolean> {
  const map = await load();
  if (!map.has(id)) return false;
  await pool.query(`DELETE FROM ${TABLE} WHERE id = $1`, [dbId(id)]);
  map.delete(id);
  return true;
}

function nextAgentId(map: Map<string, ReportSpec>): string {
  let max = 0;
  for (const id of map.keys()) {
    if (id.startsWith("AG")) {
      const n = parseInt(id.slice(2), 10);
      if (!Number.isNaN(n) && n > max) max = n;
    }
  }
  return `AG${max + 1}`;
}

export async function createTile(data: Omit<ReportSpec, "id">): Promise<ReportSpec> {
  const map = await load();
  const id = nextAgentId(map);
  const spec: ReportSpec = { ...data, id };
  await pool.query(
    `INSERT INTO ${TABLE} (id, spec, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO NOTHING`,
    [dbId(id), JSON.stringify(spec)],
  );
  map.set(id, spec);
  return spec;
}

/** Drop the in-memory cache so the next read reloads from Postgres. Test-only. */
export async function _testResetStore(): Promise<void> {
  state().cache = null;
  await load();
}
