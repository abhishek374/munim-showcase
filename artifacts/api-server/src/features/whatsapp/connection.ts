/**
 * WhatsApp feature — the Baileys connection loop.
 *
 * Owns socket creation, the connection.update event handler (QR single-shot
 * behavior, pairing-window 401 handling, reconnect/backoff), group event
 * listeners, and the inbound message listener. Runs once per user — every
 * function here takes a `WhatsAppInstance` and touches ONLY that instance's
 * state/runtime/groupCache, so two users' connections are fully isolated:
 * one user's disconnect, reconnect storm, or QR expiry can never touch
 * another's.
 *
 * Critical behavior that must not change:
 *   - QR linking is single-shot: only the FIRST QR of a socket session is
 *     shown; a ref rotation expires the session and waits for a manual retry.
 *   - requestPairingCode() is called only AFTER waitForSocketOpen() resolves.
 *   - A 401 during the pairing window (never "open") means "not authorized
 *     yet — retry"; a 401 after being connected is a real logout.
 */
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  type GroupMetadata,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import QRCode from "qrcode";
import { logger } from "../../lib/logger.js";
import { MAX_QR_CYCLES, QR_EXPIRED_REASON, PAIRING_CODE_TTL_MS, type WhatsAppInstance } from "./state.js";
import { ensureAuthDir, clearAuthFiles, hasStoredCredentials } from "./credentials.js";
import { usePersistentAuthState } from "./auth-store.js";
import { cacheGroupMetadata, refreshGroupCache, isBotParticipant } from "./groups.js";
import { startDisconnectAlertTimer, clearDisconnectAlertTimer, fireDisconnectAlert } from "./alerts.js";
import { clearPairingWatchdog, clearReconnectTimer, abandonPairing } from "./lifecycle.js";
import { sendWelcome, handleInboundGroupMessage } from "./inbound.js";
import { tryAcquireWhatsAppOwnership } from "./ownership.js";
import { persistConnectionSnapshot } from "./registry.js";

/** Cap for the retry backoff when connect() itself keeps failing. */
const CONNECT_RETRY_MAX_DELAY_MS = 60_000;

/**
 * Schedule a connect() attempt. If connect() itself throws (e.g. object
 * storage briefly unreachable, DNS hiccup, stale sidecar token), schedule
 * another attempt with doubled delay instead of giving up — a logged
 * "Reconnect failed" with no follow-up retry left production sessions
 * permanently disconnected even though stored credentials were intact.
 */
function scheduleConnectAttempt(inst: WhatsAppInstance, delay: number): void {
  clearReconnectTimer(inst);
  inst.runtime.reconnectTimer = setTimeout(() => {
    inst.runtime.reconnectTimer = null;
    inst.runtime.initPromise = connect(inst).catch((err) => {
      logger.error({ err, userId: inst.userId }, "Reconnect failed — will retry");
      inst.runtime.initPromise = null;
      // Only self-reschedule if nothing else took over the connection in the
      // meantime (an operator-initiated flow sets state.socket / a timer).
      if (!inst.state.socket && !inst.runtime.reconnectTimer) {
        inst.state.status = "connecting";
        scheduleConnectAttempt(inst, Math.min(delay * 2, CONNECT_RETRY_MAX_DELAY_MS));
      }
    });
  }, delay);
}

