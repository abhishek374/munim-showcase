/**
 * WhatsApp feature — group metadata cache and group queries.
 *
 * The group cache is the single most important production safeguard. Without
 * it, Baileys fetches participant lists on every group message, which
 * rate-limits quickly and is a leading cause of number bans. It is per-user
 * (lives on WhatsAppInstance.groupCache) because group membership is a
 * property of ONE connected number, not the process.
 */
import NodeCache from "node-cache";
import {
  areJidsSameUser,
  type WASocket,
  type GroupMetadata,
  type GroupParticipant,
} from "@whiskeysockets/baileys";
import { logger } from "../../lib/logger.js";
import type { WhatsAppInstance } from "./state.js";

/**
 * Check whether a GroupParticipant is our bot identity.
 * Baileys on modern accounts uses LID (@lid) as the primary `id`; the phone
 * JID (@s.whatsapp.net) lives in `phoneNumber`. We check all three fields so
 * the match works regardless of which identity format Baileys hands us.
 */
export function isBotParticipant(p: GroupParticipant, botJid: string): boolean {
  if (areJidsSameUser(p.id, botJid)) return true;
  if (p.lid && areJidsSameUser(p.lid, botJid)) return true;
  if (p.phoneNumber && areJidsSameUser(p.phoneNumber, botJid)) return true;
  return false;
}

export function cacheGroupMetadata(cache: NodeCache, jid: string, meta: GroupMetadata) {
  cache.set(jid, meta);
}

/**
 * True when group metadata for this JID is already cached. The scheduler
 * requires a cache hit before any group send so Baileys never has to fetch
 * participant lists inline (a leading cause of rate-limit bans).
 */
export function hasCachedGroupMetadata(inst: WhatsAppInstance, jid: string): boolean {
  return inst.groupCache.has(jid);
}

export async function refreshGroupCache(inst: WhatsAppInstance, socket: WASocket) {
  try {
    const groups = await socket.groupFetchAllParticipating();
    for (const [jid, meta] of Object.entries(groups)) {
      inst.groupCache.set(jid, meta);
    }
    logger.info(
      { userId: inst.userId, count: Object.keys(groups).length },
      "Group metadata cache populated",
    );
  } catch (err) {
    logger.error({ err, userId: inst.userId }, "Failed to refresh group metadata cache");
  }
}

export interface GroupInfo {
  jid: string;
  name: string;
  participantCount: number;
}

/** Fetch all groups this user's connected number participates in, with cache hydration. */
export async function getGroups(inst: WhatsAppInstance): Promise<GroupInfo[]> {
  if (!inst.state.socket || inst.state.status !== "connected") {
    throw new Error("WhatsApp is not connected");
  }
  const groups = await inst.state.socket.groupFetchAllParticipating();
  const result: GroupInfo[] = [];
  for (const [jid, meta] of Object.entries(groups)) {
    // Keep cache up to date
    cacheGroupMetadata(inst.groupCache, jid, meta);
    result.push({
      jid,
      name: meta.subject,
      participantCount: meta.participants.length,
    });
  }
  return result;
}
