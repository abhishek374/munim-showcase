// ─── Types ──────────────────────────────────────────────────────────────────

export interface MetricRef {
  table: string;
  metricName: string;
  displayLabel: string;
}

export interface ReportTile {
  id: string;
  name: string;
  shortDescription: string;
  cadence: string;
  scheduleDescription: string;
  triggerRule: string;
  fireCondition: string;
  metrics: MetricRef[];
  vizType: "line" | "bar" | "stat_card" | "table";
  grain: string;
  status: "enabled" | "disabled";
  priorityOrder: number;
  agentGenerated?: boolean;
  pendingSchedule?: boolean;
  /**
   * Server-owned subscription reportType code (e.g. "R6_DROP_PERFORMANCE").
   * Derived on the server from the immutable registry — never from the
   * editable display name. null for agent-generated tiles (not schedulable).
   */
  reportType?: string | null;
}

export type PreviewData = Record<string, unknown> | Array<Record<string, unknown>> | null;

/**
 * The ONE report-draft shape (server: metrics-registry.ts ReportDraft) the
 * drawer's /pulse-agent route and Ask's draft_pulse both emit. `name`, not
 * `title` (agent write-tools spec §3.2 step 5).
 */
export interface GeneratedSpec {
  name: string;
  shortDescription: string;
  vizType: "line" | "bar" | "stat_card" | "table";
  grain: string;
  metrics: MetricRef[];
  filters?: string[];
  agentReasoning?: string;
  /** R1…R9 when a registered report covers the ask. */
  registryId?: string | null;
  cadence: string;
  scheduleDescription: string;
  triggerRule: string;
  fireCondition: string;
  previewData: PreviewData;
}

export interface AgentResponse {
  spec: GeneratedSpec;
  confidence: "high" | "medium" | "low";
}

export interface BacktestResult {
  firedCount: number;
  dates: string[];
  threshold: number;
  fireCondition: string;
}
