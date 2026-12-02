/**
 * The visitor demo's guest, through the REAL routes and a REAL Postgres.
 *
 * One API (MUNIM_BRANDS_ROOT) holding the demo plus a real brand A with its own
 * user, pulse, channel and board. A visitor enters through /api/demo/enter and
 * must:
 *   - be a throwaway user bound to the DEMO brand, never A — even after their
 *     users row is tampered to name A;
 *   - never read A's pulse, board or channel, by list or by id;
 *   - be refused every write route (403 demo_read_only), with A's rows and the
 *     demo's untouched, and get "coming soon" on WhatsApp;
 *   - ask live questions only up to the per-visitor and daily caps, counted in
 *     Postgres (user_sessions rows), each question running as the demo brand,
 *     on Flex, inside the guest scope (spend tagged "demo") — with the model
 *     stubbed: no LLM call is made.
 *
 * Needs the app schema in a LOCAL Postgres (127.0.0.1:5444) — never Neon.
 * Skipped unless DATABASE_URL points there.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const RUN = Date.now().toString(36);
const A = `t_ga${RUN}`;

const root = mkdtempSync(path.join(tmpdir(), "munim-guest-"));
mkdirSync(path.join(root, A, "v3"), { recursive: true });
writeFileSync(path.join(root, A, "brand.json"), JSON.stringify({ version: 1, brand_id: A, display_name: "Brand A", stores: [{ id: "web", name: "Online store", type: "online" }] }));

const env = { ...process.env };
process.env["MUNIM_BRANDS_ROOT"] = root;
delete process.env["MUNIM_BRAND_DIR"];
process.env["DELIVERY_SCHEDULER"] = "off";
process.env["ADMIN_EMAILS"] = `a-${RUN}@guest.test`;
process.env["DEMO_ASK"] = "on";
process.env["DEMO_ASK_PER_VISITOR"] = "2";
process.env["DEMO_ASK_DAILY_TOTAL"] = "3";
// The client is built at import; no call is ever sent (askQuestion is stubbed, generateContent throws).
process.env["GEMINI_API_KEY"] ??= "test-no-llm-calls";

// The model is never called: askQuestion is replaced, and records what it ran as.
const asked: { brand: string; guest: string | undefined; tier: string | undefined }[] = [];
vi.mock("../features/ask/ask-service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../features/ask/ask-service.js")>();
  return {
    ...real,
    askQuestion: vi.fn(async () => {
      const { currentBrandId } = await import("./brand-context.js");
      const { demoGuestScope } = await import("./demo-guest-scope.js");
      const { requestTier } = await import("../features/ask/request-tier.js");
      asked.push({ brand: currentBrandId(), guest: demoGuestScope()?.vid, tier: requestTier() });
      return { answer: "Net sales were ₹1 (stub).", answerType: "prose", failed: false, spec: { metrics: [] } };
    }),
  };
});

type Who = "a";
const users: Record<Who, string> = { a: "" };
const made = { pulse: "", channel: "", board: "", boardSlug: "" };
let app: express.Express;
/** sid → session data: a small in-process session store that supports regenerate/save/destroy. */
const sessions = new Map<string, Record<string, unknown>>();

function sessionFor(sid: string): Record<string, unknown> {
  const data = sessions.get(sid) ?? {};
  sessions.set(sid, data);
  const s: Record<string, unknown> = data;
  Object.defineProperties(s, {
    cookie: { value: { maxAge: 7 * 24 * 3_600_000 }, writable: true, enumerable: false, configurable: true },
    save: { value: (cb: (e?: unknown) => void) => cb(), enumerable: false, configurable: true },
    regenerate: {
      value: (cb: (e?: unknown) => void) => {
        for (const k of Object.keys(data)) delete data[k];
        cb();
      },
      enumerable: false,
      configurable: true,
    },
    destroy: {
      value: (cb: (e?: unknown) => void) => {
        sessions.delete(sid);
        cb();
      },
      enumerable: false,
      configurable: true,
    },
  });
  return s;
}

