import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { criticalPool } from "@workspace/db";
import { bootDiagnostics, type BootDiagnostics } from "../lib/boot-state.js";
import { logger } from "../lib/logger.js";

export function createHealthRouter(
  // Readiness uses the critical pool — it answers the same "is the database
  // reachable" question the main pool would, without competing with it for a
  // connection during a materialization warming storm.
  checkReadiness: () => Promise<unknown> = () => criticalPool.query("SELECT 1"),
  // Boot readiness is injected so tests can drive each phase directly. See
  // lib/boot-state.ts for why a failed or over-deadline boot reports ready.
  readBoot: () => BootDiagnostics = bootDiagnostics,
): IRouter {
  const router: IRouter = Router();

  router.get("/healthz", async (_req, res) => {
    // Checked BEFORE the database probe, for two reasons: the platform's
    // startup probe must keep traffic off a container whose
    // bootstrap is still contending for the pool, and answering from memory
    // avoids spending a criticalPool connection on every probe during exactly
    // the window where connections are scarcest.
    const boot = readBoot();
    if (!boot.ready) {
      return res.status(503).json({ status: "starting", ...boot });
    }

    try {
      await checkReadiness();
      const data = HealthCheckResponse.parse({ status: "ok" });
      return res.json(data);
    } catch (err) {
      logger.error({ err, stage: "health-readiness" }, "Database readiness check failed");
      return res.status(503).json({ status: "unavailable" });
    }
  });

  return router;
}

export default createHealthRouter();
