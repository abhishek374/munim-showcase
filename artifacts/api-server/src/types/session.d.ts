import "express-session";

declare module "express-session" {
  interface SessionData {
    userId: string;
    /** A visitor-demo guest visit (features/demo/guest.ts): the demo brand only, read-only, until `exp`. */
    guest?: { vid: string; exp: number };
    /** A super admin acting in another brand (or the demo) — POST /api/auth/acting-brand; lib/admin.ts. */
    actingBrandId?: string;
  }
}
