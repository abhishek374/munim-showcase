import type { AskAnswer, AskStageEvent } from "@/features/ask"

/**
 * The demo's Agent replays each saved answer's thinking instead of calling the pipeline.
 *
 * `steps` is what Ask streamed while the answer was captured (scripts/capture-demo-answers.ts).
 * An answer captured before steps were recorded falls back to its own run record: the stage
 * timings (`timing.stages`) and the metrics it computed (`workingDetail`). Nothing here is invented;
 * the wording names what each recorded stage did.
 */
export type DemoAnswer = AskAnswer & {
  steps?: AskStageEvent[]
  timing?: { totalMs?: number; stages?: Record<string, number> }
}

const STAGE_TEXT: Record<string, string> = {
  loadContext: "Reading the store’s data and definitions",
  planQuestion: "Planning which metrics answer this",
  rca: "Investigating what moved it",
  answer: "Writing the answer from the computed figures",
  validate: "Checking every figure against the results",
  designReview: "Choosing the table and chart",
}

export function stepsOf(answer: DemoAnswer): AskStageEvent[] {
  if (answer.steps?.length) return answer.steps
  const stages = answer.timing?.stages
  if (!stages) return []
  // The metrics it computed, by the names the answer's working drawer shows ("Meta Spend (₹) · Last 7 days").
  const metrics = (answer.workingDetail ?? []).map((w) => [w.metric, w.window].filter(Boolean).join(" · ")).filter(Boolean)
  const out: AskStageEvent[] = []
  // Not 0: ThinkingSteps reads a missing/zero `at` as unknown and would not show the duration.
  let at = 1
  for (const [key, ms] of Object.entries(stages)) {
    if (key === "executeMetrics") {
      out.push({ stage: "executing", detail: `Computing ${metrics.length || "the"} metric${metrics.length === 1 ? "" : "s"} on the store’s data`, at })
      for (const m of metrics) out.push({ stage: "executing", detail: m, at })
    } else if (STAGE_TEXT[key]) {
      out.push({ stage: key, detail: STAGE_TEXT[key], at })
    }
    at += ms
  }
  if (out.length) out.push({ stage: "finish", detail: "Done", at })
  return out
}

/**
 * When each recorded step appears in the replay, in ms from the start: the recorded gaps, scaled
 * so the whole trail plays in about REPLAY_MS, each gap kept between MIN_GAP and MAX_GAP so every
 * row is readable. The "Thought for Ns" chip still reads the recorded times, i.e. the real run.
 */
const REPLAY_MS = 6_000
const MIN_GAP = 220
const MAX_GAP = 1_400

export function replayDelays(steps: AskStageEvent[]): number[] {
  if (!steps.length) return []
  const t0 = steps[0]!.at ?? 0
  const span = Math.max(1, (steps[steps.length - 1]!.at ?? t0) - t0)
  const k = REPLAY_MS / span
  const delays = [0]
  for (let i = 1; i < steps.length; i++) {
    const gap = ((steps[i]!.at ?? t0) - (steps[i - 1]!.at ?? t0)) * k
    delays.push(delays[i - 1]! + Math.min(MAX_GAP, Math.max(MIN_GAP, gap)))
  }
  return delays
}

/**
 * The closest saved questions to what a visitor typed: shared words, longest first. The demo
 * answers only saved questions; a typed one runs when it clearly is one of them.
 */
const STOP = new Set("the a an of in on for to and did do does how what which is are was were we our it its by with from this that last".split(" "))
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  )

export function closestQuestions<T extends { question: string }>(typed: string, questions: T[], n = 3): { item: T; score: number }[] {
  const want = words(typed)
  if (!want.size) return []
  return questions
    .map((item) => {
      const have = words(item.question)
      let hit = 0
      for (const w of want) if (have.has(w) || [...have].some((h) => h.startsWith(w) || w.startsWith(h))) hit++
      return { item, score: hit / Math.max(want.size, 1) }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
}
