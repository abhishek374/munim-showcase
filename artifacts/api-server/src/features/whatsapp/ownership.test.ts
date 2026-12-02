/**
 * Single-owner lock behaviour, against the real Postgres — now per user.
 *
 * The full WhatsApp connect path needs object storage credentials that aren't
 * present in a local/CI env, so this proves the part that actually matters for
 * correctness: the advisory lock genuinely EXCLUDES a second instance for the
 * SAME user, a released lock is immediately takeable, and — the new
 * multi-user guarantee — two DIFFERENT users' locks are fully independent (one
 * user's connection being owned elsewhere never blocks another user's).
 * A second `createStandaloneClient()` stands in for "another Cloud Run
 * instance" — a distinct Postgres session contending for the same lock.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createStandaloneClient } from "@workspace/db";
import {
  tryAcquireWhatsAppOwnership,
  releaseWhatsAppOwnership,
  isWhatsAppOwner,
  _resetForTest,
} from "./ownership.js";

const USER_A = "test-owner-user-a";
const USER_B = "test-owner-user-b";

const tryLockSql = (userId: string) =>
  ({ text: "SELECT pg_try_advisory_lock(hashtext('munim:whatsapp:owner'), hashtext($1)) AS ok", values: [userId] });
const unlockSql = (userId: string) =>
  ({ text: "SELECT pg_advisory_unlock(hashtext('munim:whatsapp:owner'), hashtext($1))", values: [userId] });

afterEach(async () => {
  await releaseWhatsAppOwnership(USER_A);
  await releaseWhatsAppOwnership(USER_B);
  await _resetForTest();
});

describe("WhatsApp single-owner lock (per user)", () => {
  it("one instance owns a user's connection; a second is refused until the first releases", async () => {
    // Instance A — the module.
    expect(await tryAcquireWhatsAppOwnership(USER_A)).toBe(true);
    expect(isWhatsAppOwner(USER_A)).toBe(true);

    // Instance B — a separate session. It must NOT get the lock while A holds it.
    const other = createStandaloneClient();
    await other.connect();
    try {
      const q = tryLockSql(USER_A);
      const contended = await other.query<{ ok: boolean }>(q.text, q.values);
      expect(contended.rows[0]?.ok).toBe(false);

      // A releases → B can take over (this is how a dead owner is replaced).
      await releaseWhatsAppOwnership(USER_A);
      expect(isWhatsAppOwner(USER_A)).toBe(false);

      const afterRelease = await other.query<{ ok: boolean }>(q.text, q.values);
      expect(afterRelease.rows[0]?.ok).toBe(true);
      const u = unlockSql(USER_A);
      await other.query(u.text, u.values);
    } finally {
      await other.end();
    }
  });

  it("re-acquire is idempotent — one release fully frees the lock", async () => {
    expect(await tryAcquireWhatsAppOwnership(USER_A)).toBe(true);
    // Fast-path: must NOT issue a second pg_try_advisory_lock (that would need
    // two unlocks to free — advisory locks are re-entrant per session).
    expect(await tryAcquireWhatsAppOwnership(USER_A)).toBe(true);

    await releaseWhatsAppOwnership(USER_A);

    const other = createStandaloneClient();
    await other.connect();
    try {
      const q = tryLockSql(USER_A);
      const afterOneRelease = await other.query<{ ok: boolean }>(q.text, q.values);
      // If the module had stacked two acquisitions, one release would leave the
      // lock held and this would be false.
      expect(afterOneRelease.rows[0]?.ok).toBe(true);
      const u = unlockSql(USER_A);
      await other.query(u.text, u.values);
    } finally {
      await other.end();
    }
  });

  it("two different users' locks are fully independent", async () => {
    // A second instance owns user B's connection — this must never block
    // THIS instance from owning user A's, and vice versa.
    const other = createStandaloneClient();
    await other.connect();
    try {
      const qB = tryLockSql(USER_B);
      const otherOwnsB = await other.query<{ ok: boolean }>(qB.text, qB.values);
      expect(otherOwnsB.rows[0]?.ok).toBe(true);

      expect(await tryAcquireWhatsAppOwnership(USER_A)).toBe(true);
      expect(isWhatsAppOwner(USER_A)).toBe(true);
      expect(isWhatsAppOwner(USER_B)).toBe(false);

      // This instance trying to also own B fails while `other` holds it.
      expect(await tryAcquireWhatsAppOwnership(USER_B)).toBe(false);

      const uB = unlockSql(USER_B);
      await other.query(uB.text, uB.values);
    } finally {
      await other.end();
    }

    // Now free, this instance can pick up B too, while still holding A.
    expect(await tryAcquireWhatsAppOwnership(USER_B)).toBe(true);
    expect(isWhatsAppOwner(USER_A)).toBe(true);
    expect(isWhatsAppOwner(USER_B)).toBe(true);
  });
});
