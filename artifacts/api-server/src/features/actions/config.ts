/**
 * Actions feature flags — read at call time, never at import, so a test can
 * flip one without re-importing the module and a request sees the value the
 * process has now.
 *
 * ACTIONS_CLUSTER  on | off (default off) — T4 (tds-reading-2026-09-27-plan):
 *   group symptom rows under a verified root on GET /api/actions/insights.
 *   Off = no `cluster` field is stamped and every client shows today's flat
 *   list. Default off until the founder sees it on dev.
 */
export function actionsClusterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.ACTIONS_CLUSTER ?? "").trim().toLowerCase();
  return v === "on" || v === "true" || v === "1";
}
