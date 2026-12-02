/**
 * Pulse-keyed dispatch tests (scheduler re-key, Task: one combined message
 * per recipient).
 *
 * Covers:
 *  - composeCards: N rendered cards stack into ONE image; 1 card passes through
 *  - claimPulseDispatch: durable claim on (pulse_id, scheduled_for) — only one
 *    of two concurrent claims wins; sent/unknown keep the slot closed
 *  - restart idempotency: a claim left in "sending" resolves to "unknown" on
 *    recovery and the slot stays closed — a restart mid-dispatch can NEVER
 *    produce a duplicate send
 *  - dispatchPulse: a pulse with multiple cards sends exactly ONE WhatsApp
 *    message per recipient channel; re-dispatching the same slot sends nothing
 *
 * WhatsApp and the report renderer are mocked — no live Baileys socket or
 * Data Service needed. The claim index itself is real (DB-backed).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { asc, eq, inArray } from "drizzle-orm";
import {
  db,
  pulse,
  pulseCard,
  pulseRecipient,
  pulseSubscription,
  pulseDeliveryLog,
  channel,
  users,
  type Pulse,
} from "@workspace/db";

// ── Mocks (hoisted before scheduler import) ───────────────────────────────────

vi.mock("../whatsapp/index.js", () => ({
  sendImage: vi.fn(async () => "mock-message-id"),
  sendText: vi.fn(async () => "mock-text-id"),
  isGroupJid: (jid: string) => jid.endsWith("@g.us"),
  hasCachedGroupMetadata: () => true,
  toJid: (phone: string) => `${phone.replace(/\D/g, "")}@s.whatsapp.net`,
}));

vi.mock("./report-renderer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./report-renderer.js")>();
  const { createCanvas } = await import("@napi-rs/canvas");
  const makePng = (w: number, h: number) => {
    const c = createCanvas(w, h);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#128C7E";
    ctx.fillRect(0, 0, w, h);
    return c.toBuffer("image/png");
  };
  return {
    ...actual,
    renderReportCard: vi.fn(async () => makePng(600, 400)),
    buildCaption: vi.fn(async () => "Mock caption"),
  };
});

import {
  claimPulseDispatch,
  dispatchPulse,
  recoverStaleClaims,
  isPulseKeyedDispatchEnabled,
  reloadPulse,
  reloadSubscription,
  _testables,
} from "./scheduler.js";
import { composeCards } from "./report-renderer.js";
import * as renderer from "./report-renderer.js";
import * as whatsapp from "../whatsapp/index.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const TEST_PREFIX = "test-pkeyed-";
const JID_A = `${TEST_PREFIX}aaa@g.us`;
const JID_B = `${TEST_PREFIX}bbb@g.us`;

function png(w: number, h: number): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, w, h);
  return c.toBuffer("image/png");
}

// ── Fixture: one pulse, two report cards, two recipient channels ─────────────

let pulseRow: Pulse;
let chAId: string;
let chBId: string;
let subIds: string[] = [];
// Recipient channels now send over their OWNER's WhatsApp connection —
// resolved once to a real existing user id (see channels.test.ts for the
// same pattern) so the FK-constrained owner_user_id column is valid.
let TEST_USER_ID: string;

async function cleanup() {
  const pulses = await db
    .select({ id: pulse.id })
    .from(pulse)
    .where(eq(pulse.name, `${TEST_PREFIX}pulse`));
  const pids = pulses.map((p) => p.id);
  if (pids.length) {
    await db.delete(pulseDeliveryLog).where(inArray(pulseDeliveryLog.pulseId, pids));
    await db.delete(pulseCard).where(inArray(pulseCard.pulseId, pids));
    await db.delete(pulseRecipient).where(inArray(pulseRecipient.pulseId, pids));
  }
  const subs = await db
    .select({ id: pulseSubscription.id })
    .from(pulseSubscription)
    .where(inArray(pulseSubscription.targetJid, [JID_A, JID_B]));
  const sids = subs.map((s) => s.id);
  if (sids.length) {
    await db.delete(pulseDeliveryLog).where(inArray(pulseDeliveryLog.subscriptionId, sids));
    await db.delete(pulseSubscription).where(inArray(pulseSubscription.id, sids));
  }
  if (pids.length) await db.delete(pulse).where(inArray(pulse.id, pids));
  await db.delete(channel).where(inArray(channel.waJid, [JID_A, JID_B]));
}

beforeAll(async () => {
  const [existingUser] = await db.select({ id: users.id }).from(users).orderBy(asc(users.createdAt)).limit(1);
  if (!existingUser) throw new Error("No user rows exist — cannot resolve a test owner user id");
  TEST_USER_ID = existingUser.id;

  await cleanup();

  const [chA] = await db
    .insert(channel)
    .values({ waJid: JID_A, displayName: "PKeyed A", functionTag: "ops", ownerUserId: TEST_USER_ID })
    .returning();
  const [chB] = await db
    .insert(channel)
    .values({ waJid: JID_B, displayName: "PKeyed B", functionTag: "ops", ownerUserId: TEST_USER_ID })
    .returning();
  chAId = chA!.id;
  chBId = chB!.id;

  // Two backing subscriptions. They must be enabled — dispatchPulse honors
  // the subscription lifecycle (a disabled backing subscription suppresses
  // its card). The running dev server never registers these cron jobs: jobs
  // load at boot, and these rows are removed in afterAll.
  const [s1] = await db
    .insert(pulseSubscription)
    .values({
      reportType: "R1_MORNING",
      channelId: chAId,
      targetJid: JID_A,
      scope: "network",
      scheduleCron: "30 7 * * *",
      sendTime: "07:30",
      days: "*",
      enabled: true,
    })
    .returning();
  const [s2] = await db
    .insert(pulseSubscription)
    .values({
      reportType: "R5_STOCK_CASH",
      channelId: chAId,
      targetJid: JID_A,
      scope: "network",
      scheduleCron: "30 7 * * *",
      sendTime: "07:30",
      days: "*",
      enabled: true,
    })
    .returning();
  subIds = [s1!.id, s2!.id];

  const [p] = await db
    .insert(pulse)
    .values({
      name: `${TEST_PREFIX}pulse`,
      sendTime: "07:30",
      days: "*",
      timezone: "Asia/Kolkata",
      enabled: true,
    })
    .returning();
  pulseRow = p!;

  await db.insert(pulseCard).values([
    {
      pulseId: pulseRow.id,
      kind: "report",
      title: "Morning brief",
      reportType: "R1_MORNING",
      subscriptionId: s1!.id,
      order: 0,
    },
    {
      pulseId: pulseRow.id,
      kind: "report",
      title: "Stock & cash",
      reportType: "R5_STOCK_CASH",
      subscriptionId: s2!.id,
      order: 1,
    },
  ]);

  await db.insert(pulseRecipient).values([
    { pulseId: pulseRow.id, channelId: chAId },
    { pulseId: pulseRow.id, channelId: chBId },
  ]);
});

afterAll(cleanup);

// ── composeCards ──────────────────────────────────────────────────────────────

describe("composeCards", () => {
  it("throws on an empty card list — a pulse must never send nothing", async () => {
    await expect(composeCards([])).rejects.toThrow(/no cards/);
  });

  it("returns a single card unchanged (no re-encode)", async () => {
    const one = png(600, 400);
    const out = await composeCards([one]);
    expect(out).toBe(one);
  });

  it("stacks N cards vertically into ONE image", async () => {
    const a = png(600, 400);
    const b = png(600, 300);
    const c = png(500, 200);
    const out = await composeCards([a, b, c]);
    const img = await loadImage(out);
    // Width: widest card + margins; height: sum + margins + gaps
    expect(img.width).toBe(600 + 32);
    expect(img.height).toBe(400 + 300 + 200 + 32 + 2 * 16);
  });
});

// ── Pulse-keyed claim (DB-backed unique index) ────────────────────────────────

describe("claimPulseDispatch", () => {
  it("only one of two concurrent claims for the same pulse+slot wins", async () => {
    const slot = new Date("2032-01-01T07:30:00Z");
    const [a, b] = await Promise.all([
      claimPulseDispatch(pulseRow.id, slot, "hash-a"),
      claimPulseDispatch(pulseRow.id, slot, "hash-a"),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners.length).toBe(1);
  });

  it("'sent' keeps the slot closed; 'failed' reopens it", async () => {
    const slot = new Date("2032-01-02T07:30:00Z");
    const first = await claimPulseDispatch(pulseRow.id, slot, "hash-b");
    expect(first).toBeTruthy();
    expect(await claimPulseDispatch(pulseRow.id, slot, "hash-b")).toBeNull();

    await db
      .update(pulseDeliveryLog)
      .set({ status: "sent", sentAt: new Date() })
      .where(eq(pulseDeliveryLog.id, first!));
    expect(await claimPulseDispatch(pulseRow.id, slot, "hash-b")).toBeNull();

    const slot2 = new Date("2032-01-03T07:30:00Z");
    const c1 = await claimPulseDispatch(pulseRow.id, slot2, "hash-c");
    await db
      .update(pulseDeliveryLog)
      .set({ status: "failed", reason: "test" })
      .where(eq(pulseDeliveryLog.id, c1!));
    expect(await claimPulseDispatch(pulseRow.id, slot2, "hash-c")).toBeTruthy();
  });

  it("restart mid-dispatch: 'sending' resolves to 'unknown' and the slot stays closed", async () => {
    const slot = new Date("2032-01-04T07:30:00Z");
    const claim = await claimPulseDispatch(pulseRow.id, slot, "hash-d");
    expect(claim).toBeTruthy();

    // Simulate the crash+restart: recovery sweeps "sending" → "unknown"
    const recovered = await recoverStaleClaims();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const [row] = await db
      .select()
      .from(pulseDeliveryLog)
      .where(eq(pulseDeliveryLog.id, claim!));
    expect(row!.status).toBe("unknown");

    // The slot remains claimed — an uncertain outcome is never auto-retried
    expect(await claimPulseDispatch(pulseRow.id, slot, "hash-d")).toBeNull();
  });

  it("does not collide with per-subscription claims (separate partial index)", async () => {
    // A legacy per-subscription row for the same slot must not block the
    // pulse-keyed claim, and vice versa — cutover can run either path.
    const slot = new Date("2032-01-05T07:30:00Z");
    await db.insert(pulseDeliveryLog).values({
      subscriptionId: subIds[0]!,
      scheduledFor: slot,
      status: "sent",
      sentAt: new Date(),
    });
    expect(await claimPulseDispatch(pulseRow.id, slot, "hash-e")).toBeTruthy();
  });
});

// ── dispatchPulse: one combined message per recipient ─────────────────────────

describe("dispatchPulse", () => {
  it("a 2-card pulse sends exactly ONE message per recipient channel", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    sendImage.mockClear();

    const slot = new Date("2032-02-01T07:30:00Z");
    await dispatchPulse(pulseRow, slot);

    // Two recipient channels → exactly two sends, NOT four (2 cards × 2)
    expect(sendImage).toHaveBeenCalledTimes(2);
    // Calls are (userId, jid, image, caption) — both recipients are owned by
    // the same test user, so the jid (arg[1]) is what distinguishes them.
    const jids = sendImage.mock.calls.map((c) => c[1]).sort();
    expect(jids).toEqual([JID_A, JID_B]);
    for (const c of sendImage.mock.calls) expect(c[0]).toBe(TEST_USER_ID);

    // Both recipients received the SAME composed image (one render+compose)
    expect(sendImage.mock.calls[0]![2]).toBe(sendImage.mock.calls[1]![2]);

    // The composed image really contains both cards stacked
    const img = await loadImage(sendImage.mock.calls[0]![2] as Buffer);
    expect(img.height).toBeGreaterThan(2 * 400); // two 400px cards + chrome

    // Exactly one claim row for the pulse+slot, resolved as sent
    const logs = await db
      .select()
      .from(pulseDeliveryLog)
      .where(eq(pulseDeliveryLog.pulseId, pulseRow.id));
    const slotLogs = logs.filter((l) => l.scheduledFor.getTime() === slot.getTime());
    expect(slotLogs.length).toBe(1);
    expect(slotLogs[0]!.status).toBe("sent");
    expect(slotLogs[0]!.messageId).toBe("mock-message-id");
  });

  it("re-dispatching the same slot (restart replay) sends NOTHING", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    const renderReportCard = vi.mocked(renderer.renderReportCard);
    sendImage.mockClear();
    renderReportCard.mockClear();

    const slot = new Date("2032-02-01T07:30:00Z"); // same slot as above
    await dispatchPulse(pulseRow, slot);

    expect(sendImage).not.toHaveBeenCalled();
    expect(renderReportCard).not.toHaveBeenCalled();

    const logs = await db
      .select()
      .from(pulseDeliveryLog)
      .where(eq(pulseDeliveryLog.pulseId, pulseRow.id));
    const slotLogs = logs.filter((l) => l.scheduledFor.getTime() === slot.getTime());
    expect(slotLogs.length).toBe(1); // still exactly one claim
  });

  it("partial recipient failure closes the slot as 'unknown' — replay sends NOTHING", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    sendImage.mockClear();

    // First recipient delivers, second throws (transport error mid-fanout)
    sendImage
      .mockResolvedValueOnce("mock-message-id")
      .mockRejectedValueOnce(new Error("socket closed mid-send"));

    const slot = new Date("2032-03-01T07:30:00Z");
    await dispatchPulse(pulseRow, slot);
    expect(sendImage).toHaveBeenCalledTimes(2);

    // The claim must be 'unknown' (inside the claim index) — NOT 'failed',
    // which would reopen the slot and re-send to the recipient that already
    // received the message.
    const logs = await db
      .select()
      .from(pulseDeliveryLog)
      .where(eq(pulseDeliveryLog.pulseId, pulseRow.id));
    const slotLogs = logs.filter((l) => l.scheduledFor.getTime() === slot.getTime());
    expect(slotLogs.length).toBe(1);
    expect(slotLogs[0]!.status).toBe("unknown");
    expect(slotLogs[0]!.reason).toMatch(/1\/2 recipients confirmed/);

    // Replay of the same slot (restart, concurrent runner) sends nothing
    sendImage.mockClear();
    await dispatchPulse(pulseRow, slot);
    expect(sendImage).not.toHaveBeenCalled();
  });

  it("a card whose backing subscription is disabled is suppressed under the flag", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    const renderReportCard = vi.mocked(renderer.renderReportCard);
    sendImage.mockClear();
    renderReportCard.mockClear();

    // Disable the first card's backing subscription — the existing lifecycle
    // control that must keep working during cutover.
    await db
      .update(pulseSubscription)
      .set({ enabled: false })
      .where(eq(pulseSubscription.id, subIds[0]!));
    try {
      const slot = new Date("2032-03-02T07:30:00Z");
      await dispatchPulse(pulseRow, slot);

      // Only ONE card rendered (the enabled one), still one send per recipient
      expect(renderReportCard).toHaveBeenCalledTimes(1);
      expect(sendImage).toHaveBeenCalledTimes(2);
    } finally {
      await db
        .update(pulseSubscription)
        .set({ enabled: true })
        .where(eq(pulseSubscription.id, subIds[0]!));
    }
  });

  it("dispatches nothing when every backing subscription is disabled or paused", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    sendImage.mockClear();

    const inAnHour = new Date(Date.now() + 60 * 60 * 1000);
    await db
      .update(pulseSubscription)
      .set({ enabled: false })
      .where(eq(pulseSubscription.id, subIds[0]!));
    await db
      .update(pulseSubscription)
      .set({ pausedUntil: inAnHour })
      .where(eq(pulseSubscription.id, subIds[1]!));
    try {
      await dispatchPulse(pulseRow, new Date("2032-03-03T07:30:00Z"));
      expect(sendImage).not.toHaveBeenCalled();
    } finally {
      await db
        .update(pulseSubscription)
        .set({ enabled: true })
        .where(eq(pulseSubscription.id, subIds[0]!));
      await db
        .update(pulseSubscription)
        .set({ pausedUntil: null })
        .where(eq(pulseSubscription.id, subIds[1]!));
    }
  });

  it("a disabled pulse dispatches nothing", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    sendImage.mockClear();
    await dispatchPulse({ ...pulseRow, enabled: false }, new Date("2032-02-02T07:30:00Z"));
    expect(sendImage).not.toHaveBeenCalled();
  });

  it("a pulse with no active recipient channels dispatches nothing", async () => {
    const sendImage = vi.mocked(whatsapp.sendImage);
    sendImage.mockClear();

    await db.update(channel).set({ active: false }).where(inArray(channel.id, [chAId, chBId]));
    try {
      await dispatchPulse(pulseRow, new Date("2032-02-03T07:30:00Z"));
      expect(sendImage).not.toHaveBeenCalled();
    } finally {
      await db.update(channel).set({ active: true }).where(inArray(channel.id, [chAId, chBId]));
    }
  });
});

// ── Live job reconciliation (no restart needed) ───────────────────────────────

describe("scheduler job reconciliation under the flag", () => {
  const withFlag = async (fn: () => Promise<void>) => {
    const prev = process.env["PULSE_KEYED_DISPATCH"];
    process.env["PULSE_KEYED_DISPATCH"] = "true";
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env["PULSE_KEYED_DISPATCH"];
      else process.env["PULSE_KEYED_DISPATCH"] = prev;
      // Never leave a live cron job behind for the test pulse
      await (async () => {
        delete process.env["PULSE_KEYED_DISPATCH"];
        await reloadPulse(pulseRow.id); // flag off → cancel only
        if (prev !== undefined) process.env["PULSE_KEYED_DISPATCH"] = prev;
      })();
    }
  };

  it("reloadPulse registers a job for a schedulable pulse and removes it when disabled", async () => {
    await withFlag(async () => {
      await reloadPulse(pulseRow.id);
      expect(_testables.hasPulseJob(pulseRow.id)).toBe(true);

      // Disable the pulse → reload removes the live job
      await db.update(pulse).set({ enabled: false }).where(eq(pulse.id, pulseRow.id));
      try {
        await reloadPulse(pulseRow.id);
        expect(_testables.hasPulseJob(pulseRow.id)).toBe(false);
      } finally {
        await db.update(pulse).set({ enabled: true }).where(eq(pulse.id, pulseRow.id));
      }
    });
  });

  it("pausing/disabling the last enabled backing subscription unschedules the pulse; re-enabling reschedules it", async () => {
    await withFlag(async () => {
      await reloadPulse(pulseRow.id);
      expect(_testables.hasPulseJob(pulseRow.id)).toBe(true);

      // Disable BOTH backing subscriptions through the existing lifecycle
      // path — reloadSubscription must reconcile the pulse job away.
      await db
        .update(pulseSubscription)
        .set({ enabled: false })
        .where(inArray(pulseSubscription.id, subIds));
      try {
        await reloadSubscription(subIds[0]!);
        expect(_testables.hasPulseJob(pulseRow.id)).toBe(false);

        // Re-enable one → reconciliation brings the job back
        await db
          .update(pulseSubscription)
          .set({ enabled: true })
          .where(eq(pulseSubscription.id, subIds[0]!));
        await reloadSubscription(subIds[0]!);
        expect(_testables.hasPulseJob(pulseRow.id)).toBe(true);
      } finally {
        await db
          .update(pulseSubscription)
          .set({ enabled: true })
          .where(inArray(pulseSubscription.id, subIds));
      }
    });
  });

  it("under the flag, reloadSubscription does not register legacy per-subscription jobs", async () => {
    await withFlag(async () => {
      await reloadSubscription(subIds[0]!);
      expect(_testables.hasSubscriptionJob(subIds[0]!)).toBe(false);
    });
  });

  it("a pulse with no recipients is not schedulable", async () => {
    await withFlag(async () => {
      const removed = await db
        .delete(pulseRecipient)
        .where(eq(pulseRecipient.pulseId, pulseRow.id))
        .returning();
      try {
        await reloadPulse(pulseRow.id);
        expect(_testables.hasPulseJob(pulseRow.id)).toBe(false);
      } finally {
        await db
          .insert(pulseRecipient)
          .values(removed.map((r) => ({ pulseId: r.pulseId, channelId: r.channelId })));
      }
    });
  });
});

// ── Cutover flag ──────────────────────────────────────────────────────────────

describe("isPulseKeyedDispatchEnabled", () => {
  it("defaults off and flips with PULSE_KEYED_DISPATCH=true", () => {
    const prev = process.env["PULSE_KEYED_DISPATCH"];
    try {
      delete process.env["PULSE_KEYED_DISPATCH"];
      expect(isPulseKeyedDispatchEnabled()).toBe(false);
      process.env["PULSE_KEYED_DISPATCH"] = "true";
      expect(isPulseKeyedDispatchEnabled()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env["PULSE_KEYED_DISPATCH"];
      else process.env["PULSE_KEYED_DISPATCH"] = prev;
    }
  });
});
