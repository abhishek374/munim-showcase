/**
 * WhatsApp DM bot on the official WhatsApp Business (Cloud) API.
 *
 * A SEPARATE transport from features/whatsapp, which is Baileys (unofficial
 * protocol) and is used only for outbound pulse/board delivery. Nothing here
 * imports that feature and nothing there imports this one — the two WhatsApp
 * jobs stay on two transports by decision (plan D1), and mixing them would
 * mean a Baileys reconnect could take down inbound Q&A.
 *
 * Public surface, so the rest of the server never reaches past this barrel.
 */
export { whatsappCloudWebhookRouter } from "./routes.js";
export { WEBHOOK_RAW_BODY_PATH } from "./constants.js";
export { whatsappCloudAdminRouter } from "./admin-routes.js";
export { whatsappCloudLinkRouter } from "./link-routes.js";
export { cloudApiConfig, cloudApiConfigStatus, type CloudApiConfig } from "./config.js";
export {
  handleInboundDm,
  handleInboundAudioDm,
  handleInboundImageDm,
  type DmOutcome,
  type DmHandlerDeps,
  type AudioDmHandlerDeps,
  type ImageDmHandlerDeps,
} from "./dm-handler.js";
export { createMediaDownloader, type MediaDownloader } from "./media-client.js";
export { resolveIdentity, type ResolvedIdentity } from "./identity-store.js";
export { normalisePhone, maskPhone } from "./phone.js";
export { DM_CONTEXT_KIND } from "./dm-core.js";
