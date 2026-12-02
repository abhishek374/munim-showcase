import { Router } from "express";
import type { Request, Response } from "express";
import bcrypt from "bcrypt";
import { z } from "zod";
// Auth is on the critical login path (register/login/me run on every page
// load) — use the dedicated critical pool so it can't be starved by
// materialization polling on the main pool during a warming storm.
import { criticalDb as db } from "@workspace/db";
import { users } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import { logger } from "../../lib/logger.js";
import {
  serviceUnavailableFor,
  ServiceUnavailableError,
} from "../../lib/service-unavailable.js";
import { timingSafeTokenEquals } from "../materializations/index.js";
import { isBrandAdminAccount, isSuperAdminEmail, isSuperAdminUserId } from "../../lib/admin.js";
import { controlPlaneOrigin, getBrandById } from "../../lib/brand-profile.js";
import { ssoHandler } from "./sso.js";
import { forgetUserBrand, resolveUserBrand } from "./user-brand.js";
import { brandForUser, currentBrandId, isKnownBrand, knownBrandIds } from "../../lib/brand-context.js";
import { requireAuth } from "./middleware.js";
import { isUsableBrandId } from "../../lib/brand-profile.js";
import { guestOf } from "../demo/guest-access.js";
import { demoConfig, demoQuestionsLeft } from "../demo/guest-quota.js";

const router = Router();
const DB_RETRY_DELAYS_MS = [100, 250];

// GET /api/auth/sso?token=… — sign-in from d2c ("Open your board"). 404 unless
// MUNIM_SSO_SECRET is set. See sso.ts.
router.get("/sso", ssoHandler());

async function withDatabaseRetry<T>(
  stage: string,
  operation: () => Promise<T>,
  dependency: "database" | "session-store" = "database",
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= DB_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const delay = DB_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) break;
      logger.warn({ err, stage, attempt: attempt + 1 }, "Auth database operation failed; retrying");
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw dependency === "session-store"
    ? new ServiceUnavailableError(stage, lastError)
    : serviceUnavailableFor(stage, lastError);
}

/**
 * Account creation is intentionally not replayed. PostgreSQL may commit an
 * INSERT before a dropped connection prevents us from receiving its result;
 * retrying that write would turn an ambiguous success into a duplicate-email
 * error. We return a safe temporary-unavailable response and let the user sign
 * in once the dependency has recovered.
 */
async function runDatabaseWriteOnce<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    throw serviceUnavailableFor(stage, err);
  }
}

function saveSession(req: Request, stage: string): Promise<void> {
  return withDatabaseRetry(
    stage,
    () =>
      new Promise<void>((resolve, reject) => {
        req.session.save((err) => (err ? reject(err) : resolve()));
      }),
    "session-store",
  );
}

// 10 rounds is the industry standard for constrained environments (small
// deployment VMs are CPU-limited; 12 rounds measured at 26 s there). Existing
// stored hashes remain valid — bcrypt.compare reads the rounds from the hash.
const SALT_ROUNDS = 10;

const RegisterInput = z.object({
  email: z.string().email(),
  password: z.string().min(8, "Password must be at least 8 characters"),
});

const LoginInput = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// POST /api/auth/register — closed by default (see the 1-Sep security
// review: this app is single-tenant with no roles, so any self-registered
// account has full access to the real shared dataset). Set
// SELF_REGISTRATION_ENABLED=true to reopen it; otherwise accounts are
// provisioned via POST /admin/create-user instead.
router.post("/register", async (req: Request, res: Response) => {
  if (process.env.SELF_REGISTRATION_ENABLED !== "true") {
    res.status(403).json({ error: "Self-registration is disabled. Contact an admin for access." });
    return;
  }
  const parsed = RegisterInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.errors[0]?.message ?? "Invalid input" });
    return;
  }

  const { email, password } = parsed.data;

  // Check if user already exists
  const existing = await withDatabaseRetry("registration user lookup", () =>
    db.select().from(users).where(eq(users.email, email)).limit(1),
  );
  if (existing.length > 0) {
    res.status(409).json({ error: "Email already registered" });
    return;
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const [user] = await runDatabaseWriteOnce("registration user creation", () =>
    db
      .insert(users)
      .values({ email, passwordHash })
      .returning({ id: users.id, email: users.email }),
  );

  req.session.userId = user!.id;
  await saveSession(req, "registration session save");
  res.status(201).json({ id: user!.id, email: user!.email });
});