export async function connect(inst: WhatsAppInstance): Promise<void> {
  await ensureAuthDir();

  // Auth state lives in object storage (survives restarts/redeploys), not the
  // container filesystem, under this user's own prefix. See auth-store.ts.
  const { state: authState, saveCreds } = await usePersistentAuthState(inst.userId, inst.authPrefix);
  const { version } = await fetchLatestBaileysVersion();

  logger.info({ userId: inst.userId, version }, "Baileys version");

  const socket = makeWASocket({
    version,
    auth: {
      creds: authState.creds,
      keys: makeCacheableSignalKeyStore(authState.keys, logger as any),
    },
    printQRInTerminal: false,
    logger: logger.child({ module: "baileys", userId: inst.userId }) as any,
    // Standard browser descriptor — WhatsApp rejects the final pairing-code
    // handshake ("Couldn't link device") when a non-standard platform string
    // like ["Munim", "Chrome", "1.0.0"] is used.
    browser: Browsers.macOS("Chrome"),
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    // ── Critical: use the cache so participant lists aren't fetched per-send ──
    cachedGroupMetadata: async (jid: string): Promise<GroupMetadata | undefined> => {
      return inst.groupCache.get<GroupMetadata>(jid);
    },
  });

  inst.state.socket = socket;
  inst.state.status = "connecting";

  socket.ev.on("creds.update", saveCreds);

  // ── Pairing-code flow (Baileys v7 correct sequencing) ─────────────────────
  // requestPairingCode() MUST be called AFTER waitForSocketOpen() resolves.
  // The 'connecting' event fires before the WS handshake completes, so calling
  // there always fails. waitForSocketOpen() blocks until ws.isOpen is true.
  // After issuing the code WhatsApp closes the connection — that is normal.
  // The close handler reconnects and keeps retrying until the phone confirms.
  if (!authState.creds.registered && inst.state.pendingPhone) {
    // Enter pairing mode BEFORE any socket event can fire, so QR events and
    // 401 closes emitted while the code request is still in flight are
    // classified correctly (suppressed / treated as pairing-window retries).
    inst.state.pairingMode = true;

    // Only request a NEW code if there is no active, unexpired one. On
    // pairing-window reconnects the already-displayed code must be preserved —
    // issuing a fresh code every reconnect would invalidate the code the user
    // is typing and aggravate WhatsApp rate limiting.
    const hasActiveCode = !!(
      inst.state.pairingCode &&
      inst.state.pairingCodeExpiry &&
      inst.state.pairingCodeExpiry > new Date()
    );

    if (!hasActiveCode) {
      const phoneForPairing = inst.state.pendingPhone;
      const gen = inst.runtime.pairingGeneration;
      socket.waitForSocketOpen().then(async () => {
        try {
          const digits = phoneForPairing.replace(/\D/g, "");
          const code = await socket.requestPairingCode(digits);
          if (gen !== inst.runtime.pairingGeneration) {
            // Flow was restarted/abandoned while the request was in flight —
            // this code belongs to a retired attempt. Discard it.
            logger.info({ userId: inst.userId }, "Discarding pairing code from a retired attempt");
            return;
          }
          inst.state.pairingCode = code;
          inst.state.pairingCodeExpiry = new Date(Date.now() + PAIRING_CODE_TTL_MS);
          logger.info(
            { userId: inst.userId, code, expiresAt: inst.state.pairingCodeExpiry },
            "Pairing code obtained — waiting for phone confirmation",
          );

          // Watchdog: guarantee abandonment at TTL even if the socket sits
          // open without emitting a close event at expiry.
          clearPairingWatchdog(inst);
          inst.runtime.pairingWatchdogTimer = setTimeout(() => {
            inst.runtime.pairingWatchdogTimer = null;
            if (gen !== inst.runtime.pairingGeneration || !inst.state.pairingMode || inst.state.wasConnected) {
              return; // succeeded, restarted, or already abandoned
            }
            abandonPairing(inst, "Pairing code expired — request a new code").catch((err) =>
              logger.error({ err, userId: inst.userId }, "Failed to abandon expired pairing attempt"),
            );
          }, PAIRING_CODE_TTL_MS + 2_000);
        } catch (err) {
          // "Connection Closed/Terminated" is expected: WhatsApp closes the WS
          // immediately after issuing the code. The close handler reconnects.
          const msg = (err instanceof Error ? err.message : String(err));
          if (!msg.includes("Connection Closed") && !msg.includes("Connection Terminated")) {
            logger.error({ err, userId: inst.userId }, "Failed to obtain pairing code");
          } else {
            logger.info({ userId: inst.userId }, "Connection closed after pairing code request — reconnecting");
          }
        }
      }).catch((err) => {
        logger.error({ err, userId: inst.userId }, "waitForSocketOpen rejected before pairing code request");
      });
    } else {
      logger.info({ userId: inst.userId }, "Reconnected during pairing window — keeping active code, waiting for phone confirmation");
    }
  }

  // Single-shot QR: only the first QR of a socket session is displayed.
  // When Baileys rotates the ref (~every 20 s) we expire the session instead
  // of showing a new code — the operator must manually retry.
  let qrCount = 0;

  socket.ev.on("connection.update", async (update) => {
    // Ignore events from a retired socket (e.g. after abandonPairing() or
    // resetPairing() ended it) — acting on them would resurrect a dead flow.
    if (inst.state.socket !== socket) {
      logger.debug({ userId: inst.userId }, "Ignoring connection.update from retired socket");
      return;
    }
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (inst.state.pairingMode) {
        // QR rotation AFTER a pairing code was issued invalidates the code.
        // Suppress QR updates entirely while a code is pending.
        logger.info({ userId: inst.userId }, "QR received during pairing-code mode — suppressed to protect the code");
        return;
      }
      qrCount += 1;
      if (qrCount > 1) {
        // The displayed QR is now invalid (ref rotated). Do NOT show a new
        // one — expire the session and wait for a manual retry from the UI.
        // Never terminate an authenticated session: if a scan completed at
        // the rotation boundary (status flipped to connected), ignore the
        // stale rotation instead of retiring the socket.
        if (inst.state.status === "connected" || inst.state.wasConnected) {
          logger.info({ userId: inst.userId }, "Stale QR rotation after successful scan — ignored");
          return;
        }
        logger.info({ userId: inst.userId }, "QR expired (ref rotated) — session ended, waiting for manual retry");
        inst.state.status = "disconnected";
        inst.state.qrBase64 = undefined;
        inst.state.qrReceivedAt = undefined;
        inst.state.lastDisconnectReason = "QR code expired — request a new one to retry";
        inst.state.socket = undefined; // retire BEFORE end() so the close event is ignored
        inst.runtime.initPromise = null;
        clearDisconnectAlertTimer(inst); // operator-managed expiry — no outage alert
        try { socket.end(new Error("qr-expired")); } catch { /* already closed */ }
        return;
      }
      // Encode first, then re-validate: connection.update handlers are async
      // and unserialized, so the expiry path (or a scan) may have run during
      // the await. Only publish the QR if this socket is still current.
      let qrDataUrl: string | undefined;
      try {
        qrDataUrl = await QRCode.toDataURL(qr, { width: 256, margin: 1 });
      } catch (err) {
        logger.error({ err, userId: inst.userId }, "Failed to encode QR");
      }
      if (inst.state.socket !== socket || inst.state.status === "connected") {
        logger.info({ userId: inst.userId }, "QR discarded — socket retired or session connected during encoding");
        return;
      }
      logger.info({ userId: inst.userId }, "QR code received — awaiting scan");
      inst.state.status = "qr";
      inst.state.qrReceivedAt = new Date();
      inst.state.qrBase64 = qrDataUrl;
    }

    if (connection === "open") {
      logger.info({ userId: inst.userId }, "WhatsApp connection opened");
      // Cancel any pending disconnect alert and pairing watchdog
      clearDisconnectAlertTimer(inst);
      clearPairingWatchdog(inst);
      clearReconnectTimer(inst);

      inst.state.status = "connected";
      inst.state.wasConnected = true;
      inst.state.qrCycles = 0;
      inst.state.qrExpired = false;
      inst.state.pairingMode = false;
      inst.state.pendingPhone = undefined;
      inst.state.qrBase64 = undefined;
      inst.state.pairingCode = undefined;
      inst.state.pairingCodeExpiry = undefined;
      const phoneNumber = socket.user?.id?.split(":")[0] ?? undefined;
      inst.state.connectedNumber = phoneNumber ? `+${phoneNumber}` : undefined;
      logger.info({ userId: inst.userId, connectedNumber: inst.state.connectedNumber }, "WhatsApp connected");
      persistConnectionSnapshot(inst).catch(() => {});

      // Populate group cache on connect
      await refreshGroupCache(inst, socket);
    }

    if (connection === "close") {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const isLogout = statusCode === DisconnectReason.loggedOut;
      const disconnectReason = (lastDisconnect?.error as Boom)?.message ?? `status ${statusCode}`;

      // A socket that was showing a QR and closed without ever connecting
      // completed one unscanned QR cycle (WhatsApp stops issuing refs and
      // closes the socket after a few rotations).
      const wasUnscannedQrCycle =
        !inst.state.pairingMode && !inst.state.wasConnected && inst.state.status === "qr" && !isLogout;

      // If the pairing window has expired without the phone confirming, stop
      // retrying: abandon the pairing attempt, clear partial creds, and wait
      // for the operator to request a fresh code. Endless retries with an
      // expired code only aggravate WhatsApp rate limiting.
      const pairingExpired =
        inst.state.pairingMode &&
        !inst.state.wasConnected &&
        !!inst.state.pairingCodeExpiry &&
        inst.state.pairingCodeExpiry <= new Date();

      if (pairingExpired) {
        // No reconnect, no disconnect alert — operator restarts the flow.
        await abandonPairing(inst, "Pairing code expired — request a new code");
        return;
      }

      // A 401 during the pairing window (before we were ever "open") means
      // "not authorized yet — keep waiting for the user to confirm on their phone."
      // A 401 AFTER previously being connected means the device was explicitly
      // removed — that is a real logout.
      const isPairingWindow401 = isLogout && inst.state.pairingMode && !inst.state.wasConnected;

      logger.warn(
        { userId: inst.userId, statusCode, isLogout, isPairingWindow401, pairingMode: inst.state.pairingMode },
        "WhatsApp connection closed",
      );

      inst.state.status = "disconnected";
      inst.state.qrBase64 = undefined;
      inst.state.qrReceivedAt = undefined;
      inst.state.connectedNumber = undefined;
      inst.state.socket = undefined;
      inst.state.lastDisconnectReason = disconnectReason;
      inst.runtime.initPromise = null;
      inst.groupCache.flushAll();
      persistConnectionSnapshot(inst).catch(() => {});

      if (wasUnscannedQrCycle) {
        inst.state.qrCycles += 1;
        logger.info(
          { userId: inst.userId, qrCycles: inst.state.qrCycles, max: MAX_QR_CYCLES },
          "Unscanned QR cycle completed",
        );
        if (inst.state.qrCycles >= MAX_QR_CYCLES) {
          // Halt: no reconnect, no disconnect alert. The operator restarts the
          // flow explicitly via "Show QR code".
          inst.state.qrExpired = true;
          inst.state.lastDisconnectReason = QR_EXPIRED_REASON;
          clearReconnectTimer(inst);
          logger.warn(
            { userId: inst.userId, qrCycles: inst.state.qrCycles },
            "QR generation paused after repeated unscanned cycles — waiting for operator to restart",
          );
          return;
        }
      }

      if (!isLogout || isPairingWindow401) {
        // Non-permanent close: reconnect and keep retrying.
        // This covers both normal disconnects and pairing-window 401s.
        if (!isPairingWindow401 && !wasUnscannedQrCycle) {
          // Only start the alert timer for unexpected disconnects, not pairing retries.
          startDisconnectAlertTimer(inst, disconnectReason);
        }

        inst.state.reconnectAttempts += 1;
        const delay = isPairingWindow401 ? 4_000 : 5_000;
        if (inst.state.pairingMode) {
          const remaining = inst.state.pairingCodeExpiry
            ? Math.ceil((inst.state.pairingCodeExpiry.getTime() - Date.now()) / 1000)
            : "?";
          logger.info(
            { userId: inst.userId, reconnectAttempts: inst.state.reconnectAttempts, remainingSecs: remaining },
            "Reconnecting during pairing window — waiting for phone confirmation",
          );
        } else {
          logger.info(
            { userId: inst.userId, reconnectAttempts: inst.state.reconnectAttempts },
            `Reconnecting in ${delay / 1000} s…`,
          );
        }
        // A retry is pending — report "connecting" so the UI shows progress
        // instead of flashing "Disconnected" between reconnect attempts.
        inst.state.status = "connecting";
        scheduleConnectAttempt(inst, delay);
      } else {
        // Real logout (device removed after previously being connected).
        // Clear stale credentials so the next pairing flow starts fresh.
        logger.warn({ userId: inst.userId }, "Logged out (device removed) — clearing stale auth credentials");
        inst.state.pairingMode = false;
        inst.state.wasConnected = false;
        inst.state.lastDisconnectReason = "Logged out — clear old session and re-pair";
        await clearAuthFiles(inst);
        // Fire alert immediately — a silent dead session is the worst failure mode
        fireDisconnectAlert(inst, "Logged out — device removed from linked devices").catch(() => {});
      }
    }
  });

  // ── Group metadata cache invalidation ─────────────────────────────────────
  socket.ev.on("groups.upsert", async (newGroups) => {
    for (const group of newGroups) {
      cacheGroupMetadata(inst.groupCache, group.id, group);
      logger.info({ userId: inst.userId, jid: group.id, name: group.subject }, "Group upserted — cache updated");

      // Check if our number was just added as a participant (we joined a new group)
      const ourJid = socket.user?.id;
      if (ourJid) {
        const weAreParticipant = group.participants.some((p) => isBotParticipant(p, ourJid));
        if (weAreParticipant) {
          await sendWelcome(socket, group.id);
        }
      }
    }
  });

  socket.ev.on("group-participants.update", async (update) => {
    const { id: jid, participants, action } = update;

    // Invalidate and refresh this group's metadata
    try {
      const meta = await socket.groupMetadata(jid);
      cacheGroupMetadata(inst.groupCache, jid, meta);
      logger.info({ userId: inst.userId, jid, action }, "Group participants updated — cache refreshed");
    } catch (err) {
      logger.warn({ err, userId: inst.userId, jid }, "Could not refresh group metadata after participant update");
      inst.groupCache.del(jid);
    }

    // If we were added to a group, send the welcome message.
    if (action === "add") {
      const ourJid = socket.user?.id;
      if (ourJid) {
        const weWereAdded = participants.some((p) => isBotParticipant(p, ourJid));
        if (weWereAdded) {
          await sendWelcome(socket, jid);
        }
      }
    }
  });

  // ── Inbound message listener ───────────────────────────────────────────────
  socket.ev.on("messages.upsert", async ({ messages, type }) => {
    // Only process new messages (not historical sync)
    if (type !== "notify") return;

    for (const msg of messages) {
      // Ignore outgoing messages from us
      if (msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      if (!jid) continue;

      // Only handle group messages
      if (!jid.endsWith("@g.us")) continue;

      try {
        await handleInboundGroupMessage(socket, msg, inst.groupCache, inst.userId);
      } catch (err) {
        logger.error({ err, userId: inst.userId, jid }, "Error handling inbound group message");
      }
    }
  });
}

