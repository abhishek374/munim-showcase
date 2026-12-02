/**
 * semantic/metric_sources.json (scripts/gen-metric-sources.ts) is what d2c's capability builder
 * reads to decide each metric's status from a brand's data. It must list EVERY metric of the
 * brand-mode layer with the tables it reads — a metric missing from it, or with no tables, would
 * be "not listed" again and blocked by default (6-Oct-2026).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const JSON_EXPORT = path.resolve(ROOT, "../data-service/semantic/metric_sources.json");

describe("metric_sources.json", () => {
  it("is current (pnpm gen:metric-sources)", () => {
    expect(() =>
      execFileSync(process.execPath, ["--import", "tsx", "scripts/gen-metric-sources.ts", "--check"], {
        cwd: ROOT, stdio: "pipe", env: { ...process.env },
      }),
    ).not.toThrow();
  }, 120_000);

  it("names the tables of every computable metric, and every registry function is known", () => {
    const { metrics } = JSON.parse(readFileSync(JSON_EXPORT, "utf-8")) as {
      metrics: Record<string, { kind: string; tables: string[]; unknownFunction?: boolean }>;
    };
    expect(Object.keys(metrics).length).toBeGreaterThan(200);
    for (const [key, m] of Object.entries(metrics)) {
      if (m.kind === "not_computable") continue;
      expect(m.tables.length, key).toBeGreaterThan(0);
      expect(m.unknownFunction, key).toBeUndefined();
    }
    expect(metrics["product_facts.launch_hit_rate"]?.tables).toEqual(["product_facts"]);
    expect(metrics["fact_web_event.sessions"]?.tables).toContain("native_session_funnel_daily");
  });
});
