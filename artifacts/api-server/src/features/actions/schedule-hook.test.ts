/**
 * runActionsAfterBrandRefresh — the data-version lane opened by POST
 * /api/brand/refresh (dev has no scheduler tick). The claim, the ledger and
 * the pass are mocked: this pins the gating, not the pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const claimWindow = vi.fn(async () => true);
const latestLedgerDataVersion = vi.fn(async (): Promise<string | null> => "v-old");
const runActionsInvestigationPass = vi.fn(async () => ({ boards: [] }));
vi.mock("../materializations/scheduler.js", () => ({ claimWindow, releaseWindow: vi.fn(async () => undefined), satisfyWindow: vi.fn(async () => undefined) }));
vi.mock("./insight-ledger.js", () => ({ latestLedgerDataVersion }));
vi.mock("./background-pass.js", () => ({ runActionsInvestigationPass }));

const { runActionsAfterBrandRefresh, ACTIONS_WINDOW_SLUG } = await import("./schedule-hook.js");

describe("runActionsAfterBrandRefresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ACTIONS_INVESTIGATION = "on";
  });
  afterEach(() => {
    delete process.env.ACTIONS_INVESTIGATION;
  });

  it("claims the new data version's window and runs one pass", async () => {
    expect(await runActionsAfterBrandRefresh("v-new", "test")).toBe(true);
    expect(claimWindow).toHaveBeenCalledWith(ACTIONS_WINDOW_SLUG, "version", "v-new", "test");
    await vi.waitFor(() => expect(runActionsInvestigationPass).toHaveBeenCalledTimes(1));
  });

  it("does nothing when the ledger already holds this version, or another caller holds the claim", async () => {
    latestLedgerDataVersion.mockResolvedValueOnce("v-new");
    expect(await runActionsAfterBrandRefresh("v-new")).toBe(false);
    claimWindow.mockResolvedValueOnce(false);
    expect(await runActionsAfterBrandRefresh("v-new")).toBe(false);
    expect(runActionsInvestigationPass).not.toHaveBeenCalled();
  });

  it("is a no-op with ACTIONS_INVESTIGATION=off or no data version, and never throws", async () => {
    process.env.ACTIONS_INVESTIGATION = "off";
    expect(await runActionsAfterBrandRefresh("v-new")).toBe(false);
    process.env.ACTIONS_INVESTIGATION = "on";
    expect(await runActionsAfterBrandRefresh(null)).toBe(false);
    expect(claimWindow).not.toHaveBeenCalled();
    latestLedgerDataVersion.mockRejectedValueOnce(new Error("db down"));
    expect(await runActionsAfterBrandRefresh("v-new")).toBe(false);
  });
});