/**
 * Auto-reconnect this user's credentialed session on boot (or after a
 * process restart). No-ops without stored credentials — connecting with none
 * would immediately start emitting unscanned QR codes with nobody watching; a
 * QR flow must be started explicitly by the user via startQrFlow()/
 * startPairingFlow(). Safe to call repeatedly (e.g. once per API instance at
 * boot) — the ownership lock and initPromise guard make it a no-op wherever
 * it shouldn't run.
 */
export function init(inst: WhatsAppInstance, retryDelayMs = 5_000): void {
  if (inst.runtime.initPromise) return;
  inst.runtime.initPromise = (async () => {
    if (!(await hasStoredCredentials(inst))) {
      logger.info(
        { userId: inst.userId },
        "No stored WhatsApp credentials — staying disconnected until the user starts a QR/pairing flow",
      );
      inst.runtime.initPromise = null;
      return;
    }
    // Single-owner guard (option A): only the instance holding this user's
    // ownership lock auto-connects their credentialed session. Without this,
    // two Cloud Run instances (e.g. a deploy rollover) each open a socket for
    // one number and corrupt the shared auth state. A non-owner stands by and
    // polls at the base interval so it takes over promptly if the owner
    // exits — the lock auto-releases when the owner's connection drops. See
    // ownership.ts.
    if (!(await tryAcquireWhatsAppOwnership(inst.userId))) {
      logger.info(
        { userId: inst.userId },
        "Another instance owns this user's WhatsApp connection — standing by; will take over if it exits",
      );
      inst.runtime.initPromise = null;
      if (!inst.state.socket && !inst.runtime.reconnectTimer) {
        clearReconnectTimer(inst);
        inst.runtime.reconnectTimer = setTimeout(() => {
          inst.runtime.reconnectTimer = null;
          // Re-check at the BASE delay (not the exponential backoff the error
          // path uses): standby is a steady poll for ownership, not a failure.
          init(inst, retryDelayMs);
        }, retryDelayMs);
      }
      return;
    }
    await connect(inst);
  })().catch((err) => {
    logger.error({ err, userId: inst.userId }, "WhatsApp init failed — will retry");
    inst.runtime.initPromise = null;
    // Boot-time init failed (storage hiccup, stale sidecar token, transient
    // network error). Keep retrying with backoff instead of leaving the
    // session disconnected until an operator notices. Retry init() — not bare
    // connect() — so the credentials check is repeated every attempt and an
    // empty bucket can never drop into an unattended QR flow.
    if (!inst.state.socket && !inst.runtime.reconnectTimer) {
      inst.state.status = "connecting";
      clearReconnectTimer(inst);
      inst.runtime.reconnectTimer = setTimeout(() => {
        inst.runtime.reconnectTimer = null;
        init(inst, Math.min(retryDelayMs * 2, CONNECT_RETRY_MAX_DELAY_MS));
      }, retryDelayMs);
    }
  });
}
