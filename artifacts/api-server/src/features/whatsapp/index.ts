/**
 * WhatsApp feature module — public service API.
 *
 * Every user gets their OWN Baileys connection (their own linked WhatsApp
 * number) — this replaced the old single global connection. Every function
 * here therefore takes a `userId` as its first argument and routes to that
 * user's own connection instance; two users' sockets, group caches, and
 * reconnect/QR state are fully isolated from one another (see state.ts).
 *
 * The Baileys lifecycle is split into focused modules:
 *   - state.ts        per-user connection instances + constants
 *   - registry.ts      whatsapp_connection table <-> in-memory instance
 *   - credentials.ts  auth-file management
 *   - groups.ts       group metadata cache + queries
 *   - alerts.ts       disconnect alerting (email + webhook)
 *   - lifecycle.ts    pairing/reconnect timers, abandonment
 *   - inbound.ts      group commands + BI question routing
 *   - connection.ts   the Baileys connection loop (QR single-shot, pairing 401s)
 *   - flows.ts        operator flows: startQrFlow, startPairingFlow, resetPairing
 *   - messaging.ts    getStatus, sendText, sendImage, JID helpers
 *   - ownership.ts    per-user single-owner advisory lock (autoscale safety)
 *
 * Everything outside this feature must import ONLY from this index.
 * (lib/whatsapp.ts remains as a thin compatibility re-export.)
 */
import { init as connectionInit } from "./connection.js";
import {
  startQrFlow as flowsStartQrFlow,
  startPairingFlow as flowsStartPairingFlow,
  requestPairingCode as flowsRequestPairingCode,
  resetPairing as flowsResetPairing,
} from "./flows.js";
import {
  getStatus as messagingGetStatus,
  sendText as messagingSendText,
  sendImage as messagingSendImage,
  toJid,
  isGroupJid,
} from "./messaging.js";
import {
  getGroups as groupsGetGroups,
  hasCachedGroupMetadata as groupsHasCachedGroupMetadata,
  type GroupInfo,
} from "./groups.js";
import { fireTestAlert } from "./alerts.js";
import { hasStoredCredentials as credentialsHasStoredCredentials } from "./credentials.js";
import { getOrCreateInstance, allConnectedUserIds } from "./registry.js";
import type { WhatsAppStatus } from "./state.js";
import { logger } from "../../lib/logger.js";

export { toJid, isGroupJid, type GroupInfo, type WhatsAppStatus, fireTestAlert };
export { SENDER_ID } from "./state.js";

/**
 * Start (or resume) every user's WhatsApp connection at boot. Non-blocking
 * per user — each user's init() independently no-ops without stored
 * credentials and contends for its own per-user ownership lock, so one
 * user's slow storage lookup never delays another's.
 */
export async function initAll(): Promise<void> {
  const userIds = await allConnectedUserIds();
  for (const userId of userIds) {
    try {
      const inst = await getOrCreateInstance(userId);
      connectionInit(inst);
    } catch (err) {
      logger.error({ err, userId }, "Failed to start WhatsApp init for user");
    }
  }
}

export async function getStatus(userId: string): Promise<ReturnType<typeof messagingGetStatus>> {
  const inst = await getOrCreateInstance(userId);
  return messagingGetStatus(inst);
}

export async function sendText(userId: string, jid: string, text: string): Promise<string> {
  const inst = await getOrCreateInstance(userId);
  return messagingSendText(inst, jid, text);
}

export async function sendImage(
  userId: string,
  jid: string,
  image: Buffer,
  caption?: string,
): Promise<string> {
  const inst = await getOrCreateInstance(userId);
  return messagingSendImage(inst, jid, image, caption);
}

export async function getGroups(userId: string): Promise<GroupInfo[]> {
  const inst = await getOrCreateInstance(userId);
  return groupsGetGroups(inst);
}

export async function hasCachedGroupMetadata(userId: string, jid: string): Promise<boolean> {
  const inst = await getOrCreateInstance(userId);
  return groupsHasCachedGroupMetadata(inst, jid);
}

export async function hasStoredCredentials(userId: string): Promise<boolean> {
  const inst = await getOrCreateInstance(userId);
  return credentialsHasStoredCredentials(inst);
}

export async function startQrFlow(userId: string): Promise<void> {
  const inst = await getOrCreateInstance(userId);
  return flowsStartQrFlow(inst);
}

export async function startPairingFlow(userId: string, phone: string): Promise<string> {
  const inst = await getOrCreateInstance(userId);
  return flowsStartPairingFlow(inst, phone);
}

/** @deprecated Use startPairingFlow() — kept only for backward compatibility. */
export async function requestPairingCode(userId: string, phone: string): Promise<string> {
  const inst = await getOrCreateInstance(userId);
  return flowsRequestPairingCode(inst, phone);
}

export async function resetPairing(userId: string): Promise<void> {
  const inst = await getOrCreateInstance(userId);
  return flowsResetPairing(inst);
}
