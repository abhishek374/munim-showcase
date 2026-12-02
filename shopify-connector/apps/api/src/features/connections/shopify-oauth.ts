// Shopify merchant install (OAuth authorization code grant), per
// shopify.dev/docs/apps/build/authentication-authorization/access-tokens/authorization-code-grant
// (read 26-Sep-2026). Flow: /shopify/install redirects the browser to the store's
// authorize page → the owner approves the scopes → Shopify redirects to
// /shopify/callback with a one-time code → we verify Shopify's signature, exchange the
// code for the store's access token, and store it encrypted like any other secret.
// This is the install path every merchant will use; it also fixes "app_not_installed"
// for the client-credentials route.
//
// Opening the app from Shopify admin (the App URL, /shopify/app) signs the person in
// (docs/features/connections.md "Open from Shopify admin"): a per-user grant
// (`grant_options[]=per-user`) returns an online token whose `associated_user` names the
// staff member; we keep only who they are and drop that token. The store's offline token,
// which every sync uses, comes from the ordinary grant and is never replaced by it.
//
// A REQUIRED scope added to the app after the store installed it is granted only by the
// store's own grant again, so opening the app sends a connected store through it when its
// stored scopes lack one (shopify-scopes.ts). A grant that still comes back without one is
// asked again at most once a week; the Connectors page's "Update" asks any time. Optional
// scopes are never asked for here: this grant cannot give them.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Deps } from "../../deps.js";
import { and, connections, eq, tenants } from "@workspace/db";
import { SESSION_COOKIE, setSessionCookie, signSession, signUserSession } from "../auth/index.js";
import { connectionsService, HttpError } from "./service.js";
import { requiredScopes, scopeList, shouldReaskScopes, ungrantedScopes } from "./shopify-scopes.js";
import { exchangeCode, exchangeUserCode, storedSecretFor, type ShopifyStaffUser, type ShopifyToken } from "./shopify-token.js";
import { storeOwnership } from "./stores.js";

const STATE_COOKIE = "shopify_oauth_state";
const SHOP_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

/** "my-store" | "my-store.myshopify.com" | "https://my-store.myshopify.com/x" → "my-store.myshopify.com" */
export function normaliseShop(input: string): string | undefined {
  let v = (input || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0] ?? "";
  if (v && !v.includes(".")) v = `${v}.myshopify.com`;
  return SHOP_RE.test(v) ? v : undefined;
}

