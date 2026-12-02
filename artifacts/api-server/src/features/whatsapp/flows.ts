/**
 * WhatsApp feature — operator-initiated linking flows.
 *
 * startQrFlow(): manual, single-shot QR linking.
 * startPairingFlow(): phone-number pairing code flow.
 * resetPairing(): clear all credentials and restart fresh.
 *
 * Both flows are mutually exclusive — QR ref rotation invalidates a pending
 * pairing code, so starting one abandons the other. Every flow operates on
 * ONE user's WhatsAppInstance — this is what "each teammate gets their own
 * Replace number / QR scan" means in code.
 */
import { logger } from "../../lib/logger.js";
import {
  PAIRING_CODE_TTL_MS,
  PAIRING_POLL_INTERVAL_MS,
  PAIRING_POLL_TIMEOUT_MS,
  type WhatsAppState,
  type WhatsAppInstance,
} from "./state.js";
import { clearAuthFiles, hasStoredCredentials } from "./credentials.js";
import { clearDisconnectAlertTimer } from "./alerts.js";
import { clearPairingWatchdog, clearReconnectTimer } from "./lifecycle.js";
import { connect } from "./connection.js";

/**
 * Clear all stored auth credentials for this user and force a fresh connection.
 * Use when old credentials are causing pairing failures.
 */
export async function resetPairing(inst: WhatsAppInstance): Promise<void> {
  logger.warn({ userId: inst.userId }, "Resetting WhatsApp pairing — clearing auth state");

  // Close existing socket gracefully
  if (inst.state.socket) {
    try {
      inst.state.socket.end(new Error("reset-pairing"));
    } catch {
      // Ignore
    }
    inst.state.socket = undefined;
  }

  // Cancel any pending reconnect / alert / watchdog timers and invalidate
  // any in-flight pairing attempt.
  inst.runtime.pairingGeneration += 1;
  if (inst.runtime.initPromise) {
    inst.runtime.initPromise = null;
  }
  clearDisconnectAlertTimer(inst);
  clearPairingWatchdog(inst);
  clearReconnectTimer(inst);

  // Reset state
  inst.state.status = "disconnected";
  inst.state.qrBase64 = undefined;
  inst.state.qrReceivedAt = undefined;
  inst.state.connectedNumber = undefined;
  inst.state.pairingCode = undefined;
  inst.state.pairingCodeExpiry = undefined;
  inst.state.pairingMode = false;
  inst.state.wasConnected = false;
  inst.state.pendingPhone = undefined;
  inst.state.reconnectAttempts = 0;
  inst.state.qrCycles = 0;
  inst.state.qrExpired = false;
  inst.state.lastDisconnectReason = "Reset by operator";
  inst.groupCache.flushAll();

  // Clear App Storage as well as the legacy local directory. The container
  // filesystem disappears on restart, but object storage is the session source
  // of truth; clearing only the local directory would reconnect the same stale
  // saved session immediately after the operator chose Re-link.
  await clearAuthFiles(inst);

  // Re-initialise a fresh connection (new QR will appear)
  inst.runtime.initPromise = connect(inst).catch((err) => {
    logger.error({ err, userId: inst.userId }, "Reconnect after reset failed");
    inst.runtime.initPromise = null;
  });
}

/**
 * Start a pairing-code flow for the given phone number.
 *
 * This stores the phone number in state and triggers (or restarts) the Baileys
 * connection. The actual `requestPairingCode()` call happens inside `connect()`
 * via `waitForSocketOpen()` — the only correct sequencing for Baileys v7.
 *
 * Returns the pairing code once it is available (polls up to 20 s).
 * The code is also stored in `inst.state.pairingCode` for subsequent polling
 * via GET /api/whatsapp/status.
 */
