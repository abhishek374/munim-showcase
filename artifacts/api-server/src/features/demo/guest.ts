/**
 * GET / POST /api/demo/enter — "Explore the full demo app": a one-click,
 * read-only guest visit to the whole Munim app on the demo brand (GG Gifts).
 *
 * Identity (no schema change):
 *   - Each visitor gets a random id (`vid`), kept in a SIGNED cookie
 *     (`munim_demo_vid`, 30 days) so a returning visitor is the same visitor
 *     for the daily question limit (guest-quota.ts).
 *   - Each vid is one throwaway `users` row, `guest-<vid>@demo-guest.munim.invalid`
 *     (an address that cannot exist), with no brand and no usable password. It
 *     is per visitor, not one shared guest, because Ask keeps conversations
 *     per user: a shared account would show every visitor everyone else's
 *     questions. Rows older than two days are deleted (their conversations
 *     cascade) on later entries.
 *   - The session carries `guest: { vid, exp }`. requireAuth reads it and runs
 *     every request of the visit as the DEMO brand — never the row's brand, so
 *     even a tampered row cannot reach a real brand — read-only
 *     (guest-access.ts), with Gemini on Flex and spend tagged "demo". The visit
 *     ends after DEMO_GUEST_TTL_HOURS (24): the session cookie expires and the
 *     server refuses the marker after `exp` regardless.
 * Entering replaces whatever session this browser had (the button says demo).
 * New visitors are capped per address and per day (DEMO_GUESTS_PER_*), and the
 * route has a per-address burst limit, because it is open to the internet.
 */
import { randomBytes } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { logger } from "../../lib/logger.js";
import { DEMO_BRAND_ID, isKnownBrand } from "../../lib/brand-context.js";
import { GUEST_EMAIL_DOMAIN, guestEmail, guestOf, isValidVid } from "./guest-access.js";
import { admitNewGuest, demoConfig } from "./guest-quota.js";

export const VID_COOKIE = "munim_demo_vid";
const VID_COOKIE_MAX_AGE_MS = 30 * 24 * 3_600_000;
/** Where a guest lands: the app home (which opens Ask). */
export const GUEST_HOME = "/";

/** The database side: the visitor's throwaway user row, and pruning old ones. */
export interface GuestStore {
  /** The user id of this visitor's row, or null when there is none yet. */
  findGuestUser(vid: string): Promise<string | null>;
  /** Create the visitor's row (idempotent) and return its id. */
  createGuestUser(vid: string): Promise<string>;
  /** Delete guest rows older than `before` (at most `limit`); returns how many. */
  pruneGuestUsers(before: Date, limit: number): Promise<number>;
}

export function dbGuestStore(): GuestStore {
  const load = async () => {
    const [{ criticalDb: db, users }, { eq, sql }] = await Promise.all([import("@workspace/db"), import("drizzle-orm")]);
    return { db, users, eq, sql };
  };
  return {
    async findGuestUser(vid) {
      const { db, users, eq } = await load();
      const rows = await db.select({ id: users.id }).from(users).where(eq(users.email, guestEmail(vid))).limit(1);
      return rows[0]?.id ?? null;
    },
    async createGuestUser(vid) {
      const { db, users, eq } = await load();
      const bcrypt = (await import("bcrypt")).default;
      // No usable password: a guest is reached only through /demo/enter.
      const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
      const email = guestEmail(vid);
      const [created] = await db
        .insert(users)
        .values({ email, passwordHash })
        .onConflictDoNothing({ target: users.email })
        .returning({ id: users.id });
      if (created) return created.id;
      const rows = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      return rows[0]!.id;
    },
    async pruneGuestUsers(before, limit) {
      const { pool } = await import("@workspace/db");
      const { rowCount } = await pool.query(
        `DELETE FROM users WHERE id IN (
           SELECT id FROM users WHERE email LIKE $1 AND created_at < $2 ORDER BY created_at LIMIT $3)`,
        [`%@${GUEST_EMAIL_DOMAIN}`, before, limit],
      );
      return rowCount ?? 0;
    },
  };
}

// ── Burst limit per address (the daily caps are in guest-quota.ts) ────────────
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;
const hits = new Map<string, { n: number; resetAt: number }>();

function burstLimited(req: Request, res: Response): boolean {
  const now = Date.now();
  const ip = req.ip ?? "unknown";
  const h = hits.get(ip);
  if (!h || h.resetAt <= now) {
    hits.set(ip, { n: 1, resetAt: now + WINDOW_MS });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    return false;
  }
  h.n += 1;
  if (h.n <= MAX_PER_WINDOW) return false;
  res.setHeader("Retry-After", String(Math.ceil((h.resetAt - now) / 1000)));
  res.status(429).type("text/plain").send("Too many demo visits from this address. Try again in a minute.");
  return true;
}

export function _resetGuestBurstForTests(): void {
  hits.clear();
}

let lastPrune = 0;
const PRUNE_EVERY_MS = 10 * 60_000;
const GUEST_ROW_LIFETIME_MS = 48 * 3_600_000;

function regenerate(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof req.session.regenerate !== "function") return resolve();
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function save(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof req.session.save !== "function") return resolve();
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

let defaultStore: GuestStore | undefined;

export function guestEnterHandler(opts: { store?: GuestStore; now?: () => number } = {}): RequestHandler {
  return async (req, res, next) => {
    try {
      const cfg = demoConfig();
      // Off, or a deployment that does not hold the demo (a single-brand board):
      // the public sample page instead. A guest is never given another brand.
      if (!cfg.guestOn || !isKnownBrand(DEMO_BRAND_ID)) {
        res.redirect(302, "/demo");
        return;
      }
      if (burstLimited(req, res)) return;
      const store = opts.store ?? (defaultStore ??= dbGuestStore());
      const now = (opts.now ?? Date.now)();

      // Still inside a live guest visit: carry on, nothing new.
      const current = guestOf(req);
      if (current && current.exp > now && req.session.userId) {
        res.redirect(302, GUEST_HOME);
        return;
      }

      const fromCookie = (req.signedCookies as Record<string, unknown> | undefined)?.[VID_COOKIE];
      const vid = isValidVid(fromCookie) ? fromCookie : randomBytes(16).toString("base64url");
      let userId = await store.findGuestUser(vid);
      if (!userId) {
        if (!(await admitNewGuest(req.ip, cfg, new Date(now)))) {
          logger.warn({ ip: "hashed" }, "demo guest: daily new-visitor cap reached");
          res.redirect(302, "/demo?full=1");
          return;
        }
        userId = await store.createGuestUser(vid);
      }

      await regenerate(req);
      req.session.userId = userId;
      req.session.guest = { vid, exp: now + cfg.ttlMs };
      if (req.session.cookie) req.session.cookie.maxAge = cfg.ttlMs;
      await save(req);
      res.cookie(VID_COOKIE, vid, {
        signed: true,
        httpOnly: true,
        sameSite: "lax",
        secure: process.env["NODE_ENV"] === "production",
        maxAge: VID_COOKIE_MAX_AGE_MS,
      });
      logger.info({ vid: vid.slice(0, 6) }, "demo guest: visit started");

      if (now - lastPrune > PRUNE_EVERY_MS) {
        lastPrune = now;
        void store
          .pruneGuestUsers(new Date(now - GUEST_ROW_LIFETIME_MS), 500)
          .then((n) => n && logger.info({ n }, "demo guest: old guest rows pruned"))
          .catch((err) => logger.warn({ err }, "demo guest: prune failed"));
      }
      res.redirect(302, GUEST_HOME);
    } catch (err) {
      next(err);
    }
  };
}
