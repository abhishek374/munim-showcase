/**
 * Compatibility shim — the WhatsApp service now lives in features/whatsapp/.
 *
 * The Baileys lifecycle is split into focused modules behind one public API:
 * see src/features/whatsapp/index.ts. All existing imports of this file keep
 * working unchanged. Every function now takes a `userId` first argument —
 * WhatsApp connections are per-user, not a single global connection (see
 * features/whatsapp/state.ts).
 */
export {
  initAll,
  startQrFlow,
  startPairingFlow,
  requestPairingCode,
  resetPairing,
  getStatus,
  sendText,
  sendImage,
  toJid,
  isGroupJid,
  getGroups,
  hasCachedGroupMetadata,
  fireTestAlert,
  hasStoredCredentials,
  SENDER_ID,
  type WhatsAppStatus,
  type GroupInfo,
} from "../features/whatsapp/index.js";
