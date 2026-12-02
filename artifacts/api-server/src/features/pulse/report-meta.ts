/**
 * Maps subscription reportType codes (R3_CLOSE_OF_DAY, R6_DROP_PERFORMANCE, …)
 * to the metrics-registry entries (R3, R6, …) so suggestion ranking can read
 * a pulse's cadence and metric tables.
 *
 * Codes are DERIVED from the registry at module load — adding a new entry to
 * METRICS_REGISTRY automatically makes it schedulable with no second edit here,
 * in the scheduler, or in the subscription routes.
 *
 * Naming convention:  R<n>_<SLUG>   where SLUG uppercases the registry `name`
 * field with spaces → underscores and non-word chars stripped.
 * Existing codes (R1_MORNING, R2_TRADING_ALERT, R4_WEEKLY, R5_STOCK_CASH) are
 * preserved verbatim so live subscriptions are not broken.
 */
import { METRICS_REGISTRY, type ReportSpec } from "../ask/semantic-layer/metrics-registry.js";

/**
 * Canonical overrides for the four pre-existing report codes.
 * These keep backward compatibility with rows already stored in the DB.
 * Any registry entry NOT listed here gets a code derived from its name.
 */
const LEGACY_CODE_OVERRIDES: Record<string, string> = {
  R1: "R1_MORNING",
  R2: "R2_TRADING_ALERT",
  R4: "R4_WEEKLY",
  R5: "R5_STOCK_CASH",
};

/** Convert a registry name to the SLUG portion of a reportType code. */
function nameToSlug(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Derive the reportType code for a given registry id.
 * Legacy codes are returned verbatim; new entries follow R<n>_<SLUG>.
 */
function deriveReportType(registryId: string): string {
  if (LEGACY_CODE_OVERRIDES[registryId]) return LEGACY_CODE_OVERRIDES[registryId]!;
  const entry = METRICS_REGISTRY[registryId];
  if (!entry) return `${registryId}_UNKNOWN`;
  return `${registryId}_${nameToSlug(entry.name)}`;
}

// ── Build both direction maps at module load ───────────────────────────────────

/** reportType code → registry id  (e.g. "R1_MORNING" → "R1") */
const REPORT_TYPE_TO_REGISTRY: Record<string, string> = {};
/** registry id → reportType code  (e.g. "R1" → "R1_MORNING") */
const REGISTRY_TO_REPORT_TYPE: Record<string, string> = {};

for (const registryId of Object.keys(METRICS_REGISTRY)) {
  const code = deriveReportType(registryId);
  REPORT_TYPE_TO_REGISTRY[code] = registryId;
  REGISTRY_TO_REPORT_TYPE[registryId] = code;
}

// ── Public API ─────────────────────────────────────────────────────────────────

export function registryForReportType(reportType: string): ReportSpec | null {
  const id = REPORT_TYPE_TO_REGISTRY[reportType];
  if (!id) return null;
  return METRICS_REGISTRY[id] ?? null;
}

/**
 * Given a registry id (e.g. "R3"), return the subscription reportType code
 * (e.g. "R3_CLOSE_OF_DAY"). Always defined for every registry entry.
 */
export function reportTypeForRegistryId(registryId: string): string | null {
  return REGISTRY_TO_REPORT_TYPE[registryId] ?? null;
}

/**
 * Given a subscription reportType code (e.g. "R3_CLOSE_OF_DAY"), return the
 * registry id (e.g. "R3"), or null when the code has no mapping.
 */
export function registryIdForReportType(reportType: string): string | null {
  return REPORT_TYPE_TO_REGISTRY[reportType] ?? null;
}

export function cadenceForReportType(reportType: string): string {
  return registryForReportType(reportType)?.cadence ?? "daily";
}

export function metricTablesForReportType(reportType: string): string[] {
  const spec = registryForReportType(reportType);
  if (!spec) return [];
  return [...new Set(spec.metrics.map((m) => m.table))];
}

/**
 * Returns the complete set of valid reportType codes, one per registry entry.
 * Used by the scheduler and subscription routes to accept any registry pulse
 * without a separate allowlist update.
 */
export function getAllReportTypeCodes(): string[] {
  return Object.keys(REPORT_TYPE_TO_REGISTRY);
}
