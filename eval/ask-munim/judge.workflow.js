export const meta = {
  name: 'ask-munim-judge',
  description: 'Judge already-generated Ask Munim transcripts in parallel (no API calls) — the only LLM step of the eval',
  phases: [{ title: 'Judge', detail: 'one evaluator agent per transcript, all in parallel' }],
}

// The generator is a SCRIPT now (eval/ask-munim/run-bank.mjs — zero tokens,
// parallel, explicit thread per question). This workflow only JUDGES: it gets
// the transcripts' CONTENT via args (Workflow scripts have no filesystem
// access), fans out one evaluator per transcript, and returns the verdicts.
// Default judge model is sonnet — the rubric is explicit and the transcript
// is the only context, so a smaller model judges consistently and cheaply.
// Keep the judge model constant across any two runs you intend to compare.

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'fail', 'partial'] },
    score: { type: 'number' },
    turnCount: { type: 'number' },
    chainHeldTogether: { type: 'boolean' },
    checks: { type: 'object' },
    reasoning: { type: 'string' },
    flaggedForReview: { type: 'boolean' },
  },
  required: ['id', 'verdict', 'score', 'reasoning'],
  additionalProperties: true,
}

const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args
const { transcripts, evaluatorPrompt } = parsedArgs
const judgeModel = parsedArgs.judgeModel ?? 'sonnet'
if (!Array.isArray(transcripts) || !transcripts.length) throw new Error('args.transcripts must be a non-empty array of transcript objects')
if (!evaluatorPrompt) throw new Error('args.evaluatorPrompt (skills/evaluator/SKILL.md content) is required')

log(`Judging ${transcripts.length} transcripts with ${judgeModel}`)

// Trim what the judge sees to what the rubric needs: the giant per-turn payloads
// (boardCard specs, investigation scans, usage) are not part of the judgment
// and only cost tokens. Keep answer/table/chart/working/matched*/followUps/
// iterations/investigation.outcome+anomalyCheck, and standingContext — the
// data snapshot and store list the answer prompt had, without which a judge
// reads a true snapshot fact ("all 11 stores above baseline") as invented
// (27-Sep, ctrl-01 and abs-05). It is the same text on every turn of a chain
// unless the data moved, so a turn repeats it only when it changed.
// The other half of provenance is what the turn's OWN calls returned: `trace`
// (each call, ok or failed, and why), `workingDetail` (each metric with its
// result) and `review` (what the server's validator flagged). The first judged
// run with standingContext alone (27-Sep, runs/2026-09-27-standing-context)
// had judges calling fetched figures invented — 535 bills, 15,294 units — and
// counting every headline figure as a snapshot fact. All three are small.
function slim(t) {
  let lastContext = null
  return {
    ...t,
    turns: (t.turns ?? []).map((turn) => {
      const r = turn.response ?? {}
      const contextKey = r.standingContext ? JSON.stringify(r.standingContext) : null
      const standingContext = !contextKey ? undefined : contextKey === lastContext ? 'unchanged from the previous turn' : r.standingContext
      if (contextKey) lastContext = contextKey
      return {
        question: turn.question,
        elapsedMs: turn.elapsedMs,
        response: {
          answer: r.answer, confidence: r.confidence, sourceFunction: r.sourceFunction, grain: r.grain,
          supportingData: r.supportingData, answerType: r.answerType, chartType: r.chartType,
          tableData: r.tableData, chartData: r.chartData, working: r.working,
          spec: r.spec ? { name: r.spec.name, metrics: r.spec.metrics, vizType: r.spec.vizType, cadence: r.spec.cadence } : undefined,
          intent: r.intent, matchedRegistryId: r.matchedRegistryId, matchedReportType: r.matchedReportType, matchedReportName: r.matchedReportName,
          multiEntity: r.multiEntity, entityDimension: r.entityDimension, entityCount: r.entityCount,
          followUps: r.followUps, failed: r.failed, failureReason: r.failureReason, error: r.error,
          iterations: r.iterations,
          investigation: r.investigation ? { outcome: r.investigation.outcome, anomalyCheck: r.investigation.anomalyCheck, premise: r.investigation.premise } : undefined,
          boardCard: r.boardCard ? { attachable: r.boardCard.attachable, errors: r.boardCard.errors } : undefined,
          boardProposal: r.boardProposal, pulseProposal: r.pulseProposal,
          trace: Array.isArray(r.trace) ? r.trace.map((c) => ({ tool: c.tool, args: c.args, ok: c.ok, evidence: c.evidence, note: c.note })) : undefined,
          workingDetail: r.workingDetail,
          review: r.review ? { validatorFindings: r.review.validatorFindings, residualFindings: r.review.residualFindings } : undefined,
          standingContext,
        },
      }
    }),
  }
}

const verdicts = await parallel(
  transcripts.map((t) => () =>
    agent(
      [evaluatorPrompt, '', 'TRANSCRIPT TO JUDGE:', JSON.stringify(slim(t), null, 2)].join('\n'),
      { label: `judge:${t.engine ?? 'default'}:${t.id}`, phase: 'Judge', schema: VERDICT_SCHEMA, model: judgeModel },
    ).then((v) => ({ engine: t.engine ?? 'default', id: t.id, category: t.category, verdict: v })),
  ),
)

const done = verdicts.filter(Boolean)
log(`${done.length}/${transcripts.length} judged`)
return { judgeModel, verdicts: done }
