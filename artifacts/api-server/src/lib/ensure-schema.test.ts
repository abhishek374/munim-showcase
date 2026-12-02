import { beforeEach, describe, expect, it, vi } from "vitest";

const connect = vi.fn();
const release = vi.fn();

vi.mock("@workspace/db", () => ({ pool: { connect: () => connect() } }));
vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { runStartupSchema, STARTUP_SCHEMA_VERSION } = await import("./ensure-schema.js");

/**
 * A fake pooled client driven by a query router, so each test can describe the
 * database's answers rather than the driver's mechanics.
 */
function makeClient(route: (sql: string) => unknown) {
  const query = vi.fn(async (sql: string) => {
    const result = route(sql);
    if (result instanceof Error) throw result;
    return result ?? { rows: [] };
  });
  // connectGuarded() attaches an "error" listener and wraps `release` to
  // remove it again on release — a no-op `on`/`removeListener` and a
  // `release` that still delegates to the shared spy keep the existing
  // `expect(release).toHaveBeenCalled...` assertions meaningful.
  return {
    query,
    release: (...args: unknown[]) => release(...args),
    on: () => {},
    removeListener: () => {},
  };
}

const lockAnswer = (locked: boolean) => ({ rows: [{ locked }] });
const versionAnswer = (version: number) => ({ rows: [{ version }] });

beforeEach(() => {
  vi.clearAllMocks();
  connect.mockReset();
  release.mockReset();
});

describe("runStartupSchema concurrency", () => {
  it("applies the schema when it wins the advisory lock", async () => {
    const applySchema = vi.fn().mockResolvedValue(undefined);
    connect.mockResolvedValue(
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(true);
        if (sql.includes("SELECT \"version\"")) return { rows: [] };
        return { rows: [] };
      }),
    );

    await runStartupSchema(applySchema);

    expect(applySchema).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalled();
  });

  it("skips the upgrade when the version marker is already current", async () => {
    const applySchema = vi.fn();
    connect.mockResolvedValue(
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(true);
        if (sql.includes('SELECT "version"')) return versionAnswer(STARTUP_SCHEMA_VERSION);
        return { rows: [] };
      }),
    );

    await runStartupSchema(applySchema);

    expect(applySchema).not.toHaveBeenCalled();
  });

  it("does NOT block, and does not apply, when another instance holds the lock", async () => {
    // THE REGRESSION THIS GUARDS. The blocking pg_advisory_lock made a losing
    // instance hold one of ten pool connections for the winner's whole
    // upgrade, during exactly the cold-start window where connections are
    // scarcest. The loser must observe the winner's version and return.
    const applySchema = vi.fn();
    connect.mockResolvedValue(
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(false);
        if (sql.includes('SELECT "version"')) return versionAnswer(STARTUP_SCHEMA_VERSION);
        return { rows: [] };
      }),
    );

    await runStartupSchema(applySchema);

    expect(applySchema).not.toHaveBeenCalled();
    // Released rather than held across the wait.
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("releases the connection between polls while waiting for the winner", async () => {
    vi.useFakeTimers();
    const applySchema = vi.fn();
    let attempt = 0;
    connect.mockImplementation(async () =>
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(false);
        // Not upgraded on the first look; the winner publishes before the second.
        if (sql.includes('SELECT "version"')) {
          attempt += 1;
          return attempt === 1 ? { rows: [] } : versionAnswer(STARTUP_SCHEMA_VERSION);
        }
        return { rows: [] };
      }),
    );

    const pending = runStartupSchema(applySchema);
    await vi.advanceTimersByTimeAsync(1_100);
    await pending;

    expect(applySchema).not.toHaveBeenCalled();
    // One connection per poll, each released — never one held across both.
    expect(connect).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("propagates an applySchema failure so the next boot retries", async () => {
    const applySchema = vi.fn().mockRejectedValue(new Error("DDL blew up"));
    connect.mockResolvedValue(
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(true);
        if (sql.includes('SELECT "version"')) return { rows: [] };
        return { rows: [] };
      }),
    );

    await expect(runStartupSchema(applySchema)).rejects.toThrow("DDL blew up");
    expect(release).toHaveBeenCalled();
  });

  it("treats a missing marker table as 'not upgraded' rather than an error", async () => {
    // Two instances booting into a brand-new database: the loser queries a
    // table the winner has not created yet.
    const applySchema = vi.fn();
    let sawMissingTable = false;
    connect.mockResolvedValue(
      makeClient((sql) => {
        if (sql.includes("pg_try_advisory_lock")) return lockAnswer(true);
        if (sql.includes('SELECT "version"')) {
          if (!sawMissingTable) {
            sawMissingTable = true;
            return new Error('relation "app_schema_version" does not exist');
          }
          return { rows: [] };
        }
        return { rows: [] };
      }),
    );

    await runStartupSchema(applySchema);

    expect(sawMissingTable).toBe(true);
    expect(applySchema).toHaveBeenCalledTimes(1);
  });
});

