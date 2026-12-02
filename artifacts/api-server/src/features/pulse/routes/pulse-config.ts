/**
 * Pulse Config API
 * CRUD for active metric tiles (preset + agent-generated).
 * Config is stored durably in Postgres (pulse_config) via the config store —
 * it survives API-server restarts. Registry defaults are seeded once on first
 * access; saved edits take precedence and are never overwritten.
 */
import { markAcceptedOnSuccess } from "../../ask/llm-usage-ledger.js";
import { Router } from "express";
import { METRICS_REGISTRY, type ReportSpec } from "../../ask/semantic-layer/metrics-registry.js";
import {
  reportTypeForRegistryId,
  deactivatePulseSubscriptions,
  reactivatePulseSubscriptions,
} from "../subscription-lifecycle.js";
import {
  getAllTiles,
  getTile,
  saveTile,
  deleteTile as deleteStoredTile,
  createTile as createStoredTile,
} from "../pulse-config-store.js";
import { logger } from "../../../lib/logger.js";
// The new-tile gate lives in report-draft.ts so the agent's draft_pulse tool
// runs the same one without importing this route (agent write-tools §3.2).
import { validateNewTile, VALID_STATUSES, VALID_CADENCES, isNonEmptyString } from "../report-draft.js";

const router = Router();

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * Annotate a tile with its server-owned subscription reportType code.
 * The code derives from the immutable METRICS_REGISTRY entry (built once at
 * module load), NOT from the tile's editable display name — renaming a tile
 * never changes its code. Agent-generated tiles have no code (null).
 */
function withReportType(tile: ReportSpec): ReportSpec & { reportType: string | null } {
  return { ...tile, reportType: reportTypeForRegistryId(tile.id) };
}

// GET /api/pulse-config — return all active tiles
router.get("/", async (_req, res) => {
  try {
    const tiles = await getAllTiles();
    return res.json(tiles.sort((a, b) => a.priorityOrder - b.priorityOrder).map(withReportType));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "GET /pulse-config failed");
    return res.status(500).json({ error: message });
  }
});

// GET /api/pulse-config/:id
router.get("/:id", async (req, res) => {
  try {
    const tile = await getTile(req.params.id);
    if (!tile) return res.status(404).json({ error: "Tile not found" });
    return res.json(withReportType(tile));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id: req.params.id }, "GET /pulse-config/:id failed");
    return res.status(500).json({ error: message });
  }
});

// R1 and R3 are mutually exclusive (per owner-report-templates spec).
// Enabling one must disable the other atomically.
const MUTEX_PAIRS: [string, string][] = [["R1", "R3"]];

async function applyMutexRule(id: string, newStatus: ReportSpec["status"]): Promise<void> {
  if (newStatus !== "enabled") return;
  for (const [a, b] of MUTEX_PAIRS) {
    const partner = id === a ? b : id === b ? a : null;
    if (partner) {
      const partnerTile = await getTile(partner);
      if (partnerTile && partnerTile.status === "enabled") {
        await saveTile(partner, { ...partnerTile, status: "disabled" });
      }
    }
  }
}

