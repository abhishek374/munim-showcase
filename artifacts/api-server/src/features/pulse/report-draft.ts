/**
 * The gate a new agent-generated report spec goes through — moved VERBATIM
 * out of routes/pulse-config.ts (agent write-tools spec §3.2) so the agent's
 * draft_pulse tool validates a draft with the SAME function the drawer's
 * Accept (POST /pulse-config) runs, without importing the route (which pulls
 * in the Postgres-backed config store). The route imports it from here.
 */
import type { ReportSpec } from "../ask/semantic-layer/metrics-registry.js";

export const VALID_STATUSES: ReportSpec["status"][] = ["enabled", "disabled"];
export const VALID_VIZ_TYPES: ReportSpec["vizType"][] = ["line", "bar", "stat_card", "table"];
export const VALID_CADENCES: ReportSpec["cadence"][] = ["daily", "weekly", "exception", "bi-weekly", "post-event"];

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

export function isMetricRef(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const m = v as Record<string, unknown>;
  return isNonEmptyString(m.table) && isNonEmptyString(m.metricName) && isNonEmptyString(m.displayLabel);
}

/** Validates all required fields for creating a new agent tile. */
export function validateNewTile(body: unknown): { valid: true; data: Omit<ReportSpec, "id"> } | { valid: false; error: string } {
  if (!body || typeof body !== "object") return { valid: false, error: "Request body must be a JSON object" };
  const b = body as Record<string, unknown>;

  if (!isNonEmptyString(b.name)) return { valid: false, error: "name is required and must be a non-empty string" };
  if (!isNonEmptyString(b.shortDescription)) return { valid: false, error: "shortDescription is required" };
  if (!isNonEmptyString(b.grain)) return { valid: false, error: "grain is required" };
  if (!isNonEmptyString(b.scheduleDescription)) return { valid: false, error: "scheduleDescription is required" };
  if (!isNonEmptyString(b.triggerRule)) return { valid: false, error: "triggerRule is required" };
  if (!isNonEmptyString(b.fireCondition)) return { valid: false, error: "fireCondition is required" };

  if (!VALID_CADENCES.includes(b.cadence as ReportSpec["cadence"])) {
    return { valid: false, error: `cadence must be one of: ${VALID_CADENCES.join(", ")}` };
  }
  if (!VALID_VIZ_TYPES.includes(b.vizType as ReportSpec["vizType"])) {
    return { valid: false, error: `vizType must be one of: ${VALID_VIZ_TYPES.join(", ")}` };
  }
  if (!Array.isArray(b.metrics)) {
    return { valid: false, error: "metrics must be an array" };
  }
  for (let i = 0; i < (b.metrics as unknown[]).length; i++) {
    if (!isMetricRef((b.metrics as unknown[])[i])) {
      return { valid: false, error: `metrics[${i}] must have table, metricName, and displayLabel as non-empty strings` };
    }
  }

  return {
    valid: true,
    data: {
      name: (b.name as string).trim(),
      shortDescription: (b.shortDescription as string).trim(),
      grain: (b.grain as string).trim(),
      scheduleDescription: (b.scheduleDescription as string).trim(),
      triggerRule: (b.triggerRule as string).trim(),
      fireCondition: (b.fireCondition as string).trim(),
      cadence: b.cadence as ReportSpec["cadence"],
      vizType: b.vizType as ReportSpec["vizType"],
      metrics: b.metrics as ReportSpec["metrics"],
      status: "enabled",
      priorityOrder: typeof b.priorityOrder === "number" ? b.priorityOrder : 99,
      agentGenerated: true,
      pendingSchedule: true,
    },
  };
}
