/**
 * POST /api/v3/schedule/tick/digest — external trigger for the Digest board's
 * card refresh, mirroring materializations/routes.ts's scheduleTickRouter
 * (same SCHEDULE_TICK_TOKEN / X-Schedule-Token contract, same "never open by
 * default" shape). Deliberately a SEPARATE router living in this feature,
 * not a route added to scheduleTickRouter itself: digest-scheduler.ts already
 * imports from materializations/index.js, so a route defined in
 * materializations/routes.ts that imported back from the digest feature would
 * be a circular module dependency. Mounted alongside scheduleTickRouter in
 * routes/index.ts, before the session-gated /v3 mount.
 */
import { Router } from "express";
import type { Request, Response } from "express";
import { logger } from "../../lib/logger.js";
import { timingSafeTokenEquals } from "../materializations/index.js";
import { refreshAllDigestCardsNow } from "./digest-scheduler.js";

export const digestScheduleTickRouter = Router();

digestScheduleTickRouter.post("/", async (req: Request, res: Response) => {
  const expected = process.env.SCHEDULE_TICK_TOKEN;
  const provided = req.header("X-Schedule-Token");
  if (!expected || !provided || !timingSafeTokenEquals(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const result = await refreshAllDigestCardsNow();
    res.json({ triggeredAt: new Date().toISOString(), ...result });
  } catch (err) {
    logger.error({ err }, "schedule-tick/digest failed");
    res.status(502).json({ error: "Failed to run digest tick" });
  }
});
