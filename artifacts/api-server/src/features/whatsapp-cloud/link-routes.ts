/**
 * POST /api/whatsapp-cloud/link {token} — d2c links (or unlinks) a number its
 * WhatsApp page verified. Server to server, outside requireAuth: the token is
 * the authentication (link-token.ts: MUNIM_SSO_SECRET, the "Open your board"
 * trust, ≤120 s, single-use nonce, this board as audience, a brand this
 * deployment holds). 404 while MUNIM_SSO_SECRET is unset, so a deployment that
 * has not opted in behaves as before.
 *
 * On a new or re-enabled link Munim replies to the person with the welcome
 * (welcome.ts: what the agent does, three of the brand's example questions) through the Cloud API sender. d2c makes this call while the relay
 * of that person's "hi" is still in flight, so the reply answers their inbound
 * message and is exempt from WHATSAPP_TEST_ALLOWLIST; with no open inbound
 * exchange for the number (no "hi", or the callback reached another machine)
 * it stays fenced like any proactive send. Without Cloud API config the link
 * is made silently. Exactly one "connected" per exchange: when the DM handler
 * already sent it (a known number's "hi, code …", dm-handler.ts
 * answerKnownVerify), this route does not send it again.
 * Never logs a full number, the token or the email.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { logger } from "../../lib/logger.js";
import { brandMode, DEMO_BRAND_ID, isKnownBrand, isValidBrandId, runWithBrand } from "../../lib/brand-context.js";
import { getBrand, getBrandById } from "../../lib/brand-profile.js";
import { rememberUserBrand } from "../auth/user-brand.js";
import { cloudApiConfig, type CloudApiConfig } from "./config.js";
import { connectedSentInExchange, openInboundReply } from "../../lib/delivery-gate.js";
import { createCloudSender } from "./cloud-client.js";
import { checkLinkToken, LINK_CLOCK_SKEW_S } from "./link-token.js";
import { applyLink, type LinkStore } from "./link-service.js";
import { brandWelcome, buildGreeting, sendWelcome, type Welcome } from "./welcome.js";
import { maskPhone } from "./phone.js";

export interface LinkRouteDeps {
  store?: () => Promise<LinkStore>;
  /** Sends the "connected" reply; default: the Cloud API sender, or nothing when unconfigured. */
  sendConnected?: (phone: string, brandId: string) => Promise<boolean>;
  now?: () => number;
  /** Which brand ids this deployment links for; default: the brands it holds (never the demo). */
  brandOk?: (brandId: string) => boolean;
}

let defaultStore: Promise<LinkStore> | undefined;
/** Loaded on first use: @workspace/db throws at import without DATABASE_URL. */
const dbStore = () => (defaultStore ??= import("./link-store.js").then((m) => m.dbLinkStore()));

/** The default "connected" reply. Exported for tests (`config`/`fetchImpl` seams). */
export async function sendConnectedReply(
  phone: string,
  brandId: string,
  seams: { config?: CloudApiConfig | null; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const config = seams.config === undefined ? cloudApiConfig() : seams.config;
  if (!config) return false;
  // A reply context only while this number's "hi" is being handled; that "hi"
  // is seconds old, so the tappable list (service window) is allowed with it.
  const replyTo = openInboundReply(phone);
  let welcome: Welcome;
  try {
    welcome = runWithBrand(brandId, brandWelcome);
  } catch {
    welcome = buildGreeting("connected", { brandName: getBrandById(brandId)?.brand.display_name ?? null });
  }
  const sender = createCloudSender(config, seams.fetchImpl ?? fetch, replyTo ? { replyTo } : {});
  return sendWelcome(sender, phone, welcome, Boolean(replyTo));
}

function brandOk(id: string): boolean {
  if (brandMode() === "multi") return id !== DEMO_BRAND_ID && isValidBrandId(id) && isKnownBrand(id);
  const single = process.env["MUNIM_BRAND_ID"]?.trim() || getBrand()?.brand.brand_id;
  return Boolean(single) && id === single;
}

export function whatsappCloudLinkRouter(deps: LinkRouteDeps = {}): IRouter {
  const r = Router();
  r.post("/", async (req: Request, res: Response) => {
    const secret = process.env["MUNIM_SSO_SECRET"];
    if (!secret) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const token = typeof (req.body as { token?: unknown } | undefined)?.token === "string" ? (req.body as { token: string }).token : "";
    const audience = process.env["MUNIM_PUBLIC_URL"]?.trim() || `${req.protocol}://${req.get("host")}`;
    const check = checkLinkToken(token, { secret, audience, brandOk: deps.brandOk ?? brandOk, nowMs: (deps.now ?? Date.now)() });
    if (!check.ok) {
      logger.warn({ reason: check.reason }, "whatsapp-cloud: d2c link refused");
      res.status(401).json({ error: "unauthorised", code: check.reason });
      return;
    }
    const p = check.payload;
    try {
      const store = await (deps.store ?? dbStore)();
      const out = await applyLink(p, store, new Date((p.exp + LINK_CLOCK_SKEW_S) * 1000));
      if (!out.ok) {
        logger.warn({ code: out.code, brand: p.brand_id, org: p.org_id, phone: maskPhone(p.phone) }, "whatsapp-cloud: d2c link refused");
        res.status(out.status).json({ error: out.code, code: out.code });
        return;
      }
      let replied = false;
      if (out.action === "link") {
        rememberUserBrand(out.userId, p.brand_id);
        // The DM handler already said "connected" in this exchange: never twice.
        if (out.changed && !connectedSentInExchange(p.phone)) {
          replied = await (deps.sendConnected ?? sendConnectedReply)(p.phone, p.brand_id).catch(() => false);
        }
      }
      logger.info(
        { action: out.action, changed: out.changed, replied, brand: p.brand_id, org: p.org_id, phone: maskPhone(p.phone), member: Boolean(p.member) },
        "whatsapp-cloud: d2c link applied",
      );
      res.json({ ok: true, action: out.action, changed: out.changed, replied });
    } catch (err) {
      logger.error({ err, brand: p.brand_id, phone: maskPhone(p.phone) }, "whatsapp-cloud: d2c link failed");
      res.status(502).json({ error: "link_failed", code: "link_failed" });
    }
  });
  return r;
}
