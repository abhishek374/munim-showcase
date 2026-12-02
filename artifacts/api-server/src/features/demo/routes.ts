/**
 * /api/demo — the public, no-sign-in, read-only demo (sample brand "GG Gifts").
 *
 * The rules (d2c handoff §14, R-DEMO-1..3):
 *   - GET only. Every other method is 405.
 *   - Serves frozen fixtures (fixtures.ts). Never the DB, the session, the snapshot queue,
 *     the LLM or WhatsApp — so a visitor costs nothing and can change nothing.
 *   - Only the demo's boards and the predefined questions; anything else is 404.
 *   - A per-address rate limit, because these routes are open to the internet.
 * Record mode (DEMO_RECORD=1, refused in production) fills missing board payloads from the
 * data service, so the fixtures are captured by browsing the demo once locally.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { logger } from "../../lib/logger.js";
import { DATA_SVC } from "../ask/config.js";
import { readableTitles } from "../ask/report-mode.js";
import { metricKeyDisplayName } from "../ask/semantic-layer/schema.js";
import { BOARD_SPECS } from "../boards/board-specs.js";
import { askQuestions, isRecordMode, readAskAnswer, readPulsePng, readV3, recordV3, v3Key } from "./fixtures.js";

import { DEMO_BOARDS, DEMO_CARDS } from "./boards.js";
export { DEMO_BOARDS };

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 240; // a board opens ~10 tile reads; this leaves room for real browsing
const hits = new Map<string, { n: number; resetAt: number }>();

export function rateLimit(req: Request, res: Response, next: NextFunction): void {
  const now = Date.now();
  const ip = req.ip ?? "unknown";
  const h = hits.get(ip);
  if (!h || h.resetAt <= now) {
    hits.set(ip, { n: 1, resetAt: now + WINDOW_MS });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    return next();
  }
  h.n += 1;
  if (h.n > MAX_PER_WINDOW) {
    res.setHeader("Retry-After", String(Math.ceil((h.resetAt - now) / 1000)));
    res.status(429).json({ error: "Too many requests to the demo. Try again in a minute." });
    return;
  }
  next();
}

/** Test hook. */
export function resetRateLimitForTests(): void {
  hits.clear();
}

function sortedQuery(rawSearch: string): string {
  const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  return new URLSearchParams(entries).toString();
}

const demoRouter: Router = Router();

demoRouter.use(rateLimit);
demoRouter.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ error: "The demo is read-only." });
    return;
  }
  next();
});

demoRouter.get("/boards/:slug", (req, res) => {
  const slug = String(req.params.slug);
  // The full built-in spec at 16:00, never getBoardSpec(): that one is gated to the brand THIS host
  // serves (MUNIM_BRAND_DIR; on munim-dev a store-less brand dropped the store tiles and moved the
  // hour), while the demo is always the sample business (stores + web) its fixtures were recorded for.
  const spec = (DEMO_BOARDS as readonly string[]).includes(slug) ? BOARD_SPECS[slug] : undefined;
  if (!spec) {
    res.status(404).json({ error: "Not part of the demo" });
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ slug, spec });
});

demoRouter.get("/v3/*splat", async (req, res) => {
  const sub = req.path.replace(/^\/v3\/+/, "");
  if (!/^[a-z0-9][a-z0-9/_-]*$/i.test(sub) || sub.includes("..")) {
    res.status(404).json({ error: "Not part of the demo" });
    return;
  }
  const key = v3Key(sub, sortedQuery(new URL(req.url, "http://x").search));
  const saved = readV3(key);
  if (saved) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(200).send(saved);
    return;
  }
  if (!isRecordMode()) {
    res.status(404).json({ error: "Not part of the demo", detail: "This view is not in the sample workspace." });
    return;
  }
  try {
    const q = key.includes("?") ? key.slice(key.indexOf("?")) : "";
    const r = await fetch(`${DATA_SVC}/data/v3/${sub}${q}`, { signal: AbortSignal.timeout(120_000) });
    const bytes = Buffer.from(await r.arrayBuffer());
    if (!r.ok) {
      res.status(r.status).type("application/json").send(bytes);
      return;
    }
    recordV3(key, bytes);
    logger.info({ key }, "demo: recorded board payload");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.status(200).send(bytes);
  } catch (err) {
    logger.error({ err, key }, "demo: record failed");
    res.status(502).json({ error: "Data service unavailable while recording the demo" });
  }
});

demoRouter.get("/ask", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ questions: askQuestions() });
});

demoRouter.get("/ask/:id", (req, res) => {
  const bytes = readAskAnswer(String(req.params.id));
  if (!bytes) {
    res.status(404).json({ error: "Not one of the demo's questions" });
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  // The saved answer's figures go out as recorded; only a title holding an internal metric key
  // reads with the metric's display name (no re-capture, which would cost LLM money).
  res.status(200).json(readableTitles(JSON.parse(bytes.toString("utf8")), metricKeyDisplayName));
});

demoRouter.get("/pulse/:file", (req, res) => {
  // Only the listed cards, by exact name: never a path.
  const name = String(req.params.file).replace(/\.png$/, "");
  const png = DEMO_CARDS.some((c) => c.file === name) ? readPulsePng(name) : null;
  if (!png) {
    res.status(404).json({ error: "Not one of the demo's cards" });
    return;
  }
  res.setHeader("Content-Type", "image/png");
  // Shown by the Munim Intelligence website from another origin.
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.status(200).send(png);
});

demoRouter.use((_req, res) => {
  res.status(404).json({ error: "Not part of the demo" });
});

export default demoRouter;
