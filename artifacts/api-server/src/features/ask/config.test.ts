/**
 * The Ask feature flags' DEFAULTS are what every environment silently runs —
 * prod, dev, a local server, an eval server. A flag that is off unless set
 * is a flag nobody sets (ASK_DESIGN_REVIEW was born that way on 27-Aug and
 * prod ran without the node until 14-Sep while every eval ran with it on).
 * Pin the defaults so a change to them is a deliberate, reviewed diff.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  vi.resetModules();
});

async function load() {
  vi.resetModules();
  return import("./config.js");
}

describe("ask config defaults", () => {
  it("design review is ON when ASK_DESIGN_REVIEW is unset", async () => {
    delete process.env.ASK_DESIGN_REVIEW;
    expect((await load()).ASK_DESIGN_REVIEW).toBe(true);
  });

  it("design review stays ON for any value other than 'off' (the old 'on' still works)", async () => {
    process.env.ASK_DESIGN_REVIEW = "on";
    expect((await load()).ASK_DESIGN_REVIEW).toBe(true);
  });

  it("ASK_DESIGN_REVIEW=off is the explicit ablation switch", async () => {
    process.env.ASK_DESIGN_REVIEW = "off";
    expect((await load()).ASK_DESIGN_REVIEW).toBe(false);
  });

  it("anomaly gate v2 is OFF unless ASK_GATE_V2=on (flag off = today's v1 gate)", async () => {
    delete process.env.ASK_GATE_V2;
    expect((await load()).ASK_GATE_V2).toBe(false);
    process.env.ASK_GATE_V2 = "true";
    expect((await load()).ASK_GATE_V2).toBe(false);
    process.env.ASK_GATE_V2 = "on";
    expect((await load()).ASK_GATE_V2).toBe(true);
  });

  it("the gate's RCA policy defaults to 'strict' (15-Sep); only 'deviation' switches it", async () => {
    delete process.env.ASK_GATE_RCA_POLICY;
    expect((await load()).ASK_GATE_RCA_POLICY).toBe("strict");
    process.env.ASK_GATE_RCA_POLICY = "deviation";
    expect((await load()).ASK_GATE_RCA_POLICY).toBe("deviation");
    process.env.ASK_GATE_RCA_POLICY = "anything-else";
    expect((await load()).ASK_GATE_RCA_POLICY).toBe("strict");
  });

  it("agent recovery is ON by default; only ASK_AGENT_RECOVERY=off switches it (the ablation)", async () => {
    delete process.env.ASK_AGENT_RECOVERY;
    expect((await load()).ASK_AGENT_RECOVERY).toBe(true);
    process.env.ASK_AGENT_RECOVERY = "false";
    expect((await load()).ASK_AGENT_RECOVERY).toBe(true);
    process.env.ASK_AGENT_RECOVERY = "off";
    expect((await load()).ASK_AGENT_RECOVERY).toBe(false);
  });

  it("recovery hands over after TWO rejections by default; only ASK_AGENT_RECOVERY_AFTER=1 makes it one", async () => {
    delete process.env.ASK_AGENT_RECOVERY_AFTER;
    expect((await load()).ASK_AGENT_RECOVERY_AFTER).toBe(2);
    process.env.ASK_AGENT_RECOVERY_AFTER = "1";
    expect((await load()).ASK_AGENT_RECOVERY_AFTER).toBe(1);
    process.env.ASK_AGENT_RECOVERY_AFTER = "3";
    expect((await load()).ASK_AGENT_RECOVERY_AFTER).toBe(2);
    process.env.ASK_AGENT_RECOVERY_AFTER = "0";
    expect((await load()).ASK_AGENT_RECOVERY_AFTER).toBe(2);
  });

  it("workflow proposals are OFF unless ASK_WORKFLOW_PROPOSALS=on (off = the route's heuristics, the proposal nodes never routed to)", async () => {
    delete process.env.ASK_WORKFLOW_PROPOSALS;
    expect((await load()).ASK_WORKFLOW_PROPOSALS).toBe(false);
    process.env.ASK_WORKFLOW_PROPOSALS = "true";
    expect((await load()).ASK_WORKFLOW_PROPOSALS).toBe(false);
    process.env.ASK_WORKFLOW_PROPOSALS = "on";
    expect((await load()).ASK_WORKFLOW_PROPOSALS).toBe(true);
  });

  it("the standing-context marker is OFF unless ASK_STANDING_CONTEXT_MARKER=on (off = the answer prompt without rule 19, until its eval has run)", async () => {
    delete process.env.ASK_STANDING_CONTEXT_MARKER;
    expect((await load()).ASK_STANDING_CONTEXT_MARKER).toBe(false);
    process.env.ASK_STANDING_CONTEXT_MARKER = "true";
    expect((await load()).ASK_STANDING_CONTEXT_MARKER).toBe(false);
    process.env.ASK_STANDING_CONTEXT_MARKER = "on";
    expect((await load()).ASK_STANDING_CONTEXT_MARKER).toBe(true);
  });

  it("the gaps handoff is OFF unless ASK_AGENT_ON_GAPS=on (off = residual findings are logged and the answer ships)", async () => {
    delete process.env.ASK_AGENT_ON_GAPS;
    expect((await load()).ASK_AGENT_ON_GAPS).toBe(false);
    process.env.ASK_AGENT_ON_GAPS = "true";
    expect((await load()).ASK_AGENT_ON_GAPS).toBe(false);
    process.env.ASK_AGENT_ON_GAPS = "on";
    expect((await load()).ASK_AGENT_ON_GAPS).toBe(true);
  });

  it("custom formulas and the not-available handoff are ON unless set to 'off' (off = prompts, tools and routing as before)", async () => {
    delete process.env.ASK_DERIVED_QUERIES;
    delete process.env.ASK_AGENT_ON_UNAVAILABLE;
    const on = await load();
    expect(on.ASK_DERIVED_QUERIES).toBe(true);
    expect(on.ASK_AGENT_ON_UNAVAILABLE).toBe(true);
    process.env.ASK_DERIVED_QUERIES = "off";
    process.env.ASK_AGENT_ON_UNAVAILABLE = "off";
    const off = await load();
    expect(off.ASK_DERIVED_QUERIES).toBe(false);
    expect(off.ASK_AGENT_ON_UNAVAILABLE).toBe(false);
    delete process.env.ASK_DERIVED_QUERIES;
    delete process.env.ASK_AGENT_ON_UNAVAILABLE;
  });

  it("value discovery is OFF unless ASK_VALUE_DISCOVERY=on (off = the plan node runs unchanged)", async () => {
    delete process.env.ASK_VALUE_DISCOVERY;
    expect((await load()).ASK_VALUE_DISCOVERY).toBe(false);
    process.env.ASK_VALUE_DISCOVERY = "true";
    expect((await load()).ASK_VALUE_DISCOVERY).toBe(false);
    process.env.ASK_VALUE_DISCOVERY = "on";
    expect((await load()).ASK_VALUE_DISCOVERY).toBe(true);
  });

  it("value discovery's bounds default to a small cap, a short timeout, and a high (0.9) auto-substitute confidence bar", async () => {
    delete process.env.ASK_VALUE_DISCOVERY_TIMEOUT_MS;
    const c = await load();
    expect(c.ASK_VALUE_DISCOVERY_MAX_LOOKUPS).toBe(3);
    expect(c.ASK_VALUE_DISCOVERY_TIMEOUT_MS).toBe(1500);
    expect(c.ASK_VALUE_DISCOVERY_CONFIDENCE).toBe(0.9);
  });

  it("the pushback handoff is OFF unless ASK_AGENT_ON_PUSHBACK=on (off = the seven-label router)", async () => {
    delete process.env.ASK_AGENT_ON_PUSHBACK;
    expect((await load()).ASK_AGENT_ON_PUSHBACK).toBe(false);
    process.env.ASK_AGENT_ON_PUSHBACK = "true";
    expect((await load()).ASK_AGENT_ON_PUSHBACK).toBe(false);
    process.env.ASK_AGENT_ON_PUSHBACK = "on";
    expect((await load()).ASK_AGENT_ON_PUSHBACK).toBe(true);
  });

  it("Ask v2 roles are OFF unless ASK_ROLES=on; the composer models default to GEMINI_MODEL (Flash)", async () => {
    delete process.env.ASK_ROLES;
    delete process.env.ASK_COMPOSER_MODEL;
    delete process.env.ASK_COMPOSER_MODEL_HARD;
    let c = await load();
    expect(c.ASK_ROLES).toBe(false);
    expect(c.ASK_COMPOSER_MODEL).toBe(c.GEMINI_MODEL);
    expect(c.ASK_COMPOSER_MODEL_HARD).toBe(c.GEMINI_MODEL);
    expect([c.ASK_COMPOSER_MAX_TURNS, c.ASK_COMPOSER_MAX_TOOL_CALLS, c.ASK_COMPOSER_MAX_REJECTIONS]).toEqual([10, 16, 3]);
    process.env.ASK_ROLES = "true";
    expect((await load()).ASK_ROLES).toBe(false);
    process.env.ASK_ROLES = "on";
    process.env.ASK_COMPOSER_MODEL_HARD = "gemini-3.1-pro-preview";
    c = await load();
    expect(c.ASK_ROLES).toBe(true);
    expect(c.ASK_COMPOSER_MODEL_HARD).toBe("gemini-3.1-pro-preview");
  });

  it("the router is OFF unless ASK_ROUTER=on (off = the pre-router graph)", async () => {
    delete process.env.ASK_ROUTER;
    expect((await load()).ASK_ROUTER).toBe(false);
    process.env.ASK_ROUTER = "true";
    expect((await load()).ASK_ROUTER).toBe(false);
    process.env.ASK_ROUTER = "on";
    expect((await load()).ASK_ROUTER).toBe(true);
  });

  it("the agent verify checks (finish guard + validator re-entry) are OFF unless ASK_AGENT_VERIFY=on", async () => {
    delete process.env.ASK_AGENT_VERIFY;
    expect((await load()).ASK_AGENT_VERIFY).toBe(false);
    process.env.ASK_AGENT_VERIFY = "true";
    expect((await load()).ASK_AGENT_VERIFY).toBe(false);
    process.env.ASK_AGENT_VERIFY = "on";
    expect((await load()).ASK_AGENT_VERIFY).toBe(true);
  });

  it("the router's timeout is 12 s (15-Sep, was 8 s); ASK_ROUTER_TIMEOUT_MS overrides with a positive number", async () => {
    delete process.env.ASK_ROUTER_TIMEOUT_MS;
    expect((await load()).ASK_ROUTER_TIMEOUT_MS).toBe(12_000);
    process.env.ASK_ROUTER_TIMEOUT_MS = "9000";
    expect((await load()).ASK_ROUTER_TIMEOUT_MS).toBe(9000);
    process.env.ASK_ROUTER_TIMEOUT_MS = "zero";
    expect((await load()).ASK_ROUTER_TIMEOUT_MS).toBe(12_000);
    process.env.ASK_ROUTER_TIMEOUT_MS = "-5";
    expect((await load()).ASK_ROUTER_TIMEOUT_MS).toBe(12_000);
  });

  it("the router model defaults to gemini-3.5-flash-lite (gemini-2.5-* 404s for new keys); ROUTER_MODEL overrides", async () => {
    delete process.env.ROUTER_MODEL;
    expect((await load()).ROUTER_MODEL).toBe("gemini-3.5-flash-lite");
    process.env.ROUTER_MODEL = "gemini-3.6-flash";
    expect((await load()).ROUTER_MODEL).toBe("gemini-3.6-flash");
  });

  it("the review model follows GEMINI_MODEL unless DESIGN_REVIEW_MODEL is set", async () => {
    process.env.GEMINI_MODEL = "gemini-3.6-flash";
    delete process.env.DESIGN_REVIEW_MODEL;
    expect((await load()).DESIGN_REVIEW_MODEL).toBe("gemini-3.6-flash");
    process.env.DESIGN_REVIEW_MODEL = "gemini-3.5-flash-lite";
    expect((await load()).DESIGN_REVIEW_MODEL).toBe("gemini-3.5-flash-lite");
  });

  it("the request idleness deadline defaults to 180000ms (3 min) — that IS the prod behaviour (fix/ask-request-deadline)", async () => {
    delete process.env.ASK_REQUEST_DEADLINE_MS;
    expect((await load()).ASK_REQUEST_DEADLINE_MS).toBe(180_000);
    process.env.ASK_REQUEST_DEADLINE_MS = "5000";
    expect((await load()).ASK_REQUEST_DEADLINE_MS).toBe(5000);
    // A junk value falls back to the default rather than becoming NaN/0
    // (a 0ms budget would refuse every retry outright).
    process.env.ASK_REQUEST_DEADLINE_MS = "not-a-number";
    expect((await load()).ASK_REQUEST_DEADLINE_MS).toBe(180_000);
  });
});

/**
 * C9: per-node input-token budgets are log-only and generous by default —
 * pinned here so a later change to a default, or to the maxOutputTokens/
 * thinkingConfig each node sends, is a deliberate, reviewed diff rather than
 * an accidental drift while touching an unrelated call site.
 */
