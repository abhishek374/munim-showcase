/**
 * POST /api/whatsapp-cloud/link — d2c links a number its WhatsApp page verified.
 * An in-memory LinkStore stands in for Postgres and a fake replaces the WhatsApp
 * send, so this suite needs no DATABASE_URL, sends nothing and spends nothing.
 *
 * Proves: the token (shared vector with d2c, domain-separated from sign-in, bad
 * secret 401, unset secret 404, single use), link -> identity for the right user
 * and brand (member or WhatsApp-only), the "connected" reply only on a change,
 * unlink -> disabled (not deleted), and that a number linked from brand A can be
 * neither re-linked nor unlinked from brand B.
 */
import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkLinkToken, signLinkToken, type WaLinkPayload } from "./link-token.js";
import { sendConnectedReply, whatsappCloudLinkRouter } from "./link-routes.js";
import { DEMO_BRAND_ID } from "../../lib/brand-context.js";
import { _resetInboundExchangesForTest, markConnectedSent, openInboundExchange } from "../../lib/delivery-gate.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { brandGreeting, buildGreeting, DEFAULT_AREAS, GENERIC_EXAMPLES } from "./welcome.js";
import { capabilityAreas } from "../ask/capability-honesty.js";
import { parseCapabilities } from "../../lib/capabilities.js";
import { runWithBrand } from "../../lib/brand-context.js";
import { setFreshness } from "../../lib/freshness.js";
import { whatsappOnlyEmail, type LinkStore } from "./link-service.js";

const SECRET = "shared-sso-secret";
const BOARD = "https://munim-dev.fly.dev";
const NOW = 1_780_000_000_000;

// ── The shared vector: d2c's whatsapp-link.test.ts carries the same three lines ──
const VECTOR_PAYLOAD: WaLinkPayload = {
  v: 1,
  iss: "munim-d2c",
  typ: "wa-link",
  aud: "https://board.example",
  org_id: "org_1",
  brand_id: "t_pilot",
  action: "link",
  phone: "910000000003",
  label: "Sanchit",
  member: null,
  iat: 1780000000,
  exp: 1780000060,
  nonce: "nonce-0123456789",
};
const VECTOR_SECRET = "vector-secret";
const VECTOR_TOKEN =
  "eyJ2IjoxLCJpc3MiOiJtdW5pbS1kMmMiLCJ0eXAiOiJ3YS1saW5rIiwiYXVkIjoiaHR0cHM6Ly9ib2FyZC5leGFtcGxlIiwib3JnX2lkIjoib3JnXzEiLCJicmFuZF9pZCI6InRfZ29vZGd1ZGkiLCJhY3Rpb24iOiJsaW5rIiwicGhvbmUiOiI5MTk4MTg5Nzk1MDgiLCJsYWJlbCI6IlNhbmNoaXQiLCJtZW1iZXIiOm51bGwsImlhdCI6MTc4MDAwMDAwMCwiZXhwIjoxNzgwMDAwMDYwLCJub25jZSI6Im5vbmNlLTAxMjM0NTY3ODkifQ.JwpsJsU4ckxhTxIrpFZwtWs1KX0Cl5h6Bnx8lHaV6ag";

// ── In-memory store ──────────────────────────────────────────────────────────
interface Identity { id: string; userId: string; phone: string; enabled: boolean; label: string | null; createdBy: string }
function memoryStore() {
  const nonces = new Set<string>();
  const users = new Map<string, { email: string; brandId: string | null }>();
  const identities: Identity[] = [];
  let n = 0;
  const store: LinkStore = {
    async consumeNonce(nonce) {
      if (nonces.has(nonce)) return false;
      nonces.add(nonce);
      return true;
    },
    async upsertUserByEmail(email) {
      for (const [id, u] of users) if (u.email === email) return id;
      const id = `user-${++n}`;
      users.set(id, { email, brandId: null });
      return id;
    },
    async assignBrand(userId, brandId) {
      const u = users.get(userId)!;
      if (u.brandId && u.brandId !== brandId) return false;
      u.brandId = brandId;
      return true;
    },
    async identityByPhone(phone) {
      const i = identities.find((x) => x.phone === phone);
      return i ? { id: i.id, userId: i.userId, enabled: i.enabled, userBrand: users.get(i.userId)?.brandId ?? null } : null;
    },
    async upsertIdentity({ userId, phone, label, createdBy }) {
      const i = identities.find((x) => x.phone === phone);
      if (i) Object.assign(i, { userId, label, enabled: true });
      else identities.push({ id: `wi-${++n}`, userId, phone, label, createdBy, enabled: true });
    },
    async disableIdentity(id) {
      identities.find((x) => x.id === id)!.enabled = false;
    },
  };
  return { store, users, identities };
}

