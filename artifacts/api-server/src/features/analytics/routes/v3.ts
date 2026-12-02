/**
 * /api/v3/* — thin proxy onto the data service's /data/v3/* endpoints.
 *
 * The v3 dataset is every board's universe (actuals + forecast + baseline
 * + targets that agree with each other). The flat-CSV universe it once sat
 * beside was retired 8-Sep-2026 — see
 * .agents/specs/sales-board-data.md. A surface must take every number from
 * one universe; this proxy exists so the Sales Board can do that without the
 * frontend knowing where the data service lives.
 *
 * Pass-through by design: no reshaping here, so the data service's v3.py is
 * the single owner of the response contract.
 */
import { Router } from "express";
import type { Request, Response } from "express";

const router = Router();
const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";

const ALLOWED = new Set([
  "meta",
  "trading/day",
  "trading/hour",
  "forecast/network",
  "forecast/stores",
  "sales/categories",
  "products/top",
  "products/movers",
  "customers/segments",
  "hourly/today",
  "products/status",
  "targets",
  "inventory/stat-band",
  "inventory/scorecard",
  "inventory/summary",
  "inventory/stockouts",
  "inventory/transfers",
  "inventory/cover",
  "inventory/dead-stock",
  "inventory/return-exposure",
  "inventory/index",
  "inventory/ageing-gmroi",
  // Product Catalogue board (built card by card)
  "product/catalog",
  "product/top-sellers",
  "product/winners-losers",
  "product/sku-maturity",
  "product/attributes",
  "product/demand-calendar",
  "product/exceptions",
  // Web Flow board
  "web-flow/stat-band",
  "web-flow/summary",
  "web-flow/rca",
  "web-flow/mobile-experience",
  "web-flow/site-health",
  "web-flow/search",
  "web-flow/payment-funnel",
  "web-flow/product-opportunities",
  "web-flow/journeys",
  // Input metrics — the founder's daily-question scorecard (WIP board)
  "inputs/scorecard",
]);

router.get("/*splat", async (req: Request, res: Response) => {
  const sub = req.path.replace(/^\/+/, "");
  if (!ALLOWED.has(sub)) {
    res.status(404).json({ error: `Unknown v3 endpoint: ${sub}` });
    return;
  }
  const qs = new URL(req.url, "http://x").search;
  try {
    const r = await fetch(`${DATA_SVC}/data/v3/${sub}${qs}`);
    const body = await r.json();
    res.status(r.status).json(body);
  } catch {
    res.status(502).json({ error: "Data service unavailable" });
  }
});

export default router;
