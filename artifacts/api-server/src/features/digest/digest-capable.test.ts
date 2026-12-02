/**
 * What the digest will and will not draw.
 *
 * isDigestCapable is the gate the whole card-log change turns on, and every
 * way of getting it wrong is silent: a card wrongly rejected simply never
 * appears, and a card wrongly accepted registers a cron job that throws on
 * every run while the digest shows nothing for it.
 */
import { describe, expect, it } from "vitest";
import { isDigestCapable, rendererOf } from "./digest-scheduler.js";

const registryCard = (renderer: string) => ({
  kind: "report",
  cardSpec: { renderer, source: [{ endpoint: "trading/day" }] },
});

describe("rendererOf", () => {
  it("finds a renderer that has an adapter", () => {
    expect(rendererOf({ renderer: "brief:overall" })).toBe("brief:overall");
    expect(rendererOf({ renderer: "tile:sales-snapshot" })).toBe("tile:sales-snapshot");
  });

  /**
   * The distinction that matters. A renderer can draw a model it has no way to
   * build — that gap shipped once already — and scheduling such a card would
   * register a job that throws every run.
   */
  it("refuses a renderer with no adapter", () => {
    expect(rendererOf({ renderer: "not:a-real-renderer" })).toBeNull();
  });

  it("is unbothered by anything that is not a card spec", () => {
    for (const junk of [null, undefined, "brief:overall", 42, {}, { renderer: 7 }, []]) {
      expect(rendererOf(junk)).toBeNull();
    }
  });
});

describe("isDigestCapable", () => {
  /**
   * The case this change exists for. Registry pulses seed as sourceKind
   * "builtin" with reportType null — the two conditions the old gate rejected
   * on, independently of each other.
   */
  it("accepts a registry card despite builtin + null reportType", () => {
    expect(isDigestCapable("builtin", null, registryCard("brief:overall"))).toBe(true);
    expect(isDigestCapable("builtin", null, registryCard("tile:sales-snapshot"))).toBe(true);
  });

  it("accepts one on a user-created pulse too", () => {
    expect(isDigestCapable("tile", null, registryCard("inventory:health"))).toBe(true);
  });

  it("still refuses a card naming a renderer nothing can build", () => {
    expect(isDigestCapable("builtin", null, registryCard("not:a-real-renderer"))).toBe(false);
  });

  it("still refuses a legacy builtin R-card", () => {
    expect(isDigestCapable("builtin", "R1_MORNING", { kind: "report" })).toBe(false);
  });

  it("still refuses a card with neither a reportType nor a renderer", () => {
    expect(isDigestCapable("builtin", null, { kind: "report" })).toBe(false);
    expect(isDigestCapable("tile", null, { kind: "report", cardSpec: {} })).toBe(false);
  });

  /** An answer card is judged by its own rule, which a renderer must not
   *  short-circuit — the branch order in the gate is load-bearing. */
  it("leaves answer cards to the answer rule", () => {
    expect(isDigestCapable("builtin", null, { kind: "answer", cardSpec: {} })).toBe(false);
  });

  /** 24-Nov-2026: an answer card the owner added to a built-in pulse never
   *  refreshed and never reached the digest. */
  it("refreshes a buildable answer card on a built-in pulse", () => {
    const cardSpec = { kind: "answer", answer: { lastMetricCalls: [{ table: "order_lines", metric: "category_sales" }] } };
    expect(isDigestCapable("builtin", null, { kind: "answer", cardSpec })).toBe(true);
  });
});
