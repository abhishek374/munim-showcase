/**
 * Demo feature — the public, read-only sample workspace (GG Gifts). See routes.ts for the rules.
 * Registered in routes/index.ts OUTSIDE requireAuth, before every protected mount.
 *
 * The visitor demo (guest.ts): /api/demo/enter starts a read-only guest visit to the FULL app
 * on the demo brand; guest-access.ts holds what a guest may do and see, guest-quota.ts the
 * live-Ask limits.
 */
export { default as demoRouter, DEMO_BOARDS } from "./routes.js";
export { guestEnterHandler, VID_COOKIE } from "./guest.js";
