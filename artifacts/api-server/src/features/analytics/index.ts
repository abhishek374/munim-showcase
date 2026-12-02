/**
 * Analytics feature module — targets and the v3 read-through proxy.
 *
 * Ownership:
 *   - Targets: features/analytics/routes/targets.ts (+ data/targets.ts)
 *   - v3 universe (every board): features/analytics/routes/v3.ts (pure proxy;
 *     the data service's v3.py owns the contract)
 *
 * The network / stores / drops / inventory / campaigns proxies that used to
 * live here fronted the data service's legacy CSV endpoints (/data/network/*,
 * /data/stores*, …). That universe was retired on 8-Sep-2026; no screen or
 * server code called the proxies, so they went with it. Pulses and Ask read
 * the data service's /data/v3/* directly (pulse/data-service-adapter.ts,
 * ask/stores.ts, ask/pipeline-steps.ts).
 */
export { default as targetsRouter } from "./routes/targets.js";
// v3Router re-exported from materializations feature (read-through cache).
// scheduleTickRouter is the external schedule-tick trigger — shared-secret
// protected, NOT session-gated, so routes/index.ts mounts it separately
// before the requireAuth-wrapped v3Router (see routes.ts for why).
export { v3Router, scheduleTickRouter } from "../materializations/index.js";