export async function startPairingFlow(inst: WhatsAppInstance, phone: string): Promise<string> {
  if (inst.state.status === "connected") {
    throw new Error("WhatsApp is already connected — pairing code is not needed");
  }

  // Validate and normalise phone
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) {
    throw new Error("Invalid phone number — provide the full number with country code (e.g. 919876543210)");
  }

  // If we already have a fresh (non-expired) code for the same phone, return it
  // immediately without re-triggering the flow.
  if (
    inst.state.pairingCode &&
    inst.state.pairingCodeExpiry &&
    inst.state.pairingCodeExpiry > new Date() &&
    inst.state.pendingPhone === digits
  ) {
    logger.info({ userId: inst.userId }, "Returning cached pairing code");
    return inst.state.pairingCode;
  }

  // Store the phone so connect() picks it up when the WS opens
  inst.state.pendingPhone = digits;

  // Always retire any existing socket and reconnect. A socket created without
  // pendingPhone (the normal startup / post-reset QR socket) never runs the
  // pairing-code branch, so a resolved initPromise is NOT evidence that a
  // pairing-capable connection is running — reusing it would just time out.
  const oldSocket = inst.state.socket;
  inst.state.socket = undefined; // retire first so its events are ignored
  if (oldSocket) {
    try { oldSocket.end(new Error("fresh-pairing")); } catch { /* ignore */ }
  }
  inst.runtime.initPromise = null;
  inst.state.pairingMode = false;
  inst.state.pairingCode = undefined;
  inst.state.pairingCodeExpiry = undefined;
  inst.state.status = "disconnected";
  inst.state.qrBase64 = undefined;
  inst.state.qrReceivedAt = undefined;
  inst.state.qrCycles = 0;
  inst.state.qrExpired = false;

  // Clear stale credentials from a previous failed pairing so Baileys enters
  // the unregistered path again.
  if ((await hasStoredCredentials(inst)) && !inst.state.wasConnected) {
    logger.info({ userId: inst.userId }, "Clearing stale pairing credentials before fresh attempt");
    await clearAuthFiles(inst);
  }

  // New pairing attempt: invalidate timers/waits from any previous attempt.
  const gen = ++inst.runtime.pairingGeneration;
  clearPairingWatchdog(inst);
  clearReconnectTimer(inst);

  // Enter pairing mode before the connection starts so events emitted during
  // socket setup are classified as pairing-window activity from the start.
  inst.state.pairingMode = true;

  logger.info({ userId: inst.userId }, "Starting WhatsApp connection for pairing flow");
  inst.runtime.initPromise = connect(inst).catch((err) => {
    logger.error({ err, userId: inst.userId }, "Pairing flow connect failed");
    inst.runtime.initPromise = null;
  });

  // Poll for the code — connect() → waitForSocketOpen() → requestPairingCode()
  // usually completes within a few seconds. Only accept a code issued for
  // THIS attempt (generation guard) — never one from a later restarted flow.
  const deadline = Date.now() + PAIRING_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (gen !== inst.runtime.pairingGeneration) {
      throw new Error("Pairing flow was restarted — retry the request");
    }
    // Re-widen: TS narrows these fields to `undefined` from the resets above,
    // but the connect() flow mutates them concurrently while we poll.
    const { pairingCode, pairingCodeExpiry } = inst.state as WhatsAppState;
    if (pairingCode && pairingCodeExpiry && pairingCodeExpiry > new Date()) {
      return pairingCode;
    }
    await new Promise<void>((r) => setTimeout(r, PAIRING_POLL_INTERVAL_MS));
  }

  throw new Error(
    "Timed out waiting for pairing code — check server logs for details",
  );
}

/**
 * Switch to QR-based linking. Abandons any in-flight pairing-code attempt
 * (QR ref rotation would invalidate a pending code, so the two modes must
 * never run simultaneously), clears partial credentials, and restarts the
 * connection WITHOUT a pending phone so Baileys emits QR events.
 */
export async function startQrFlow(inst: WhatsAppInstance): Promise<void> {
  if (inst.state.status === "connected") {
    throw new Error("WhatsApp is already connected — QR linking is not needed");
  }

  // Invalidate any in-flight pairing attempt and its timers/waits.
  inst.runtime.pairingGeneration += 1;
  clearPairingWatchdog(inst);
  clearReconnectTimer(inst);
  // A disconnect-alert timer from an earlier unexpected close would fire a
  // stale outage alert during this operator-managed flow — cancel it.
  clearDisconnectAlertTimer(inst);

  const oldSocket = inst.state.socket;
  inst.state.socket = undefined; // retire BEFORE end() so its close event is ignored
  if (oldSocket) {
    try { oldSocket.end(new Error("switch-to-qr")); } catch { /* already closed */ }
  }
  inst.runtime.initPromise = null;

  inst.state.pairingMode = false;
  inst.state.pendingPhone = undefined;
  inst.state.pairingCode = undefined;
  inst.state.pairingCodeExpiry = undefined;
  inst.state.qrBase64 = undefined;
  inst.state.qrReceivedAt = undefined;
  inst.state.qrCycles = 0;
  inst.state.qrExpired = false;
  inst.state.status = "connecting";

  // Clear partial credentials from a failed pairing attempt so Baileys takes
  // the unregistered path and emits a fresh QR.
  if ((await hasStoredCredentials(inst)) && !inst.state.wasConnected) {
    logger.info({ userId: inst.userId }, "Clearing stale credentials before QR flow");
    await clearAuthFiles(inst);
  }

  logger.info({ userId: inst.userId }, "Starting WhatsApp connection for QR linking flow");
  inst.runtime.initPromise = connect(inst).catch((err) => {
    logger.error({ err, userId: inst.userId }, "QR flow connect failed");
    inst.runtime.initPromise = null;
  });
}

/**
 * @deprecated Use startPairingFlow() — this wrapper exists only for backward
 * compatibility during the transition period.
 */
export async function requestPairingCode(inst: WhatsAppInstance, phone: string): Promise<string> {
  return startPairingFlow(inst, phone);
}
