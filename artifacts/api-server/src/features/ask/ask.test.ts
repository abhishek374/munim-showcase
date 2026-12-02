/**
 * Ask feature tests — semantic layer integrity and public surface.
 * askQuestion() itself calls the LLM, so it is not exercised here.
 */
import { describe, it, expect } from "vitest";
import { SEMANTIC_LAYER, METRICS_REGISTRY, askQuestion } from "./index.js";

describe("semantic layer", () => {
  it("exposes tables and a join registry", () => {
    expect(Object.keys(SEMANTIC_LAYER.tables).length).toBeGreaterThan(0);
    expect(Object.keys(SEMANTIC_LAYER.joinRegistry).length).toBeGreaterThan(0);
    for (const table of Object.values(SEMANTIC_LAYER.tables)) {
      expect(table.columns.length).toBeGreaterThan(0);
    }
  });

  it("has a metrics registry with well-formed report specs", () => {
    const entries = Object.entries(METRICS_REGISTRY);
    expect(entries.length).toBeGreaterThan(0);
    for (const [id, spec] of entries) {
      expect(id.length).toBeGreaterThan(0);
      expect(typeof spec.name).toBe("string");
      expect(spec.name.length).toBeGreaterThan(0);
      expect(spec.id).toBe(id);
    }
  });
});

describe("public surface", () => {
  it("exports askQuestion as a function", () => {
    expect(typeof askQuestion).toBe("function");
  });
});
