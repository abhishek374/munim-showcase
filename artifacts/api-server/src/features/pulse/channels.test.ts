/**
 * Pulse delivery refactor tests — channel CRUD, suggestion ranking,
 * activation/deactivation restore, dispatch sequencing constants, and
 * route-ordering invariants.
 *
 * DB-backed tests use throwaway JIDs and clean up after themselves.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { asc, eq, inArray } from "drizzle-orm";
import {
  db,
  channel,
  pulseSubscription,
  pulseDeliveryLog,
  users,
  type Channel,
  type PulseSubscription,
} from "@workspace/db";
import channelsRouter from "./routes/channels.js";
import subscriptionsRouter from "./routes/subscriptions.js";
import { rankChannels, suggestTimes, timeToCron, cronToTime, pulseTags } from "./suggestions.js";
import {
  anchorPriority,
  claimDispatch,
  recoverStaleClaims,
  dispatchSubscription,
  sendNow,
  verifyChannelAuthorization,
  _testables,
} from "./scheduler.js";
import whatsappRouter from "../whatsapp/routes.js";
import { ensureDeliverySchema } from "../../lib/ensure-schema.js";
import {
  deactivatePulseSubscriptions,
  reactivatePulseSubscriptions,
  reportTypeForRegistryId,
} from "./subscription-lifecycle.js";

const TEST_PREFIX = "test-refactor-";
const TEST_JID_1 = `${TEST_PREFIX}111@g.us`;
const TEST_JID_2 = `${TEST_PREFIX}222@g.us`;
const TEST_JID_3 = `${TEST_PREFIX}333@g.us`;
const TEST_REPORT = "R5_STOCK_CASH";

// Routes now read req.session.userId (WhatsApp connections are per-user).
// These tests exercise the routers directly (no express-session middleware,
// same as before this feature), so a tiny fake-session middleware stands in
// for it — resolved once to a REAL existing user id (the founder, in every
// database this runs against) so FK-constrained ownerUserId columns are valid.
let TEST_USER_ID: string;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: TEST_USER_ID };
    next();
  });
  app.use("/channels", channelsRouter);
  app.use("/subscriptions", subscriptionsRouter);
  app.use("/whatsapp", whatsappRouter);
  return app;
}

async function cleanupTestRows() {
  // Delivery logs first (FK to subscription), then subscriptions (FK to
  // channel). Delete by targetJid too — force deregistration nulls channelId,
  // so channel-keyed cleanup alone would leave orphaned rows for the next run.
  const jids = [TEST_JID_1, TEST_JID_2, TEST_JID_3];
  const testSubs = await db
    .select({ id: pulseSubscription.id })
    .from(pulseSubscription)
    .where(inArray(pulseSubscription.targetJid, jids));
  const subIds = testSubs.map((s) => s.id);
  if (subIds.length > 0) {
    await db.delete(pulseDeliveryLog).where(inArray(pulseDeliveryLog.subscriptionId, subIds));
  }
  await db.delete(pulseSubscription).where(inArray(pulseSubscription.targetJid, jids));
  const testChannels = await db
    .select({ id: channel.id })
    .from(channel)
    .where(inArray(channel.waJid, jids));
  const ids = testChannels.map((c) => c.id);
  if (ids.length > 0) {
    await db.delete(pulseSubscription).where(inArray(pulseSubscription.channelId, ids));
    await db.delete(channel).where(inArray(channel.id, ids));
  }
}

beforeAll(async () => {
  const [existing] = await db.select({ id: users.id }).from(users).orderBy(asc(users.createdAt)).limit(1);
  if (!existing) throw new Error("No user rows exist — cannot resolve a test owner user id");
  TEST_USER_ID = existing.id;
});
beforeAll(cleanupTestRows);
afterAll(cleanupTestRows);

// ── Channel CRUD ──────────────────────────────────────────────────────────────

describe("channel CRUD", () => {
  it("rejects registration without required fields", async () => {
    const res = await request(makeApp()).post("/channels").send({ waJid: TEST_JID_1 });
    expect(res.status).toBe(400);
  });

  it("rejects an invalid function tag", async () => {
    const res = await request(makeApp())
      .post("/channels")
      .send({ waJid: TEST_JID_1, displayName: "X", functionTag: "bogus" });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("functionTag");
  });

  it("registers, lists, edits, and prevents duplicate registration", async () => {
    const app = makeApp();

    const created = await request(app)
      .post("/channels")
      .send({ waJid: TEST_JID_1, displayName: "Ops Test", functionTag: "ops", owner: "Asha" });
    expect(created.status).toBe(201);
    expect(created.body.displayName).toBe("Ops Test");

    const dupe = await request(app)
      .post("/channels")
      .send({ waJid: TEST_JID_1, displayName: "Again", functionTag: "ops" });
    expect(dupe.status).toBe(409);

    const list = await request(app).get("/channels");
    expect(list.status).toBe(200);
    const mine = list.body.find((c: Channel) => c.waJid === TEST_JID_1);
    expect(mine).toBeDefined();
    expect(mine.activeSubscriptions).toBe(0);
    expect(mine.lastDelivered).toBeNull();

    const edited = await request(app)
      .patch(`/channels/${created.body.id}`)
      .send({ displayName: "Ops Renamed", functionTag: "inventory" });
    expect(edited.status).toBe(200);
    expect(edited.body.displayName).toBe("Ops Renamed");
    expect(edited.body.functionTag).toBe("inventory");
  });

  it("warns on deregister when active subscriptions exist, deletes with force", async () => {
    const app = makeApp();

    const created = await request(app)
      .post("/channels")
      .send({ waJid: TEST_JID_2, displayName: "Finance Test", functionTag: "finance" });
    expect(created.status).toBe(201);
    const channelId = created.body.id;

    // Attach a subscription directly
    await db.insert(pulseSubscription).values({
      reportType: TEST_REPORT,
      channelId,
      targetJid: TEST_JID_2,
      scope: "network",
      scheduleCron: "0 8 * * 2,5",
      sendTime: "08:00",
      days: "2,5",
    });

    const blocked = await request(app).delete(`/channels/${channelId}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.activeSubscriptions).toBe(1);

    const forced = await request(app).delete(`/channels/${channelId}?force=true`);
    expect(forced.status).toBe(200);
    expect(forced.body.disabledSubscriptions).toBe(1);

    // Subscription preserved but disabled
    const subs = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.targetJid, TEST_JID_2));
    expect(subs.length).toBe(1);
    expect(subs[0]!.enabled).toBe(false);
  });
});

// ── Registered-channel-only subscription creation ─────────────────────────────

describe("subscription creation requires a registered channel", () => {
  let ch: Channel;

  beforeAll(async () => {
    const [created] = await db
      .insert(channel)
      .values({ waJid: TEST_JID_3, displayName: "Binding Test", functionTag: "ops" })
      .returning();
    ch = created!;
  });

  it("rejects creation without channelId (legacy raw-target path is retired)", async () => {
    const res = await request(makeApp()).post("/subscriptions").send({
      reportType: TEST_REPORT,
      targetJid: "5555555555@g.us",
      scope: "network",
      scheduleCron: "0 8 * * *",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("channelId is required");
  });

  it("rejects an unknown channel id", async () => {
    const res = await request(makeApp()).post("/subscriptions").send({
      reportType: TEST_REPORT,
      channelId: "00000000-0000-0000-0000-000000000000",
      scope: "network",
      scheduleCron: "0 8 * * *",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Unknown channel");
  });

  it("rejects a targetJid that does not match the channel's registered JID", async () => {
    const res = await request(makeApp()).post("/subscriptions").send({
      reportType: TEST_REPORT,
      channelId: ch.id,
      targetJid: "9999999999@g.us", // attacker-controlled JID paired with a real channel
      scope: "network",
      scheduleCron: "0 8 * * *",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("does not match");

    // Nothing was created
    const rows = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.targetJid, "9999999999@g.us"));
    expect(rows.length).toBe(0);
  });

  it("resolves targetJid server-side from the channel and dedupes on conflict", async () => {
    const created = await request(makeApp()).post("/subscriptions").send({
      reportType: TEST_REPORT,
      channelId: ch.id,
      scope: "network",
      scheduleCron: "0 8 * * *",
    });
    expect(created.status).toBe(201);
    expect(created.body.targetJid).toBe(TEST_JID_3); // from the channel, not the client
    expect(created.body.channelId).toBe(ch.id);

    const dupe = await request(makeApp()).post("/subscriptions").send({
      reportType: TEST_REPORT,
      channelId: ch.id,
      scope: "network",
      scheduleCron: "0 9 * * *",
    });
    expect(dupe.status).toBe(409);
  });

  it("rejects creation against a deactivated channel", async () => {
    await db.update(channel).set({ active: false }).where(eq(channel.id, ch.id));
    const res = await request(makeApp()).post("/subscriptions").send({
      reportType: "R4_WEEKLY",
      channelId: ch.id,
      scope: "network",
      scheduleCron: "0 8 * * 1",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("deactivated");
    await db.update(channel).set({ active: true }).where(eq(channel.id, ch.id));
  });
});

// ── Activation refuses deactivated channels ───────────────────────────────────

describe("activation requires active channels", () => {
  it("rejects /subscriptions/activate for a deactivated channel", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}inactive@g.us`,
        displayName: "Inactive Test",
        functionTag: "ops",
        active: false,
      })
      .returning();

    try {
      const res = await request(makeApp()).post("/subscriptions/activate").send({
        reportType: "R1_MORNING",
        channelIds: [ch!.id],
        time: "09:30",
        days: "*",
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("deactivated");

      // No subscription was created or reactivated
      const subs = await db
        .select()
        .from(pulseSubscription)
        .where(eq(pulseSubscription.channelId, ch!.id));
      expect(subs.length).toBe(0);
    } finally {
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });

  it("scheduler skips dispatch when the linked channel has been deactivated", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}dispatch-inactive@g.us`,
        displayName: "Dispatch Inactive",
        functionTag: "ops",
        active: false,
      })
      .returning();
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: "R1_MORNING",
        channelId: ch!.id,
        targetJid: ch!.waJid,
        scope: "network",
        scheduleCron: "0 9 * * *",
        sendTime: "09:00",
        days: "*",
      })
      .returning();

    try {
      const slot = new Date("2031-01-01T09:00:00Z");
      await dispatchSubscription(sub!, slot);

      // Dispatch returned before claiming/rendering/sending — no log rows
      const logs = await db
        .select()
        .from(pulseDeliveryLog)
        .where(eq(pulseDeliveryLog.subscriptionId, sub!.id));
      expect(logs.length).toBe(0);
    } finally {
      await db.delete(pulseDeliveryLog).where(eq(pulseDeliveryLog.subscriptionId, sub!.id));
      await db.delete(pulseSubscription).where(eq(pulseSubscription.id, sub!.id));
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });
});

// ── Channel authorization is never bypassable ─────────────────────────────────

describe("channel authorization on manual/inbound send paths", () => {
  it("verifyChannelAuthorization rejects legacy subscriptions with no channel link", async () => {
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: TEST_REPORT,
        targetJid: TEST_JID_1,
        scope: "network",
        scheduleCron: "0 9 * * *",
      })
      .returning();
    try {
      const auth = await verifyChannelAuthorization(sub!);
      expect(auth.ok).toBe(false);
      if (!auth.ok) expect(auth.reason).toContain("not linked");
      // sendNow (the SEND NOW command path) must refuse outright
      await expect(sendNow(sub!.id)).rejects.toThrow(/Cannot send/);
    } finally {
      await db.delete(pulseSubscription).where(eq(pulseSubscription.id, sub!.id));
    }
  });

  it("sendNow refuses when the linked channel has been deactivated", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}sendnow-inactive@g.us`,
        displayName: "SendNow Inactive",
        functionTag: "ops",
        active: false,
      })
      .returning();
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: TEST_REPORT,
        channelId: ch!.id,
        targetJid: ch!.waJid,
        scope: "network",
        scheduleCron: "0 9 * * *",
      })
      .returning();
    try {
      await expect(sendNow(sub!.id)).rejects.toThrow(/deactivated/);
    } finally {
      await db.delete(pulseSubscription).where(eq(pulseSubscription.id, sub!.id));
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });

  it("sendNow refuses after a force-deregistration unlinked the subscription", async () => {
    // Force-deregistering a channel nulls channelId on its subscriptions —
    // simulate that end state directly.
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: TEST_REPORT,
        targetJid: `${TEST_PREFIX}force-dereg@g.us`,
        scope: "network",
        scheduleCron: "0 9 * * *",
        channelId: null,
        enabled: false,
      })
      .returning();
    try {
      await expect(sendNow(sub!.id)).rejects.toThrow(/Cannot send/);
    } finally {
      await db.delete(pulseSubscription).where(eq(pulseSubscription.id, sub!.id));
    }
  });
});

describe("POST /whatsapp/send-report requires a registered active channel", () => {
  it("rejects a raw unregistered group JID", async () => {
    const res = await request(makeApp()).post("/whatsapp/send-report").send({
      reportType: "founder",
      to: `${TEST_PREFIX}unregistered@g.us`,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("not a registered active channel");
  });

  it("rejects a raw phone number that is not a registered channel", async () => {
    const res = await request(makeApp()).post("/whatsapp/send-report").send({
      reportType: "founder",
      to: "919999888877",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("not a registered active channel");
  });

  it("rejects a deactivated channel by id", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}sendreport-inactive@g.us`,
        displayName: "SendReport Inactive",
        functionTag: "ops",
        active: false,
      })
      .returning();
    try {
      const res = await request(makeApp()).post("/whatsapp/send-report").send({
        reportType: "founder",
        channelId: ch!.id,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("deactivated");
    } finally {
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });

  it("accepts an active registered channel (fails later only on connection)", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}sendreport-active@g.us`,
        displayName: "SendReport Active",
        functionTag: "ops",
        active: true,
        ownerUserId: TEST_USER_ID,
      })
      .returning();
    try {
      const res = await request(makeApp()).post("/whatsapp/send-report").send({
        reportType: "founder",
        channelId: ch!.id,
      });
      // Channel resolution passed; the request only fails afterwards because
      // WhatsApp isn't connected in the test environment.
      expect(res.status).toBe(503);
      expect(res.body.error).toContain("not connected");
    } finally {
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });

  it("accepts any registry pulse id (e.g. R5) for manual send — no founder/manager allowlist", async () => {
    const [ch] = await db
      .insert(channel)
      .values({
        waJid: `${TEST_PREFIX}sendreport-r5@g.us`,
        displayName: "SendReport R5",
        functionTag: "inventory",
        active: true,
        ownerUserId: TEST_USER_ID,
      })
      .returning();
    try {
      const res = await request(makeApp()).post("/whatsapp/send-report").send({
        reportType: "R5",
        channelId: ch!.id,
      });
      // Registry id validation and channel resolution passed; only the
      // missing WhatsApp connection stops the send in the test environment.
      expect(res.status).toBe(503);
      expect(res.body.error).toContain("not connected");
    } finally {
      await db.delete(channel).where(eq(channel.id, ch!.id));
    }
  });

  it("rejects an unknown reportType cleanly with the list of valid registry ids", async () => {
    const res = await request(makeApp()).post("/whatsapp/send-report").send({
      reportType: "R999",
      to: `${TEST_PREFIX}whatever@g.us`,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("registry pulse id");
    expect(res.body.error).toContain("R1");
  });
});

// ── Startup schema guard (upgrade path) ───────────────────────────────────────

describe("ensureDeliverySchema", () => {
  it("is idempotent and leaves the claim index in place", async () => {
    // Runs the full upgrade DDL against the current database twice — every
    // statement is IF NOT EXISTS, so this exercises the deployed-upgrade path
    // without touching existing data.
    await ensureDeliverySchema();
    await ensureDeliverySchema();

    const { pool } = await import("@workspace/db");
    const idx = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'pulse_delivery_log' AND indexname = 'delivery_claim_unique'`,
    );
    expect(idx.rows.length).toBe(1);
    const tbl = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'pulse_subscription' AND column_name IN ('channel_id','send_time','days')`,
    );
    expect(tbl.rows.length).toBe(3);
  });
});

// ── Durable dispatch claim (restart-safe idempotency) ─────────────────────────

describe("dispatch claim idempotency", () => {
  let subId: string;
  let chId: string;

  beforeAll(async () => {
    const [ch] = await db
      .insert(channel)
      .values({ waJid: `${TEST_PREFIX}claim@g.us`, displayName: "Claim Test", functionTag: "ops" })
      .onConflictDoNothing()
      .returning();
    chId = ch?.id ?? (await db.select().from(channel).where(eq(channel.waJid, `${TEST_PREFIX}claim@g.us`)))[0]!.id;
    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: "R1_MORNING",
        channelId: chId,
        targetJid: `${TEST_PREFIX}claim@g.us`,
        scope: "network",
        scheduleCron: "0 9 * * *",
        sendTime: "09:00",
        days: "*",
        enabled: false, // never dispatched by the real scheduler
      })
      .returning();
    subId = sub!.id;
  });

  afterAll(async () => {
    await db.delete(pulseDeliveryLog).where(eq(pulseDeliveryLog.subscriptionId, subId));
    await db.delete(pulseSubscription).where(eq(pulseSubscription.id, subId));
    await db.delete(channel).where(eq(channel.id, chId));
  });

  it("only one of two concurrent claims for the same slot wins", async () => {
    const slot = new Date("2030-01-01T09:00:00Z");
    const [a, b] = await Promise.all([
      claimDispatch(subId, slot, "hash-a"),
      claimDispatch(subId, slot, "hash-a"),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners.length).toBe(1);
  });

  it("a claim resolved as 'sent' keeps the slot closed; 'failed' reopens it", async () => {
    const slot = new Date("2030-01-02T09:00:00Z");
    const first = await claimDispatch(subId, slot, "hash-b");
    expect(first).toBeTruthy();

    // While "sending", the slot is closed
    expect(await claimDispatch(subId, slot, "hash-b")).toBeNull();

    // Resolve as sent → still closed (restart cannot resend)
    await db
      .update(pulseDeliveryLog)
      .set({ status: "sent", sentAt: new Date() })
      .where(eq(pulseDeliveryLog.id, first!));
    expect(await claimDispatch(subId, slot, "hash-b")).toBeNull();

    // A different slot with a failed outcome reopens for retry
    const slot2 = new Date("2030-01-03T09:00:00Z");
    const c1 = await claimDispatch(subId, slot2, "hash-c");
    await db
      .update(pulseDeliveryLog)
      .set({ status: "failed", reason: "test" })
      .where(eq(pulseDeliveryLog.id, c1!));
    expect(await claimDispatch(subId, slot2, "hash-c")).toBeTruthy();
  });

  it("recoverStaleClaims marks crashed 'sending' rows as 'unknown' and keeps the slot closed", async () => {
    const slot = new Date("2030-01-04T09:00:00Z");
    const claim = await claimDispatch(subId, slot, "hash-d");
    expect(claim).toBeTruthy();

    // Simulate a restart with the claim still in "sending"
    const recovered = await recoverStaleClaims();
    expect(recovered).toBeGreaterThanOrEqual(1);

    const [row] = await db
      .select()
      .from(pulseDeliveryLog)
      .where(eq(pulseDeliveryLog.id, claim!));
    expect(row!.status).toBe("unknown");

    // Slot remains claimed — uncertain outcomes are never auto-retried
    expect(await claimDispatch(subId, slot, "hash-d")).toBeNull();
  });
});

// ── Suggestion ranking ────────────────────────────────────────────────────────

describe("suggestion ranking", () => {
  const mkChannel = (id: string, tag: string): Channel => ({
    id,
    clientId: "default",
    waJid: `${id}@g.us`,
    displayName: id,
    functionTag: tag,
    owner: "admin",
    ownerUserId: null,
    visibility: "private",
    memberCount: 5,
    active: true,
    registeredAt: new Date(),
    registeredBy: "admin",
    isAdminNotificationChannel: false,
  });

  it("derives inventory + finance tags for the stock & cash pulse", () => {
    const tags = pulseTags("R5_STOCK_CASH", ["inventory_snapshot"]);
    expect(tags.has("inventory")).toBe(true);
    expect(tags.has("finance")).toBe(true);
  });

  it("pre-checks at most 2 channels, tag overlap first, with stated reasons", () => {
    const channels = [
      mkChannel("c-ops", "ops"),
      mkChannel("c-inv", "inventory"),
      mkChannel("c-fin", "finance"),
      mkChannel("c-sales", "sales"),
    ];
    const ranked = rankChannels({
      reportType: "R5_STOCK_CASH",
      cadence: "bi-weekly",
      metricTables: ["inventory_snapshot"],
      channels,
      subscriptions: [],
    });

    const suggested = ranked.filter((r) => r.suggested);
    expect(suggested.length).toBe(2);
    for (const s of suggested) {
      expect(s.reason).toBeTruthy();
    }
    // Tag-overlap channels (inventory, finance) outrank sales/ops
    const suggestedIds = suggested.map((s) => s.channelId);
    expect(suggestedIds).toContain("c-inv");
    expect(suggestedIds).toContain("c-fin");
  });

  it("never marks unsuggested channels and is deterministic", () => {
    const channels = [mkChannel("c-sales", "sales")];
    const a = rankChannels({
      reportType: "R5_STOCK_CASH",
      cadence: "bi-weekly",
      metricTables: ["inventory_snapshot"],
      channels,
      subscriptions: [],
    });
    const b = rankChannels({
      reportType: "R5_STOCK_CASH",
      cadence: "bi-weekly",
      metricTables: ["inventory_snapshot"],
      channels,
      subscriptions: [],
    });
    expect(a).toEqual(b);
    expect(a[0]!.suggested).toBe(false);
    expect(a[0]!.reason).toBeNull();
  });
});

// ── Time suggestions & cron conversion ────────────────────────────────────────

describe("time suggestions", () => {
  it("suggests store-open − 30 min for daily pulses", () => {
    const t = suggestTimes({ cadence: "daily", subscriptions: [] });
    expect(t.primary.time).toBe("09:30");
    expect(t.primary.reason).toBe("before store open");
  });

  it("uses the channel's modal send time for non-daily pulses", () => {
    const subs = [
      { channelId: "c1", enabled: true, sendTime: "08:00" },
      { channelId: "c1", enabled: true, sendTime: "08:00" },
      { channelId: "c1", enabled: true, sendTime: "18:00" },
    ] as unknown as PulseSubscription[];
    const t = suggestTimes({ cadence: "weekly", channelId: "c1", subscriptions: subs });
    expect(t.primary.time).toBe("08:00");
    expect(t.primary.reason).toBe("matches your other reports");
  });

  it("falls back to the cadence default with no fabricated reason", () => {
    const t = suggestTimes({ cadence: "weekly", subscriptions: [] });
    expect(t.primary.time).toBe("08:00");
    expect(t.primary.reason).toBeNull();
  });

  it("round-trips HH:MM + days through cron", () => {
    const cron = timeToCron("09:30", "1,5");
    expect(cron).toBe("30 9 * * 1,5");
    expect(cronToTime(cron)).toEqual({ time: "09:30", days: "1,5" });
    expect(cronToTime(timeToCron("07:00", "*"))).toEqual({ time: "07:00", days: "*" });
  });
});

// ── Activation / deactivation restore ─────────────────────────────────────────

describe("pulse activation lifecycle", () => {
  it("maps registry ids to reportType codes", () => {
    expect(reportTypeForRegistryId("R1")).toBe("R1_MORNING");
    expect(reportTypeForRegistryId("R5")).toBe("R5_STOCK_CASH");
    // Registry-derived codes: every registry entry is schedulable now.
    expect(reportTypeForRegistryId("R6")).toBe("R6_DROP_PERFORMANCE");
  });

  it("deactivation preserves rows; reactivation restores channel-linked ones", async () => {
    // Seed a channel + enabled subscription
    const [ch] = await db
      .insert(channel)
      .values({ waJid: TEST_JID_1 + ".lifecycle", displayName: "LC", functionTag: "ops" })
      .onConflictDoNothing()
      .returning();
    const chId = ch?.id ?? (await db.select().from(channel).where(eq(channel.waJid, TEST_JID_1 + ".lifecycle")))[0]!.id;

    const [sub] = await db
      .insert(pulseSubscription)
      .values({
        reportType: "R4_WEEKLY",
        channelId: chId,
        targetJid: TEST_JID_1 + ".lifecycle",
        scope: "network",
        scheduleCron: "0 8 * * 1",
        sendTime: "08:00",
        days: "1",
      })
      .returning();

    try {
      const deactivated = await deactivatePulseSubscriptions("R4_WEEKLY");
      expect(deactivated).toBeGreaterThanOrEqual(1);

      const [afterOff] = await db
        .select()
        .from(pulseSubscription)
        .where(eq(pulseSubscription.id, sub!.id));
      expect(afterOff!.enabled).toBe(false);
      // Audience preserved
      expect(afterOff!.channelId).toBe(chId);
      expect(afterOff!.sendTime).toBe("08:00");

      const restored = await reactivatePulseSubscriptions("R4_WEEKLY");
      expect(restored).toBeGreaterThanOrEqual(1);

      const [afterOn] = await db
        .select()
        .from(pulseSubscription)
        .where(eq(pulseSubscription.id, sub!.id));
      expect(afterOn!.enabled).toBe(true);
      expect(afterOn!.sendTime).toBe("08:00");
      expect(afterOn!.days).toBe("1");
    } finally {
      await db.delete(pulseSubscription).where(eq(pulseSubscription.id, sub!.id));
      await db.delete(channel).where(eq(channel.id, chId));
    }
  });
});

// ── Previously unschedulable pulse — full subscription smoke path ────────────
// R6 (Drop Performance) had no reportType code before registry-derived
// mapping. This exercises suggestions → activate → for-pulse → deactivate for
// its derived code, proving a registry entry is schedulable with no allowlist.

describe("previously unschedulable pulse (R6) subscription smoke path", () => {
  const R6_CODE = "R6_DROP_PERFORMANCE";
  const SMOKE_JID = `${TEST_PREFIX}r6smoke@g.us`;
  let chId: string;

  beforeAll(async () => {
    const [ch] = await db
      .insert(channel)
      .values({ waJid: SMOKE_JID, displayName: "R6 Smoke", functionTag: "inventory" })
      .returning();
    chId = ch!.id;
  });

  afterAll(async () => {
    const subs = await db
      .select({ id: pulseSubscription.id })
      .from(pulseSubscription)
      .where(eq(pulseSubscription.channelId, chId));
    const ids = subs.map((s) => s.id);
    if (ids.length > 0) {
      await db.delete(pulseDeliveryLog).where(inArray(pulseDeliveryLog.subscriptionId, ids));
    }
    await db.delete(pulseSubscription).where(eq(pulseSubscription.channelId, chId));
    await db.delete(channel).where(eq(channel.id, chId));
  });

  it("suggestions endpoint ranks channels for the derived code (registry cadence + tables)", async () => {
    const res = await request(makeApp()).get(`/subscriptions/suggestions?reportType=${R6_CODE}`);
    expect(res.status).toBe(200);
    expect(res.body.reportType).toBe(R6_CODE);
    // Cadence must come from the registry entry, not a "daily" fallback —
    // proof the derived code resolves to R6's registry spec.
    expect(res.body.cadence).toBe("post-event");
    const ours = res.body.channels.find((c: { channelId: string }) => c.channelId === chId);
    expect(ours).toBeTruthy();
  });

  it("activates a subscription, lists it via for-pulse, and deactivates it", async () => {
    const app = makeApp();

    const activated = await request(app)
      .post("/subscriptions/activate")
      .send({ reportType: R6_CODE, channelIds: [chId], time: "08:30", days: "2,5" });
    expect(activated.status).toBe(201);
    expect(activated.body.subscriptions).toHaveLength(1);
    const sub = activated.body.subscriptions[0];
    expect(sub.reportType).toBe(R6_CODE);
    expect(sub.targetJid).toBe(SMOKE_JID); // resolved from the channel
    expect(sub.enabled).toBe(true);
    expect(sub.scheduleCron).toBe("30 8 * * 2,5");

    const forPulse = await request(app).get(`/subscriptions/for-pulse?reportType=${R6_CODE}`);
    expect(forPulse.status).toBe(200);
    expect(forPulse.body.some((r: { channelId: string }) => r.channelId === chId)).toBe(true);

    const deactivated = await request(app)
      .post("/subscriptions/deactivate")
      .send({ reportType: R6_CODE });
    expect(deactivated.status).toBe(200);
    expect(deactivated.body.deactivated).toBeGreaterThanOrEqual(1);

    const [row] = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.channelId, chId));
    expect(row!.enabled).toBe(false);
  });

  it("scheduler resolves the derived code to R6's registry priority (no UNKNOWN fallback)", () => {
    expect(anchorPriority(R6_CODE)).toBe(4); // R6 priorityOrder in the registry
    expect(anchorPriority(R6_CODE)).not.toBe(99);
  });
});

// ── Dispatch sequencing ───────────────────────────────────────────────────────

describe("dispatch sequencing", () => {
  it("orders the morning brief (anchor) before stock & cash", () => {
    expect(anchorPriority("R1_MORNING")).toBeLessThan(anchorPriority("R5_STOCK_CASH"));
    expect(anchorPriority("R1_MORNING")).toBeLessThan(anchorPriority("R4_WEEKLY"));
    expect(anchorPriority("UNKNOWN")).toBe(99);
  });

  it("keeps jitter within ±90s and spacing within 5–15s", () => {
    expect(_testables.JITTER_MS).toBe(90_000);
    for (let i = 0; i < 200; i++) {
      const j = _testables.jitterMs();
      expect(Math.abs(j)).toBeLessThanOrEqual(_testables.JITTER_MS);
      const s = _testables.sequenceSpacingMs();
      expect(s).toBeGreaterThanOrEqual(_testables.SEQUENCE_SPACING_MIN_MS);
      expect(s).toBeLessThanOrEqual(_testables.SEQUENCE_SPACING_MAX_MS);
    }
  });
});

// ── Route ordering invariants ─────────────────────────────────────────────────

describe("route ordering", () => {
  function routePaths(router: { stack: Array<{ route?: { path: string } }> }): string[] {
    return router.stack.filter((l) => l.route).map((l) => l.route!.path);
  }

  it("registers static subscription routes before /:id routes", () => {
    const paths = routePaths(subscriptionsRouter as never);
    for (const staticPath of ["/matrix", "/suggestions", "/activate", "/deactivate", "/for-pulse", "/delivery-log"]) {
      const staticIdx = paths.indexOf(staticPath);
      const dynIdx = paths.findIndex((p) => p.startsWith("/:id"));
      expect(staticIdx, `${staticPath} must be registered`).toBeGreaterThanOrEqual(0);
      expect(staticIdx, `${staticPath} must precede /:id routes`).toBeLessThan(
        dynIdx === -1 ? Infinity : dynIdx,
      );
    }
  });

  it("registers /available-groups before /:id channel routes", () => {
    const paths = routePaths(channelsRouter as never);
    const avail = paths.indexOf("/available-groups");
    const dyn = paths.findIndex((p) => p.startsWith("/:id"));
    expect(avail).toBeGreaterThanOrEqual(0);
    if (dyn !== -1) expect(avail).toBeLessThan(dyn);
  });
});
