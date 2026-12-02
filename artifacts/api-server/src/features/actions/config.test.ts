/**
 * The actions flags' DEFAULTS are what every environment silently runs.
 * Pin them so a change is a deliberate, reviewed diff (same stance as
 * ask/config.test.ts).
 */
import { describe, expect, it } from "vitest";
import { actionsClusterEnabled } from "./config.js";

describe("actions config defaults", () => {
  it("clustering is OFF when ACTIONS_CLUSTER is unset — today's flat list", () => {
    expect(actionsClusterEnabled({})).toBe(false);
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: "" })).toBe(false);
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: "off" })).toBe(false);
  });

  it("ACTIONS_CLUSTER=on switches it on (true / 1 accepted too)", () => {
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: "on" })).toBe(true);
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: " ON " })).toBe(true);
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: "true" })).toBe(true);
    expect(actionsClusterEnabled({ ACTIONS_CLUSTER: "1" })).toBe(true);
  });
});
