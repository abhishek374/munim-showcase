/**
 * The visitor demo's guest rules, without a database: what a guest may do
 * (guestAccess), what a guest may see (scrubPii), the limits' settings
 * (demoConfig) and how the three Ask limits combine (reserveDemoQuestion on
 * in-process counters).
 */
import { afterEach, describe, expect, it } from "vitest";
import { guestAccess, guestEmail, isGuestEmail, scrubPii } from "./guest-access.js";
import {
  _setCounterStoreForTest,
  admitNewGuest,
  demoConfig,
  demoDay,
  demoQuestionsLeft,
  memoryCounterStore,
  reserveDemoQuestion,
} from "./guest-quota.js";

const refused = (method: string, path: string) => {
  const v = guestAccess(method, path);
  return v === "allow" ? null : v.body.code;
};

describe("guestAccess — a guest reads everything and writes nothing", () => {
  it.each([
    "/boards",
    "/boards/sales-hourly",
    "/boards/actions",
    "/actions/insights",
    "/pulses",
    "/pulses/3f1c2b7e-1111-4a4a-9b9b-222222222222",
    "/pulses/subscriptions",
    "/digest",
    "/digest/archive",
    "/semantic-layer/dictionary",
    "/semantic-layer/metric-requests",
    "/targets",
    "/v3/network/summary",
    "/capabilities",
    "/conversation",
    "/conversation/threads",
    "/cards",
  ])("GET %s is allowed", (path) => {
    expect(guestAccess("GET", path)).toBe("allow");
  });

  it.each([
    ["POST", "/boards"],
    ["PUT", "/boards/abc"],
    ["PATCH", "/boards/abc"],
    ["DELETE", "/boards/abc"],
    ["POST", "/boards/abc/cards"],
    ["POST", "/boards/abc/cards/x/refresh"],
    ["POST", "/boards/abc/pin"],
    ["POST", "/boards/suggest"],
    ["POST", "/pulses"],
    ["PATCH", "/pulses/abc"],
    ["POST", "/pulses/abc/test-send"],
    ["POST", "/pulses/abc/refresh"],
    ["PUT", "/pulses/abc/recipients"],
    ["POST", "/pulses/abc/subscribe"],
    ["DELETE", "/pulses/abc/subscribe"],
    ["POST", "/pulse-config"],
    ["POST", "/pulse-agent"],
    ["PATCH", "/targets"],
    ["POST", "/targets/bulk"],
    ["PATCH", "/semantic-layer/dictionary/abc"],
    ["POST", "/semantic-layer/metric-requests"],
    ["POST", "/ask/attachments"],
    ["POST", "/ask/resume"],
    ["POST", "/skills"],
    ["POST", "/skills/skillify"],
    ["PUT", "/conversation/memory"],
    ["DELETE", "/conversation/history"],
    ["POST", "/conversation/summarize"],
    ["PATCH", "/conversation/3f1c2b7e-1111-4a4a-9b9b-222222222222/title"],
    ["POST", "/digest/refresh"],
    ["POST", "/digest/cards/abc/resolve"],
    ["POST", "/actions/insights/explain"],
    ["POST", "/actions/insights/run"],
    ["POST", "/v3/snapshot-refresh"],
    ["POST", "/brand/refresh"],
  ])("%s %s is refused as a demo write", (method, path) => {
    expect(refused(method, path)).toBe("demo_read_only");
  });

  it("the account directory and the spend meter are not for guests", () => {
    expect(refused("GET", "/auth/users")).toBe("demo_read_only");
    expect(refused("GET", "/ask/ask/llm-usage")).toBe("demo_read_only");
  });

  it.each([
    ["GET", "/whatsapp/status"],
    ["GET", "/whatsapp/qr"],
    ["POST", "/whatsapp/start-qr"],
    ["GET", "/whatsapp/subscriptions"],
    ["GET", "/whatsapp/subscriptions/delivery-log"],
    ["GET", "/whatsapp-cloud/status"],
    ["GET", "/channels"],
    ["POST", "/channels"],
  ])("%s %s is 'coming soon' (WhatsApp)", (method, path) => {
    expect(refused(method, path)).toBe("demo_coming_soon");
  });

  it("the writes a visit needs are allowed: ask, start or open their own conversation, preview a card", () => {
    expect(guestAccess("POST", "/ask")).toBe("allow");
    expect(guestAccess("POST", "/ask/")).toBe("allow");
    expect(guestAccess("POST", "/conversation/threads")).toBe("allow");
    expect(guestAccess("POST", "/conversation/3f1c2b7e-1111-4a4a-9b9b-222222222222/resume")).toBe("allow");
    expect(guestAccess("POST", "/pulses/meta/live-available")).toBe("allow");
    expect(guestAccess("POST", "/pulses/meta/preview-model")).toBe("allow");
    // …and not a lookalike
    expect(refused("POST", "/conversation/not-a-uuid/resume")).toBe("demo_read_only");
    expect(refused("PUT", "/ask")).toBe("demo_read_only");
  });
});

