import { Router, type IRouter } from "express";
import { GetBrandResponse } from "@workspace/api-zod";
import { controlPlaneOrigin, publicBrand, type PublicBrand } from "../lib/brand-profile.js";
import { withSessionBrand } from "../features/auth/middleware.js";

/**
 * GET /brand — the brand the signed-in user's requests read (multi-brand:
 * their own; single: MUNIM_BRAND_DIR), or `{ brand: null }` for the demo.
 * Public like /healthz: the sidebar logo and the app name read it, and it
 * carries no business data. Signed out: the deployment's default brand.
 *
 * With a brand, `controlPlaneUrl` is where that brand's Settings, Business
 * profile, Sources and People live (the d2c app) — the sidebar's "Store
 * settings & sources" link. Legacy and the demo keep `{ brand: null }` exactly.
 */
export function createBrandRouter(
  read: () => PublicBrand | null = publicBrand,
  controlPlane: () => string | null = controlPlaneOrigin,
): IRouter {
  const router: IRouter = Router();
  router.get("/brand", withSessionBrand, (_req, res) => {
    const brand = read();
    res.json(GetBrandResponse.parse(brand ? { brand, controlPlaneUrl: controlPlane() } : { brand: null }));
  });
  return router;
}

export default createBrandRouter();
