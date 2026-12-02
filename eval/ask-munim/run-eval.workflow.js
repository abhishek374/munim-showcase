export const meta = {
  name: 'ask-munim-eval',
  description: 'Generate + independently evaluate chained Ask Munim conversations against the real local API, question by question',
  phases: [
    { title: 'Generate', detail: 'drive real /api/ask conversations (seed + N chained follow-ups)' },
    { title: 'Evaluate', detail: 'independently judge each full chain against the rubric' },
  ],
}

// This script has no filesystem access (Workflow constraint) - the runner
// (whoever calls Workflow) is expected to have already read
// questions/bank.jsonl and both SKILL.md files and passed their CONTENT in
// via args. That's what keeps "skills evolve over time" real without this
// file needing to change when a prompt is tuned. See README.md.

const GENERATOR_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    category: { type: 'string' },
    question: { type: 'string' },
    ctx: {},
    threadId: { type: ['string', 'null'] },
    turns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          response: { type: 'object' },
        },
        required: ['question', 'response'],
        additionalProperties: true,
      },
    },
    chainEndedEarly: { type: ['string', 'null'] },
    model: { type: 'string' },
  },
  required: ['id', 'category', 'question', 'turns'],
  additionalProperties: true,
}

const EVALUATOR_SCHEMA = {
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

// In some environments the Workflow harness injects `args` as the raw JSON
// text rather than a parsed object (observed: typeof args === 'string')
// despite the tool contract saying it's passed verbatim as a value - parse
// defensively so this works either way.
const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args
const { questions, generatorPrompt, evaluatorPrompt, apiBase, model, email, password } = parsedArgs

if (!apiBase || (!apiBase.includes('localhost') && !apiBase.includes('127.0.0.1'))) {
  throw new Error(
    `Refusing to run: apiBase must be a localhost URL, got "${apiBase}". This eval must never touch the live deployed app.`,
  )
}
if (!Array.isArray(questions) || questions.length === 0) {
  throw new Error('args.questions must be a non-empty array - pass the parsed bank.jsonl lines.')
}

log(`Running ${questions.length} questions against ${apiBase} (model: ${model})`)

// Generation runs SEQUENTIALLY, one question fully through login+ask(+followup)
// before the next starts - deliberately, not for throughput reasons.
//
// The eval's first real run (see README "Known findings") discovered that
// every generator agent authenticates as the SAME account (there's no
// per-eval-run test user), and Ask Munim's server-side "active thread" is a
// single pointer per account (ensureActiveThread/startThread in
// conversation-store.ts) - so concurrent generator agents raced on it and
// multiple supposedly-independent test conversations collapsed into ONE
// shared thread. That's a real product bug (any two concurrent browser tabs
// for the same account would hit it too), but until it's fixed, running
// generation concurrently here would make every question's verdict noisy
// with cross-contaminated history instead of measuring that one question on
// its own. Evaluation can still overlap with the NEXT question's generation
// - evaluators only read a completed transcript, they never touch the API.
const evalPromises = []
for (const q of questions) {
  const transcript = await agent(
    [
      generatorPrompt,
      '',
      'YOUR QUESTION FOR THIS RUN:',
      JSON.stringify(q, null, 2),
      '',
      `apiBase: ${apiBase}`,
      `model: ${model}`,
      `MUNIM_EVAL_EMAIL: ${email}`,
      `MUNIM_EVAL_PASSWORD: ${password}`,
    ].join('\n'),
    { label: `generate:${q.id}`, phase: 'Generate', schema: GENERATOR_SCHEMA },
  )
  if (!transcript) {
    log(`${q.id}: generation failed or was skipped - no transcript to evaluate`)
    continue
  }
  evalPromises.push(
    agent(
      [evaluatorPrompt, '', 'TRANSCRIPT TO JUDGE:', JSON.stringify(transcript, null, 2)].join('\n'),
      { label: `evaluate:${q.id}`, phase: 'Evaluate', schema: EVALUATOR_SCHEMA },
    ).then((verdict) => ({ id: q.id, category: q.category, question: q.question, transcript, verdict })),
  )
}

const allResults = (await Promise.all(evalPromises)).filter(Boolean)

function summarize(results) {
  const byCategory = {}
  for (const r of results) {
    const c = r.category
    byCategory[c] = byCategory[c] || { total: 0, pass: 0, partial: 0, fail: 0, flagged: 0 }
    byCategory[c].total++
    const v = r.verdict?.verdict
    if (v === 'pass') byCategory[c].pass++
    else if (v === 'partial') byCategory[c].partial++
    else byCategory[c].fail++
    if (r.verdict?.flaggedForReview) byCategory[c].flagged++
  }
  const totals = Object.values(byCategory).reduce(
    (a, c) => ({ pass: a.pass + c.pass, partial: a.partial + c.partial, fail: a.fail + c.fail }),
    { pass: 0, partial: 0, fail: 0 },
  )
  // Cost telemetry (AskResult.usage, when the server reports it): cents per /api/ask call.
  const calls = results
    .flatMap((r) => (r.transcript?.turns ?? []).map((t) => t.response?.usage?.estimatedCostCents))
    .filter((c) => typeof c === 'number')
  const avgCents = calls.length ? Math.round((calls.reduce((a, b) => a + b, 0) / calls.length) * 1000) / 1000 : null
  return { byCategory, totals, askCallsWithUsage: calls.length, avgCentsPerAsk: avgCents }
}

const summary = summarize(allResults)
const dropped = questions.length - allResults.length
if (dropped > 0) {
  log(`${dropped}/${questions.length} question-run(s) produced no transcript`)
}
log(`${summary.totals.pass} pass / ${summary.totals.partial} partial / ${summary.totals.fail} fail; avg ${summary.avgCentsPerAsk ?? '?'} cents per ask`)

return {
  model,
  apiBase,
  totalQuestions: questions.length,
  totalEvaluated: allResults.length,
  byCategory: summary.byCategory,
  results: allResults,
}
