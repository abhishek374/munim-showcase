/**
 * startThread's `reuseEmpty: false` — the store half of "concurrent eval
 * streams never share a thread".
 *
 * The bug (15-Sep threeway and postfix runs): POST /conversation/threads hands
 * back the account's ACTIVE thread while it is empty. That row is one per
 * account in the shared database, so two eval processes on one account —
 * through different api-servers — were both handed it, and each answered with
 * the other's turns in its history.
 *
 * Runs against a fake executor (the real schema tables, a scripted `db`), so no
 * DATABASE_URL is ever dialled — worktree rule, the real .env is prod Neon.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Op = "select" | "insert" | "update";
type Rows = Record<string, unknown>[];
/** A scripted result, or one computed from the inserted values. */
type Step = Rows | ((values: unknown) => Rows);

const fake = vi.hoisted(() => {
  const state = {
    script: { select: [] as Step[], insert: [] as Step[], update: [] as Step[] },
    log: [] as { op: Op; values?: unknown }[],
  };
  // Every builder method returns the query itself; awaiting it takes the next
  // scripted result for that kind of statement. A statement nobody scripted
  // throws, so a code path the test did not expect fails loudly.
  const query = (op: Op) => {
    let values: unknown;
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "limit", "set", "onConflictDoNothing", "returning"]) {
      q[m] = () => q;
    }
    q["values"] = (v: unknown) => {
      values = v;
      return q;
    };
    q["then"] = (resolve: (rows: Rows) => unknown, reject: (err: unknown) => unknown) => {
      state.log.push({ op, values });
      const step = state.script[op].shift();
      if (step === undefined) return Promise.reject(new Error(`unscripted ${op}`)).then(resolve, reject);
      return Promise.resolve(typeof step === "function" ? step(values) : step).then(resolve, reject);
    };
    return q;
  };
  const executor: Record<string, unknown> = {
    select: () => query("select"),
    insert: () => query("insert"),
    update: () => query("update"),
    execute: async () => undefined,
    transaction: async (fn: (tx: unknown) => unknown) => fn(executor),
  };
  return { state, executor };
});

vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workspace/db")>()),
  db: fake.executor,
}));

const { startThread } = await import("./conversation-store.js");

const CONVERSATION = "c0000000-0000-4000-8000-000000000001";
const EMPTY_ACTIVE = "a0000000-0000-4000-8000-000000000001";
const emptyActive = { id: EMPTY_ACTIVE, conversationId: CONVERSATION, isActive: true, title: "New conversation" };

/**
 * The statements one POST /threads runs on an account whose active thread is
 * still empty — what every api-server reads from the shared database until a
 * first message lands in it.
 */
function scriptEmptyActiveAccount(path: "reuse" | "fresh"): void {
  const { script } = fake.state;
  script.insert.push([{ id: CONVERSATION }]); // getOrCreateConversation
  script.select.push([emptyActive]); // the active thread
  if (path === "reuse") {
    script.select.push([]); // its messages — none
    script.update.push([emptyActive]); // retitle and hand it back
    return;
  }
  script.update.push([]); // deactivate every active row
  script.insert.push((values) => [{ ...(values as object), id: randomUUID() }]); // the new thread
}

beforeEach(() => {
  fake.state.script = { select: [], insert: [], update: [] };
  fake.state.log = [];
});

describe("startThread — reuseEmpty", () => {
  it("default: hands back the empty active thread (the web's New keeps not littering history)", async () => {
    scriptEmptyActiveAccount("reuse");
    const t = await startThread("u", null);
    expect(t.id).toBe(EMPTY_ACTIVE);
    expect(fake.state.log.filter((l) => l.op === "insert")).toHaveLength(1); // conversation only
  });

  it("reuseEmpty:false inserts a new active thread even when the active one is empty", async () => {
    scriptEmptyActiveAccount("fresh");
    const t = await startThread("u", null, undefined, { reuseEmpty: false });
    expect(t.id).not.toBe(EMPTY_ACTIVE);
    const inserts = fake.state.log.filter((l) => l.op === "insert");
    expect(inserts).toHaveLength(2);
    expect(inserts[1]!.values).toMatchObject({ conversationId: CONVERSATION, isActive: true });
    // The emptiness probe is skipped entirely: one select (the active row), no message count.
    expect(fake.state.log.filter((l) => l.op === "select")).toHaveLength(1);
  });

  it("two streams on one account, each seeing the same empty active thread: default shares it, fresh never does", async () => {
    scriptEmptyActiveAccount("reuse");
    scriptEmptyActiveAccount("reuse");
    const shared = [await startThread("u", null), await startThread("u", null)];
    expect(shared[0]!.id).toBe(shared[1]!.id); // the bug, reproduced

    scriptEmptyActiveAccount("fresh");
    scriptEmptyActiveAccount("fresh");
    const fresh = [
      await startThread("u", null, undefined, { reuseEmpty: false }),
      await startThread("u", null, undefined, { reuseEmpty: false }),
    ];
    expect(fresh[0]!.id).not.toBe(fresh[1]!.id);
    expect(fresh.map((t) => t.id)).not.toContain(EMPTY_ACTIVE);
  });
});
