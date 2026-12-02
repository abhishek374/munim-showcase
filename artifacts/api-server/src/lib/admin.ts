/**
 * Who administers what — two tiers (5-Oct-2026).
 *
 *   SUPER ADMIN  deployment-wide: the demo and every brand. The founder
 *                accounts below ALWAYS, plus ADMIN_EMAILS (comma-separated)
 *                when set, else PULSE_ADMIN_EMAILS (the older name), else the
 *                rest of the built-in list. A super admin can act in any brand
 *                (POST /api/auth/acting-brand) and alone sees cross-brand
 *                things: LLM spend, the WhatsApp DM allowlist.
 *   BRAND ADMIN  one brand: a user whose d2c sign-in carried role "admin"
 *                (users.brand_role) for their own brand (users.brand_id). They
 *                administer that brand only — approve its draft metrics,
 *                resolve its change requests, edit any of its boards and
 *                pulses. Never the demo, never another brand.
 *
 * `canAdminBrand(userId)` is the check for brand-scoped admin actions: a super
 * admin, or the admin of the brand the request runs as (currentBrandId()).
 * `isAdminUserId` / `isAdminEmail` keep their old meaning — super admin.
 *
 * The default owner is who every pre-ownership board (the seeded system
 * boards, anything created before owner_user_id existed) is assigned to on
 * boot. Env-overridable so a second workspace never inherits the founder.
 */
import { eq } from "drizzle-orm";
import { criticalDb as db, users } from "@workspace/db";
import { DEMO_BRAND_ID, currentBrandId } from "./brand-context.js";

/** Super admins whatever the env lists say (founder, 5-Oct): an env list that
 *  forgot them once took admin away on dev (PULSE_ADMIN_EMAILS). */
export const ALWAYS_SUPER_ADMIN_EMAILS = ["founder@example.com", "admin@munim.app"] as const;

const BUILTIN_ADMIN_EMAILS = [...ALWAYS_SUPER_ADMIN_EMAILS, "abhishek_test@munim.app"];

export const DEFAULT_OWNER_EMAIL: string =
  process.env["DEFAULT_WORKSPACE_OWNER_EMAIL"]?.trim().toLowerCase() || BUILTIN_ADMIN_EMAILS[0]!;

function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Lower-cased super-admin emails: the always-list, plus the env list (which
 *  replaces the rest of the built-in list when set). */
export function superAdminEmails(): string[] {
  const fromEnv = parseList(process.env["ADMIN_EMAILS"]);
  const legacy = fromEnv.length ? [] : parseList(process.env["PULSE_ADMIN_EMAILS"]);
  const configured = fromEnv.length ? fromEnv : legacy.length ? legacy : BUILTIN_ADMIN_EMAILS;
  return [...new Set<string>([...ALWAYS_SUPER_ADMIN_EMAILS, ...configured])];
}

/** Kept for existing callers: the super-admin list. */
export function adminEmails(): string[] {
  return superAdminEmails();
}

export function isSuperAdminEmail(email: string | null | undefined): boolean {
  return Boolean(email) && superAdminEmails().includes(String(email).toLowerCase());
}

/** Kept for existing callers: super admin. */
export function isAdminEmail(email: string | null | undefined): boolean {
  return isSuperAdminEmail(email);
}

// userId -> the account's email, brand and brand role. Admin membership is
// checked on every board write and every board list; one lookup per user per
// minute is plenty.
interface AccountRow {
  email: string | null;
  brandId: string | null;
  brandRole: string | null;
}
const _accountCache = new Map<string, { row: AccountRow; at: number }>();
const ACCOUNT_CACHE_TTL_MS = 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_ACCOUNT: AccountRow = { email: null, brandId: null, brandRole: null };

/** The account's email, brand and brand role (never throws; empty for a missing/malformed id). */
export async function accountForUserId(userId: string | null | undefined): Promise<AccountRow> {
  if (!userId || !UUID_RE.test(userId)) return NO_ACCOUNT;
  const hit = _accountCache.get(userId);
  if (hit && Date.now() - hit.at < ACCOUNT_CACHE_TTL_MS) return hit.row;
  try {
    const [r] = await db
      .select({ email: users.email, brandId: users.brandId, brandRole: users.brandRole })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const row: AccountRow = r
      ? { email: r.email?.toLowerCase() ?? null, brandId: r.brandId ?? null, brandRole: r.brandRole ?? null }
      : NO_ACCOUNT;
    _accountCache.set(userId, { row, at: Date.now() });
    return row;
  } catch {
    return hit?.row ?? NO_ACCOUNT;
  }
}

/** The account's email, or null for a missing/malformed id (never throws). */
export async function emailForUserId(userId: string | null | undefined): Promise<string | null> {
  return (await accountForUserId(userId)).email;
}

/** Super admin (kept name). */
export async function isAdminUserId(userId: string | null | undefined): Promise<boolean> {
  return isSuperAdminEmail(await emailForUserId(userId));
}

export const isSuperAdminUserId = isAdminUserId;

/** Pure rule: is this account the admin of `brandId`? Never the demo's. */
export function isBrandAdminAccount(account: AccountRow, brandId: string): boolean {
  return (
    account.brandRole === "admin" && Boolean(account.brandId) && account.brandId === brandId && brandId !== DEMO_BRAND_ID
  );
}

export async function isBrandAdminUserId(userId: string | null | undefined, brandId: string = currentBrandId()): Promise<boolean> {
  return isBrandAdminAccount(await accountForUserId(userId), brandId);
}

/**
 * May this user take brand-scoped admin actions in `brandId` (default: the
 * brand this request runs as)? A super admin anywhere; a brand admin in their
 * own brand only.
 */
export async function canAdminBrand(userId: string | null | undefined, brandId: string = currentBrandId()): Promise<boolean> {
  const account = await accountForUserId(userId);
  return isSuperAdminEmail(account.email) || isBrandAdminAccount(account, brandId);
}

/** Test hook — drop the account cache so a test can change an account. */
export function _resetAdminCacheForTests(): void {
  _accountCache.clear();
}

/** An admin just changed this account's brand or role. */
export function forgetAdminAccount(userId: string): void {
  _accountCache.delete(userId);
}
