import path from "node:path";
import { existsSync } from "node:fs";
import express, { type ErrorRequestHandler, type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { initAll as initAllWhatsApp } from "./features/whatsapp/index.js";
import {
  startScheduler,
  seedFounderChannel,
  migrateSubscriptionsToPulses,
  seedExamplePulses,
  seedPulses,
} from "./features/pulse/index.js";
import { seedBuiltinBoards } from "./features/boards/index.js";
import { seedMetricDictionary } from "./features/ask/index.js";
import { seedTargets } from "./features/analytics/data/targets.js";
import { startDigestScheduler } from "./features/digest/index.js";
import { refreshAllGraphDbsInBackground } from "./features/ask/graph-db-runtime.js";
import { seedOtherBrands } from "./brand-startup.js";
import {
  backgroundTimersEnabled,
  ensureMaterializationSchema,
  startMaterializationWorker,
} from "./features/materializations/index.js";
import { pool, criticalPool } from "@workspace/db";
import { WEBHOOK_RAW_BODY_PATH } from "./features/whatsapp-cloud/constants.js";
import { runStartupSchema } from "./lib/ensure-schema.js";
import { sessionMiddleware, sessionSecretFingerprint } from "./lib/session.js";
import { handleServiceUnavailableError } from "./lib/service-unavailable.js";
import {
  markBootStarted,
  markBootComplete,
  markBootFailed,
  bootPhaseDone,
} from "./lib/boot-state.js";

// Fail fast — the WhatsApp session cookie is signed with this secret.
// If it is absent the signed-cookie auth is silently broken, so we refuse to start.
const SESSION_SECRET = process.env["SESSION_SECRET"];
if (!SESSION_SECRET) {
  throw new Error("SESSION_SECRET environment variable is required but was not set");
}

const app: Express = express();

// Trust the first proxy hop (the platform's TLS-terminating reverse proxy).
// Required so that express-session emits Secure cookies in production:
// without this, Express sees the downstream request as plain HTTP and
// declines to set Secure on the connect.sid cookie.
app.set("trust proxy", 1);

// ── CORS — explicit allowlist only ───────────────────────────────────────────
// ALLOWED_ORIGINS is a comma-separated list of full origins (scheme + host,
// e.g. "https://munim-dev.fly.dev,https://app.example.com"), set per
// environment (dev/prod) via the host's secrets/config.
// Requests with no Origin header (same-origin, curl, server-to-server) are
// allowed through; unknown origins are rejected.
const allowedOrigins = new Set<string>([
  "http://localhost:25441",
  // 25441 is taken when more than one local dev session runs at once (each
  // vite instance needs its own PORT) — these are the fallback ports that
  // pattern lands on; without them a session on an alternate port gets a
  // silent CORS rejection on every /api call that needs credentials.
  "http://localhost:25501",
  "http://localhost:25502",
  "http://localhost:3000",
  "http://localhost:8080",
]);
for (const o of (process.env["ALLOWED_ORIGINS"] ?? "").split(",")) {
  if (o.trim()) allowedOrigins.add(o.trim());
}

// Scoped to /api only — this must not gate static asset/frontend requests.
// Vite tags module <script>/<link> with crossorigin, which makes browsers
// send an Origin header even for same-origin loads; applying this globally
// broke the app's own frontend (rejected as "Origin not allowed").
app.use(
  "/api",
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.has(origin)) return cb(null, true);
      cb(new Error(`Origin not allowed: ${origin}`));
    },
    credentials: true,
  }),
);

// Signed-cookie support — SESSION_SECRET validated above
app.use(cookieParser(SESSION_SECRET));

