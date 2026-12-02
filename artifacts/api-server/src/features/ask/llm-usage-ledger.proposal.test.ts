/**
 * The ledger's proposal columns (agent write-tools spec §6): the run row
 * writes what the answer proposed, a route-computed proposal updates the row
 * after its insert lands, and an approve write marks it accepted only once
 * its own response went out with a 2xx. The database is a fake — nothing here
 * reaches Postgres.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const calls = vi.hoisted(() => ({ inserts: [] as { table: unknown; values: unknown }[], updates: [] as { table: unknown; set: unknown; where: unknown }[], order: [] as string[] }));
const gate = vi.hoisted(() => ({ release: () => {} }));

vi.mock("@workspace/db", () => {
  const askLlmRun = { askId: "ask_llm_run.ask_id", name: "ask_llm_run" };
  const askLlmUsage = { name: "ask_llm_usage" };
  return {
    askLlmRun,
    askLlmUsage,
    db: {
      insert: (table: unknown) => ({
        values: (values: unknown) =>
          new Promise<void>((resolve) => {
            // The run-row insert is held until the test releases it, so the
            // test can prove recordProposal waits for it.
            const done = () => {
              calls.inserts.push({ table, values });
              calls.order.push(`insert:${(table as { name: string }).name}`);
              resolve();
            };
            if ((table as { name: string }).name === "ask_llm_run") gate.release = done;
            else done();
          }),
      }),
      update: (table: unknown) => ({
        set: (set: unknown) => ({
          where: async (where: unknown) => {
            calls.updates.push({ table, set, where });
            calls.order.push("update");
          },
        }),
      }),
    },
  };
});
vi.mock("drizzle-orm", async (importOriginal) => {
  const real = await importOriginal<typeof import("drizzle-orm")>();
  return { ...real, eq: (a: unknown, b: unknown) => ({ eq: [a, b] }) };
});
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { markAcceptedOnSuccess, recordAskUsage, recordProposal } from "./llm-usage-ledger.js";
import type { AskResult } from "./ask-service.js";

const ASK_ID = "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e";
const result = (over: Partial<AskResult> = {}) => ({ answer: "a", ...over }) as AskResult;

beforeEach(() => {
  calls.inserts.length = 0;
  calls.updates.length = 0;
  calls.order.length = 0;
  gate.release = () => {};
});

describe("the run row", () => {
  it("uses the askId askQuestion minted and writes the answer's proposal record", async () => {
    const record = { tool: "propose_card" as const, action: "add", attachable: true, errors: [] };
    const p = recordAskUsage("q", result({ proposalRecord: record }), { askId: ASK_ID, source: "app" });
    gate.release();
    await p;
    const row = calls.inserts.find((i) => (i.table as { name: string }).name === "ask_llm_run")!.values as Record<string, unknown>;
    expect(row["askId"]).toBe(ASK_ID);
    expect(row["proposal"]).toEqual(record);
  });

  it("no proposal → null", async () => {
    const p = recordAskUsage("q", result(), { askId: ASK_ID, source: "app" });
    gate.release();
    await p;
    expect((calls.inserts[0]!.values as Record<string, unknown>)["proposal"]).toBeNull();
  });
});

describe("recordProposal (a route-computed proposal, after the answer)", () => {
  it("waits for the run row's insert, then updates that row", async () => {
    const insert = recordAskUsage("q", result(), { askId: ASK_ID, source: "app" });
    const update = recordProposal(ASK_ID, { tool: "route", action: "replace", attachable: true, errors: [] });
    await Promise.resolve();
    expect(calls.updates).toHaveLength(0);
    gate.release();
    await Promise.all([insert, update]);
    expect(calls.order).toEqual(["insert:ask_llm_run", "update"]);
    expect(calls.updates[0]).toMatchObject({ set: { proposal: { tool: "route", action: "replace" } }, where: { eq: ["ask_llm_run.ask_id", ASK_ID] } });
  });

  it("ignores a missing or malformed askId", async () => {
    await recordProposal(undefined, { tool: "route", action: "add", attachable: true, errors: [] });
    await recordProposal("not-a-uuid", { tool: "route", action: "add", attachable: true, errors: [] });
    expect(calls.updates).toHaveLength(0);
  });
});

describe("markAcceptedOnSuccess (the approve writes)", () => {
  const fakeRes = (statusCode: number) => Object.assign(new EventEmitter(), { statusCode });

  it("marks the proposal accepted after a 2xx response", async () => {
    const res = fakeRes(201);
    markAcceptedOnSuccess(res, ASK_ID);
    expect(calls.updates).toHaveLength(0);
    res.emit("finish");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.updates[0]).toMatchObject({ set: { proposalAccepted: true }, where: { eq: ["ask_llm_run.ask_id", ASK_ID] } });
  });

  it("does nothing on a failed write, or without an askId", async () => {
    const failed = fakeRes(409);
    markAcceptedOnSuccess(failed, ASK_ID);
    failed.emit("finish");
    const plain = fakeRes(200);
    markAcceptedOnSuccess(plain, undefined);
    plain.emit("finish");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.updates).toHaveLength(0);
  });
});
