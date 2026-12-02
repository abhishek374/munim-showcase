// "Open your board": a signed-in person lands in their store's Munim board, already signed in
// (.agents/specs/munim-brand-contract.md §3). The store (tenant) comes only from the session,
// which membershipMiddleware has already checked against the organisation and a viewer's
// chosen stores; the brand id sent to Munim is that tenant id.
import { eq, users } from "@workspace/db";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Deps } from "../../deps.js";
import { authEventLog } from "../accounts/events.js";
import { requireUser, SESSION_COOKIE } from "../auth/index.js";
import { newNonce, signMunimSsoToken, SSO_TTL_SECONDS, type MunimSsoPayload } from "./token.js";

export interface MunimDeps {
  // MUNIM_BOARDS: tenant id -> the board's base URL. A tenant not listed has no board.
  boards: Record<string, string>;
  // MUNIM_SSO_SECRET, shared with every Munim board. Unset: no board is offered.
  secret?: string;
  // MUNIM_LIVE: the boards that also get today's part day every hour (scheduler.ts liveTick,
  // docs/architecture/munim-export.md "Live"). Empty: no live pull, no live refresh.
  live?: string[];
}

/** Parses MUNIM_BOARDS ({"t_pilot": "https://…"}). Throws on anything else, so a typo
 *  stops the API at start instead of silently hiding every board. */
export function parseMunimBoards(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MUNIM_BOARDS is not valid JSON (expected {\"<tenant id>\": \"https://…\"})");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("MUNIM_BOARDS must be a JSON object of tenant id -> URL");
  const out: Record<string, string> = {};
  for (const [tenant, url] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof url !== "string" || !/^https?:\/\/[^/]/.test(url)) throw new Error(`MUNIM_BOARDS: the URL for ${tenant} must start with http:// or https://`);
    out[tenant] = url.replace(/\/+$/, "");
  }
  return out;
}

/** Parses MUNIM_LIVE: "*" (every board in MUNIM_BOARDS) or a comma list of tenant ids. A
 *  tenant without a board is refused at start: live data goes to a board, never nowhere. */
export function parseMunimLive(raw: string | undefined, boards: Record<string, string>): string[] {
  const v = (raw ?? "").trim();
  if (!v) return [];
  if (v === "*") return Object.keys(boards).sort();
  const ids = [...new Set(v.split(",").map((s) => s.trim()).filter(Boolean))];
  const orphan = ids.filter((t) => !boards[t]);
  if (orphan.length) throw new Error(`MUNIM_LIVE: no board in MUNIM_BOARDS for ${orphan.join(", ")}`);
  return ids;
}

/**
 * Where GET /auth/signout may send the browser back to: `raw` only when it is an absolute
 * http(s) URL on the origin of a board in MUNIM_BOARDS, else null. This is the whole
 * open-redirect guard: no other origin, no relative or protocol-relative URL, no userinfo.
 */
export function boardReturnUrl(boards: Record<string, string>, raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 2000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
  const allowed = new Set(
    Object.values(boards).flatMap((b) => {
      try {
        return [new URL(b).origin];
      } catch {
        return [];
      }
    }),
  );
  return allowed.has(u.origin) ? u.href : null;
}

export type BoardLink ={ url: string } | { error: "no_board" | "unauthenticated" | "email_unverified" };

/**
 * The one-time link into a store's Munim board for a person, or why there is none. The
 * caller has already checked the person may see the store (membershipMiddleware for a
 * request; accounts/shopify-open.ts after Shopify named the person). Used by "Open your
 * board" and by opening the app from Shopify admin, so both make exactly the same token.
 */
