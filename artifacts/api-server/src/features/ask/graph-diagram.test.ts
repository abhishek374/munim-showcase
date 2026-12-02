/**
 * docs/features/ask-graph.md is generated from the compiled StateGraph by
 * scripts/draw-graph.ts. This fails when someone changes graph.ts (a node, an
 * edge, a route target) without regenerating the doc — the diagram is a
 * derived artefact, never hand-drawn. The doc carries two diagrams: the
 * default graph (ASK_ROUTER off) and the graph with ASK_ROUTER=on. Regenerate:
 *   pnpm --filter @workspace/api-server run graph:draw -- --out ../../docs/features/ask-graph.md
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { buildAskGraph } from "./graph.js";

const DOC = resolve(import.meta.dirname, "../../../../../docs/features/ask-graph.md");

// A Windows checkout (core.autocrlf) hands the doc back with CRLF; the
// structural comparison is line-based, so normalise before parsing.
const blocks = () => [...readFileSync(DOC, "utf8").replace(/\r\n/g, "\n").matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());

// Compare the structural lines only (nodes + edges), not the style
// boilerplate, so a langgraph patch that reformats classDefs cannot fail this.
const structure = (s: string) => s.split("\n").map((l) => l.trim()).filter((l) => l.includes("-->") || /^[A-Za-z_]+(\(|\[)/.test(l)).sort();

async function mermaidOf(router: boolean): Promise<string> {
  const g = await buildAskGraph({ router }).compile().getGraphAsync({});
  return g.drawMermaid({ withStyles: true, curveStyle: "linear", wrapLabelNWords: 9 }).trim();
}

describe("ask graph diagram", () => {
  it("the committed Mermaid matches the compiled graph's nodes and edges (default: router off)", async () => {
    const [first] = blocks();
    expect(first, "no mermaid block in docs/features/ask-graph.md").toBeTruthy();
    expect(structure(first!)).toEqual(structure(await mermaidOf(false)));
  });

  it("the second block matches the graph with ASK_ROUTER=on", async () => {
    const [, second] = blocks();
    expect(second, "no ASK_ROUTER=on block in docs/features/ask-graph.md").toBeTruthy();
    expect(structure(second!)).toEqual(structure(await mermaidOf(true)));
  });

  it("names every node of the graph", async () => {
    const doc = readFileSync(DOC, "utf8");
    for (const node of ["loadContext", "planQuestion", "executeMetrics", "rca", "answer", "validate", "deepDive", "designReview", "finalize", "router", "dispatch", "overturnSkip", "agentReentry", "gapsHandoff", "proposeCard", "draftPulse"]) {
      expect(doc, `node ${node} missing from the diagram`).toContain(node);
    }
  });
});
