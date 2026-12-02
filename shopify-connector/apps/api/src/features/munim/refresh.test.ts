// The board refresh retries a data service error once (9-Oct-2026: a single HTTP 500 left the
// board stale until the next due sync, 6 h later).
import { describe, expect, it } from "vitest";
import type { Deps } from "../../deps.js";
import type { DataResponse } from "../../lib/data-service.js";
import { publishMunimLive, refreshMunimBoard } from "./refresh.js";

function depsReplying(...replies: Array<DataResponse | Error>) {
  const calls: string[] = [];
  const deps = {
    munim: { boards: { t1: "https://board.example" } },
    data: {
      post: async (path: string) => {
        calls.push(path);
        const r = replies.shift();
        if (!r) throw new Error("no reply left");
        if (r instanceof Error) throw r;
        return r;
      },
    },
  } as unknown as Deps;
  return { deps, calls };
}

const ok = { status: 200, body: { mode: "incremental", changed: ["fact_order"], delivered: { kind: "fly" } } };
const quiet = () => {};
const now = { retryDelayMs: 0 };

describe("Munim board refresh retry", () => {
  it("retries an HTTP 500 once and succeeds", async () => {
    const { deps, calls } = depsReplying({ status: 500, body: { error: "data service returned non-JSON (HTTP 500)" } }, ok);
    expect(await refreshMunimBoard(deps, "t1", quiet, now)).toEqual({ status: "refreshed", detail: "incremental" });
    expect(calls).toEqual(["/internal/munim/refresh", "/internal/munim/refresh"]);
  });

  it("retries a thrown error once, and reports the second failure", async () => {
    const { deps, calls } = depsReplying(new Error("socket hang up"), { status: 502, body: { error: "bad gateway" } });
    expect(await refreshMunimBoard(deps, "t1", quiet, now)).toEqual({ status: "failed", detail: "bad gateway" });
    expect(calls).toHaveLength(2);
  });

  it("does not retry busy (409) or a Munim build that failed", async () => {
    const busy = depsReplying({ status: 409, body: {} });
    expect((await refreshMunimBoard(busy.deps, "t1", quiet, now)).status).toBe("busy");
    expect(busy.calls).toHaveLength(1);
    const built = depsReplying({ status: 200, body: { delivered: { kind: "fly", reload: { build: { status: "failed", error: "boom" } } } } });
    expect((await refreshMunimBoard(built.deps, "t1", quiet, now)).status).toBe("failed");
    expect(built.calls).toHaveLength(1);
  });

  it("the hourly live refresh retries a 500 too", async () => {
    const { deps, calls } = depsReplying({ status: 500, body: {} }, { status: 200, body: { live: { through: "10:00" }, delivered: { kind: "fly" } } });
    expect(await publishMunimLive(deps, "t1", quiet, now)).toEqual({ status: "refreshed", detail: "10:00" });
    expect(calls).toEqual(["/internal/munim/live", "/internal/munim/live"]);
  });
});