describe("ask config: per-node budgets and generation settings (C9)", () => {
  for (const [budgetVar, node] of [
    ["ASK_BUDGET_PLANNER", "planner"],
    ["ASK_BUDGET_ANSWER", "answer"],
    ["ASK_BUDGET_REVISE", "revise"],
    ["ASK_BUDGET_DESIGN_REVIEW", "designReview"],
    ["ASK_BUDGET_DEEP_DIVE", "deepDive"],
    ["ASK_BUDGET_AGENT", "agent"],
    ["ASK_BUDGET_ROUTER", "router"],
  ] as const) {
    it(`${node} defaults to its documented budget and is overridable via ${budgetVar}`, async () => {
      delete process.env[budgetVar];
      const cfg = await load();
      expect(cfg.ASK_NODE_INPUT_BUDGET[node]).toBe(cfg.NODE_BUDGET_DEFAULTS[node]);
      process.env[budgetVar] = "12345";
      const overridden = await load();
      expect(overridden.ASK_NODE_INPUT_BUDGET[node]).toBe(12345);
    });
  }

  it("documents the exact default budgets (planner 60k, answer/revise 80k, designReview 30k, deepDive 40k, agent 24k per turn, router 12k)", async () => {
    const cfg = await load();
    expect(cfg.NODE_BUDGET_DEFAULTS).toEqual({
      planner: 60_000,
      answer: 80_000,
      revise: 80_000,
      designReview: 30_000,
      deepDive: 40_000,
      agent: 24_000,
      router: 12_000,
    });
  });

  it("ASK_BUDGET_DEFAULT falls back to 40000 for a node with no listed budget", async () => {
    delete process.env.ASK_BUDGET_DEFAULT;
    expect((await load()).ASK_BUDGET_DEFAULT).toBe(40_000);
    process.env.ASK_BUDGET_DEFAULT = "99999";
    expect((await load()).ASK_BUDGET_DEFAULT).toBe(99_999);
  });

  it("upload tables are OFF unless ASK_UPLOAD_TABLES=on (off = attachments stay text only); the row cap is 50000", async () => {
    delete process.env.ASK_UPLOAD_TABLES;
    delete process.env.ASK_UPLOAD_TABLES_MAX_ROWS;
    const cfg = await load();
    expect(cfg.ASK_UPLOAD_TABLES).toBe(false);
    expect(cfg.ASK_UPLOAD_TABLES_MAX_ROWS).toBe(50_000);
    expect(cfg.ASK_UPLOAD_TABLES_TIMEOUT_MS).toBe(6_000);
    process.env.ASK_UPLOAD_TABLES = "true"; // not "on" — still off
    expect((await load()).ASK_UPLOAD_TABLES).toBe(false);
    process.env.ASK_UPLOAD_TABLES = "on";
    expect((await load()).ASK_UPLOAD_TABLES).toBe(true);
  });

  it("dependent plan steps are OFF unless ASK_PLAN_DEPENDENT_STEPS=on (off = no planner rule, a call-ref valueFrom is a plan error)", async () => {
    delete process.env.ASK_PLAN_DEPENDENT_STEPS;
    expect((await load()).ASK_PLAN_DEPENDENT_STEPS).toBe(false);
    process.env.ASK_PLAN_DEPENDENT_STEPS = "true"; // not "on" — still off
    expect((await load()).ASK_PLAN_DEPENDENT_STEPS).toBe(false);
    process.env.ASK_PLAN_DEPENDENT_STEPS = "on";
    expect((await load()).ASK_PLAN_DEPENDENT_STEPS).toBe(true);
  });

  it("ASK_BUDGET_TRIM is off unless explicitly set to 'on'", async () => {
    delete process.env.ASK_BUDGET_TRIM;
    expect((await load()).ASK_BUDGET_TRIM).toBe(false);
    process.env.ASK_BUDGET_TRIM = "true"; // not "on" — still off
    expect((await load()).ASK_BUDGET_TRIM).toBe(false);
    process.env.ASK_BUDGET_TRIM = "on";
    expect((await load()).ASK_BUDGET_TRIM).toBe(true);
  });

  it("pins maxOutputTokens/thinkingConfig per node at today's values", async () => {
    delete process.env.DESIGN_REVIEW_THINKING;
    const cfg = await load();
    expect(cfg.NODE_GEN_CONFIG.planner).toEqual({ maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true } });
    expect(cfg.NODE_GEN_CONFIG.deepDive).toEqual({ maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true } });
    expect(cfg.NODE_GEN_CONFIG.answer).toEqual({ maxOutputTokens: 16384, thinkingConfig: { includeThoughts: true } });
    expect(cfg.NODE_GEN_CONFIG.revise).toEqual({ maxOutputTokens: 16384, thinkingConfig: { includeThoughts: true } });
    expect(cfg.NODE_GEN_CONFIG.designReview).toEqual({ thinkingConfig: { thinkingLevel: "LOW" } });
    // The agent turn's inline config before 15-Sep: thought summaries, no output cap.
    expect(cfg.NODE_GEN_CONFIG.agent).toEqual({ thinkingConfig: { includeThoughts: true } });
    // The router (ASK_ROUTER=on): LOW thinking and a small output cap — a label and a short reason.
    // Standard is the default tier again (15-Sep evening); the router pins STANDARD only when the env asks for flex.
    expect(cfg.NODE_GEN_CONFIG.router).toEqual({ maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "LOW" } });
  });

  it("DESIGN_REVIEW_THINKING=on drops the LOW thinking override for designReview", async () => {
    process.env.DESIGN_REVIEW_THINKING = "on";
    expect((await load()).NODE_GEN_CONFIG.designReview).toEqual({});
  });
});