/** Shopify signs the callback: HMAC-SHA256 over the other params sorted by key, hex-encoded. */
export function verifyShopifyHmac(query: Record<string, unknown>, secret: string): boolean {
  const given = typeof query.hmac === "string" ? query.hmac : "";
  if (!given) return false;
  const message = Object.keys(query)
    .filter((k) => k !== "hmac" && k !== "signature")
    .sort()
    .map((k) => `${k}=${String(query[k])}`)
    .join("&");
  const expected = createHmac("sha256", secret).update(message).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function authorizeUrl(shop: string, apiKey: string, scopes: string, redirectUri: string, state: string, perUser = false): string {
  const q = new URLSearchParams({ client_id: apiKey, scope: scopes, redirect_uri: redirectUri, state });
  if (perUser) q.append("grant_options[]", "per-user");
  return `https://${shop}/admin/oauth/authorize?${q}`;
}

/**
 * What a grant is for, carried as a suffix on the state (the state is still only a CSRF
 * check; no tenant or person rides on it, and the code exchange is what proves anything):
 *  - install (no suffix): an admin or a setup link adds the store, as before;
 *  - open (".o"): the App URL, store not connected yet (or missing a required scope the app
 *    now asks for): the offline grant, then "person" (or straight in, when already signed in here);
 *  - person (".p"): the App URL: a per-user grant, to learn who opened the app.
 */
type Grant = "install" | "open" | "person";
const GRANT_SUFFIX: Record<Grant, string> = { install: "", open: ".o", person: ".p" };
function grantOf(state: string): Grant {
  return state.endsWith(".p") ? "person" : state.endsWith(".o") ? "open" : "install";
}

/** Opening the app from Shopify admin as a person: provided by the accounts feature
 *  (accounts/shopify-open.ts), injected so connections does not import accounts. */
export interface ShopifyOpenHooks {
  /** The browser is already signed in as a person whose organisation holds this store. */
  land(req: Request, res: Response, tenantId: string): Promise<void>;
  /** Shopify named the staff member who opened the app: sign them in and land them. */
  openAs(req: Request, res: Response, shop: string, person: ShopifyStaffUser): Promise<void>;
}

// The redirect must exactly match one registered on the app version in the Dev
// Dashboard, so it is the app's public origin (APP_ORIGIN), not whatever host the
// request arrived on: behind a proxy (Vite in dev, Fly in prod) the Host header is the
// API's own address. Without APP_ORIGIN we fall back to the forwarded host, then Host.
export function callbackUrl(req: Request, publicOrigin?: string): string {
  if (publicOrigin) return `${publicOrigin.replace(/\/+$/, "")}/api/shopify/callback`;
  const first = (h: string) => (req.headers[h] as string | undefined)?.split(",")[0]?.trim();
  const proto = first("x-forwarded-proto") || req.protocol;
  return `${proto}://${first("x-forwarded-host") || req.get("host")}/api/shopify/callback`;
}

export function shopifyOauthRoutes(deps: Deps, open?: ShopifyOpenHooks): Router {
  const r = Router();
  const svc = connectionsService(deps);
  const stores = storeOwnership(deps.db);

  // The state cookie carries only the CSRF state. The tenant is never read from it: the
  // callback takes it from the signed session, or from the store Shopify vouched for.
  function toAuthorize(req: Request, res: Response, app: NonNullable<Deps["shopifyApp"]>, shop: string, grant: Grant = "install") {
    const state = randomBytes(16).toString("hex") + GRANT_SUFFIX[grant];
    res.cookie(STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "lax", // sent on Shopify's top-level redirect back to us
      secure: deps.secureCookies,
      maxAge: 10 * 60 * 1000,
    });
    res.redirect(authorizeUrl(shop, app.apiKey, app.scopes, callbackUrl(req, app.publicOrigin), state, grant === "person"));
  }

  // No session at the callback: the code exchange has just proved the browser is signed
  // in to this store's admin, so the store's own tenant is the right one. Created on
  // first install.
  async function tenantForShop(shop: string): Promise<string> {
    const [existing] = await deps.db
      .select({ tenantId: connections.tenantId })
      .from(connections)
      .where(and(eq(connections.source, "shopify"), eq(connections.accountRef, shop)));
    if (existing) return existing.tenantId;
    const id = `t_${shop.replace(/\.myshopify\.com$/, "")}`;
    await deps.db.insert(tenants).values({ id, name: shop }).onConflictDoNothing();
    return id;
  }

  // Static routes; nothing under /shopify takes a param.
  // A store session (setup link) or a person signed in to an organisation; a viewer
  // cannot add a store.
  r.get("/shopify/install", (req: Request, res: Response) => {
    if (!req.tenantId && !req.userId) {
      res.status(401).json({ error: "not signed in", code: "unauthenticated" });
      return;
    }
    if (req.userId && req.role !== "admin") {
      res.status(403).json({ error: "Only an admin can add a store", code: "forbidden" });
      return;
    }
    if (!deps.shopifyApp) {
      res.status(400).json({ error: "Shopify app credentials are not configured (SHOPIFY_API_KEY / SHOPIFY_API_SECRET)", code: "not_configured" });
      return;
    }
    const shop = normaliseShop(String(req.query.shop ?? ""));
    if (!shop) {
      res.status(400).json({ error: "Enter the store's myshopify.com domain", code: "bad_request" });
      return;
    }
    toAuthorize(req, res, deps.shopifyApp, shop);
  });

  /** The store's Shopify connection, whichever tenant holds it. */
  async function connectionOf(shop: string) {
    const [c] = await deps.db
      .select({
        tenantId: connections.tenantId,
        status: connections.status,
        orgId: tenants.organisationId,
        scopes: connections.scopes,
        scopesDeclinedAt: connections.scopesDeclinedAt,
      })
      .from(connections)
      .innerJoin(tenants, eq(tenants.id, connections.tenantId))
      .where(and(eq(connections.source, "shopify"), eq(connections.accountRef, shop)));
    return c;
  }

  /** Already signed in here as someone in the store's organisation (and, for a viewer, among
   *  their stores). */
  function signedInFor(req: Request, c: { tenantId: string; orgId: string | null }): boolean {
    return !!(req.userId && req.orgId && c.orgId === req.orgId && (!req.storeScope || req.storeScope.includes(c.tenantId)));
  }

  /** Store a new offline token on the store's tenant (replacing any earlier one) and note
   *  whether the grant still left out a required app scope: declined, so opening the app waits
   *  a week before asking again. */
  async function storeGrant(tenantId: string, shop: string, token: ShopifyToken, app: NonNullable<Deps["shopifyApp"]>) {
    await svc.connectShopify(tenantId, shop, token.access_token, storedSecretFor(token), scopeList(token.scope));
    const mine = and(eq(connections.tenantId, tenantId), eq(connections.source, "shopify"));
    const [row] = await deps.db.select({ scopes: connections.scopes }).from(connections).where(mine);
    const declined = ungrantedScopes(row?.scopes ?? [], requiredScopes(app)).length > 0;
    await deps.db.update(connections).set({ scopesDeclinedAt: declined ? new Date() : null }).where(mine);
    await svc.ensureUninstallWebhook(tenantId); // never throws
  }

  // The App URL registered on the Shopify app: where Shopify sends the merchant after an
  // install, and whenever they open the app from their admin. Shopify signs the request;
  // we still run a code exchange before trusting it with a session.
  r.get("/shopify/app", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const app = deps.shopifyApp;
      const q = req.query as Record<string, unknown>;
      const shop = typeof q.shop === "string" ? q.shop : "";
      if (!app || !SHOP_RE.test(shop) || !verifyShopifyHmac(q, app.apiSecret)) {
        res.redirect("/"); // opened directly, not from Shopify: show the website
        return;
      }
      if (!open) return toAuthorize(req, res, app, shop);
      const c = await connectionOf(shop);
      const reading = c?.status === "active";
      // Reading, but the app now requires a scope the store has not granted (added since it
      // installed): the store's own grant with every app scope, whoever opens it. Its callback
      // replaces the token on the same tenant, then lands them.
      if (c && reading && shouldReaskScopes(c, app)) return toAuthorize(req, res, app, shop, "open");
      // Already signed in here as someone in the store's organisation (and, for a viewer,
      // among their stores): no grant at all, straight in.
      if (c && reading && signedInFor(req, c)) return void (await open.land(req, res, c.tenantId));
      // Connected: only ask who this is. Not yet, or its token stopped working: the store's
      // own grant first (the callback then asks who this is).
      toAuthorize(req, res, app, shop, reading ? "person" : "open");
    } catch (e) {
      next(e);
    }
  });

  r.get("/shopify/callback", async (req: Request, res: Response) => {
    const fail = (status: number, msg: string) => {
      res.status(status).send(`<!doctype html><meta charset="utf-8"><p style="font:14px system-ui">Shopify install failed: ${msg}</p><p><a href="/">Back</a></p>`);
    };
    try {
      const app = deps.shopifyApp;
      if (!app) return fail(400, "app credentials are not configured");
      const q = req.query as Record<string, unknown>;
      const shop = typeof q.shop === "string" ? q.shop : "";
      if (!SHOP_RE.test(shop)) return fail(400, "invalid shop");
      if (!verifyShopifyHmac(q, app.apiSecret)) return fail(400, "signature check failed");
      const cookie = (req.headers.cookie ?? "")
        .split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${STATE_COOKIE}=`))
        ?.slice(STATE_COOKIE.length + 1);
      const state = decodeURIComponent(cookie ?? "");
      if (!state || q.state !== state) return fail(400, "state mismatch (start the install again from the app)");
      res.clearCookie(STATE_COOKIE);
      const code = typeof q.code === "string" ? q.code : "";
      if (!code) return fail(400, "missing code");
      const grant = grantOf(state);

      // Opened from Shopify admin: Shopify names the staff member. Their online token is not
      // kept: the store's offline token stays the one every sync uses.
      if (grant === "person") {
        if (!open) return fail(400, "opening the app as a person is not set up");
        const exchangeUser = deps.exchangeShopifyUserCode ?? ((s: string, c: string) => exchangeUserCode(s, c, app.apiKey, app.apiSecret));
        const person = (await exchangeUser(shop, code)).associated_user;
        if (!person) return fail(502, "Shopify did not say who opened the app");
        return void (await open.openAs(req, res, shop, person));
      }

      const exchange = deps.exchangeShopifyCode ?? ((s, c) => exchangeCode(s, c, app.apiKey, app.apiSecret));
      const token = await exchange(shop, code);
      // Opened from Shopify admin before the store was connected (or after its token stopped
      // working, or to grant a scope added since): the store's own tenant (made on first
      // install) gets the offline token, replacing any earlier one; then the per-user grant
      // says who this is. No session is set here: that waits for the person, unless they are
      // already signed in here for this store.
      if (grant === "open") {
        const tenantId = await tenantForShop(shop);
        await storeGrant(tenantId, shop, token, app);
        const c = open ? await connectionOf(shop) : undefined;
        if (open && c && signedInFor(req, c)) return void (await open.land(req, res, c.tenantId));
        return toAuthorize(req, res, app, shop, "person");
      }
      // A person signed in to an organisation: the store joins it (or is refused when it
      // is another organisation's), whatever store the session was looking at.
      if (req.userId && req.orgId) {
        let tenantId: string;
        try {
          tenantId = await stores.tenantForOrgShop(req.orgId, shop);
        } catch (e) {
          if (e instanceof HttpError && e.code === "other_org") {
            res.redirect(`/app/connectors/shopify?shop=${encodeURIComponent(shop)}&error=other_org`);
            return;
          }
          throw e;
        }
        await storeGrant(tenantId, shop, token, app);
        setSessionCookie(res, signUserSession({ userId: req.userId, orgId: req.orgId, tenantId }, deps.sessionSecret), deps.secureCookies);
        res.redirect("/?connected=shopify");
        return;
      }
      const tenantId = req.tenantId ?? (await tenantForShop(shop));
      // Same path as a pasted token: test, then store encrypted. Never logged.
      // Test with the access token; keep the token and its refresh token (expiring tokens).
      await storeGrant(tenantId, shop, token, app);
      if (!req.tenantId) {
        res.cookie(SESSION_COOKIE, signSession(tenantId, deps.sessionSecret), {
          httpOnly: true,
          sameSite: "lax",
          secure: deps.secureCookies,
          maxAge: 30 * 24 * 3600 * 1000,
        });
      }
      res.redirect("/?connected=shopify");
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      console.error("[shopify oauth] callback failed:", e instanceof Error ? e.message : e);
      return fail(500, "unexpected error");
    }
  });

  return r;
}