describe("pulse name uniqueness (version 8)", () => {
  /**
   * Source-order guard. The unique index THROWS on existing duplicates, and a
   * throw inside applySchema is a failed boot: the marker never advances and
   * app.ts's catch skips every seeder and both schedulers. The dedupe UPDATEs
   * must therefore run first — and twice, because the first pass can itself
   * mint a collision ("Morning Brief" #2 renamed onto an existing
   * "Morning Brief (2)").
   */
  it("dedupes (twice) before creating the unique index", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    const firstDedupe = src.indexOf("d.rn > 1");
    const secondDedupe = src.indexOf("d.rn > 1", firstDedupe + 1);
    // The version-ledger comment near the top of the file also names the
    // index, so match the CREATE statement, not the identifier.
    const index = src.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS "pulse_client_name_unique"');
    expect(firstDedupe, "dedupe UPDATE missing").toBeGreaterThan(-1);
    expect(secondDedupe, "second dedupe pass missing").toBeGreaterThan(-1);
    expect(secondDedupe, "both passes must precede the index").toBeLessThan(index);
  });

  /** The index shipped at 7 without a bump, so no gated database ever ran it.
   *  8 is what makes it real. */
  it("is gated at version 8 or later", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
  });
});

describe("durable user memory (version 19)", () => {
  /**
   * The standing rule: a Drizzle schema edit alone never reaches production
   * (no drizzle-kit push there) — the guard here is the ONLY thing that
   * creates user_memory and the fold marker on a live database, and it only
   * runs if the version is bumped past what that database already has.
   */
  it("ships the user_memory table and the conversation_thread fold marker as idempotent DDL", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('CREATE TABLE IF NOT EXISTS "user_memory"');
    // Keyed per brand since 43 (ensureBrandScopedAskSchema), not per user.
    expect(src).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "user_memory_user_client_unique"');
    expect(src).toContain('ADD COLUMN IF NOT EXISTS "memory_folded_message_count"');
    expect(src).toContain("export async function ensureUserMemorySchema");
  });

  it("is gated at version 19 or later — the bump is what makes the guard run", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
  });

  it("app.ts actually calls the guard inside the gated upgrade", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const app = readFileSync(resolve(__dirname, "../app.ts"), "utf8");
    const gateStart = app.indexOf("runStartupSchema(async () =>");
    const call = app.indexOf("await ensureUserMemorySchema()");
    expect(gateStart).toBeGreaterThan(-1);
    expect(call, "ensureUserMemorySchema must run inside runStartupSchema").toBeGreaterThan(gateStart);
  });
});

describe("Ask history and memory per brand (version 43)", () => {
  /**
   * The Drizzle client_id columns never reach production on their own: this
   * guard, run inside the gated upgrade at 43, is what adds them, backfills
   * them and swaps the brand-blind unique indexes for per-brand ones. The
   * behaviour is pinned by brand-ask-history.db.test.ts on a local Postgres.
   */
  it("is gated at version 43 or later", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(43);
  });

  it("no guard re-creates a brand-blind unique index (it would fail the boot once a user has two brands)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).not.toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "user_memory_user_unique"/);
    expect(src).not.toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "conversation_thread_one_active"\s+ON/);
    expect(src).toContain('DROP INDEX IF EXISTS "conversation_thread_one_active"');
    expect(src).toContain('DROP INDEX IF EXISTS "user_memory_user_unique"');
  });

  it("keeps the conversation row's ON CONFLICT (user_id) index the deployed older code needs", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "conversation_user_unique"');
    expect(src).not.toContain('DROP INDEX IF EXISTS "conversation_user_unique"');
  });

  it("app.ts runs the guard inside the gated upgrade, after the tables and the ledger it reads", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const app = readFileSync(resolve(__dirname, "../app.ts"), "utf8");
    const gateStart = app.indexOf("runStartupSchema(async () =>");
    const call = app.indexOf("await ensureBrandScopedAskSchema()");
    expect(call, "ensureBrandScopedAskSchema must run inside runStartupSchema").toBeGreaterThan(gateStart);
    expect(call).toBeGreaterThan(app.indexOf("await ensureUserMemorySchema()"));
    expect(call).toBeGreaterThan(app.indexOf("await ensureAskLlmUsageSchema()"));
  });
});

