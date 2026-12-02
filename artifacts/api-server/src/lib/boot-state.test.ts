import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetBootStateForTests,
  bootDiagnostics,
  bootPhase,
  isBootReady,
  markBootComplete,
  markBootFailed,
  markBootStarted,
} from "./boot-state.js";

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

beforeEach(() => {
  _resetBootStateForTests();
  delete process.env["BOOT_READY_DEADLINE_MS"];
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env["BOOT_READY_DEADLINE_MS"];
});

describe("boot readiness gate", () => {
  it("is ready when no bootstrap was ever registered", () => {
    // Unit tests and one-off scripts never call markBootStarted(); they must
    // not be gated by a bootstrap that does not exist in their process.
    expect(bootPhase()).toBe("not-started");
    expect(isBootReady()).toBe(true);
  });

  it("withholds readiness while the bootstrap chain is running", () => {
    markBootStarted();

    expect(bootPhase()).toBe("in-progress");
    expect(isBootReady()).toBe(false);
  });

  it("reports ready once the bootstrap chain completes", () => {
    markBootStarted();
    markBootComplete();

    expect(bootPhase()).toBe("complete");
    expect(isBootReady()).toBe(true);
  });

  it("reports ready when the bootstrap chain FAILS", () => {
    // A broken seed must not hold the container out of service permanently —
    // that would be strictly worse than the un-gated behaviour it replaces.
    markBootStarted();
    markBootFailed(new Error("seedBuiltinBoards exploded"));

    expect(bootPhase()).toBe("failed");
    expect(isBootReady()).toBe(true);
  });

  it("reports ready once boot outruns its deadline, so a hung boot cannot fail the deploy", () => {
    vi.useFakeTimers();
    process.env["BOOT_READY_DEADLINE_MS"] = "5000";
    markBootStarted();

    vi.advanceTimersByTime(4_999);
    expect(isBootReady()).toBe(false);

    vi.advanceTimersByTime(2);
    expect(bootPhase()).toBe("timed-out");
    expect(isBootReady()).toBe(true);
  });

  it("keeps the first settlement — a late completion cannot overwrite a failure", () => {
    markBootStarted();
    markBootFailed(new Error("first"));
    markBootComplete();

    expect(bootPhase()).toBe("failed");
  });

  it("reports uptime and boot duration for cold-start correlation", () => {
    markBootStarted();
    markBootComplete();
    const diagnostics = bootDiagnostics();

    expect(diagnostics.ready).toBe(true);
    expect(diagnostics.phase).toBe("complete");
    expect(diagnostics.bootMs).toBeGreaterThanOrEqual(0);
    expect(diagnostics.uptimeSec).toBeGreaterThanOrEqual(0);
  });
});
