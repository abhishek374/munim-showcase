/**
 * Ask Munim — dimension filter resolver.
 *
 * Execution-layer defense-in-depth for FK-style dimension columns (store_id,
 * drop_id, campaign_id, ...): the planner sometimes emits a filter on the
 * WRONG column (a display-name column that doesn't exist on the target
 * table — e.g. store_name on v4_inventory_snapshot, board-01, 24-Aug eval)
 * or the RIGHT column with a guessed/wrong VALUE (a slugified display name
 * instead of the real id — the original store_id bug this generalizes).
 * Both are resolved here, before validation/execution, against the app's
 * own canonical dimension-list endpoints (/data/v3/stores, /data/v3/drops,
 * /data/v3/campaigns — dim_store / agg_drop_status / agg_campaign) — the same
 * source of truth the rest of the app already trusts.
 *
 * Deliberately NOT a join against the raw v3 dimension tables (dim_store
 * etc.): confirmed live that they carry a different id format/naming
 * convention (integer ids, "Online Store" vs the app-facing "s9"/"Web") than
 * every v4 table uses — joining against them directly would need per-table
 * type reconciliation and risks a silently-wrong join. The canonical
 * `/data/<family>` endpoints are already normalized to the v4 convention,
 * so resolving through them sidesteps that class of bug entirely.
 *
 * Also deliberately NOT a general cross-table join engine: this only
 * resolves values/columns for id families the app already exposes a clean
 * lookup for. A metric that genuinely needs a column no form of already
 * exists on its table (e.g. category onto an inventory-grain table) is a
 * different, larger feature — still NOT_COMPUTABLE today, honestly.
 */
import { brandProxy } from "../../lib/brand-context.js";
import { DATA_SVC } from "./config.js";
import { logger } from "../../lib/logger.js";
import { ensureStoresLoaded, storeNameById } from "./stores.js";

interface DimensionRecord {
  id: string;
  name: string;
}

interface DimensionFamily {
  /** The real column this family's id lives under, e.g. "store_id". */
  idColumn: string;
  /** Alias columns the planner sometimes emits instead of idColumn. */
  aliasColumns: string[];
  endpoint: string;
  idField: string;
  nameField: string;
}

const FAMILIES: DimensionFamily[] = [
  { idColumn: "store_id", aliasColumns: ["store_name"], endpoint: "/data/v3/stores", idField: "id", nameField: "name" },
  { idColumn: "drop_id", aliasColumns: ["drop_name"], endpoint: "/data/v3/drops", idField: "id", nameField: "name" },
  // v3 dim_campaign / agg_campaign (8-Sep) — the legacy /data/campaigns list
  // served a different, non-overlapping synthetic universe (c1–c4).
  {
    idColumn: "campaign_id",
    aliasColumns: ["campaign_name"],
    endpoint: "/data/v3/campaigns",
    idField: "id",
    nameField: "name",
  },
  // No REST list endpoint exists for SKUs — dim_sku (schema.ts's
  // `products` table) is the real catalog, addressable through the generic
  // executor instead; loadFamily special-cases this the same way it does
  // for stores.
  { idColumn: "sku_id", aliasColumns: ["sku_name"], endpoint: "", idField: "sku_id", nameField: "sku_name" },
];

const cache = brandProxy(() => new Map<string, DimensionRecord[]>(), new Map<string, DimensionRecord[]>()); // per brand (multi-brand)

