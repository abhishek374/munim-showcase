/**
 * WhatsApp feature — per-user connection instances.
 *
 * Each Munim user gets their OWN Baileys connection (their own linked
 * WhatsApp number), replacing the old single global connection. Every module
 * in this feature (connection, flows, lifecycle, messaging, groups, alerts)
 * now takes a `WhatsAppInstance` — the state/runtime/group-cache that used to
 * be bare module-level singletons — instead of reaching into shared globals.
 * This file owns the instance registry: one instance per userId, created
 * lazily and kept for the life of the process.
 *
 * Everything a single instance needs to run its OWN Baileys lifecycle in
 * total isolation from every other user's instance lives on it:
 *   - `state` / `runtime` — exactly the shapes the old singletons had.
 *   - `groupCache` — group metadata is per-connection (per-number), so this
 *     moved off the old module-level NodeCache onto the instance.
 *   - `authPrefix` — the object-storage key prefix for this user's Baileys
 *     auth blobs (see auth-store.ts). Resolved once via registry.ts (backed
 *     by the `whatsapp_connection` table) and cached here for the process's
 *     lifetime.
 */
import path from "node:path";
import NodeCache from "node-cache";
import type { WASocket } from "@whiskeysockets/baileys";

export type WhatsAppStatus = "connecting" | "qr" | "connected" | "disconnected";

export interface WhatsAppState {
  status: WhatsAppStatus;
  qrBase64?: string;
  qrReceivedAt?: Date;
  connectedNumber?: string;
  socket?: WASocket;
  pairingCode?: string;
  pairingCodeExpiry?: Date;
  reconnectAttempts: number;
  lastDisconnectReason?: string;
  /** Phone number provided by the UI before a pairing flow starts */
  pendingPhone?: string;
  /**
   * True after a pairing code has been issued. Suppresses QR rotation
   * (which would invalidate the code) and causes 401 closes to be treated
   * as "not yet authorized — retry" rather than a permanent logout.
   */
  pairingMode: boolean;
  /**
   * True once the Baileys socket has reached "open" at least once in the
   * current auth session. Used to distinguish a pairing-window 401
   * ("not authorized yet") from a real logout ("device removed").
   */
  wasConnected: boolean;
  /**
   * Number of consecutive unscanned QR socket cycles. Baileys rotates QR refs
   * (~every 20 s) until WhatsApp closes the socket; each such close counts as
   * one cycle. After MAX_QR_CYCLES the server stops reconnecting instead of
   * hammering WhatsApp with fresh unscanned QR sessions.
   */
  qrCycles: number;
  /** True when QR generation was halted after too many unscanned cycles. */
  qrExpired: boolean;
}

export interface WhatsAppRuntime {
  initPromise: Promise<void> | null;
  disconnectAlertTimer: ReturnType<typeof setTimeout> | null;
  pairingWatchdogTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Invalidates stale timers and pending code waits whenever the pairing flow
   * is restarted or abandoned.
   */
  pairingGeneration: number;
}

/** Everything one user's Baileys connection needs, fully isolated from every other user's. */
export interface WhatsAppInstance {
  userId: string;
  /** Object-storage key prefix for this user's Baileys auth blobs (see auth-store.ts). */
  authPrefix: string;
  state: WhatsAppState;
  runtime: WhatsAppRuntime;
  groupCache: NodeCache;
}

function freshState(): WhatsAppState {
  return {
    status: "disconnected",
    reconnectAttempts: 0,
    pairingMode: false,
    wasConnected: false,
    qrCycles: 0,
    qrExpired: false,
  };
}

function freshRuntime(): WhatsAppRuntime {
  return {
    initPromise: null,
    disconnectAlertTimer: null,
    pairingWatchdogTimer: null,
    reconnectTimer: null,
    pairingGeneration: 0,
  };
}

const instances = new Map<string, WhatsAppInstance>();

/**
 * Get (or lazily create) the in-memory instance for a user. `authPrefix` is
 * only consulted the first time a userId is seen in this process — pass the
 * value resolved from the `whatsapp_connection` table (see registry.ts).
 */
export function getInstance(userId: string, authPrefix: string): WhatsAppInstance {
  let inst = instances.get(userId);
  if (!inst) {
    inst = {
      userId,
      authPrefix,
      state: freshState(),
      runtime: freshRuntime(),
      groupCache: new NodeCache({ stdTTL: 0, useClones: false }),
    };
    instances.set(userId, inst);
  }
  return inst;
}

/** Look up an already-created instance without creating one. */
export function getExistingInstance(userId: string): WhatsAppInstance | undefined {
  return instances.get(userId);
}

/** Every instance created so far in this process (used by initAll()). */
export function allInstances(): WhatsAppInstance[] {
  return [...instances.values()];
}

/** Test-only: drop every in-memory instance. */
export function _resetAllInstancesForTest(): void {
  instances.clear();
}

/** Stop auto-reconnecting for QR after this many unscanned QR socket cycles. */
export const MAX_QR_CYCLES = 3;
export const QR_EXPIRED_REASON = "QR expired — click Show QR code to try again";

/**
 * Legacy local fallback dir from the pre-object-storage era. Shared across
 * the process (not per-user) — it only ever mattered for the one-time
 * migration of the founder's original local session, which has long since
 * completed in every deployed environment. See auth-store.ts's
 * migrateLocalIfNeeded, which only consults this for the legacy auth prefix.
 */
export const AUTH_DIR = path.resolve(process.cwd(), "whatsapp-auth");

export const DISCONNECT_ALERT_DELAY_MS = 60_000; // 60 seconds

// ── Pairing code constants ────────────────────────────────────────────────────
export const PAIRING_CODE_TTL_MS = 160_000; // Baileys codes expire in ~160 seconds
export const PAIRING_POLL_INTERVAL_MS = 200;
export const PAIRING_POLL_TIMEOUT_MS = 20_000; // wait up to 20s for code to appear

// ── Sender identity ───────────────────────────────────────────────────────────
// Legacy env-configured identity, kept only as a fallback for code paths that
// pre-date per-user channel ownership (see routes.ts's send-report fallback).
export const SENDER_ID = process.env["WHATSAPP_SENDER_ID"] ?? "";

export const SETUP_LINK = process.env["PILOTSTORE_APP_URL"] ?? "https://pilotstore.app";
