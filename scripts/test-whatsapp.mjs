#!/usr/bin/env node

/**
 * Standalone WhatsApp pairing smoke test.
 *
 * This intentionally lives outside the API server. It pairs one WhatsApp
 * account, sends one message, and exits. Auth files are kept in the ignored
 * scripts/whatsapp-test-auth/ directory so no credentials are ever committed.
 *
 * Usage:
 *   WHATSAPP_TEST_PHONE=910000000001 \
 *   WHATSAPP_TEST_RECIPIENT=910000000001 \
 *   node scripts/test-whatsapp.mjs
 *
 * When the pairing code appears, enter it in WhatsApp → Settings →
 * Linked Devices → Link with phone number within 60 seconds.
 *
 * KEY SEQUENCING RULES (Baileys v7):
 *   1. requestPairingCode() must be called AFTER waitForSocketOpen().
 *      The WebSocket must be fully open before sendNode() can succeed.
 *      The 'connecting' event fires (via process.nextTick) BEFORE the
 *      handshake completes, so calling there always fails.
 *   2. After emitting the pairing code, WhatsApp closes the connection.
 *      This is normal. The script reconnects automatically.
 *   3. On reconnect, WhatsApp may return <failure reason="401"> while the
 *      user is still reading and entering the code. That is also normal —
 *      it means "not authorized yet, try again." The script retries until
 *      the deadline expires or the connection succeeds.
 *   4. A 401 failure AFTER previously being connected means the device
 *      was explicitly logged out; that is treated as a permanent error.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeWASocket,
  useMultiFileAuthState,
  Browsers,
} from "../artifacts/api-server/node_modules/@whiskeysockets/baileys/lib/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.join(__dirname, "whatsapp-test-auth");
const TEST_MESSAGE = "Munim WhatsApp test — connected successfully";

// Allow 90 s from first pairing code being shown for the user to confirm.
const CONFIRM_WINDOW_MS = 90_000;
const RECONNECT_DELAY_MS = 4_000;

function readPhone(name) {
  const value = process.env[name]?.trim() ?? "";
  const digits = value.replace(/\D/g, "");
  if (!value || digits.length < 7 || digits !== value) {
    throw new Error(
      `${name} must contain digits only, including the country code (for example 910000000001)`,
    );
  }
  return digits;
}

// ── State shared across reconnect cycles ─────────────────────────────────────

const phone = readPhone("WHATSAPP_TEST_PHONE");
const recipient = readPhone("WHATSAPP_TEST_RECIPIENT");
const recipientJid = `${recipient}@s.whatsapp.net`;

let version; // cached after first fetch
let pairingCodeShown = false; // true once code is displayed
let messageSent = false;      // true once test message sent
let wasConnected = false;     // true once connection was 'open' at least once
let deadlineAt = null;        // Date after which we stop retrying

console.log("Munim WhatsApp local connection test");
console.log("─────────────────────────────────────────────────────────────");
console.log(
  "When the pairing code appears, enter it in WhatsApp → Settings → Linked Devices → Link with phone number",
);
console.log(`Sender    : +${phone}`);
console.log(`Recipient : +${recipient}`);
console.log("");

// ── Connection loop ───────────────────────────────────────────────────────────

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  if (!version) {
    ({ version } = await fetchLatestBaileysVersion());
  }

  const socket = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false, // pairing-code flow only
    // Must be a standard descriptor — custom strings break pairing-code linking
    browser: Browsers.macOS("Chrome"),
    syncFullHistory: false,
  });

  socket.ev.on("creds.update", saveCreds);

  // ── Pairing code — request immediately after the WS handshake ────────────
  // waitForSocketOpen() blocks until ws.isOpen is true so sendNode() succeeds.
  // NEVER call inside a connection.update handler: 'connecting' fires before
  // the handshake completes.
  if (!state.creds.registered && !pairingCodeShown) {
    socket.waitForSocketOpen().then(async () => {
      try {
        const code = await socket.requestPairingCode(phone);
        pairingCodeShown = true;
        deadlineAt = new Date(Date.now() + CONFIRM_WINDOW_MS);
        console.log(`\nPairing code : ${code}`);
        console.log(
          "WhatsApp will close this connection immediately after issuing the code — that is normal. The script reconnects automatically until you confirm or the 90-second window closes.\n",
        );
      } catch (err) {
        // Swallow "Connection Closed/Terminated" here — the socket closed
        // before we could send the code; the close handler below reconnects.
        const msg = err?.message ?? "";
        if (
          !msg.includes("Connection Closed") &&
          !msg.includes("Connection Terminated")
        ) {
          console.error(
            `WhatsApp test failed — could not obtain pairing code: ${msg}`,
          );
          process.exit(1);
        }
      }
    });
  }

  // ── Connection state handler ──────────────────────────────────────────────
  socket.ev.on(
    "connection.update",
    async ({ connection, lastDisconnect, qr }) => {
      if (qr && pairingCodeShown) {
        // QR can briefly appear before pairing-code registration takes effect.
        // Ignore — the printed code is all the user needs.
        console.log(
          "(QR event received — use the pairing code printed above, not the QR)",
        );
      }

      // ── Connected ──────────────────────────────────────────────────────────
      if (connection === "open" && !messageSent) {
        messageSent = true;
        wasConnected = true;
        const connectedNumber =
          socket.user?.id?.split(":")[0] ?? phone;
        console.log(`Connected as +${connectedNumber}`);

        try {
          await socket.sendMessage(recipientJid, { text: TEST_MESSAGE });
          console.log("Message delivered — test passed");
          socket.end(undefined);
          process.exit(0);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`WhatsApp test failed — could not send message: ${msg}`);
          socket.end(undefined);
          process.exit(1);
        }
      }

      // ── Disconnected ───────────────────────────────────────────────────────
      if (connection === "close" && !messageSent) {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;
        const isLogout = statusCode === DisconnectReason.loggedOut;

        // Explicit logout only counts as permanent if we were previously
        // connected (device removed from the other phone). During the pairing
        // handshake, 401 is used for "not authorized yet — retry."
        if (isLogout && wasConnected) {
          console.error(
            "WhatsApp test failed — logged out (device removed from the linked devices list). Delete scripts/whatsapp-test-auth/ and re-run.",
          );
          process.exit(1);
        }

        // Check deadline
        if (deadlineAt && Date.now() >= deadlineAt.getTime()) {
          console.error(
            `WhatsApp test failed — pairing code was not confirmed within ${CONFIRM_WINDOW_MS / 1000}s. Delete scripts/whatsapp-test-auth/ and re-run the script, then enter the code quickly.`,
          );
          // Remove stale auth so the next run gets a fresh pairing code
          await fs
            .rm(AUTH_DIR, { recursive: true, force: true })
            .catch(() => {});
          process.exit(1);
        }

        // Non-permanent close — reconnect and keep waiting
        const reason = lastDisconnect?.error?.message ?? `status ${statusCode}`;
        if (pairingCodeShown) {
          const remaining = deadlineAt
            ? Math.ceil((deadlineAt.getTime() - Date.now()) / 1000)
            : "?";
          console.log(
            `Connection closed (${reason}). Waiting for phone confirmation — ${remaining}s remaining. Reconnecting in ${RECONNECT_DELAY_MS / 1000}s…`,
          );
        }

        setTimeout(() => {
          connect().catch((err) => {
            console.error(
              `WhatsApp test failed — reconnect error: ${err instanceof Error ? err.message : err}`,
            );
            process.exit(1);
          });
        }, RECONNECT_DELAY_MS);
      }
    },
  );
}

connect().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`WhatsApp test failed — ${msg}`);
  process.exit(1);
});
