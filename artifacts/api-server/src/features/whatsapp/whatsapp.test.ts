/**
 * WhatsApp feature tests — public service API surface and helpers.
 * The Baileys socket is never opened here; these cover the pure parts of the
 * public API plus the disconnected-state contract of getStatus(), and the
 * multi-user routing guarantees (two users' instances never cross-send).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { getStatus as messagingGetStatus, toJid, isGroupJid, sendText as messagingSendText, sendImage as messagingSendImage } from "./messaging.js";
import { MAX_QR_CYCLES, PAIRING_CODE_TTL_MS, getInstance, _resetAllInstancesForTest } from "./state.js";
import { isRetryableStorageError } from "./auth-store.js";

beforeEach(() => {
  _resetAllInstancesForTest();
});

describe("getStatus()", () => {
  it("reports disconnected with no QR or pairing code by default", () => {
    const inst = getInstance("u1", "whatsapp-auth/test/users/u1");
    const s = messagingGetStatus(inst);
    expect(s.status).toBe("disconnected");
    expect(s.qr).toBeUndefined();
    expect(s.pairingCode).toBeUndefined();
    expect(s.qrExpired).toBe(false);
    expect(typeof s.reconnectAttempts).toBe("number");
  });

  it("hides an expired pairing code", () => {
    const inst = getInstance("u1", "whatsapp-auth/test/users/u1");
    inst.state.pairingCode = "ABCD-1234";
    inst.state.pairingCodeExpiry = new Date(Date.now() - 1000);
    const s = messagingGetStatus(inst);
    expect(s.pairingCode).toBeUndefined();
    expect(s.pairingCodeExpiresAt).toBeUndefined();
  });

  it("surfaces an active pairing code with its expiry", () => {
    const inst = getInstance("u1", "whatsapp-auth/test/users/u1");
    const expiry = new Date(Date.now() + 60_000);
    inst.state.pairingCode = "ABCD-1234";
    inst.state.pairingCodeExpiry = expiry;
    const s = messagingGetStatus(inst);
    expect(s.pairingCode).toBe("ABCD-1234");
    expect(s.pairingCodeExpiresAt).toBe(expiry.toISOString());
  });
});

describe("JID helpers", () => {
  it("converts phone numbers to individual JIDs", () => {
    expect(toJid("+91 00000 00001")).toBe("910000000001@s.whatsapp.net");
    expect(toJid("910000000001")).toBe("910000000001@s.whatsapp.net");
  });

  it("identifies group JIDs", () => {
    expect(isGroupJid("123-456@g.us")).toBe(true);
    expect(isGroupJid("910000000001@s.whatsapp.net")).toBe(false);
  });
});

describe("send guards", () => {
  it("refuses to send when not connected", async () => {
    const inst = getInstance("u1", "whatsapp-auth/test/users/u1");
    await expect(messagingSendText(inst, "x@g.us", "hi")).rejects.toThrow(/not connected/);
    await expect(messagingSendImage(inst, "x@g.us", Buffer.from(""))).rejects.toThrow(/not connected/);
  });
});

describe("single-shot QR / pairing constants", () => {
  it("keeps the QR cycle cap at 3 and the pairing TTL at ~160 s", () => {
    // These values encode the manual, single-shot QR contract and Baileys'
    // pairing-code TTL. Changing them changes user-visible behavior.
    expect(MAX_QR_CYCLES).toBe(3);
    expect(PAIRING_CODE_TTL_MS).toBe(160_000);
  });
});

describe("multi-user instance isolation", () => {
  it("two users get independent instances with independent state", () => {
    const a = getInstance("user-a", "whatsapp-auth/test/users/user-a");
    const b = getInstance("user-b", "whatsapp-auth/test/users/user-b");

    expect(a).not.toBe(b);
    expect(a.groupCache).not.toBe(b.groupCache);

    a.state.status = "connected";
    a.state.connectedNumber = "+911111111111";
    expect(b.state.status).toBe("disconnected");
    expect(b.state.connectedNumber).toBeUndefined();

    a.groupCache.set("g1@g.us", { subject: "A's group" });
    expect(b.groupCache.has("g1@g.us")).toBe(false);
  });

  it("re-fetching the same user id returns the SAME instance (no duplicate sockets)", () => {
    const first = getInstance("user-a", "whatsapp-auth/test/users/user-a");
    first.state.status = "qr";
    const second = getInstance("user-a", "some-other-prefix-is-ignored-once-created");
    expect(second).toBe(first);
    expect(second.state.status).toBe("qr");
  });

  it("one user's disconnect never touches another user's connected state", () => {
    const a = getInstance("user-a", "whatsapp-auth/test/users/user-a");
    const b = getInstance("user-b", "whatsapp-auth/test/users/user-b");
    a.state.status = "connected";
    b.state.status = "connected";

    // Simulate what connection.ts's close handler does for user A only.
    a.state.status = "disconnected";
    a.state.socket = undefined;

    expect(b.state.status).toBe("connected");
  });
});

describe("auth-store recovery classification", () => {
  it("retries transient object-storage resets without treating them as a logout", () => {
    expect(isRetryableStorageError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toBe(true);
    expect(isRetryableStorageError(Object.assign(new Error("Invalid Credentials"), { code: 401 }))).toBe(true);
    expect(isRetryableStorageError(Object.assign(new Error("blob not found"), { code: 404 }))).toBe(false);
  });
});
