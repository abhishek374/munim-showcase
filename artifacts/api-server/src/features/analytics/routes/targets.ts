/**
 * Targets API
 * GET   /api/targets                            — list; ?metric= &grain= &period=
 * PATCH /api/targets                            — upsert one (metric × grain × entity × period)
 * POST  /api/targets/bulk                       — upsert many (Upload plan)
 * PUT   /api/targets/:storeId/:metric/:period   — legacy store-grain setter, kept working
 *
 * Brand gating (parity gap 4, 6-Oct-2026): a brand whose capabilities say it
 * has no targets (`has_targets` false — PilotStore on Shopify) gets 404 on every
 * route, read or write, exactly as the web hides the Targets page
 * (CONFIG_PAGE_FLAGS). The demo (no capabilities) and a brand with targets are
 * unchanged.
 */
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { hasTargetsIn } from "@workspace/board-grammar";
import { getCapabilities } from "../../../lib/capabilities.js";
import {
  getAllTargets,
  getTargets,
  setTarget,
  setTargetsBulk,
  TARGET_GRAINS,
  TARGET_METRICS,
  type TargetGrain,
  type TargetMetric,
} from "../data/targets.js";

const router = Router();

/** Every route below: 404 for a brand with no targets data (the server half of the web's hidden page). */
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (hasTargetsIn(getCapabilities())) return next();
  res.status(404).json({ error: "Targets are not available for this brand", code: "no_targets" });
});

const PERIOD_RE = /^\d{4}-\d{2}$/;

const isMetric = (v: unknown): v is TargetMetric =>
  typeof v === "string" && (TARGET_METRICS as string[]).includes(v);
const isGrain = (v: unknown): v is TargetGrain =>
  typeof v === "string" && (TARGET_GRAINS as string[]).includes(v);

// GET /api/targets
router.get("/", (req: Request, res: Response) => {
  const { metric, grain, period } = req.query;

  if (metric === undefined && grain === undefined) {
    // No filter — full list, the shape older callers expect.
    return res.json(getAllTargets());
  }
  if (metric !== undefined && !isMetric(metric)) {
    return res.status(400).json({ error: `metric must be one of: ${TARGET_METRICS.join(", ")}` });
  }
  if (grain !== undefined && !isGrain(grain)) {
    return res.status(400).json({ error: `grain must be one of: ${TARGET_GRAINS.join(", ")}` });
  }

  return res.json(
    getTargets(
      (metric as TargetMetric) ?? "revenue",
      (grain as TargetGrain) ?? "store",
      typeof period === "string" ? period : undefined,
    ),
  );
});

// PATCH /api/targets — inline cell edit
router.patch("/", async (req: Request, res: Response) => {
  const body = req.body as {
    entityId?: unknown;
    entityLabel?: unknown;
    metric?: unknown;
    grain?: unknown;
    period?: unknown;
    value?: unknown;
  };

  if (typeof body.entityId !== "string" || !body.entityId) {
    return res.status(400).json({ error: "entityId is required" });
  }
  if (!isMetric(body.metric)) {
    return res.status(400).json({ error: `metric must be one of: ${TARGET_METRICS.join(", ")}` });
  }
  if (body.grain !== undefined && !isGrain(body.grain)) {
    return res.status(400).json({ error: `grain must be one of: ${TARGET_GRAINS.join(", ")}` });
  }
  if (typeof body.period !== "string" || !PERIOD_RE.test(body.period)) {
    return res.status(400).json({ error: "period must be YYYY-MM format" });
  }
  if (typeof body.value !== "number" || !Number.isFinite(body.value) || body.value < 0) {
    return res.status(400).json({ error: "value must be a non-negative number" });
  }

  try {
    const entry = await setTarget({
      entityId: body.entityId,
      entityLabel: typeof body.entityLabel === "string" ? body.entityLabel : undefined,
      metric: body.metric,
      grain: isGrain(body.grain) ? body.grain : "store",
      period: body.period,
      value: body.value,
    });
    return res.json(entry);
  } catch (err) {
    return res.status(500).json({ error: `Failed to save target: ${String(err)}` });
  }
});

// POST /api/targets/bulk — Upload plan
router.post("/bulk", async (req: Request, res: Response) => {
  const body = req.body as { entries?: unknown };
  if (!Array.isArray(body.entries)) {
    return res.status(400).json({ error: "entries[] is required" });
  }

  const valid: Parameters<typeof setTargetsBulk>[0] = [];
  const rejected: { index: number; reason: string }[] = [];

  body.entries.forEach((raw, i) => {
    const e = raw as Record<string, unknown>;
    if (typeof e.entityId !== "string" || !e.entityId) {
      rejected.push({ index: i, reason: "entityId missing" });
      return;
    }
    if (!isMetric(e.metric)) {
      rejected.push({ index: i, reason: "invalid metric" });
      return;
    }
    if (typeof e.period !== "string" || !PERIOD_RE.test(e.period)) {
      rejected.push({ index: i, reason: "period must be YYYY-MM" });
      return;
    }
    if (typeof e.value !== "number" || !Number.isFinite(e.value) || e.value < 0) {
      rejected.push({ index: i, reason: "value must be a non-negative number" });
      return;
    }
    valid.push({
      entityId: e.entityId,
      entityLabel: typeof e.entityLabel === "string" ? e.entityLabel : undefined,
      metric: e.metric,
      grain: isGrain(e.grain) ? e.grain : "store",
      period: e.period,
      value: e.value,
    });
  });

  try {
    const applied = await setTargetsBulk(valid);
    // Report rejects rather than silently importing a partial file.
    return res.json({ applied, rejected });
  } catch (err) {
    return res.status(500).json({ error: `Bulk upsert failed: ${String(err)}` });
  }
});

// PUT /api/targets/:storeId/:metric/:period — legacy shape, still honoured
router.put("/:storeId/:metric/:period", async (req: Request, res: Response) => {
  const storeId = String(req.params.storeId);
  const metric = String(req.params.metric);
  const period = String(req.params.period);

  if (!isMetric(metric)) {
    return res.status(400).json({ error: `metric must be one of: ${TARGET_METRICS.join(", ")}` });
  }
  if (!PERIOD_RE.test(period)) {
    return res.status(400).json({ error: "period must be YYYY-MM format" });
  }
  const body = req.body as { value?: unknown };
  if (typeof body.value !== "number" || body.value < 0) {
    return res.status(400).json({ error: "value must be a non-negative number" });
  }

  try {
    const entry = await setTarget({ entityId: storeId, metric, grain: "store", period, value: body.value });
    return res.json(entry);
  } catch (err) {
    return res.status(500).json({ error: `Failed to save target: ${String(err)}` });
  }
});

export default router;
