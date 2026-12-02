import { describe, expect, it } from "vitest"
import { closestQuestions, replayDelays, stepsOf, type DemoAnswer } from "./demo-steps"

describe("stepsOf", () => {
  it("uses the recorded steps when the answer has them", () => {
    const steps = [{ stage: "planning", detail: "Planning", at: 10 }]
    expect(stepsOf({ answer: "x", steps } as unknown as DemoAnswer)).toBe(steps)
  })

  it("falls back to the run record: stage timings and the metrics it computed", () => {
    const steps = stepsOf({
      answer: "x",
      timing: { stages: { loadContext: 500, planQuestion: 2000, executeMetrics: 300, answer: 4000, finalize: 1 } },
      workingDetail: [{ metric: "Meta Spend (₹)", window: "Last 7 days" }],
    } as unknown as DemoAnswer)
    expect(steps.map((s) => s.detail)).toEqual([
      "Reading the store’s data and definitions",
      "Planning which metrics answer this",
      "Computing 1 metric on the store’s data",
      "Meta Spend (₹) · Last 7 days",
      "Writing the answer from the computed figures",
      "Done",
    ])
    // ThinkingSteps shows "Thought for Ns" from the first and last `at`; 0 would read as unknown.
    expect(steps[0]!.at).toBeGreaterThan(0)
    expect(Math.round((steps.at(-1)!.at! - steps[0]!.at!) / 1000)).toBe(7)
  })

  it("is empty for an answer with no record at all", () => {
    expect(stepsOf({ answer: "x" } as unknown as DemoAnswer)).toEqual([])
  })
})

describe("replayDelays", () => {
  it("plays a long run in a few seconds, every row readable, in order", () => {
    const d = replayDelays([
      { stage: "a", at: 1 },
      { stage: "b", at: 1 },
      { stage: "c", at: 60_000 },
      { stage: "d", at: 60_010 },
    ])
    expect(d[0]).toBe(0)
    for (let i = 1; i < d.length; i++) expect(d[i]! - d[i - 1]!).toBeGreaterThanOrEqual(220)
    expect(d.at(-1)!).toBeLessThan(4_000)
  })
})

describe("closestQuestions", () => {
  const qs = [
    { id: "a", question: "Which store is furthest behind its sales target this month?" },
    { id: "b", question: "Which products had the most refunds in the last 30 days?" },
  ]
  it("finds the saved question a visitor meant", () => {
    expect(closestQuestions("store behind target", qs)[0]?.item.id).toBe("a")
    expect(closestQuestions("refunds by product", qs)[0]?.item.id).toBe("b")
  })
  it("returns nothing for an unrelated question", () => {
    expect(closestQuestions("customer lifetime value", qs)).toEqual([])
  })
})
