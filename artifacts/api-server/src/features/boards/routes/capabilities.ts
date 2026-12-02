/**
 * GET /api/capabilities — what this brand's data can feed, for the browser.
 *
 * `null` in legacy mode (no MUNIM_BRAND_DIR / no capabilities.json): the web
 * app then hides nothing. Otherwise the brand's flags and metric statuses plus
 * the hidden board and tile lists, computed here because the server owns the
 * tile → metric declarations (board-specs.ts). The bespoke Sales Deep Dive
 * hides its tiles from `hiddenTiles`; the Retail column reads
 * `flags.has_physical_stores`.
 */
import { Router, type Request, type Response } from "express";
import { capabilityView } from "../board-capabilities.js";

const router = Router();

router.get("/", (_req: Request, res: Response) => {
  res.json(capabilityView());
});

export default router;