/**
 * POST /api/auth/admin/create-user — provisions an account without going
 * through public /register. Interim stopgap until real role-based access
 * exists (self-registration currently grants full access to the one shared
 * dataset, so onboarding real people via /register isn't something to leave
 * running any longer than necessary — see the 1-Sep security review). Shared-
 * secret gated the same way as SCHEDULE_TICK_TOKEN's endpoints: 401 whenever
 * ADMIN_API_TOKEN is unset OR the caller's X-Admin-Token header doesn't match
 * it, never open by default. Deliberately does NOT start a session for the
 * caller — this provisions an account for someone else, not a login.
 */
router.post("/admin/create-user", async (req: Request, res: Response) => {
  const expected = process.env.ADMIN_API_TOKEN;
  const provided = req.header("X-Admin-Token");
  if (!expected || !provided || !timingSafeTokenEquals(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = RegisterInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.errors[0]?.message ?? "Invalid input" });
    return;
  }
  const { email, password } = parsed.data;

  const existing = await withDatabaseRetry("admin user lookup", () =>
    db.select().from(users).where(eq(users.email, email)).limit(1),
  );
  if (existing.length > 0) {
    res.status(409).json({ error: "Email already registered" });
    return;
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const [user] = await runDatabaseWriteOnce("admin user creation", () =>
    db
      .insert(users)
      .values({ email, passwordHash })
      .returning({ id: users.id, email: users.email }),
  );
  res.status(201).json({ id: user!.id, email: user!.email });
});

/**
 * POST /api/auth/admin/user-brand — set or clear a user's own DEFAULT brand
 * (users.default_brand_id, multi-brand): the brand their requests and WhatsApp
 * messages read when they belong to no organisation's brand (users.brand_id,
 * set by d2c sign-in, always wins). Body `{ email, defaultBrandId }`;
 * `defaultBrandId: null` clears it (the deployment's default brand again).
 * Same ADMIN_API_TOKEN gate as create-user. A brand this deployment does not
 * hold is 400 — a user is never pointed at a brand that would 403 them.
 * Answers the user's brand fields and the brand they now read.
 */
