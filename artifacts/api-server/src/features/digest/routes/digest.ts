/**
 * Pulse Digest API — GET /api/digest, disposition, resolve, mark-all-read, archive.
 * All routes are mounted behind requireAuth; req.session.userId is always set.
 */
import { Router } from "express";
import type { Request, Response } from "express";
import {
  getDigestBoard,
  getArchive,
  getCardsForDate,
  getCardDates,
  businessDateNow,
  getSubscribedPulseIds,
  setDisposition,
  resolveCard,
  digestCardInBrand,
  type DispositionState,
} from "../digest-store.js";
import { triggerDigestNow } from "../digest-scheduler.js";
import { catchUpDigest } from "../digest-catch-up.js";
import { logger } from "../../../lib/logger.js";

const router: Router = Router();

const DISPOSITION_STATES: DispositionState[] = ["unread", "read", "flagged", "snoozed"];

/**
 * GET /api/digest?date=YYYY-MM-DD — the board for one business date.
 *
 * Date-addressed rather than always "today": the digest is a record of what
 * each pulse said on a day, and a surface that can only show today cannot
 * answer the question people actually bring to it.
 */
router.get("/", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const raw = typeof req.query.date === "string" ? req.query.date : "";
  // Validated, not passed through: it reaches a date column, so a malformed
  // value would surface as a 500 rather than as a bad request.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : businessDateNow();
  try {
    const board = await getDigestBoard(userId, date);
    // Prod suspends when idle and skips its crons: start what was missed.
    catchUpDigest(board, businessDateNow(), triggerDigestNow);
    res.json(board);
  } catch (err) {
    logger.error({ err, userId, date }, "GET /digest failed");
    res.status(500).json({ error: "Failed to load digest" });
  }
});

/**
 * GET /api/digest/log?date=YYYY-MM-DD — the card log for one business date.
 *
 * Separate from GET / on purpose: that endpoint answers "what needs you today"
 * and buckets by severity, which means nothing for a date being browsed. This
 * returns the cards as they ran on that day, including the ones already read.
 */
router.get("/log", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const raw = typeof req.query.date === "string" ? req.query.date : "";
  // Validated rather than passed through: it reaches a date column, and an
  // unparseable value would surface as a 500 rather than a bad request.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : businessDateNow();
  try {
    const [cards, dates] = await Promise.all([
      getCardsForDate(userId, date),
      getCardDates(userId),
    ]);
    res.json({ businessDate: date, cards, dates });
  } catch (err) {
    logger.error({ err, userId, date }, "GET /digest/log failed");
    res.status(500).json({ error: "Failed to load the digest log" });
  }
});

/**
 * POST /api/digest/refresh — refresh every pulse this user follows now.
 *
 * This is intentionally user-scoped: the Digest reader can trigger only the
 * pulses already in their own subscription set. It refreshes today's card
 * materializations but does not touch WhatsApp schedules or delivery state.
 */
router.post("/refresh", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  try {
    const pulseIds = await getSubscribedPulseIds(userId);
    const results = await Promise.all(
      pulseIds.map(async (pulseId) => {
        try {
          return await triggerDigestNow(pulseId);
        } catch (err) {
          logger.warn({ err, userId, pulseId }, "Manual digest refresh failed for pulse");
          return false;
        }
      }),
    );
    res.json({
      ok: true,
      total: pulseIds.length,
      refreshed: results.filter(Boolean).length,
    });
  } catch (err) {
    logger.error({ err, userId }, "POST /digest/refresh failed");
    res.status(500).json({ error: "Failed to refresh digest" });
  }
});

router.post("/cards/:id/disposition", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = String(req.params.id);
  const { state, note, snoozeUntil } = req.body as { state?: string; note?: string; snoozeUntil?: string };

  if (!state || !DISPOSITION_STATES.includes(state as DispositionState)) {
    res.status(400).json({ error: `state must be one of: ${DISPOSITION_STATES.join(", ")}` });
    return;
  }
  if (state === "snoozed" && !snoozeUntil) {
    res.status(400).json({ error: "snoozeUntil is required when state is snoozed" });
    return;
  }

  try {
    if (!(await digestCardInBrand(id))) {
      res.status(404).json({ error: "Card not found" });
      return;
    }
    await setDisposition(id!, userId, state as DispositionState, { note, snoozeUntil });
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, userId, cardId: id }, "POST /digest/cards/:id/disposition failed");
    res.status(500).json({ error: "Failed to set disposition" });
  }
});

router.post("/cards/:id/resolve", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const id = String(req.params.id);
  try {
    if (!(await digestCardInBrand(id))) {
      res.status(404).json({ error: "Card not found" });
      return;
    }
    const resolved = await resolveCard(id!, userId);
    if (!resolved) {
      res.status(409).json({ error: "Card is not flagged and unresolved" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, userId, cardId: id }, "POST /digest/cards/:id/resolve failed");
    res.status(500).json({ error: "Failed to resolve card" });
  }
});

router.get("/archive", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
  try {
    const cards = await getArchive(userId, days);
    res.json({ cards });
  } catch (err) {
    logger.error({ err, userId, days }, "GET /digest/archive failed");
    res.status(500).json({ error: "Failed to load archive" });
  }
});

export default router;
