/**
 * WhatsApp feature — pairing/reconnect timers and pairing abandonment.
 *
 * These helpers are shared by the connection loop and the operator-initiated
 * flows. They live in their own module (below connection.ts and flows.ts in
 * the import graph) so there are no import cycles. Every function operates on
 * ONE user's WhatsAppInstance — the timers and generation counter it touches
 * all live on that instance, never on a shared global.
 */
import { logger } from "../../lib/logger.js";
import type { WhatsAppInstance } from "./state.js";
import { clearAuthFiles } from "./credentials.js";

export function clearPairingWatchdog(inst: WhatsAppInstance) {
  if (inst.runtime.pairingWatchdogTimer) {
    clearTimeout(inst.runtime.pairingWatchdogTimer);
    inst.runtime.pairingWatchdogTimer = null;
  }
}

export function clearReconnectTimer(inst: WhatsAppInstance) {
  if (inst.runtime.reconnectTimer) {
    clearTimeout(inst.runtime.reconnectTimer);
    inst.runtime.reconnectTimer = null;
  }
}

/**
 * Abandon an in-flight pairing attempt: retire the socket, cancel scheduled
 * reconnects and the watchdog, clear pairing state and partial credentials.
 * Bumps the pairing generation so any pending waits/timers from the old
 * attempt become no-ops.
 */
export async function abandonPairing(inst: WhatsAppInstance, reason: string): Promise<void> {
  inst.runtime.pairingGeneration += 1;
  clearPairingWatchdog(inst);
  clearReconnectTimer(inst);
  const oldSocket = inst.state.socket;
  inst.state.pairingMode = false;
  inst.state.pendingPhone = undefined;
  inst.state.pairingCode = undefined;
  inst.state.pairingCodeExpiry = undefined;
  inst.state.status = "disconnected";
  inst.state.qrBase64 = undefined;
  inst.state.qrReceivedAt = undefined;
  inst.state.connectedNumber = undefined;
  inst.state.socket = undefined; // retire BEFORE end() so its close event is ignored
  inst.state.lastDisconnectReason = reason;
  inst.runtime.initPromise = null;
  inst.groupCache.flushAll();
  if (oldSocket) {
    try {
      oldSocket.end(new Error(reason));
    } catch {
      // already closed
    }
  }
  await clearAuthFiles(inst);
  logger.warn({ userId: inst.userId, reason }, "Pairing attempt abandoned");
}
