import { Router, type IRouter } from "express";
import healthRouter from "./health.js";
import brandRouter from "./brand.js";
import brandRefreshRouter from "./brand-refresh.js";
import l0ReadRouter from "./l0-read.js";
import { authRouter, requireAuth } from "../features/auth/index.js";
import { targetsRouter, v3Router, scheduleTickRouter } from "../features/analytics/index.js";
import { askRouter, semanticLayerRouter, conversationRouter, skillsRouter } from "../features/ask/index.js";
import {
  pulseConfigRouter,
  pulseAgentRouter,
  subscriptionsRouter,
  channelsRouter,
  pulsesRouter,
  pulseModelsRouter,
  digestSubscriptionsRouter,
} from "../features/pulse/index.js";
import whatsappRouter from "../features/whatsapp/routes.js";
import {
  whatsappCloudWebhookRouter,
  whatsappCloudAdminRouter,
  whatsappCloudLinkRouter,
} from "../features/whatsapp-cloud/index.js";
import { boardsRouter, cardsRouter, capabilitiesRouter } from "../features/boards/index.js";
import { digestRouter, digestScheduleTickRouter } from "../features/digest/index.js";
import { actionsRouter } from "../features/actions/index.js";
import { demoRouter, guestEnterHandler } from "../features/demo/index.js";
import { DEMO_BRAND_ID, defaultBrandId, isKnownBrand, runWithBrand } from "../lib/brand-context.js";

const router: IRouter = Router();

// Public routes — no auth required
router.use(healthRouter);
// GET /brand — the loaded brand folder's name and logo, or null in legacy mode (routes/brand.ts).
router.use(brandRouter);
// POST /brand/refresh — d2c delivered a new export (brand contract §1): bearer
// MUNIM_BRAND_REFRESH_TOKEN, 404 unless configured and a brand is loaded
// (routes/brand-refresh.ts). New path, appended beside /brand: no existing
// path or order moves.
router.use(brandRefreshRouter);
// GET /internal/l0 — one brand's board L0s for the daily anomaly brief: bearer
// L0_READ_TOKEN, the brand from L0_READ_BRAND, 404 until both are set (routes/l0-read.ts).
router.use(l0ReadRouter);
router.use("/auth", authRouter);
// Meta's Cloud API webhook. Public by necessity — Meta presents no session
// cookie — so it authenticates itself: the verify token on GET, an
// X-Hub-Signature-256 HMAC on POST, and a 404 when the feature has no
// credentials configured. Same "outside requireAuth, secret of its own"
// shape as the schedule-tick routes below. NOT the Baileys /whatsapp mount:
// different transport, different job (plan D1).
router.use("/whatsapp-cloud/webhook", whatsappCloudWebhookRouter);
// POST /whatsapp-cloud/link — d2c links a number its WhatsApp page verified
// (features/whatsapp-cloud/link-routes.ts). Server to server, authenticated by
// a MUNIM_SSO_SECRET-signed, single-use token; 404 while that secret is unset.
// Before the requireAuth-wrapped /whatsapp-cloud admin mount below.
router.use("/whatsapp-cloud/link", whatsappCloudLinkRouter());
// The public demo (sample workspace "GG Gifts"): GET-only, frozen fixtures, rate-limited,
// never the DB, the LLM or WhatsApp. Public by design; see features/demo/routes.ts.
// GET/POST /demo/enter — "Explore the full demo app": a read-only GUEST visit to the whole app on
// the demo brand (features/demo/guest.ts). Before the /demo mount, whose router is GET-only and
// would answer this path's POST with 405.
const guestEnter = guestEnterHandler();
router.get("/demo/enter", guestEnter);
router.post("/demo/enter", guestEnter);
// Multi-brand: the public demo always reads the demo universe, whoever asks.
router.use("/demo", (_req, _res, next) => runWithBrand(isKnownBrand(DEMO_BRAND_ID) ? DEMO_BRAND_ID : defaultBrandId(), () => next()), demoRouter);

// Protected routes — session required
// (/network, /stores, /drops, /inventory, /campaigns — the legacy data-service
// proxies — were removed 8-Sep-2026 with the CSV universe; nothing called them.)
router.use("/ask", requireAuth, askRouter);
router.use("/conversation", requireAuth, conversationRouter);
router.use("/skills", requireAuth, skillsRouter);
// digestSubscriptionsRouter MUST be mounted before pulsesRouter: it owns
// GET /pulses/subscriptions, and pulsesRouter's GET /pulses/:id would
// otherwise shadow it (":id" matching the literal segment "subscriptions").
router.use("/pulses", requireAuth, digestSubscriptionsRouter);
router.use("/pulses", requireAuth, pulseModelsRouter);
router.use("/pulses", requireAuth, pulsesRouter);
router.use("/digest", requireAuth, digestRouter);
router.use("/pulse-config", requireAuth, pulseConfigRouter);
router.use("/pulse-agent", requireAuth, pulseAgentRouter);
router.use("/whatsapp", requireAuth, whatsappRouter);
// Cloud API DM allowlist administration. Mounted AFTER the webhook above so
// the public webhook path is matched first, and behind requireAuth plus its
// own admin check — a row in this allowlist grants a phone number a user's
// data access.
router.use("/whatsapp-cloud", requireAuth, whatsappCloudAdminRouter);
router.use("/whatsapp/subscriptions", requireAuth, subscriptionsRouter);
router.use("/channels", requireAuth, channelsRouter);
router.use("/targets", requireAuth, targetsRouter);
// External schedule trigger (a scheduled job) — shared-secret
// protected in scheduleTickRouter itself, not session-gated. Must be
// registered BEFORE the requireAuth-wrapped /v3 mount below so a caller with
// no session cookie can still reach it.
router.use("/v3/schedule/tick", scheduleTickRouter);
// Digest board's own tick, same shared-secret contract, same "before /v3"
// placement — kept as a separate router (digest feature) rather than a route
// on scheduleTickRouter itself; see schedule-tick-router.ts for why.
router.use("/v3/schedule/tick/digest", digestScheduleTickRouter);
router.use("/v3", requireAuth, v3Router);
router.use("/boards", requireAuth, boardsRouter);
router.use("/cards", requireAuth, cardsRouter);
router.use("/semantic-layer", requireAuth, semanticLayerRouter);
// Actions across boards — insight ledger reads, one-row on-demand RCA, manual pass.
router.use("/actions", requireAuth, actionsRouter);
// What this brand's data can feed (null = legacy, nothing hidden) — brand
// contract §1. New mount, appended so no existing path or order moves.
router.use("/capabilities", requireAuth, capabilitiesRouter);

export default router;
