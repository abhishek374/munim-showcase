/**
 * Actions across boards — server side (Phase 2/3 of
 * HANDOFF-actions-across-boards.md: insight ledger, background RCA pass,
 * on-demand fallback, holistic board scan).
 */
export { default as actionsRouter } from "./routes.js";
export { runActionsInvestigationPass, SCANNABLE_BOARDS } from "./background-pass.js";
export { runActionsWindowsIfDue } from "./schedule-hook.js";
export type { InsightRow, ScannedActionItem, InvestigationTarget } from "./types.js";