// ── Session store ────────────────────────────────────────────────────────────
// Postgres-backed and signed with the SESSION_SECRET Fly secret, so a sign-in
// survives a restart or redeploy (lib/session.ts).
app.use(
  sessionMiddleware({
    // Session reads/writes are on the hot path for every authenticated
    // request; keep them on the critical pool so a materialization
    // warming storm on the main pool can't stall login/session lookups.
    pool: criticalPool,
    secret: SESSION_SECRET,
    secure: process.env["NODE_ENV"] === "production",
    // The 15-minute expired-session prune wakes Neon from suspend on its
    // own; DB_BACKGROUND_TIMERS=off turns it off (expired rows are harmless).
    prune: backgroundTimersEnabled(),
  }),
);
logger.info({ sessionSecret: sessionSecretFingerprint(SESSION_SECRET) }, "sessions: Postgres store, signing secret fingerprint");

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);
// 8mb: the WA redraw accepts a base64 reference screenshot (~4MB image).
// Everything else stays tiny; the redraw route validates size/type itself.
//
// `verify` stashes the UNPARSED bytes for the Cloud API webhook only. Meta
// signs the exact body it sent (X-Hub-Signature-256 over the raw payload), and
// JSON.parse → JSON.stringify does not round-trip byte-for-byte — key order,
// unicode escapes and number formatting all drift — so a signature checked
// against a re-serialised body would reject legitimate deliveries. Scoped by
// path so no other route pays the retained-buffer cost.
app.use(
  express.json({
    limit: "8mb",
    verify: (req, _res, buf) => {
      if ((req as { originalUrl?: string }).originalUrl?.startsWith(WEBHOOK_RAW_BODY_PATH)) {
        (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  }),
);
app.use(express.urlencoded({ extended: true }));

// WhatsApp connections are now per-user (whatsapp_connection table) — start
// them AFTER the schema chain below creates that table (see the
// initAllWhatsApp() call after bootPhaseDone("schema")), not eagerly here.
logger.info("WhatsApp service will initialise once startup schema is verified…");

// Apply the delivery-model schema delta (idempotent — production deploys have
// no drizzle-kit push step), then seed the founder test channel and start the
// cron scheduler. Non-blocking. Ordering constraints:
//
//   Group A (parallel): ensureDeliverySchema, ensureBoardSchema,
//     ensureConversationSchema, ensureTargetSchema, ensureRcaSchema,
//     ensureMetricDictionarySchema
//   Group B (serial, after A): ensurePulseEntitySchema → ensurePulseDeliveryKeySchema
//   Group C (parallel, after A+B): ensureDigestSchema, ensurePulseRefreshModelSchema
//
//   Seed group (parallel where safe, after all ensures):
//     seedFounderChannel → migrateSubscriptionsToPulses → seedExamplePulses (serial chain)
//     seedBuiltinBoards (parallel with above chain)
//     seedTargets (parallel)
//
//   Schedulers fire last, after all seeds.
//
// This chain gates the /api/healthz readiness probe that the deployment
// declares as the production startup probe, so the platform holds a cold
// container's first request until the pool is no longer contended. See
// lib/boot-state.ts — a failed or over-deadline boot still reports ready.
markBootStarted();
import("./lib/ensure-schema.js")
  .then(
    async ({
      ensureDeliverySchema,
      ensureBoardSchema,
      ensureConversationSchema,
      ensureUserSkillSchema,
      ensureBoardVersionSchema,
      ensureBoardInstructionsSchema,
      ensureBoardOwnershipSchema,
      ensureTargetSchema,
      ensurePulseEntitySchema,
      ensurePulseDeliveryKeySchema,
      ensureDigestSchema,
      ensurePulseRefreshModelSchema,
      ensurePulseWaLayoutSchema,
      ensureLiveRequestSchema,
      ensureRcaSchema,
      ensurePulseRetirementSchema,
      ensureDigestCardLogSchema,
      ensureMetricDictionarySchema,
      ensureWhatsappConnectionSchema,
      ensureWhatsappIdentitySchema,
      ensureWhatsappDmThreadSchema,
      ensureUserMemorySchema,
      ensureAskLlmUsageSchema,
      ensureSsoSchema,
      ensureBrandScopedAskSchema,
    }) =>
      runStartupSchema(async () => {
        // ── Group A: independent schemas run in parallel ──────────────────
        await Promise.all([
          ensureDeliverySchema(),
          ensureBoardSchema(),
          ensureConversationSchema(),
          ensureUserSkillSchema(),
          ensureTargetSchema(),
          ensureRcaSchema(),
          ensureMaterializationSchema(),
          ensureMetricDictionarySchema(),
          // Only depends on "users", which always exists — safe alongside
          // everything else in this group.
          ensureWhatsappConnectionSchema(),
          // d2c sign-in nonces (features/auth/sso.ts): no FKs.
          ensureSsoSchema(),
        ]);

        // ── Group B: pulse entity first, then the delivery-key backfill ───
        // ensurePulseDeliveryKeySchema FKs into the pulse table, so it must
        // wait for ensurePulseEntitySchema. Both must wait for Group A because
        // ensureDeliverySchema owns the pulse_delivery_log table.
        // board_version FKs into board (Group A's ensureBoardSchema), so it
        // also waits here.
        await ensureBoardVersionSchema();
        await ensureBoardInstructionsSchema();
        // Adds owner/revision/visibility to board and backfills owners; needs
        // users (always present) and board (Group A).
        await ensureBoardOwnershipSchema();
        await ensurePulseEntitySchema();
        await ensurePulseDeliveryKeySchema();

        // ── Group C: digest tables ref pulse + users ──────────────────────
        await Promise.all([
          ensureDigestSchema(),
          ensurePulseRefreshModelSchema(),
          ensurePulseWaLayoutSchema(),
          ensureLiveRequestSchema(),
          // Must exist before the seed group: every seeder below reads it to
          // tell "deleted by the owner" apart from "not seeded yet". No FK to
          // pulse — it outlives the row it describes.
          ensurePulseRetirementSchema(),
        ]);

        // ── Group D: reshapes digest_card, so it must follow Group C ──────
        // ALTERs the table ensureDigestSchema creates and FKs into pulse_card
        // (Group B), so it can be neither parallel with C nor earlier.
        await ensureDigestCardLogSchema();

        // ── Group E: whatsapp_identity FKs into conversation_thread ───────
        // (Group A's ensureConversationSchema owns that table), so it cannot
        // join Group A alongside ensureWhatsappConnectionSchema.
        await ensureWhatsappIdentitySchema();
        // Same slot, same reason (FKs into conversation_thread). Parallel with
        // nothing: it is one CREATE TABLE and two indexes, and serialising it
        // here keeps Group E a readable list rather than a nested Promise.all.
        await ensureWhatsappDmThreadSchema();
        // Same reason: ALTERs conversation_thread (the fold marker) and FKs
        // into users. Serial after E rather than parallel with it because
        // both touch conversation_thread.
        await ensureUserMemorySchema();
        await ensureAskLlmUsageSchema();
        // 43: Ask history and memory per brand. Last: it needs users.brand_id
        // (Group A), conversation_thread + user_memory (above) and reads
        // ask_llm_run (just above) for the backfill.
        await ensureBrandScopedAskSchema();
      }),
  )
  .then(() => bootPhaseDone("schema"))
  .then(() => {
    // whatsapp_connection now exists — start every user's connection
    // (non-blocking; each user's init() independently no-ops without stored
    // credentials and contends for its own per-user ownership lock).
    initAllWhatsApp().catch((err) => logger.error({ err }, "WhatsApp initAll failed"));
    logger.info("WhatsApp service initialising…");
  })
  .then(async () => {
    // ── Seed group ────────────────────────────────────────────────────────
    // Three parallel tracks:
    //   Track 1: seedFounderChannel → migrateSubscriptionsToPulses → seedExamplePulses
    //   Track 2: seedBuiltinBoards → seedTargets (independent of track 1)
    //   Track 3: seedMetricDictionary (independent of both — only touches
    //     metric_dictionary_entry, which ensureMetricDictionarySchema above
    //     already guarantees exists)
    const [, builtinDone] = await Promise.all([
      // Track 1
      seedFounderChannel()
        .then(() => migrateSubscriptionsToPulses())
        .then(() => seedExamplePulses()),
      // Track 2
      seedBuiltinBoards().then(() => seedTargets()),
      // Track 3
      seedMetricDictionary(),
    ]);
    void builtinDone; // consumed by Promise.all above

    // Publish the designed pulses from features/pulse/pulse-registry.ts.
    //
    // Independent of both tracks — it matches on `source_ref = registry:<id>`,
    // a namespace no other seeder writes, so it shares no key with the
    // name-matched catalogue above and cannot collide with it. Sequenced here
    // rather than added to the Promise.all only so the boot log reads in a
    // fixed order.
    //
    // Without this call the registry is inert: PULSES is read by nothing else
    // at runtime, so the four pulses exist as code and never as rows, and the
    // Pulses screen — which lists the `pulse` table, not the registry — cannot
    // show them. Idempotent and safe on every boot; inserts with enabled:false
    // and adds no recipients, so publishing never starts a delivery.
    await seedPulses();

    // Multi-brand: the same per-brand rows for every other brand on this
    // deployment, each as itself (brand-startup.ts). No-op with one brand.
    await seedOtherBrands();
  })
  .then(() => bootPhaseDone("seeds"))
  .then(() => startMaterializationWorker())
  .then(() => startScheduler())
  // Independent of startScheduler — a separate cron registration that never
  // touches the WhatsApp dispatch path.
  .then(() => startDigestScheduler())
  .then(() => markBootComplete())
  .catch((err) => {
    logger.error({ err }, "Delivery schema/seed/scheduler startup failed");
    // Release the readiness gate: a broken seed must not hold a container out
    // of service permanently, which is strictly worse than today's behaviour.
    markBootFailed(err);
  })
  // Brand mode: build or refresh the brand's graph.db (Ask retrieval vectors)
  // in the background once boot settles; full-text retrieval until it is ready.
  .finally(() => void refreshAllGraphDbsInBackground("startup"));
logger.info("Scheduler initialising…");

app.use("/api", router);
const apiErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  handleServiceUnavailableError(err, req, res, (unhandledError) => {
    if (res.headersSent) {
      next(unhandledError);
      return;
    }

    const requestLogger = req.log ?? logger;
    requestLogger.error({ err: unhandledError }, "Unhandled API request error");
    res.status(500).json({ error: "Internal server error" });
  });
};
app.use(apiErrorHandler);

// ── Static frontend (web build) ─────────────────────────────────────────
// Single-origin deployment: the built SPA is baked into this same container
// (see Dockerfile, which builds both packages into the monorepo's normal
// layout) so the browser's session cookie and /api/* calls stay same-origin —
// no CORS/cross-site-cookie config needed for the app's own frontend. Only
// mounted when the build is actually present (local dev runs pilotstore's own
// Vite dev server on a separate port instead).
// "Explore the full demo app" links (the Munim Intelligence website, the /demo page) point at
// /demo/enter, which the SPA would otherwise render as a /demo section: hand it to the API's
// guest entry (features/demo/guest.ts). Ahead of the static fallback, built frontend or not.
app.all("/demo/enter", (req, res) => {
  const q = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
  res.redirect(307, `/api/demo/enter${q}`);
});

const clientDistDir = path.resolve(import.meta.dirname, "../../web/dist/public");
if (existsSync(clientDistDir)) {
  app.use(express.static(clientDistDir));
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.sendFile(path.join(clientDistDir, "index.html"));
  });
  logger.info({ clientDistDir }, "Serving built frontend from this process");
}

export default app;
