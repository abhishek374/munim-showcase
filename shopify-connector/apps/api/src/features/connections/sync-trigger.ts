// The external clock for scheduled sync. On Fly the API machine sleeps when idle, so its own
// timer cannot be relied on (SYNC_SCHEDULER=off there). A GitHub Actions schedule
// (.github/workflows/sync-prod.yml) calls POST /internal/sync, which wakes the machine and
// starts one pass (due privacy deletion jobs first, then the scheduler's due stores), then
// polls GET /internal/sync until it is done; each poll keeps the machine awake for the pass.
// Server to server only: Bearer SYNC_TRIGGER_TOKEN, and 404 while it is not set. The status
// names stores by shop domain (never tenant ids) with each one's sync and Munim result and
// orders age, plus `problems`: the workflow fails, and GitHub emails, when that is not empty.
import { timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Deps } from "../../deps.js";

export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function syncTriggerRoutes(deps: Deps): Router {
  const r = Router();

  function authorised(req: Request, res: Response, next: NextFunction) {
    const t = deps.syncTrigger;
    if (!t) return void res.status(404).json({ error: "not found", code: "not_found" });
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), t.token)) {
      return void res.status(401).json({ error: "unauthorised", code: "unauthenticated" });
    }
    next();
  }

  r.post("/internal/sync", authorised, (_req, res) => {
    const t = deps.syncTrigger!;
    res.status(202).json(t.scheduler.trigger(new Date(), t.before, "clock"));
  });
  r.get("/internal/sync", authorised, (_req, res) => {
    res.json(deps.syncTrigger!.scheduler.status());
  });
  return r;
}