let mem: ReturnType<typeof memoryStore>;
let sent: { phone: string; brandId: string }[];
let app: express.Express;
let nonce = 0;

function token(over: Partial<WaLinkPayload> = {}, secret = SECRET): string {
  const iat = Math.floor(NOW / 1000);
  return signLinkToken(
    { v: 1, iss: "munim-d2c", typ: "wa-link", aud: BOARD, org_id: "org_a", brand_id: "brand_a", action: "link", phone: "910000000003", label: "Sanchit", member: null, iat, exp: iat + 60, nonce: `nonce-${++nonce}-abcdef`, ...over },
    secret,
  );
}
const post = (t: string) => request(app).post("/api/whatsapp-cloud/link").set("Host", "munim-dev.fly.dev").send({ token: t });

beforeEach(() => {
  process.env["MUNIM_SSO_SECRET"] = SECRET;
  process.env["MUNIM_PUBLIC_URL"] = BOARD;
  mem = memoryStore();
  sent = [];
  app = express();
  app.use(express.json());
  app.use(
    "/api/whatsapp-cloud/link",
    whatsappCloudLinkRouter({
      store: async () => mem.store,
      sendConnected: async (phone, brandId) => {
        sent.push({ phone, brandId });
        return true;
      },
      now: () => NOW,
      brandOk: (id) => id === "brand_a" || id === "brand_b",
    }),
  );
});
afterEach(() => {
  delete process.env["MUNIM_SSO_SECRET"];
  delete process.env["MUNIM_PUBLIC_URL"];
});