export async function munimBoardLink(deps: Deps, who: { userId: string; orgId: string; tenantId: string; role: "admin" | "viewer" }): Promise<BoardLink> {
  const cfg: MunimDeps = deps.munim ?? { boards: {} };
  const base = cfg.secret ? cfg.boards[who.tenantId] : undefined;
  if (!base) return { error: "no_board" };
  const [u] = await deps.db
    .select({ id: users.id, email: users.email, name: users.name, verified: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, who.userId));
  if (!u) return { error: "unauthenticated" };
  // Munim signs in by email, so the email must be proven: otherwise someone who registered
  // with another person's address could open Munim as them.
  if (!u.verified) return { error: "email_unverified" };
  const iat = Math.floor(Date.now() / 1000);
  const payload: MunimSsoPayload = {
    v: 1,
    iss: "munim-d2c",
    aud: base,
    sub: u.id,
    email: u.email,
    name: u.name ?? u.email,
    org_id: who.orgId,
    brand_id: who.tenantId,
    role: who.role,
    // The brand is one d2c store, and the store is already inside a viewer's chosen stores,
    // so the person sees the whole brand.
    store_scope: null,
    iat,
    exp: iat + SSO_TTL_SECONDS,
    nonce: newNonce(),
  };
  const token = signMunimSsoToken(payload, cfg.secret!);
  return { url: `${base}/api/auth/sso?token=${encodeURIComponent(token)}` };
}

export function munimRoutes(deps: Deps): Router {
  const r = Router();
  const cfg: MunimDeps = deps.munim ?? { boards: {} };
  const events = authEventLog(deps);
  const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
  const bad = (res: Response, status: number, error: string, code: string) => res.status(status).json({ error, code });

  /** The board for the session's store, or undefined. Only a person (not a store-only
   *  session) looking at a store can have one. */
  const boardOf = (req: Request): string | undefined =>
    cfg.secret && req.userId && req.orgId && req.tenantId ? cfg.boards[req.tenantId] : undefined;

  // One sign-out (board and d2c together): a browser navigation, not a fetch, because the
  // board is another site and only a top-level request can clear this cookie. Public on
  // purpose: it only ends this browser's session, which anyone may do. It redirects only to a
  // board origin from MUNIM_BOARDS; any other `return` is refused and the person lands on
  // /signin. The board sends people here only when they chose to sign out, never on expiry.
  //
  // The reverse (d2c's own sign-out, the Shell's "Sign out", sends no `return`): when the
  // session's store has a board, the browser goes on to that board's
  // /api/auth/control-plane-signout, which ends the board session and returns to /signin here.
  // No loop: the board comes here with a `return` and is sent straight back.
  r.get("/auth/signout", wrap(async (req, res) => {
    if (req.userId) await events.record(req, { method: "signout", outcome: "ok", reason: req.query.return === undefined ? null : "from_board", userId: req.userId, orgId: req.orgId });
    const board = req.query.return === undefined ? boardOf(req) : undefined;
    res.clearCookie(SESSION_COOKIE);
    res.set("Cache-Control", "no-store");
    if (board) return void res.redirect(302, `${board}/api/auth/control-plane-signout`);
    const back = boardReturnUrl(cfg.boards, req.query.return);
    res.redirect(302, back ?? "/signin");
  }));

  r.get("/munim/board", requireUser, (req, res) => {
    res.json({ available: Boolean(boardOf(req)) });
  });

  r.post(
    "/munim/sso",
    requireUser,
    wrap(async (req, res) => {
      const who = { userId: req.userId, orgId: req.orgId };
      if (!boardOf(req)) {
        await events.record(req, { method: "board_open", outcome: "refused", reason: "no_board", ...who });
        return void bad(res, 404, "This store has no Munim board yet.", "no_board");
      }
      const link = await munimBoardLink(deps, { userId: req.userId!, orgId: req.orgId!, tenantId: req.tenantId!, role: req.role === "admin" ? "admin" : "viewer" });
      if ("url" in link) {
        await events.record(req, { method: "board_open", outcome: "ok", ...who });
        return void res.json({ url: link.url });
      }
      if (link.error === "unauthenticated") return void bad(res, 401, "not signed in", "unauthenticated");
      if (link.error === "email_unverified") {
        await events.record(req, { method: "board_open", outcome: "refused", reason: "email_unconfirmed", ...who });
        // No emailed code can arrive while email is off: Google confirms the address instead
        // (the web page shows "Confirm with Google" for this code).
        const msg = deps.mailer?.configured || !deps.google
          ? "Confirm your email address first, then open your board."
          : "Confirm your email with Google first, then open your board.";
        return void bad(res, 403, msg, "email_unverified");
      }
      await events.record(req, { method: "board_open", outcome: "refused", reason: "no_board", ...who });
      bad(res, 404, "This store has no Munim board yet.", "no_board");
    }),
  );

  return r;
}
