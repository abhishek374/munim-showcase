/**
 * GET /api/internal/l0 — one brand's board L0s and the anomaly gate's reading of
 * them, for the daily anomaly brief (d2c .claude/skills/daily-anomaly-deep-dive).
 *
 * Read only. Public like the schedule ticks, because the caller has no session,
 * and closed unless BOTH L0_READ_TOKEN and L0_READ_BRAND are set: 404 otherwise.
 * The brand comes from config, never the request, so this token reads one brand's
 * L0 figures and nothing else. MUNIM_INTERNAL_TOKEN stays on the private network.
 *
 * Query: `asOf` (YYYY-MM-DD, default the latest day) and `days` (default 21).
 * The figures are the data service's GET /data/l0 (l0.py).
 */
import { timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { isKnownBrand, runWithBrand } from "../lib/brand-context.js";

export interface L0ReadDeps {
  token: () => string | undefined;
  brandId: () => string | undefined;
  fetchL0: (brandId: string, query: string) => Promise<{ status: number; body: unknown }>;
}

const DATA_SVC = process.env["DATA_SERVICE_URL"] ?? "http://localhost:8099";

export const defaultL0ReadDeps: L0ReadDeps = {
  token: () => process.env["L0_READ_TOKEN"] || undefined,
  brandId: () => {
    const id = process.env["L0_READ_BRAND"];
    return id && isKnownBrand(id) ? id : undefined;
  },
  // Data-service fetches carry the bound brand and the internal token (brand-context.ts).
  fetchL0: (brandId, query) =>
    runWithBrand(brandId, async () => {
      const r = await fetch(`${DATA_SVC}/data/l0${query}`, { signal: AbortSignal.timeout(60_000) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    }),
};

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createL0ReadRouter(deps: L0ReadDeps = defaultL0ReadDeps): IRouter {
  const router: IRouter = Router();
  router.get("/internal/l0", async (req: Request, res: Response) => {
    const token = deps.token();
    const brandId = deps.brandId();
    if (!token || !brandId) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), token)) {
      res.status(401).json({ error: "Unauthorised" });
      return;
    }
    const { asOf, days } = req.query;
    const params = new URLSearchParams();
    if (asOf !== undefined) {
      if (typeof asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
        res.status(400).json({ error: "asOf must be YYYY-MM-DD" });
        return;
      }
      params.set("asOf", asOf);
    }
    if (days !== undefined) {
      const n = Number(days);
      if (!Number.isInteger(n) || n < 1 || n > 200) {
        res.status(400).json({ error: "days must be 1 to 200" });
        return;
      }
      params.set("days", String(n));
    }
    const q = params.toString();
    try {
      const { status, body } = await deps.fetchL0(brandId, q ? `?${q}` : "");
      res.status(status).json(body);
    } catch {
      res.status(502).json({ error: "Data service unavailable" });
    }
  });
  return router;
}

export default createL0ReadRouter();
