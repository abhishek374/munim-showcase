import { randomUUID } from "node:crypto";
import { ConnectShopifyBody } from "@workspace/api-zod";
import { controlActions } from "@workspace/db";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Deps } from "../../deps.js";
import { requireTenant, setSessionCookie, signUserSession, tenantOf } from "../auth/index.js";
import { connectionsService, HttpError } from "./service.js";
import { normaliseShop } from "./shopify-oauth.js";
import { storeOwnership } from "./stores.js";
import { refreshMunimBoard } from "../munim/refresh.js";
import { requestProfilePrefill } from "../profile/index.js";

const SOURCES = new Set(["shopify"]);

/** A person in an organisation changes connections only as an admin; a viewer looks (R4.10). */
function adminIfPerson(req: Request, res: Response, next: NextFunction) {
  if (req.userId && req.role !== "admin") {
    res.status(403).json({ error: "Only an admin can change this", code: "forbidden" });
    return;
  }
  next();
}

export function connectionsRoutes(deps: Deps): Router {
  const svc = connectionsService(deps);
  const stores = storeOwnership(deps.db);
  const r = Router();

  const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((e) => {
      if (e instanceof HttpError) res.status(e.status).json({ error: e.message, code: e.code });
      else next(e);
    });

  r.get(
    "/connections",
    requireTenant,
    wrap(async (req, res) => {
      res.json(await svc.list(tenantOf(req)));
    }),
  );

  // Static route before the /:source param route.
  // Client ID + secret of the merchant's own Dev Dashboard app (R5.9), or a legacy token.
  // A store session connects its own store. A person signed in to an organisation (an
  // admin) connects the store they name: it joins the organisation, or is refused when it
  // is another organisation's, exactly as the Shopify approval does (stores.ts).
  r.post(
    "/connections/shopify",
    (req, res, next) => (req.userId ? next() : requireTenant(req, res, next)),
    adminIfPerson,
    wrap(async (req, res) => {
      const parsed = ConnectShopifyBody.safeParse(req.body);
      const b = parsed.success ? parsed.data : undefined;
      const clientId = b?.clientId?.trim();
      const clientSecret = b?.clientSecret?.trim();
      const accessToken = b?.accessToken?.trim();
      // The secret stays opaque to everything but the Shopify client, which knows both shapes.
      const secret =
        clientId && clientSecret
          ? JSON.stringify({ kind: "client_credentials", clientId, clientSecret })
          : accessToken || undefined;
      if (!b || !secret) {
        res.status(400).json({ error: "Enter the store domain plus the app's Client ID and Client secret", code: "bad_request" });
        return;
      }
      if (req.userId && req.orgId) {
        const shop = normaliseShop(b.shopDomain);
        if (!shop) {
          res.status(400).json({ error: "Enter the store's myshopify.com address", code: "bad_request" });
          return;
        }
        const tenantId = await stores.tenantForOrgShop(req.orgId, shop); // 409 other_org
        const conn = await svc.connectShopify(tenantId, shop, secret);
        setSessionCookie(res, signUserSession({ userId: req.userId, orgId: req.orgId, tenantId }, deps.sessionSecret), deps.secureCookies);
        res.json(conn);
        return;
      }
      res.json(await svc.connectShopify(tenantOf(req), b.shopDomain, secret));
    }),
  );

  r.post(
    "/connections/:source/sync",
    requireTenant,
    adminIfPerson,
    wrap(async (req, res) => {
      const source = String(req.params.source);
      if (!SOURCES.has(source)) {
        res.status(404).json({ error: `unknown source ${source}`, code: "not_found" });
        return;
      }
      const tenantId = tenantOf(req);
      // Audited like the refresh page's Sync now (refresh/service.ts), just before the run, so
      // the refresh log shows "Sync now · <email>" instead of "Scheduled". A store session (owner
      // link) has no person: it is recorded as the store.
      await deps.db.insert(controlActions).values({
        id: randomUUID(),
        userId: req.userId ?? `store:${tenantId}`,
        actorOrganisationId: req.orgId ?? null,
        tenantId,
        action: "sync",
        detail: { from: "sources" },
      });
      const run = await svc.sync(tenantId, source);
      // A store with a Munim board gets its board refreshed too, before this reply: the API
      // machine suspends when no request is open, so a background refresh could be frozen
      // mid-delivery. Its failure is logged (refresh.ts) and never fails the sync.
      if (run.status === "succeeded") {
        void requestProfilePrefill(deps, tenantId, source);
        await refreshMunimBoard(deps, tenantId);
      }
      res.json(run);
    }),
  );

  return r;
}