router.post("/admin/user-brand", async (req: Request, res: Response) => {
  const expected = process.env.ADMIN_API_TOKEN;
  const provided = req.header("X-Admin-Token");
  if (!expected || !provided || !timingSafeTokenEquals(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const body = (req.body ?? {}) as { email?: unknown; defaultBrandId?: unknown };
  if (typeof body.email !== "string" || !body.email.trim()) {
    res.status(400).json({ error: "email is required" });
    return;
  }
  const next = body.defaultBrandId === "demo" ? null : body.defaultBrandId;
  // Only a brand this deployment holds: an unknown or mistyped id would lock
  // the user out of every board.
  if (next !== null && (!isUsableBrandId(next) || !isKnownBrand(next))) {
    res.status(400).json({ error: `defaultBrandId must be null, "demo" or one of: ${knownBrandIds().filter((b) => b !== "demo").join(", ")}` });
    return;
  }
  const email = body.email.trim().toLowerCase();
  const updated = await runDatabaseWriteOnce("admin user brand", () =>
    db
      .update(users)
      .set({ defaultBrandId: next as string | null, updatedAt: new Date() })
      .where(eq(sql`lower(${users.email})`, email))
      .returning({ id: users.id, brandId: users.brandId, defaultBrandId: users.defaultBrandId }),
  );
  const row = updated[0];
  if (!row) {
    res.status(404).json({ error: "No user with that email" });
    return;
  }
  forgetUserBrand(row.id);
  logger.info({ userId: row.id, defaultBrandId: row.defaultBrandId }, "admin: user default brand set");
  res.json({ ...row, belongsTo: row.brandId ?? row.defaultBrandId ?? "demo", readsHere: brandForUser(row.brandId ?? row.defaultBrandId) });
});

// DELETE /api/auth/admin/users/:email — offboarding counterpart to
// create-user above; same ADMIN_API_TOKEN gate. No FK references users.id
// elsewhere in the schema (pulses/boards store createdBy as a plain string,
// not a foreign key), so this is a plain row delete with no cascade concerns.
router.delete("/admin/users/:email", async (req: Request, res: Response) => {
  const expected = process.env.ADMIN_API_TOKEN;
  const provided = req.header("X-Admin-Token");
  if (!expected || !provided || !timingSafeTokenEquals(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const email = req.params.email;
  if (typeof email !== "string") {
    res.status(400).json({ error: "Invalid email" });
    return;
  }
  const deleted = await runDatabaseWriteOnce("admin user deletion", () =>
    db.delete(users).where(eq(users.email, email)).returning({ id: users.id }),
  );
  if (deleted.length === 0) {
    res.status(404).json({ error: "No user with that email" });
    return;
  }
  res.status(204).send();
});

// POST /api/auth/login
router.post("/login", async (req: Request, res: Response) => {
  const parsed = LoginInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }

  const { email, password } = parsed.data;

  const [user] = await withDatabaseRetry("login user lookup", () =>
    db.select().from(users).where(eq(users.email, email)).limit(1),
  );
  if (!user) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  req.session.userId = user.id;
  await saveSession(req, "login session save");
  res.json({ id: user.id, email: user.email, ...adminView(user, null) });
});

// POST /api/auth/logout
router.post("/logout", async (req: Request, res: Response) => {
  await withDatabaseRetry(
    "logout session destroy",
    () =>
      new Promise<void>((resolve, reject) => {
        req.session.destroy((err) => (err ? reject(err) : resolve()));
      }),
  );
  res.clearCookie("connect.sid");
  res.status(204).send();
});

// GET /api/auth/control-plane-signout — one sign-out, d2c side first: a person who signs out
// of Munim Intelligence (d2c) is sent here by d2c's own sign-out, so this browser's board
// session ends too. A top-level navigation (another site cannot clear this cookie with a
// fetch). It only ends a session, so it needs no token; and it redirects only to the
// configured control plane's /signin (CONTROL_PLANE_URL / MUNIM_D2C_URL), else to /login,
// never to a URL from the request.
router.get("/control-plane-signout", async (req: Request, res: Response) => {
  await withDatabaseRetry(
    "control-plane signout session destroy",
    () =>
      new Promise<void>((resolve, reject) => {
        if (!req.session) return resolve();
        req.session.destroy((err) => (err ? reject(err) : resolve()));
      }),
  );
  res.clearCookie("connect.sid");
  res.set("Cache-Control", "no-store");
  const origin = controlPlaneOrigin();
  res.redirect(302, origin ? `${origin}/signin` : "/login");
});

// GET /api/auth/me
router.get("/me", async (req: Request, res: Response) => {
  const userId = req.session.userId;
  if (!userId) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  // A visitor-demo guest: no row lookup needed, and never an admin.
  const guest = guestOf(req);
  if (guest) {
    if (guest.exp <= Date.now()) {
      req.session.destroy(() => {});
      res.status(401).json({ error: "Your demo visit has ended.", code: "demo_expired" });
      return;
    }
    const cfg = demoConfig();
    const questionsLeft = cfg.askOn ? await demoQuestionsLeft(guest.vid, req.ip, cfg).catch(() => null) : 0;
    res.json({
      id: userId,
      email: "Demo visitor",
      isAdmin: false,
      guest: {
        expiresAt: new Date(guest.exp).toISOString(),
        askEnabled: cfg.askOn,
        questionsPerDay: cfg.perVisitor,
        questionsLeft,
        contactUrl: cfg.contactUrl,
      },
    });
    return;
  }

  const [user] = await withDatabaseRetry("session user lookup", () =>
    db
      .select({
        id: users.id,
        email: users.email,
        brandId: users.brandId,
        defaultBrandId: users.defaultBrandId,
        brandRole: users.brandRole,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  );

  if (!user) {
    req.session.destroy(() => {});
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  // isAdmin drives the board UI's "you can edit anyone's board" affordances;
  // the server re-checks on every write, this is display only.
  res.json({ id: user.id, email: user.email, ...adminView(user, req.session.actingBrandId ?? null) });
});

/**
 * The two-tier admin view of an account (lib/admin.ts) for the web app:
 *   isAdmin       may administer the brand being viewed — a super admin, or
 *                 that brand's own admin (drives the Approve / edit-any UI;
 *                 the server re-checks on every write);
 *   isSuperAdmin  deployment-wide rights, and the brand switcher;
 *   brandRole     the role d2c sign-in sent ("admin" | "viewer"), or null;
 *   actingBrandId the brand a super admin chose to act in, or null.
 */
function adminView(
  user: { email: string; brandId?: string | null; defaultBrandId?: string | null; brandRole?: string | null },
  actingBrandId: string | null,
): { isAdmin: boolean; isSuperAdmin: boolean; brandRole: string | null; actingBrandId: string | null } {
  const isSuperAdmin = isSuperAdminEmail(user.email);
  const acting = isSuperAdmin && actingBrandId && isKnownBrand(actingBrandId) ? actingBrandId : null;
  const viewing = acting ?? brandForUser(user.brandId ?? user.defaultBrandId ?? null) ?? null;
  const account = { email: user.email, brandId: user.brandId ?? null, brandRole: user.brandRole ?? null };
  const isAdmin = isSuperAdmin || (viewing !== null && isBrandAdminAccount(account, viewing));
  return { isAdmin, isSuperAdmin, brandRole: user.brandRole ?? null, actingBrandId: acting };
}

// GET /api/auth/brands — super admins only: every brand this deployment
// serves (demo first), for the "act in brand" switcher.
router.get("/brands", async (req: Request, res: Response) => {
  if (!(await isSuperAdminUserId(req.session.userId))) {
    res.status(403).json({ error: "Only a super admin can switch brands" });
    return;
  }
  const brands = knownBrandIds().map((id) => {
    let name = id === "demo" ? "Demo" : id;
    try {
      name = getBrandById(id)?.brand.display_name ?? name;
    } catch {
      /* a brand folder that fails to load still lists by id */
    }
    return { id, name };
  });
  // The account's own brand, so "Your own" can name it rather than repeat it.
  const ownBrandId = await resolveUserBrand(req.session.userId!);
  res.json({ brands, actingBrandId: req.session.actingBrandId ?? null, ownBrandId });
});

// POST /api/auth/acting-brand {brandId: string | null} — super admins only:
// act in another brand (or the demo) for this session; null goes back to the
// account's own brand. Every switch is logged. requireAuth applies it to every
// later request, re-checking super-admin status each time.
router.post("/acting-brand", async (req: Request, res: Response) => {
  const userId = req.session.userId;
  if (!(await isSuperAdminUserId(userId))) {
    res.status(403).json({ error: "Only a super admin can switch brands" });
    return;
  }
  const body = (req.body ?? {}) as { brandId?: unknown };
  const next = body.brandId === null || body.brandId === undefined ? null : body.brandId;
  if (next !== null && (typeof next !== "string" || !isKnownBrand(next))) {
    res.status(400).json({ error: `brandId must be null or one of: ${knownBrandIds().join(", ")}` });
    return;
  }
  const from = req.session.actingBrandId ?? null;
  if (next === null) delete req.session.actingBrandId;
  else req.session.actingBrandId = next;
  await saveSession(req, "acting brand save");
  logger.info({ userId, from, to: next }, "super admin: acting brand switched");
  res.json({ actingBrandId: next });
});

/**
 * GET /api/auth/users — id + email only, for the pulse ownership-transfer
 * picker (HANDOFF-pulse-create-step.md §4C). Single-tenant today (no roles,
 * no per-user visibility rules yet), so any authenticated user can list
 * every account — deliberately minimal rather than building a real
 * directory for one dropdown.
 */
// Behind requireAuth (the request runs as the user's brand), and scoped: the
// users table is shared by every brand and deployment, so the list is the
// current brand's users only (brand_id ?? default_brand_id ?? 'demo').
router.get("/users", requireAuth, async (_req: Request, res: Response) => {
  const here = currentBrandId();
  const rows = await withDatabaseRetry("users list", () =>
    db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(sql`coalesce(${users.brandId}, ${users.defaultBrandId}, 'demo') = ${here}`)
      .orderBy(users.email),
  );
  res.json(rows);
});

export default router;