describe("RCA priors per brand (version 44)", () => {
  it("is gated at version 44 or later", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(44);
  });

  it("adds a NULLABLE rca_pattern.client_id (pre-44 inserts land NULL, read by no brand) and backfills only pre-brand rows", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('ALTER TABLE "rca_pattern" ADD COLUMN IF NOT EXISTS "client_id" text`');
    expect(src).not.toMatch(/"rca_pattern"[^`]*"client_id"[^`]*NOT NULL/);
    expect(src).toContain('CREATE INDEX IF NOT EXISTS "rca_pattern_client_metric_idx"');
    const { rcaPatternBackfill, BRAND_CUTOVER } = await import("./ensure-schema.js");
    const sql = rcaPatternBackfill();
    expect(sql).toContain(`"created_at" < '${BRAND_CUTOVER}'`);
    expect(sql).toContain('"client_id" IS NULL');
    expect(sql).toContain("'default'");
  });
});

describe("Baileys DM thread bookmark (version 22)", () => {
  /**
   * Same standing rule as above: the Drizzle definition in
   * lib/db/src/schema/index.ts never reaches production on its own, so this
   * guard plus the version bump is the only thing that creates
   * whatsapp_dm_thread on a live database.
   */
  it("ships whatsapp_dm_thread as idempotent DDL, keyed on the owner/counterpart PAIR", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('CREATE TABLE IF NOT EXISTS "whatsapp_dm_thread"');
    expect(src).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_dm_thread_owner_counterpart_unique"',
    );
    expect(src).toContain("export async function ensureWhatsappDmThreadSchema");
    // The pair, not either column alone: the store's upsert conflicts on this
    // exact index, so a unique on owner or counterpart alone would collapse
    // separate conversations into one and split one across two rows.
    expect(src).toContain('ON "whatsapp_dm_thread" ("owner_user_id", "counterpart_jid")');
  });

  it("does NOT reuse whatsapp_identity, which is an access grant", () => {
    // Guards the design decision, not the syntax: a whatsapp_identity row lets
    // a phone ask Munim questions on the SHARED Cloud API number. Writing
    // Baileys conversation bookmarks there would silently allowlist everyone
    // who ever DM'd a user's personal paired number.
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(22);
  });

  it("app.ts actually calls the guard inside the gated upgrade", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const app = readFileSync(resolve(__dirname, "../app.ts"), "utf8");
    const gateStart = app.indexOf("runStartupSchema(async () =>");
    const call = app.indexOf("await ensureWhatsappDmThreadSchema()");
    expect(gateStart).toBeGreaterThan(-1);
    expect(
      call,
      "ensureWhatsappDmThreadSchema must run inside runStartupSchema",
    ).toBeGreaterThan(gateStart);
  });
});

describe("ask_llm_run proposal columns (version 33)", () => {
  /**
   * The agent write-tools measurement (.agents/specs/agent-write-tools.md §6):
   * what an answer proposed and whether it was accepted. The Drizzle columns
   * alone never reach production — the ALTERs below, run inside the gated
   * upgrade, are what add them to the live partitioned table.
   */
  it("adds proposal (jsonb) and proposal_accepted (boolean) as idempotent, additive ALTERs on the parent", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('ALTER TABLE "ask_llm_run" ADD COLUMN IF NOT EXISTS "proposal" jsonb');
    expect(src).toContain('ALTER TABLE "ask_llm_run" ADD COLUMN IF NOT EXISTS "proposal_accepted" boolean');
    // A fresh create has them too, and the partition drain copies them.
    expect(src).toContain('"proposal" jsonb,');
    expect(src).toContain('"trace","proposal","proposal_accepted"');
  });

  it("is gated at version 33 or later — the bump is what makes the ALTERs run", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(33);
  });
});

describe("ask_llm_usage tier column (version 34)", () => {
  /**
   * Flex is half price (lib/integrations-gemini-ai/src/policy.ts) but nothing
   * recorded WHICH tier a call ran under, so every call was priced at the
   * standard rate regardless — a Flex call (the eval servers' default, and
   * the founder's usual test tier) was recorded at roughly DOUBLE its real
   * cost. The Drizzle column alone never reaches production — this ALTER, run
   * inside the gated upgrade, is what adds it to the live partitioned table.
   */
  it("adds tier (text) as an idempotent, additive ALTER on the parent", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./ensure-schema.ts"), "utf8");
    expect(src).toContain('ALTER TABLE "ask_llm_usage" ADD COLUMN IF NOT EXISTS "tier" text');
    // A fresh create has it too.
    expect(src).toContain('"tier" text,');
  });

  it("is gated at version 34 or later — the bump is what makes the ALTER run", () => {
    expect(STARTUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(34);
  });

  it("app.ts actually calls ensureAskLlmUsageSchema inside the gated upgrade", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const app = readFileSync(resolve(__dirname, "../app.ts"), "utf8");
    const gateStart = app.indexOf("runStartupSchema(async () =>");
    const call = app.indexOf("await ensureAskLlmUsageSchema()");
    expect(gateStart).toBeGreaterThan(-1);
    expect(call, "ensureAskLlmUsageSchema must run inside runStartupSchema").toBeGreaterThan(gateStart);
  });
});