describe.skipIf(!LOCAL)("visitor demo guest: demo brand only, read-only, capped (local Postgres)", () => {
  beforeAll(async () => {
    const schema = await import("./ensure-schema.js");
    await schema.ensureSsoSchema();
    for (const f of [schema.ensureDeliverySchema, schema.ensureBoardSchema, schema.ensureBoardOwnershipSchema, schema.ensurePulseEntitySchema, schema.ensureDigestSchema, schema.ensureMetricDictionarySchema, schema.ensureRcaSchema, schema.ensureConversationSchema, schema.ensureUserMemorySchema, schema.ensureBrandScopedAskSchema]) {
      await f().catch(() => {});
    }
    const { resetBrandCache } = await import("./brand-profile.js");
    resetBrandCache();
    const { ai } = await import("@workspace/integrations-gemini-ai");
    (ai.models as unknown as { generateContent: unknown }).generateContent = () => {
      throw new Error("no LLM call in this test");
    };
    const { pool } = await import("@workspace/db");
    // Today's demo counters start empty (they are rows of user_sessions, sid demo:…).
    await pool.query(`DELETE FROM user_sessions WHERE sid LIKE 'demo:%'`);
    const { rows } = await pool.query(`INSERT INTO users (email, password_hash, brand_id) VALUES ($1, 'x', $2) RETURNING id`, [`a-${RUN}@guest.test`, A]);
    users.a = rows[0].id;

    const { default: router } = await import("../routes/index.js");
    app = express();
    app.set("trust proxy", true);
    app.use(express.json());
    app.use(cookieParser("test-secret"));
    app.use((req, _res, next) => {
      const who = req.header("x-test-user") as Who | undefined;
      const sid = req.header("x-test-sid");
      if (sid) {
        (req as unknown as { session: Record<string, unknown> }).session = sessionFor(sid);
      } else {
        (req as unknown as { session: Record<string, unknown> }).session = sessionFor(`user-${who ?? "none"}-${Math.random()}`);
        if (who) (req as unknown as { session: Record<string, unknown> }).session["userId"] = users[who];
      }
      next();
    });
    app.use("/api", router);

    // Brand A's own rows, created through A's user.
    const as = (r: request.Test) => r.set("x-test-user", "a");
    const pulse = await as(request(app).post("/api/pulses").send({ name: `guest-${RUN}-a-pulse` }));
    expect(pulse.status, JSON.stringify(pulse.body)).toBeLessThan(300);
    const channel = await as(
      request(app).post("/api/channels").send({ waJid: `9198${RUN.slice(0, 8).replace(/\D/g, "1")}@g.us`, displayName: `guest-${RUN}-a-channel`, functionTag: "ops", visibility: "team" }),
    );
    expect(channel.status, JSON.stringify(channel.body)).toBeLessThan(300);
    const board = await as(request(app).post("/api/boards").send({ title: `guest-${RUN}-a-board`, visibility: "public" }));
    expect(board.status, JSON.stringify(board.body)).toBeLessThan(300);
    made.pulse = pulse.body.id;
    made.channel = channel.body.id;
    made.board = board.body.id;
    made.boardSlug = board.body.slug;
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM pulse WHERE client_id = $1`, [A]);
    await pool.query(`DELETE FROM channel WHERE client_id = $1`, [A]);
    await pool.query(`DELETE FROM board WHERE client_id = $1`, [A]);
    await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`%-${RUN}@guest.test`]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [guestUserIds]);
    await pool.query(`DELETE FROM user_sessions WHERE sid LIKE 'demo:%'`);
    process.env = env;
  });

  const guestUserIds: string[] = [];
  /** Enter as a new visitor (its own cookie jar and session); returns the agent and its sid. */
  async function enter(sid: string, ip = "203.0.113.7") {
    const agent = request.agent(app);
    const r = await agent.get("/api/demo/enter").set("x-test-sid", sid).set("x-forwarded-for", ip);
    expect(r.status, r.text).toBe(302);
    expect(r.headers["location"]).toBe("/");
    const s = sessions.get(sid)!;
    guestUserIds.push(String(s["userId"]));
    return { agent, sid, ip, userId: String(s["userId"]) };
  }
  const as = (g: { agent: request.Agent; sid: string; ip: string }, r: (a: request.Agent) => request.Test) =>
    r(g.agent).set("x-test-sid", g.sid).set("x-forwarded-for", g.ip);

  it("enter: a throwaway user with no brand, a guest session that ends, a signed visitor cookie", async () => {
    const g = await enter(`g1-${RUN}`);
    const s = sessions.get(g.sid)!;
    const guest = s["guest"] as { vid: string; exp: number };
    expect(guest.vid).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(guest.exp - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(guest.exp - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    const { pool } = await import("@workspace/db");
    const { rows } = await pool.query(`SELECT email, brand_id, default_brand_id FROM users WHERE id = $1`, [g.userId]);
    expect(rows[0].email).toMatch(/@demo-guest\.munim\.invalid$/);
    expect(rows[0].brand_id).toBeNull();
    expect(rows[0].default_brand_id).toBeNull();
    const me = await as(g, (a) => a.get("/api/auth/me"));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ isAdmin: false, guest: { askEnabled: true, questionsPerDay: 2 } });
  });

  for (const tampered of [false, true]) {
    describe(tampered ? "with the guest's users row tampered to name brand A" : "as a fresh guest", () => {
      let g: Awaited<ReturnType<typeof enter>>;
      beforeAll(async () => {
        g = await enter(`iso-${tampered}-${RUN}`, tampered ? "203.0.113.20" : "203.0.113.10");
        if (tampered) {
          const { pool } = await import("@workspace/db");
          await pool.query(`UPDATE users SET brand_id = $1, default_brand_id = $1 WHERE id = $2`, [A, g.userId]);
          const { forgetUserBrand } = await import("../features/auth/user-brand.js");
          forgetUserBrand(g.userId);
        }
      });

      it("reads the demo, never brand A: lists", async () => {
        for (const p of ["/api/pulses", "/api/boards", "/api/digest", "/api/pulses/subscriptions"]) {
          const r = await as(g, (a) => a.get(p));
          expect(r.status, `${p}: ${r.text.slice(0, 200)}`).toBeLessThan(500);
          expect(r.status, p).not.toBe(403);
          expect(JSON.stringify(r.body), p).not.toContain(`guest-${RUN}-a`);
        }
      });

      it("reads the demo, never brand A: by id", async () => {
        const pulse = await as(g, (a) => a.get(`/api/pulses/${made.pulse}`));
        expect([403, 404]).toContain(pulse.status);
        expect(JSON.stringify(pulse.body)).not.toContain(`guest-${RUN}-a`);
        for (const ref of [made.board, made.boardSlug]) {
          const board = await as(g, (a) => a.get(`/api/boards/${ref}`));
          expect([403, 404]).toContain(board.status);
          expect(JSON.stringify(board.body)).not.toContain(`guest-${RUN}-a`);
        }
      });

      it("every request runs as the demo brand (GET /api/brand names no brand)", async () => {
        const r = await as(g, (a) => a.get("/api/brand"));
        expect(JSON.stringify(r.body)).not.toContain(A);
      });

      it("WhatsApp is 'coming soon' — channels included, so A's (or the demo's) numbers never show", async () => {
        for (const p of ["/api/channels", "/api/whatsapp/status", "/api/whatsapp/subscriptions", "/api/whatsapp/subscriptions/delivery-log"]) {
          const r = await as(g, (a) => a.get(p));
          expect(r.status, p).toBe(403);
          expect(r.body.code, p).toBe("demo_coming_soon");
        }
      });

      it("every write route is refused, and A's rows are untouched", async () => {
        const writes: [string, string, unknown?][] = [
          ["post", "/api/boards", { title: `guest-${RUN}-new-board` }],
          ["patch", `/api/boards/${made.board}`, { title: "hijacked" }],
          ["delete", `/api/boards/${made.board}`],
          ["post", `/api/boards/${made.board}/pin`],
          ["post", `/api/boards/sales-hourly/cards`, { title: "x" }],
          ["post", "/api/pulses", { name: `guest-${RUN}-new-pulse` }],
          ["patch", `/api/pulses/${made.pulse}`, { name: "hijacked" }],
          ["delete", `/api/pulses/${made.pulse}`],
          ["post", `/api/pulses/${made.pulse}/test-send`],
          ["put", `/api/pulses/${made.pulse}/recipients`, { channelIds: [] }],
          ["post", `/api/pulses/${made.pulse}/subscribe`],
          ["post", "/api/whatsapp/subscriptions", { reportType: "R1_MORNING" }],
          ["post", "/api/targets/bulk", { entries: [] }],
          ["patch", "/api/targets", {}],
          ["post", "/api/semantic-layer/metric-requests", { description: "x" }],
          ["post", "/api/skills", { name: "x", prompt: "y" }],
          ["post", "/api/ask/attachments", {}],
          ["post", "/api/ask/resume", { runId: "x" }],
          ["post", "/api/digest/refresh"],
          ["post", "/api/actions/insights/run", {}],
          ["post", "/api/pulse-agent", { prompt: "x" }],
          ["put", "/api/conversation/memory", { persona: {} }],
        ];
        for (const [m, p, body] of writes) {
          const r = await as(g, (a) => (a as unknown as Record<string, (u: string) => request.Test>)[m]!(p).send((body ?? {}) as object));
          expect(r.status, `${m.toUpperCase()} ${p}: ${r.text.slice(0, 160)}`).toBe(403);
          expect(r.body.code, `${m.toUpperCase()} ${p}`).toMatch(/^demo_(read_only|coming_soon)$/);
        }
        const { pool } = await import("@workspace/db");
        const board = await pool.query(`SELECT title FROM board WHERE id = $1`, [made.board]);
        expect(board.rows[0]?.title).toBe(`guest-${RUN}-a-board`);
        const pulse = await pool.query(`SELECT name FROM pulse WHERE id = $1`, [made.pulse]);
        expect(pulse.rows[0]?.name).toBe(`guest-${RUN}-a-pulse`);
        const created = await pool.query(`SELECT count(*)::int AS n FROM board WHERE title LIKE $1`, [`guest-${RUN}-new-%`]);
        expect(created.rows[0].n).toBe(0);
        const pulses = await pool.query(`SELECT count(*)::int AS n FROM pulse WHERE name LIKE $1`, [`guest-${RUN}-new-%`]);
        expect(pulses.rows[0].n).toBe(0);
      });
    });
  }

  it("brand A's own user still sees A's rows (the guest changed nothing)", async () => {
    const list = await request(app).get("/api/pulses").set("x-test-user", "a");
    expect(JSON.stringify(list.body)).toContain(`guest-${RUN}-a-pulse`);
  });

  it("live Ask: as the demo brand, on Flex, tagged demo; 2 per visitor, then 3 for the whole day — counted in Postgres", async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM user_sessions WHERE sid LIKE 'demo:ask:%'`);
    asked.length = 0;
    const one = await enter(`ask1-${RUN}`, "198.51.100.1");
    const ask = (g: typeof one, q: string) => as(g, (a) => a.post("/api/ask").send({ question: q }));

    const first = await ask(one, "Net sales yesterday?");
    expect(first.status, first.text.slice(0, 300)).toBe(200);
    expect((await ask(one, "And the day before?")).status).toBe(200);
    const third = await ask(one, "One more?");
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ code: "demo_ask_limit", limit: "visitor", demo: true });
    expect(third.body.error).toBe("Today's demo questions are used up.");
    expect(Array.isArray(third.body.sampleQuestions)).toBe(true);
    expect(third.body.contactUrl).toBe("https://munim-d2c-web-prod.fly.dev/?utm_source=demo#request");

    // Another visitor (another address): one more fits the demo's day of 3, then the day is full.
    const two = await enter(`ask2-${RUN}`, "198.51.100.2");
    expect((await ask(two, "Top products?")).status).toBe(200);
    const full = await ask(two, "And by store?");
    expect(full.status).toBe(429);
    expect(full.body.limit).toBe("daily");

    // Three questions ran, each as the demo brand, inside the guest scope, on Flex.
    expect(asked).toHaveLength(3);
    for (const a of asked) {
      expect(a.brand).toBe("demo");
      expect(a.guest).toBeTruthy();
      expect(a.tier).toBe("flex");
    }
    // The counters are rows in Postgres: they survive a restart and every machine reads the same.
    const { rows } = await pool.query(`SELECT sid, sess FROM user_sessions WHERE sid LIKE 'demo:ask:%:all'`);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].sess).demoCount).toBe(3);

    const me = await as(one, (a) => a.get("/api/auth/me"));
    expect(me.body.guest.questionsLeft).toBe(0);
  });

  it("live Ask off (DEMO_ASK=off, prod until the Gemini budget is topped up): saved samples and the form, no model call", async () => {
    process.env["DEMO_ASK"] = "off";
    try {
      const g = await enter(`off-${RUN}`, "198.51.100.20");
      const me = await as(g, (a) => a.get("/api/auth/me"));
      expect(me.body.guest).toMatchObject({ askEnabled: false, questionsLeft: 0 });
      const before = asked.length;
      const r = await as(g, (a) => a.post("/api/ask").send({ question: "Net sales yesterday?" }));
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: "demo_ask_off", demo: true });
      expect(r.body.sampleQuestions.length).toBeGreaterThan(0);
      expect(r.body.contactUrl).toBe("https://munim-d2c-web-prod.fly.dev/?utm_source=demo#request");
      expect(asked.length).toBe(before);
    } finally {
      process.env["DEMO_ASK"] = "on";
    }
  });

  it("the database counter never passes its cap, even when asked at once", async () => {
    const { dbCounterStore } = await import("../features/demo/guest-quota.js");
    const store = dbCounterStore();
    const key = `demo:test:${RUN}`;
    const results = await Promise.all(Array.from({ length: 12 }, () => store.take(key, 5, new Date(Date.now() + 3_600_000))));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await store.peek(key)).toBe(5);
    await store.give(key);
    expect(await store.peek(key)).toBe(4);
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM user_sessions WHERE sid = $1`, [key]);
  });

  it("an ended visit is refused (401 demo_expired) and its session dropped", async () => {
    const g = await enter(`exp-${RUN}`, "198.51.100.9");
    (sessions.get(g.sid)!["guest"] as { exp: number }).exp = Date.now() - 1;
    const r = await as(g, (a) => a.get("/api/boards"));
    expect(r.status).toBe(401);
    expect(r.body.code).toBe("demo_expired");
    expect(sessions.has(g.sid)).toBe(false);
  });
});