describe("scrubPii — what a guest sees of real people", () => {
  it("masks teammates' emails, WhatsApp ids and phone numbers; keeps shapes and the guest's own address", () => {
    const own = guestEmail("AbCdEfGhIjKlMnOpQr");
    const out = scrubPii({
      ownerEmail: "founder@pilotstore.example",
      note: "ask ravi@example.in or call +91 98765 43210",
      recipients: [{ channelId: "c1", displayName: "Founder · test", waJid: "919876543210@s.whatsapp.net" }],
      group: "120363012345678901@g.us",
      me: own,
      revenue: 123456789,
      sku: "SKU-9876543210",
      nested: { phone: "9876543210", list: ["x@y.co"] },
    }) as Record<string, unknown>;
    expect(out["ownerEmail"]).toBe("a teammate");
    expect(out["note"]).toBe("ask a teammate or call hidden in the demo");
    expect((out["recipients"] as Record<string, unknown>[])[0]).toEqual({ channelId: "c1", displayName: "Founder · test", waJid: "hidden in the demo" });
    expect(out["group"]).toBe("hidden in the demo");
    expect(out["me"]).toBe(own);
    expect(out["revenue"]).toBe(123456789);
    expect(out["sku"]).toBe("SKU-9876543210");
    expect(out["nested"]).toEqual({ phone: "hidden in the demo", list: ["a teammate"] });
  });

  it("guest addresses are recognisable and cannot be a real mailbox", () => {
    expect(guestEmail("AbCdEfGhIjKlMnOpQr")).toMatch(/@demo-guest\.munim\.invalid$/);
    expect(isGuestEmail(guestEmail("AbCdEfGhIjKlMnOpQr"))).toBe(true);
    expect(isGuestEmail("someone@pilotstore.example")).toBe(false);
  });
});

describe("demoConfig — the env settings", () => {
  it("defaults: on, 5 per visitor, 15 per address, 20 a day, 24 h visits; the door is the check-up form", () => {
    const c = demoConfig({});
    expect(c).toMatchObject({ askOn: true, perVisitor: 5, perIp: 15, dailyTotal: 20, guestOn: true, ttlMs: 24 * 3_600_000 });
    expect(c.contactUrl).toBe("https://munim-d2c-web-prod.fly.dev/?utm_source=demo#request");
    expect(c.contactUrl).not.toMatch(/wa\.me|88001/);
    expect(demoConfig({ DEMO_CONTACT_URL: " https://example.com/x " }).contactUrl).toBe("https://example.com/x");
  });

  it("reads DEMO_ASK, DEMO_ASK_PER_VISITOR, DEMO_ASK_DAILY_TOTAL; ignores junk", () => {
    expect(demoConfig({ DEMO_ASK: "off" }).askOn).toBe(false);
    expect(demoConfig({ DEMO_ASK: "on" }).askOn).toBe(true);
    expect(demoConfig({ DEMO_ASK_PER_VISITOR: "3" })).toMatchObject({ perVisitor: 3, perIp: 9 });
    expect(demoConfig({ DEMO_ASK_DAILY_TOTAL: "40" }).dailyTotal).toBe(40);
    expect(demoConfig({ DEMO_ASK_DAILY_TOTAL: "lots" }).dailyTotal).toBe(20);
    expect(demoConfig({ DEMO_ASK_PER_VISITOR: "0" }).perVisitor).toBe(0);
    expect(demoConfig({ DEMO_GUEST: "off" }).guestOn).toBe(false);
  });

  it("a day is India's calendar day", () => {
    expect(demoDay(new Date("2026-10-05T19:00:00Z"))).toBe("2026-10-06");
    expect(demoDay(new Date("2026-10-05T18:00:00Z"))).toBe("2026-10-05");
  });
});

