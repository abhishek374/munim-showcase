import type { Request, Response, NextFunction } from "express";
import { DEMO_BRAND_ID, isKnownBrand, runWithBrand } from "../../lib/brand-context.js";
import { runAsDemoGuest } from "../../lib/demo-guest-scope.js";
import { logger } from "../../lib/logger.js";
import { runWithRequestTier } from "../ask/request-tier.js";
import { apiPathOf, guestAccess, guestOf, scrubForGuest } from "../demo/guest-access.js";
import { resolveUserBrand } from "./user-brand.js";
import { isSuperAdminUserId } from "../../lib/admin.js";

/**
 * The brand a super admin chose to act in (POST /api/auth/acting-brand), when
 * it still applies: they are still a super admin and the brand is still held.
 * A stale choice is dropped from the session, never honoured.
 */
async function actingBrandFor(req: Request, userId: string): Promise<string | null> {
  const acting = req.session.actingBrandId;
  if (!acting) return null;
  if (isKnownBrand(acting) && (await isSuperAdminUserId(userId))) return acting;
  delete req.session.actingBrandId;
  return null;
}

/**
 * A visitor-demo guest's request (features/demo/guest.ts): the DEMO brand and
 * no other — whatever the user row says — read-only by the server-side rules
 * in guest-access.ts, personal data masked in every JSON reply, every Gemini
 * call on Flex, and spend tagged "demo". True when the request was handled
 * (refused or passed on); false when this is not a guest session.
 */
function handleGuest(req: Request, res: Response, next: NextFunction): boolean {
  const guest = guestOf(req);
  if (!guest) return false;
  if (guest.exp <= Date.now()) {
    req.session.destroy?.(() => {});
    res.status(401).json({ error: "Your demo visit has ended. Open the demo again to keep exploring.", code: "demo_expired", demo: true });
    return true;
  }
  if (!isKnownBrand(DEMO_BRAND_ID)) {
    res.status(403).json({ error: "The demo is not available on this deployment.", code: "demo_unavailable", demo: true });
    return true;
  }
  const verdict = guestAccess(req.method, apiPathOf(req));
  if (verdict !== "allow") {
    res.status(verdict.status).json(verdict.body);
    return true;
  }
  scrubForGuest(res);
  runWithBrand(DEMO_BRAND_ID, () => runAsDemoGuest({ vid: guest.vid }, () => runWithRequestTier("flex", () => next())));
  return true;
}

/**
 * Express middleware that requires an authenticated session.
 * Returns 401 if the user is not logged in.
 *
 * Multi-brand: the rest of the request runs as the signed-in user's brand
 * (users.brand_id, features/auth/user-brand.ts) — every getBrand(), cache and
 * data-service call downstream reads that brand and no other. A user whose
 * brand this deployment does not hold gets 403, never another brand's data.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const userId = req.session.userId;
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (handleGuest(req, res, next)) return;
  Promise.all([actingBrandFor(req, userId), resolveUserBrand(userId)]).then(
    ([acting, own]) => {
      // A super admin acting in a brand reads that brand; everyone else their own.
      const brandId = acting ?? own;
      if (!brandId) {
        logger.warn({ userId }, "user's brand is not served by this deployment — request refused");
        res.status(403).json({ error: "Your brand's board is not available on this deployment" });
        return;
      }
      runWithBrand(brandId, () => next());
    },
    (err) => next(err),
  );
}

/**
 * The same brand selection for a public route that may or may not have a
 * session (GET /api/brand): a signed-in user's brand, else the default brand.
 * Never refuses.
 */
export function withSessionBrand(req: Request, _res: Response, next: NextFunction): void {
  const userId = req.session?.userId;
  if (!userId) {
    next();
    return;
  }
  // A guest reads the demo brand, never their row's.
  if (guestOf(req)) {
    if (isKnownBrand(DEMO_BRAND_ID)) runWithBrand(DEMO_BRAND_ID, () => next());
    else next();
    return;
  }
  Promise.all([actingBrandFor(req, userId), resolveUserBrand(userId)]).then(
    ([acting, own]) => {
      const brandId = acting ?? own;
      return brandId ? runWithBrand(brandId, () => next()) : next();
    },
    () => next(),
  );
}