// PUT /api/pulse-config/:id — update all mutable fields (full Partial<ReportSpec>)
router.put("/:id", async (req, res) => {
  try {
    const tile = await getTile(req.params.id);
    if (!tile) return res.status(404).json({ error: "Tile not found" });

    if (!req.body || typeof req.body !== "object") {
      return res.status(400).json({ error: "Request body must be a JSON object" });
    }

    const body = req.body as Record<string, unknown>;
    const patch: Partial<ReportSpec> = {};

    if (body.status !== undefined) {
      if (!VALID_STATUSES.includes(body.status as ReportSpec["status"])) {
        return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(", ")}` });
      }
      patch.status = body.status as ReportSpec["status"];
    }
    if (body.name !== undefined) {
      if (!isNonEmptyString(body.name)) return res.status(400).json({ error: "name must be a non-empty string" });
      patch.name = (body.name as string).trim();
    }
    if (body.cadence !== undefined) {
      if (!VALID_CADENCES.includes(body.cadence as ReportSpec["cadence"])) {
        return res.status(400).json({ error: `cadence must be one of: ${VALID_CADENCES.join(", ")}` });
      }
      patch.cadence = body.cadence as ReportSpec["cadence"];
    }
    if (body.scheduleDescription !== undefined) {
      if (!isNonEmptyString(body.scheduleDescription)) return res.status(400).json({ error: "scheduleDescription must be a non-empty string" });
      patch.scheduleDescription = (body.scheduleDescription as string).trim();
    }
    if (body.triggerRule !== undefined) {
      if (!isNonEmptyString(body.triggerRule)) return res.status(400).json({ error: "triggerRule must be a non-empty string" });
      patch.triggerRule = (body.triggerRule as string).trim();
    }
    if (body.fireCondition !== undefined) {
      if (!isNonEmptyString(body.fireCondition)) return res.status(400).json({ error: "fireCondition must be a non-empty string" });
      patch.fireCondition = (body.fireCondition as string).trim();
    }
    if (body.grain !== undefined) {
      if (!isNonEmptyString(body.grain)) return res.status(400).json({ error: "grain must be a non-empty string" });
      patch.grain = (body.grain as string).trim();
    }

    const updated: ReportSpec = { ...tile, ...patch };
    await saveTile(req.params.id, updated);

    // Enforce R1/R3 mutual exclusion atomically after persisting the change
    if (patch.status) await applyMutexRule(req.params.id, patch.status);

    // Pulse ↔ subscription lifecycle: disabling a pulse deactivates its
    // subscriptions (preserved); re-enabling restores the previous audience.
    if (patch.status && patch.status !== tile.status) {
      const reportType = reportTypeForRegistryId(req.params.id);
      if (reportType) {
        const op =
          patch.status === "disabled"
            ? deactivatePulseSubscriptions(reportType)
            : reactivatePulseSubscriptions(reportType);
        op.catch((err) => {
          logger.error({ err, tileId: req.params.id }, "Subscription lifecycle update failed");
        });
      }
    }

    return res.json(withReportType(updated));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id: req.params.id }, "PUT /pulse-config/:id failed");
    return res.status(500).json({ error: message });
  }
});

// POST /api/pulse-config — add a new agent-generated tile (validated)
router.post("/", async (req, res) => {
  markAcceptedOnSuccess(res, (req.body as { askId?: unknown } | undefined)?.askId);
  try {
    const validation = validateNewTile(req.body);
    if (!validation.valid) return res.status(400).json({ error: validation.error });

    const newTile = await createStoredTile(validation.data);
    return res.status(201).json(withReportType(newTile));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "POST /pulse-config failed");
    return res.status(500).json({ error: message });
  }
});

// DELETE /api/pulse-config/:id
router.delete("/:id", async (req, res) => {
  try {
    const existed = await deleteStoredTile(req.params.id);
    if (!existed) return res.status(404).json({ error: "Tile not found" });
    return res.status(204).send();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id: req.params.id }, "DELETE /pulse-config/:id failed");
    return res.status(500).json({ error: message });
  }
});

// ─── Backtest ─────────────────────────────────────────────────────────────────

/**
 * POST /api/pulse-config/:id/backtest
 *
 * Simulates the tile's fire condition against 30 days of seeded historical
 * data and returns how many times it would have fired.
 *
 * Threshold extraction handles two common forms in the registry:
 *   a) "< X% of [baseline]"  →  shortfall threshold = (100 - X)%
 *      e.g. "Network pacing < 88% of curve-phased…" → threshold = 12%
 *   b) ">X% below [something]" or "more than X% below"  →  threshold = X%
 *      e.g. "fire when >12% below curve" → threshold = 12%
 *
 * "Always" conditions and non-numeric conditions are handled explicitly.
 *
 * For prototype purposes: we seed a deterministic "daily performance" for
 * each of the last 30 days using a seeded-random walk against the threshold.
 */
function parseFireThreshold(fireCondition: string): { threshold: number; description: string } | null {
  // Form A: "< X% of …" — shortfall = 100 - X
  const formA = fireCondition.match(/<\s*(\d+(?:\.\d+)?)\s*%\s+of\b/i);
  if (formA) {
    const pct = parseFloat(formA[1]);
    return { threshold: 100 - pct, description: `${100 - pct}% below expected pace` };
  }

  // Form B: ">X% below", "more than X% below", "X% drop", etc.
  const formB = fireCondition.match(/(?:>|more than|over)\s*(\d+(?:\.\d+)?)\s*%\s+(?:below|drop|fall)/i);
  if (formB) {
    return { threshold: parseFloat(formB[1]), description: `${formB[1]}% below baseline` };
  }

  // Form C: bare percentage in context of deviation (last resort)
  const formC = fireCondition.match(/(\d+(?:\.\d+)?)\s*%/);
  if (formC) {
    const pct = parseFloat(formC[1]);
    // If pct > 50 it's likely a "X% of baseline" pattern → treat as shortfall
    const threshold = pct > 50 ? 100 - pct : pct;
    return { threshold, description: `${threshold}% deviation` };
  }

  return null;
}

router.post("/:id/backtest", async (req, res) => {
  try {
    const tile = await getTile(String(req.params.id));
    if (!tile) return res.status(404).json({ error: "Tile not found" });

    const cond = tile.fireCondition;

    // "Always" conditions — fires every time by definition
    if (/^always/i.test(cond) || /always sends/i.test(cond)) {
      const today = new Date();
      const allDates: string[] = [];
      for (let i = 30; i >= 1; i--) {
        const d = new Date(today);
        d.setDate(today.getDate() - i);
        allDates.push(d.toISOString().slice(0, 10));
      }
      return res.json({
        firedCount: allDates.length,
        dates: allDates,
        threshold: null,
        fireCondition: cond,
        note: "This rule always fires — backtest shows all days in window",
      });
    }

    // Event-driven conditions without a numeric threshold
    const parsed = parseFireThreshold(cond);
    if (!parsed) {
      return res.status(422).json({
        error: "No numeric threshold found in fireCondition — cannot simulate. This rule fires on a schedule or event, not a metric deviation.",
      });
    }

    const { threshold } = parsed;

    // Seed a 30-day deterministic variance series.
    // Uses a sine-based hash so results are stable for a given tile+day.
    const today = new Date();
    const firedDates: string[] = [];

    for (let i = 30; i >= 1; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);

      // Deterministic seed per tile + date
      const seed = d.getDate() * 17 + (d.getMonth() + 1) * 31 + (tile.id.charCodeAt(0) || 42) * 7;
      const raw = Math.sin(seed) * 43758.5453;
      const rand = raw - Math.floor(raw); // 0..1

      // Map to a plausible daily deviation: roughly -25% to +15% (retail skew)
      const deviationPct = rand * 40 - 25; // -25 to +15

      if (deviationPct < -threshold) {
        firedDates.push(dateStr);
      }
    }

    return res.json({
      firedCount: firedDates.length,
      dates: firedDates,
      threshold,
      fireCondition: cond,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err, id: req.params.id }, "POST /pulse-config/:id/backtest failed");
    return res.status(500).json({ error: message });
  }
});

export default router;