describe("link token", () => {
  it("matches the vector d2c signs", () => {
    expect(signLinkToken(VECTOR_PAYLOAD, VECTOR_SECRET)).toBe(VECTOR_TOKEN);
    const nowMs = (VECTOR_PAYLOAD.iat + 10) * 1000;
    expect(checkLinkToken(VECTOR_TOKEN, { secret: VECTOR_SECRET, audience: "https://board.example/", brandOk: (b) => b === "t_pilot", nowMs })).toEqual({ ok: true, payload: VECTOR_PAYLOAD });
  });

  it("a sign-in style MAC (no wa-link prefix) is not a link token", () => {
    const body = token().split(".")[0]!;
    const ssoMac = createHmac("sha256", SECRET).update(body).digest("base64url");
    expect(checkLinkToken(`${body}.${ssoMac}`, { secret: SECRET, audience: BOARD, brandOk: () => true, nowMs: NOW })).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("POST /whatsapp-cloud/link", () => {
  it("is 404 while MUNIM_SSO_SECRET is unset", async () => {
    delete process.env["MUNIM_SSO_SECRET"];
    expect((await post(token())).status).toBe(404);
  });

  it("a bad secret, another audience, an unknown brand or an expired token is 401 and links nothing", async () => {
    expect((await post(token({}, "wrong"))).status).toBe(401);
    expect((await post(token({ aud: "https://elsewhere.fly.dev" }))).status).toBe(401);
    expect((await post(token({ brand_id: "brand_z" }))).status).toBe(401);
    const old = Math.floor(NOW / 1000) - 600;
    expect((await post(token({ iat: old, exp: old + 60 }))).status).toBe(401);
    expect(mem.identities).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("links a number with no member to a WhatsApp-only user of the brand and says so once", async () => {
    const res = await post(token());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, action: "link", changed: true, replied: true });
    expect(mem.identities).toEqual([expect.objectContaining({ phone: "910000000003", enabled: true, createdBy: "d2c:org_a", label: "Sanchit" })]);
    const user = mem.users.get(mem.identities[0]!.userId)!;
    expect(user).toEqual({ email: whatsappOnlyEmail("brand_a", "910000000003"), brandId: "brand_a" });
    expect(user.email).not.toContain("0000000003");
    expect(sent).toEqual([{ phone: "910000000003", brandId: "brand_a" }]);
    // Linking again (a retry) changes nothing and sends nothing.
    const again = await post(token());
    expect(again.body).toMatchObject({ changed: false, replied: false });
    expect(sent).toHaveLength(1);
  });

  it("links a chosen member to their own Munim user (by email), bound to the brand", async () => {
    await post(token({ member: { sub: "u_sanchit", email: "teammate@example.com" } }));
    const user = mem.users.get(mem.identities[0]!.userId)!;
    expect(user).toEqual({ email: "teammate@example.com", brandId: "brand_a" });
  });

  it("refuses a member whose Munim user belongs to another brand", async () => {
    const other = await mem.store.upsertUserByEmail("owner@b.test");
    await mem.store.assignBrand(other, "brand_b");
    const res = await post(token({ member: { sub: "u_b", email: "owner@b.test" } }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("other_brand");
    expect(mem.identities).toHaveLength(0);
  });

  it("a token works once", async () => {
    const t = token();
    expect((await post(t)).status).toBe(200);
    const replay = await post(t);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe("reused");
  });

  it("unlink disables the identity, never deletes it", async () => {
    await post(token());
    const res = await post(token({ action: "unlink" }));
    expect(res.body).toMatchObject({ ok: true, action: "unlink", changed: true });
    expect(mem.identities).toEqual([expect.objectContaining({ phone: "910000000003", enabled: false })]);
    // A later re-add re-enables the same row and says hello again.
    await post(token());
    expect(mem.identities).toHaveLength(1);
    expect(mem.identities[0]!.enabled).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("a number linked from brand A can be neither re-linked nor unlinked from brand B", async () => {
    await post(token());
    const steal = await post(token({ org_id: "org_b", brand_id: "brand_b" }));
    expect(steal.status).toBe(409);
    expect(steal.body.code).toBe("number_taken");
    const off = await post(token({ org_id: "org_b", brand_id: "brand_b", action: "unlink" }));
    expect(off.status).toBe(409);
    const i = mem.identities[0]!;
    expect(i.enabled).toBe(true);
    expect(mem.users.get(i.userId)!.brandId).toBe("brand_a");
    expect(sent).toHaveLength(1);
  });

  it("an enabled same-brand number with no member keeps its user (8-Oct-2026: it was moved to a WhatsApp-only user)", async () => {
    const founder = await mem.store.upsertUserByEmail("founder@a.test");
    await mem.store.assignBrand(founder, "brand_a");
    await mem.store.upsertIdentity({ userId: founder, phone: "910000000003", label: "Founder", createdBy: "admin" });
    const res = await post(token());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, action: "link", changed: false, replied: false });
    expect(mem.identities[0]!.userId).toBe(founder);
    expect([...mem.users.values()].map((u) => u.email)).toEqual(["founder@a.test"]); // no WhatsApp-only user made
    expect(sent).toHaveLength(0);
  });

  it("an explicitly named member re-points a same-brand number", async () => {
    const founder = await mem.store.upsertUserByEmail("founder@a.test");
    await mem.store.assignBrand(founder, "brand_a");
    await mem.store.upsertIdentity({ userId: founder, phone: "910000000003", label: "Founder", createdBy: "admin" });
    const res = await post(token({ member: { sub: "u_sanchit", email: "teammate@example.com" } }));
    expect(res.body).toMatchObject({ changed: true, replied: true });
    expect(mem.users.get(mem.identities[0]!.userId)!.email).toBe("teammate@example.com");
    expect(sent).toHaveLength(1);
  });

  it("does not send a second welcome when the inbound handler already sent one in this exchange", async () => {
    const close = openInboundExchange("910000000003");
    try {
      markConnectedSent("910000000003");
      const res = await post(token());
      expect(res.body).toMatchObject({ changed: true, replied: false });
      expect(sent).toHaveLength(0);
    } finally {
      close();
      _resetInboundExchangesForTest();
    }
    // A later exchange (re-enable after unlink) gets exactly one.
    await post(token({ action: "unlink" }));
    await post(token());
    expect(sent).toHaveLength(1);
  });

  it("once brand A has removed it, brand B may link the number to its own user", async () => {
    await post(token());
    await post(token({ action: "unlink" }));
    const res = await post(token({ org_id: "org_b", brand_id: "brand_b" }));
    expect(res.status).toBe(200);
    expect(mem.users.get(mem.identities[0]!.userId)!.brandId).toBe("brand_b");
  });
});

describe("the connected reply and WHATSAPP_TEST_ALLOWLIST (8-Oct-2026)", () => {
  const config = { graphVersion: "v21.0", phoneNumberId: "123", accessToken: "test-token" } as never;
  const UNLISTED = "910000000003";
  let fetchImpl: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "910000000002";
    fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 }));
  });
  afterEach(() => {
    delete process.env.WHATSAPP_TEST_ALLOWLIST;
    _resetInboundExchangesForTest();
  });

  it("goes to an unlisted number while that number's \"hi\" is being handled", async () => {
    const close = openInboundExchange(UNLISTED);
    try {
      expect(await sendConnectedReply(UNLISTED, DEMO_BRAND_ID, { config, fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(true);
    } finally {
      close();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is fenced with no inbound exchange for that number (a proactive send)", async () => {
    const close = openInboundExchange("917777700000");
    try {
      expect(await sendConnectedReply(UNLISTED, DEMO_BRAND_ID, { config, fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(false);
    } finally {
      close();
    }
    expect(await sendConnectedReply(UNLISTED, DEMO_BRAND_ID, { config, fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the welcome (8-Oct-2026)", () => {
  const PILOTSTORE_CAPS = parseCapabilities(
    JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
  );
  const QS = ["Which categories led net sales over the last two weeks?", "What was the return rate last month?", "Which products had the most discount last month?", "A fourth one?"];
  const web = { brandName: "PilotStore", areas: capabilityAreas(PILOTSTORE_CAPS), dataAsOf: "7 Oct", examples: QS };

  it("the connect welcome: brand's analytics agent, you're connected, its areas, the data date, three of its questions", () => {
    const w = buildGreeting("connected", web);
    expect(w.text).toBe(
      "👋 Hi, I'm PilotStore's analytics agent — you're connected.\n" +
        `Ask me anything about your store in plain English: ${web.areas!.slice(0, -1).join(", ")} and ${web.areas!.at(-1)}. ` +
        "I pull the real numbers from your Shopify data (up to 7 Oct).\n\n" +
        "Try one of these:\n" +
        "• Which categories led net sales over the last two weeks?\n• What was the return rate last month?\n• Which products had the most discount last month?\n\n" +
        "Follow-ups like _“and last week?”_ work. Send *new* to start fresh.",
    );
    expect(w.list?.action.sections[0]!.rows).toHaveLength(3);
    expect(w.list?.action.button).toBe("Examples");
    expect(w.list?.body.text).toMatch(/^👋 Hi, I'm PilotStore's analytics agent — you're connected\./);
  });

  it("a later greeting opens 'Welcome back' and never says 'connected'; the body is the same", () => {
    const back = buildGreeting("back", web);
    const connected = buildGreeting("connected", web);
    expect(back.text).toMatch(/^👋 Welcome back — I'm PilotStore's analytics agent\.\n/);
    expect(back.text).not.toContain("connected");
    expect(back.text.split("\n").slice(1)).toEqual(connected.text.split("\n").slice(1));
  });

  it("lists only what the brand's data can answer (PilotStore: no traffic, stock or margins)", () => {
    expect(web.areas).toEqual(expect.arrayContaining(["sales", "products", "customers", "discounts"]));
    for (const no of ["traffic", "stock", "margins", "inventory"]) expect(web.areas).not.toContain(no);
    expect(buildGreeting("connected", web).text).not.toMatch(/traffic|inventory|stock/);
  });

  it("brand mode never says 'Munim'; no digits from data except the date", () => {
    for (const kind of ["connected", "back"] as const) {
      const w = buildGreeting(kind, web);
      for (const t of [w.text, w.list!.body.text]) {
        expect(t).not.toMatch(/munim/i);
        let rest = t.replace("7 Oct", "");
        for (const q of QS) rest = rest.replace(q, "");
        expect(rest).not.toMatch(/\d/);
      }
    }
  });

  it("falls back: generic questions, the fixed areas, and no date clause when unknown", () => {
    const w = buildGreeting("connected", { brandName: null, examples: [] });
    expect(w.text).toContain("👋 Hi, I'm your store's analytics agent — you're connected.");
    expect(w.text).toContain(`plain English: ${DEFAULT_AREAS.slice(0, -1).join(", ")} and ${DEFAULT_AREAS.at(-1)}.`);
    expect(w.text).toContain("from your Shopify data.");
    expect(w.text).not.toContain("up to");
    for (const q of GENERIC_EXAMPLES) expect(w.text).toContain(`• ${q}`);
  });

  it("the data date comes from the brand's freshness (the answers' 'Data as of' source)", () => {
    const text = runWithBrand(DEMO_BRAND_ID, () => {
      setFreshness({ dataThrough: "2026-10-08T00:00:00+05:30", lastDay: "2026-10-07", lastSyncAt: null, timezone: "Asia/Kolkata", notSyncedFrom: null });
      try {
        return brandGreeting("back", { brandName: "PilotStore", areas: ["sales"] }).text;
      } finally {
        setFreshness(null);
      }
    });
    expect(text).toContain("from your Shopify data (up to 7 Oct).");
    expect(runWithBrand(DEMO_BRAND_ID, () => brandGreeting("back", { brandName: "PilotStore" }).text)).not.toContain("up to");
  });

  it("goes as the tappable list inside an inbound exchange, as text otherwise; one message either way", async () => {
    const config = { graphVersion: "v21.0", phoneNumberId: "123", accessToken: "test-token" } as never;
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 });
    });
    const close = openInboundExchange("910000000003");
    try {
      expect(await sendConnectedReply("910000000003", DEMO_BRAND_ID, { config, fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(true);
    } finally {
      close();
      _resetInboundExchangesForTest();
    }
    expect(await sendConnectedReply("910000000003", DEMO_BRAND_ID, { config, fetchImpl: fetchImpl as unknown as typeof fetch })).toBe(true);
    expect(bodies.map((b) => b["type"])).toEqual(["interactive", "text"]);
  });
});