describe("reserveDemoQuestion — per visitor, per address, per day", () => {
  afterEach(() => _setCounterStoreForTest(undefined));
  const cfg = { ...demoConfig({}), perVisitor: 5, perIp: 8, dailyTotal: 12 };
  const now = new Date("2026-10-05T06:00:00Z");

  it("five per visitor, then refused; the refusal takes nothing from the address or the day", async () => {
    const store = memoryCounterStore();
    _setCounterStoreForTest(store);
    for (let i = 0; i < 5; i++) expect(await reserveDemoQuestion("visitorAAAAAAAAAAAAA", "1.1.1.1", cfg, now)).toEqual({ ok: true });
    expect(await reserveDemoQuestion("visitorAAAAAAAAAAAAA", "1.1.1.1", cfg, now)).toEqual({ ok: false, which: "visitor" });
    expect(await demoQuestionsLeft("visitorAAAAAAAAAAAAA", "1.1.1.1", cfg, now)).toBe(0);
    const day = demoDay(now);
    expect(store.counts.get(`demo:ask:${day}:all`)).toBe(5);
  });

  it("a visitor who clears the cookie is still held by the address", async () => {
    _setCounterStoreForTest(memoryCounterStore());
    for (let i = 0; i < 8; i++) {
      expect((await reserveDemoQuestion(`fresh-visitor-${String(i).padStart(4, "0")}xx`, "2.2.2.2", cfg, now)).ok).toBe(true);
    }
    expect(await reserveDemoQuestion("fresh-visitor-9999xx", "2.2.2.2", cfg, now)).toEqual({ ok: false, which: "address" });
    // another address is unaffected
    expect((await reserveDemoQuestion("fresh-visitor-9999xx", "3.3.3.3", cfg, now)).ok).toBe(true);
  });

  it("the demo's whole day stops at the daily total, and the next day starts again", async () => {
    _setCounterStoreForTest(memoryCounterStore());
    for (let i = 0; i < 12; i++) {
      expect((await reserveDemoQuestion(`visitor-${String(i).padStart(10, "0")}`, `10.0.0.${i}`, cfg, now)).ok).toBe(true);
    }
    expect(await reserveDemoQuestion("visitor-late00000000", "10.0.1.1", cfg, now)).toEqual({ ok: false, which: "daily" });
    const tomorrow = new Date(now.getTime() + 24 * 3_600_000);
    expect((await reserveDemoQuestion("visitor-late00000000", "10.0.1.1", cfg, tomorrow)).ok).toBe(true);
  });

  it("new guest visitors are capped per address and per day", async () => {
    _setCounterStoreForTest(memoryCounterStore());
    const c = { ...cfg, guestsPerIp: 2, guestsPerDay: 3 };
    expect(await admitNewGuest("9.9.9.9", c, now)).toBe(true);
    expect(await admitNewGuest("9.9.9.9", c, now)).toBe(true);
    expect(await admitNewGuest("9.9.9.9", c, now)).toBe(false);
    expect(await admitNewGuest("8.8.8.8", c, now)).toBe(true);
    expect(await admitNewGuest("7.7.7.7", c, now)).toBe(false);
  });
});