async function loadFamily(family: DimensionFamily): Promise<DimensionRecord[]> {
  const cached = cache.get(family.idColumn);
  if (cached) return cached;
  // Stores already have a dedicated, shared loader/cache (stores.ts) used by
  // the planner prompt too — reuse it instead of a second fetch of the same data.
  if (family.idColumn === "store_id") {
    await ensureStoresLoaded();
    const records = [...storeNameById.entries()].map(([id, name]) => ({ id, name }));
    // "web" is a real store_id on the v4 tables (the online channel grain)
    // even though /data/v3/stores only lists physical stores — without this,
    // a legitimate store_id="web" filter would get rejected as unresolvable.
    records.push({ id: "web", name: "Web" });
    cache.set(family.idColumn, records);
    return records;
  }
  if (family.idColumn === "sku_id") {
    try {
      const r = await fetch(`${DATA_SVC}/data/metric`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spec: { kind: "simple", table: "dim_sku", aggregation: "COUNT", column: "vendor_id" },
          dimension: ["sku_id", "sku_name"],
          // dim_sku is SCD2 — a handful of SKUs carry a closed-out
          // historical row alongside their current one (3-Sep). Without
          // this filter a versioned SKU would resolve to two records here,
          // breaking exact-id matching in matchRecord below.
          filters: [{ column: "is_current", op: "eq", value: true }],
        }),
      });
      if (!r.ok) return [];
      const body = (await r.json()) as { series?: Record<string, unknown>[] };
      const records = (body.series ?? []).map((row) => ({ id: String(row.sku_id), name: String(row.sku_name) }));
      cache.set(family.idColumn, records);
      return records;
    } catch (err) {
      logger.warn({ err }, "dimension-resolver: failed to load sku catalog");
      return [];
    }
  }
  try {
    const r = await fetch(`${DATA_SVC}${family.endpoint}`);
    if (!r.ok) return [];
    const rows = (await r.json()) as Record<string, unknown>[];
    const records = rows.map((row) => ({ id: String(row[family.idField]), name: String(row[family.nameField]) }));
    cache.set(family.idColumn, records);
    return records;
  } catch (err) {
    logger.warn({ err, family: family.idColumn }, "dimension-resolver: failed to load lookup list");
    return [];
  }
}

function findFamilyByColumn(column: string): DimensionFamily | undefined {
  return FAMILIES.find((f) => f.idColumn === column || f.aliasColumns.includes(column));
}

/**
 * Best-effort match a guessed id/name against a family's real records:
 * exact id, then exact name (case-insensitive), then substring — but only
 * when substring narrows to exactly one candidate. Never guesses on
 * ambiguity; an unresolved value is left for the caller to reject honestly.
 */
function matchRecord(records: DimensionRecord[], guess: string): DimensionRecord | null {
  const g = guess.trim().toLowerCase();
  const byId = records.find((r) => r.id.toLowerCase() === g);
  if (byId) return byId;
  const byName = records.find((r) => r.name.toLowerCase() === g);
  if (byName) return byName;
  const substr = records.filter((r) => r.name.toLowerCase().includes(g) || g.includes(r.name.toLowerCase()));
  return substr.length === 1 ? substr[0]! : null;
}

export interface FilterResolution {
  /** The corrected column — always the family's real idColumn. */
  column: string;
  /** The corrected value — always a real id from the lookup list. */
  value: string;
  /** Human-readable, for logging/telemetry. */
  note: string;
}

/**
 * Resolve one filter's {column, value} against known dimension families.
 * Returns:
 *  - null when the column isn't a known family (nothing to do — falls
 *    through to normal validation), or the value already IS the correct id
 *    on the correct column (nothing to rewrite)
 *  - a FilterResolution when a confident match rewrote column and/or value
 *  - "unresolved" when the column IS a known family but no confident match
 *    was found — the caller should reject loudly (same spirit as the
 *    original invalidStoreIdFilter check), not silently pass it through
 */
export async function resolveDimensionFilter(
  column: string,
  value: unknown,
): Promise<FilterResolution | null | "unresolved"> {
  const family = findFamilyByColumn(column);
  if (!family || typeof value !== "string") return null;
  const records = await loadFamily(family);
  if (!records.length) return null; // lookup unavailable — don't block on infra, let normal validation run
  const match = matchRecord(records, value);
  if (!match) return "unresolved";
  if (match.id === value && column === family.idColumn) return null;
  return {
    column: family.idColumn,
    value: match.id,
    note:
      column === family.idColumn
        ? `${column}=${JSON.stringify(value)} resolved to the real id ${JSON.stringify(match.id)} (${match.name})`
        : `${column}=${JSON.stringify(value)} isn't a column here — resolved via ${family.idColumn} instead (${match.id} = ${match.name})`,
  };
}

/** All valid ids for a family (for the "not a real X" error message when unresolved). */
export async function validIdsForColumn(column: string): Promise<string[] | null> {
  const family = findFamilyByColumn(column);
  if (!family) return null;
  const records = await loadFamily(family);
  return records.map((r) => r.id).sort();
}

/** Every id family's real + alias column names — lets a caller recognize a "known but unresolved" case. */
export function knownDimensionColumns(): string[] {
  return FAMILIES.flatMap((f) => [f.idColumn, ...f.aliasColumns]);
}

/** Drop the in-memory lookup cache. Test-only — production caches for process lifetime. */
export function _testResetCache(): void {
  cache.clear();
}
