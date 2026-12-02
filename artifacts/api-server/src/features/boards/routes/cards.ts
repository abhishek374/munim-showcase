/**
 * Cards API
 * GET /api/cards — list all available card templates
 */
import { Router } from "express";
import type { Request, Response } from "express";
import { CARD_TEMPLATES } from "../card-templates.js";

const router = Router();

// GET /api/cards
router.get("/", (_req: Request, res: Response) => {
  res.json(CARD_TEMPLATES);
});

export default router;
