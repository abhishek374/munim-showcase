/**
 * Ask history and durable memory are separate per brand (schema 43).
 *
 * Two parts, both against a REAL Postgres — the LOCAL one only
 * (127.0.0.1:5444), never Neon. Skipped unless DATABASE_URL points there.
 *
 * 1. The migration itself, in a throwaway Postgres schema built in the 38
 *    shape (no client_id, the old unique indexes, rows already in it): the
 *    backfill rule, idempotency, and that the code still deployed before 43 keeps
 *    working against the migrated tables (its thread inserts land in the right
 *    brand; its memory upsert is the one thing that fails).
 *
 * 2. Isolation through the real routes and store: one user who switches
 *    between the demo and brand X (users.default_brand_id, the founder's
 *    case), plus a second user on brand X. Nothing created on one brand can be
 *    listed, read, searched, resumed, continued, pinned, renamed, deleted,
 *    exported, cleared or folded into memory from the other, and memory is
 *    read, saved and forgotten per brand.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LOCAL = /@(127\.0\.0\.1|localhost):5444\//.test(process.env["DATABASE_URL"] ?? "");
const RUN = Date.now().toString(36);
const X = `t_hx${RUN}`;

const root = mkdtempSync(path.join(tmpdir(), "munim-askhist-"));
mkdirSync(path.join(root, X, "v3"), { recursive: true });
writeFileSync(
  path.join(root, X, "brand.json"),
  JSON.stringify({ version: 1, brand_id: X, display_name: "Hist X", stores: [{ id: "web", name: "Online store", type: "online" }] }),
);

const env = { ...process.env };
process.env["MUNIM_BRANDS_ROOT"] = root;
delete process.env["MUNIM_BRAND_DIR"];
process.env["DELIVERY_SCHEDULER"] = "off";

describe.skipIf(!LOCAL)("schema 43 migration: backfill, idempotency, old-code compatibility", () => {
  const S = `mig43_${RUN}`;

  /** Run statements on one connection with search_path = the throwaway schema. */
  async function inSchema<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>): Promise<T> {
    const { pool } = await import("@workspace/db");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL search_path = "${S}"`);
      const out = await fn((sql, params) => client.query(sql, params as unknown[]));
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`CREATE SCHEMA "${S}"`);
    await inSchema(async (q) => {
      // The pre-43 shape of every table the migration reads or writes.
      await q(`CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), brand_id text, default_brand_id text)`);
      await q(`CREATE TABLE conversation (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, client_id text NOT NULL DEFAULT 'default')`);
      await q(`CREATE UNIQUE INDEX conversation_user_unique ON conversation (user_id)`);
      await q(`CREATE TABLE conversation_thread (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id uuid NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
        title text NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        memory_folded_message_count integer NOT NULL DEFAULT 0,
        started_at timestamptz NOT NULL DEFAULT now(),
        last_message_at timestamptz NOT NULL DEFAULT now())`);
      await q(`CREATE UNIQUE INDEX conversation_thread_one_active ON conversation_thread (conversation_id) WHERE is_active`);
      await q(`CREATE TABLE user_memory (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        persona jsonb NOT NULL DEFAULT '{}', threads_folded integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now())`);
      await q(`CREATE UNIQUE INDEX user_memory_user_unique ON user_memory (user_id)`);
      await q(`CREATE TABLE ask_llm_run (id uuid DEFAULT gen_random_uuid(), env text NOT NULL, thread_id uuid, created_at timestamptz NOT NULL)`);

      const user = async (name: string, brand: string | null, dflt: string | null) => {
        const { rows } = await q(`INSERT INTO users (brand_id, default_brand_id) VALUES ($1, $2) RETURNING id`, [brand, dflt]);
        ids[name] = rows[0].id;
        const c = await q(`INSERT INTO conversation (user_id) VALUES ($1) RETURNING id`, [rows[0].id]);
        ids[`${name}.conv`] = c.rows[0].id;
      };
      await user("demoUser", null, null);
      await user("ggUser", "t_pilot", null); // d2c sign-in
      await user("switcher", null, "t_pilot"); // admin-set default
      await user("demoNamed", "demo", null);

      const thread = async (name: string, owner: string, startedAt: string, opts: { active?: boolean; folded?: number; ledger?: [string, string] } = {}) => {
        const { rows } = await q(
          `INSERT INTO conversation_thread (conversation_id, title, is_active, memory_folded_message_count, started_at, last_message_at)
           VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
          [ids[`${owner}.conv`], name, opts.active ?? false, opts.folded ?? 0, startedAt],
        );
        ids[name] = rows[0].id;
        if (opts.ledger) await q(`INSERT INTO ask_llm_run (env, thread_id, created_at) VALUES ($1, $2, $3)`, [opts.ledger[0], rows[0].id, opts.ledger[1]]);
      };
      // Before any brand ran on the shared database: the demo, whoever the user is now.
      await thread("old-gg", "ggUser", "2026-09-20T10:00:00Z", { folded: 6 });
      // munim-dev in single-brand mode (t_pilot), first ask on dev in the window.
      await thread("dev-single", "demoUser", "2026-10-04T05:00:00Z", { ledger: ["dev", "2026-10-04T05:00:05Z"], folded: 4 });
      // Same window but asked on prod (legacy demo): the user's own brand (none = demo).
      await thread("prod-window", "demoUser", "2026-10-04T06:00:00Z", { ledger: ["prod", "2026-10-04T06:00:05Z"], active: true });
      // After the cutover, no ledger evidence: the user's brand today.
      await thread("gg-new", "ggUser", "2026-10-05T08:00:00Z", { active: true, folded: 2 });
      await thread("switcher-new", "switcher", "2026-10-05T09:00:00Z", { active: true });
      await thread("demo-named", "demoNamed", "2026-10-05T09:00:00Z");
      // dev after it went multi-brand: not the single-brand rule.
      await thread("dev-multi", "switcher", "2026-10-05T10:00:00Z", { ledger: ["dev", "2026-10-05T10:00:05Z"] });

      await q(`INSERT INTO user_memory (user_id, persona) VALUES ($1, '{"notes":["gg"]}'), ($2, '{"notes":["demo"]}'), ($3, '{"notes":["none"]}')`, [
        ids["ggUser"],
        ids["demoUser"],
        ids["switcher"],
      ]);
    });
  });

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DROP SCHEMA IF EXISTS "${S}" CASCADE`);
  });

  async function migrate(): Promise<void> {
    const { brandThreadStatements, BRAND_MEMORY_STATEMENTS } = await import("./ensure-schema.js");
    await inSchema(async (q) => {
      for (const sql of brandThreadStatements(true)) await q(sql);
    });
    await inSchema(async (q) => {
      for (const sql of BRAND_MEMORY_STATEMENTS) await q(sql);
    });
  }

  async function brandOf(): Promise<Record<string, string>> {
    return inSchema(async (q) => {
      const { rows } = await q(`SELECT title, client_id FROM conversation_thread`);
      return Object.fromEntries(rows.map((r) => [r.title, r.client_id]));
    });
  }

  it("backfills each thread to the brand it was created under", async () => {
    await migrate();
    expect(await brandOf()).toEqual({
      "old-gg": "default",
      "dev-single": "t_pilot",
      "prod-window": "default",
      "gg-new": "t_pilot",
      "switcher-new": "t_pilot",
      "demo-named": "default",
      "dev-multi": "t_pilot",
    });
  });

  it("gives each memory row ONE brand: the brand of its most recent folded thread, else the demo", async () => {
    const rows = await inSchema(async (q) => (await q(`SELECT user_id, client_id FROM user_memory`)).rows);
    const byUser = Object.fromEntries(rows.map((r) => [r.user_id, r.client_id]));
    expect(byUser[ids["ggUser"]!]).toBe("t_pilot"); // gg-new (5-Oct) is newer than old-gg (demo)
    expect(byUser[ids["demoUser"]!]).toBe("t_pilot"); // its only folded thread ran on single-brand dev
    expect(byUser[ids["switcher"]!]).toBe("default"); // nothing folded
    expect(rows).toHaveLength(3); // never copied into two brands
  });

  it("swaps the indexes: per-brand active thread, (user_id, client_id) memory; client_id NOT NULL", async () => {
    const info = await inSchema(async (q) => ({
      idx: (await q(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`)).rows.map((r) => r.indexname),
      nullable: (await q(
        `SELECT table_name, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'client_id' AND table_name IN ('conversation_thread','user_memory')`,
      )).rows,
    }));
    expect(info.idx).toEqual(expect.arrayContaining(["conversation_thread_one_active_brand", "conversation_thread_conv_client_idx", "user_memory_user_client_unique", "conversation_user_unique"]));
    expect(info.idx).not.toContain("conversation_thread_one_active");
    expect(info.idx).not.toContain("user_memory_user_unique");
    expect(info.nullable.every((r) => r.is_nullable === "NO")).toBe(true);
  });

  it("is idempotent: a second run changes nothing and does not fail", async () => {
    const before = await brandOf();
    await migrate();
    expect(await brandOf()).toEqual(before);
  });

  it("the pre-43 code still works: its thread insert gets the user's brand, its active-thread transitions are allowed", async () => {
    const out = await inSchema(async (q) => {
      // Old startThreadOn: deactivate EVERY active row of the conversation, insert an active one — no client_id.
      await q(`UPDATE conversation_thread SET is_active = false WHERE conversation_id = $1 AND is_active`, [ids["switcher.conv"]]);
      const a = await q(`INSERT INTO conversation_thread (conversation_id, title, is_active) VALUES ($1, 'old-code', true) RETURNING client_id`, [ids["switcher.conv"]]);
      // Old getOrCreateConversation: ON CONFLICT ("user_id") must still find its index.
      const c = await q(`INSERT INTO conversation (user_id) VALUES ($1) ON CONFLICT ("user_id") DO NOTHING RETURNING id`, [ids["switcher"]]);
      return { client: a.rows[0].client_id, conflictRows: c.rows.length };
    });
    expect(out.client).toBe("t_pilot");
    expect(out.conflictRows).toBe(0);
  });

  it("the pre-43 code's memory upsert is the one write that fails (logged and retried by the fold), never a silent cross-brand write", async () => {
    await expect(
      inSchema((q) => q(`INSERT INTO user_memory (user_id, persona) VALUES ($1, '{}') ON CONFLICT ("user_id") DO UPDATE SET persona = EXCLUDED.persona`, [ids["switcher"]])),
    ).rejects.toThrow(/no unique or exclusion constraint/);
  });

  it("two brands may each hold an active thread and a memory row for one user", async () => {
    await inSchema(async (q) => {
      await q(`INSERT INTO conversation_thread (conversation_id, client_id, title, is_active) VALUES ($1, 'default', 'demo-active', true)`, [ids["switcher.conv"]]);
      await q(`INSERT INTO user_memory (user_id, client_id) VALUES ($1, 't_pilot')`, [ids["switcher"]]);
    });
  });
});

