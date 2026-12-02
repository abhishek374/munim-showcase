/**
 * Auth feature module — session-based authentication.
 *
 * Ownership:
 *   - Auth routes (login/logout/me): features/auth/routes.ts
 *   - Session middleware: features/auth/middleware.ts
 *
 * Auth routes are registered in routes/index.ts (public — no requireAuth
 * wrapper); every other feature's routes are mounted behind requireAuth.
 */
export { default as authRouter } from "./routes.js";
export { requireAuth } from "./middleware.js";