type Who = "f" | "y";
const users: Record<Who, string> = { f: "", y: "" };
let app: express.Express;

describe.skipIf(!LOCAL)("Ask history and memory are separate per brand (routes + store, local Postgres)", () => {
  const seeded: { demoThread: string; xThread: string; yThread: string; dmThread: string } = { demoThread: "", xThread: "", yThread: "", dmThread: "" };

  async function switchTo(who: Who, brand: string | null): Promise<void> {
    const { pool } = await import("@workspace/db");
    await pool.query(`UPDATE users SET default_brand_id = $2 WHERE id = $1`, [users[who], brand]);
    const { forgetUserBrand } = await import("../features/auth/user-brand.js");
    forgetUserBrand(users[who]);
  }

  /** A thread with two answered questions (enough to fold into memory), created as `brand`. */
  async function seedThread(userId: string, brand: string, label: string): Promise<string> {
    const { runWithBrand } = await import("./brand-context.js");
    const store = await import("../features/ask/conversation-store.js");
    return runWithBrand(brand, async () => {
      const t = await store.startThread(userId, { kind: "board", ref: "network-pulse", label }, undefined, { reuseEmpty: false });
      for (const n of [1, 2]) {
        await store.appendMessage(t.id, { role: "user", text: `${label} question ${n}` });
        await store.appendMessage(t.id, { role: "munim", text: `${label} answer ${n}`, answer: { answer: `${label} answer ${n}` } });
      }
      return t.id;
    });
  }

  beforeAll(async () => {
    const schema = await import("./ensure-schema.js");
    await schema.ensureSsoSchema();
    await schema.ensureConversationSchema();
    await schema.ensureUserMemorySchema();
    await schema.ensureBrandScopedAskSchema();
    const { resetBrandCache } = await import("./brand-profile.js");
    resetBrandCache();
    const { pool } = await import("@workspace/db");
    for (const [who, brand] of [["f", null], ["y", X]] as const) {
      const { rows } = await pool.query(`INSERT INTO users (email, password_hash, brand_id) VALUES ($1, 'x', $2) RETURNING id`, [`${who}-${RUN}@hist.test`, brand]);
      users[who] = rows[0].id;
    }

    const { default: router } = await import("../routes/index.js");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.header("x-test-user") as Who | undefined;
      (req as unknown as { session: Record<string, unknown> }).session = {
        userId: who ? users[who] : undefined,
        save: (cb: (e?: unknown) => void) => cb(),
      };
      next();
    });
    app.use("/api", router);

    seeded.demoThread = await seedThread(users.f, "demo", `hist-${RUN}-demo`);
    seeded.xThread = await seedThread(users.f, X, `hist-${RUN}-x`);
    seeded.yThread = await seedThread(users.y, X, `hist-${RUN}-y`);
    // A WhatsApp DM thread, created the DM handler's way (its own pointer) on the demo.
    const { runWithBrand } = await import("./brand-context.js");
    const store = await import("../features/ask/conversation-store.js");
    seeded.dmThread = await runWithBrand("demo", async () => (await store.startBackgroundThread(users.f, { kind: "whatsapp-dm", label: "WhatsApp" }, `hist-${RUN}-dm`)).id);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`DELETE FROM users WHERE email LIKE $1`, [`%-${RUN}@hist.test`]); // conversation, threads, messages, memory cascade
    process.env = env;
  });

  const as = (who: Who, r: request.Test) => r.set("x-test-user", who);
  const text = (body: unknown) => JSON.stringify(body);

  it("stores each thread under the brand it was created in", async () => {
    const { pool } = await import("@workspace/db");
    const { rows } = await pool.query(`SELECT id, client_id FROM conversation_thread WHERE id = ANY($1::uuid[])`, [Object.values(seeded)]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.client_id]));
    expect(byId[seeded.demoThread]).toBe("default");
    expect(byId[seeded.dmThread]).toBe("default");
    expect(byId[seeded.xThread]).toBe(X);
    expect(byId[seeded.yThread]).toBe(X);
  });

  it("the demo rail, search, open and export never show brand X's conversations", async () => {
    await switchTo("f", null);
    const conv = await as("f", request(app).get("/api/conversation"));
    expect(conv.status).toBe(200);
    expect(text(conv.body)).toContain(`hist-${RUN}-demo`);
    expect(text(conv.body)).not.toContain(`hist-${RUN}-x`);
    expect(text(conv.body)).not.toContain(`hist-${RUN}-y`);
    const search = await as("f", request(app).get(`/api/conversation/threads?search=hist-${RUN}`));
    expect(text(search.body)).not.toContain(`hist-${RUN}-x`);
    // naming brand X's thread in ?threadId falls back to the demo's own active thread
    const view = await as("f", request(app).get(`/api/conversation?threadId=${seeded.xThread}`));
    expect(view.body.activeThreadId).not.toBe(seeded.xThread);
    expect(text(view.body.messages)).not.toContain(`hist-${RUN}-x`);
    const all = await as("f", request(app).get("/api/conversation/export"));
    expect(all.text).toContain(`hist-${RUN}-demo`);
    expect(all.text).not.toContain(`hist-${RUN}-x`);
  });

  it("on brand X the same user sees only brand X, and the demo's threads (web and WhatsApp) are not found by id", async () => {
    await switchTo("f", X);
    const conv = await as("f", request(app).get("/api/conversation"));
    expect(conv.status).toBe(200);
    expect(text(conv.body)).toContain(`hist-${RUN}-x`);
    expect(text(conv.body)).not.toContain(`hist-${RUN}-demo`);
    // another user's thread on the SAME brand is not theirs either
    expect(text(conv.body)).not.toContain(`hist-${RUN}-y`);
    for (const id of [seeded.demoThread, seeded.dmThread, seeded.yThread]) {
      expect((await as("f", request(app).post(`/api/conversation/${id}/resume`))).status).toBe(404);
      expect((await as("f", request(app).get(`/api/conversation/${id}/export`))).status).toBe(404);
      expect((await as("f", request(app).patch(`/api/conversation/${id}/pin`).send({ pinned: true }))).status).toBe(404);
      expect((await as("f", request(app).patch(`/api/conversation/${id}/title`).send({ title: "hijack" }))).status).toBe(404);
      expect((await as("f", request(app).delete(`/api/conversation/${id}/context`))).status).toBe(404);
      expect((await as("f", request(app).delete(`/api/conversation/${id}`))).status).toBe(404);
    }
    const { pool } = await import("@workspace/db");
    const { rows } = await pool.query(`SELECT title, pinned FROM conversation_thread WHERE id = $1`, [seeded.demoThread]);
    expect(rows[0]).toEqual({ title: `hist-${RUN}-demo question 1`, pinned: false }); // untouched
  });

  it("brand X cannot continue (or fold into memory) a demo thread; each brand keeps its own active thread", async () => {
    const { runWithBrand } = await import("./brand-context.js");
    const store = await import("../features/ask/conversation-store.js");
    const { foldThreadIntoUserMemory } = await import("../features/ask/persona-memory.js");
    const extract = async () => ({ role: "founder", focusStores: [], focusTopics: [`topic-${RUN}`], preferences: [], notes: [], intent: "checked" });

    await runWithBrand(X, async () => {
      // POST /api/ask with a client threadId resolves it through these two.
      expect(await store.getOwnedThread(users.f, seeded.demoThread)).toBeUndefined();
      expect(await store.markThreadActive(users.f, seeded.demoThread)).toBeUndefined();
      expect(await foldThreadIntoUserMemory(users.f, seeded.demoThread, { extract })).toEqual({ kind: "skipped", reason: "no-thread" });
      expect(await store.markThreadActive(users.f, seeded.xThread)).toMatchObject({ id: seeded.xThread, isActive: true });
    });
    await runWithBrand("demo", async () => {
      expect(await store.peekActiveThreadId(users.f)).toBe(seeded.demoThread); // X's activation did not move the demo's pointer
      expect(await foldThreadIntoUserMemory(users.f, seeded.demoThread, { extract })).toMatchObject({ kind: "folded" });
    });
    const xMemory = await as("f", request(app).get("/api/conversation/memory"));
    expect(text(xMemory.body)).not.toContain(`topic-${RUN}`); // the fold went to the demo's memory only
  });

  it("memory is read, saved and forgotten per brand", async () => {
    await switchTo("f", X);
    const put = await as("f", request(app).put("/api/conversation/memory").send({ persona: { focusTopics: [`x-only-${RUN}`] } }));
    expect(put.status).toBe(200);
    await switchTo("f", null);
    const demo = await as("f", request(app).get("/api/conversation/memory"));
    expect(text(demo.body)).toContain(`topic-${RUN}`);
    expect(text(demo.body)).not.toContain(`x-only-${RUN}`);
    // forgetting on the demo leaves brand X's memory alone
    expect((await as("f", request(app).delete("/api/conversation/memory"))).status).toBe(200);
    await switchTo("f", X);
    const x = await as("f", request(app).get("/api/conversation/memory"));
    expect(text(x.body)).toContain(`x-only-${RUN}`);
    // another user on the same brand has none of it
    const y = await as("y", request(app).get("/api/conversation/memory"));
    expect(text(y.body)).not.toContain(`x-only-${RUN}`);
  });

  it("clearing history on brand X leaves the demo's threads", async () => {
    await switchTo("f", X);
    expect((await as("f", request(app).delete("/api/conversation/history"))).status).toBe(200);
    const { pool } = await import("@workspace/db");
    const { rows } = await pool.query(`SELECT id FROM conversation_thread WHERE id = ANY($1::uuid[])`, [[seeded.demoThread, seeded.dmThread, seeded.xThread, seeded.yThread]]);
    const left = rows.map((r) => r.id).sort();
    expect(left).toEqual([seeded.demoThread, seeded.dmThread, seeded.yThread].sort());
  });
});
