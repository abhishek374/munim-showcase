---
name: munim-add-ask-node
description: How to add a node to the Ask Munim LangGraph graph (graph.ts) — flag default, ledger name, stage timing, the two test files, diagram regen, eval bucket. Use whenever a change to Ask's control flow needs its own step (an LLM call, a data-service round trip, or a routing decision worth its own timing bucket), not just a line inside an existing node. Worked example throughout: the anomaly gate v2 nodes (anomalyGate, anomalyTriage, ASK_GATE_V2), landed on feat/rca-subgraph-steer.
---

# Munim — adding a node to the Ask Munim graph

Repo: `C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim`

## Why this exists

`graph.ts` (`artifacts/api-server/src/features/ask/graph.ts`) is not just
control flow — it **is** the harness (`docs/harness-changelog.md`'s framing).
Every node's LLM calls are metered in `ask_llm_usage`, every node's wall time
is a named bucket in `timing.stages`, every route is asserted by a test that
mocks flags, and the committed Mermaid diagram is a derived artefact of the
compiled graph, checked byte-for-structure against it. A node added without a
flag whose *default* is what prod already runs, a stable ledger name, a place
in `timing.stages`, routing tests, a regenerated diagram, and an eval bucket
measuring before/after is not finished — it's a change nobody can see the
cost or effect of. This skill walks the checklist end to end using the
anomaly gate v2 nodes (`anomalyGate`, `anomalyTriage`, flag `ASK_GATE_V2`) as
the worked example, and says plainly where that branch still owes work, so
treat this as the bar to clear, not just the bar that branch cleared.

## Step 0 — decide what you're actually adding

Not every change to Ask's behavior is a new **node**. Pick one:

- **A step inside an existing node.** The work doesn't need its own
  timing bucket or ledger identity — it's a few lines added to a step
  function in `pipeline-steps.ts` (or called from one), still charged to the
  node that calls it. No graph change. Most prompt/validator tweaks are this.
- **A route change.** The decision logic for an existing conditional edge
  changes (a new branch, a new condition) but no new node runs. Plain code
  in `graph.ts`'s route function — see `routeExecute` below. Still needs its
  full target set kept in the `addConditionalEdges` list.
- **A new node.** The step does something worth metering on its own — an LLM
  call, a data-service round trip, a decision an eval question should be able
  to target directly. This is the rest of this skill. Anomaly gate v2 is two
  of these: `anomalyGate` (evidence gathering, one small LLM call) and
  `anomalyTriage` (the verdict LLM call, then routes).
- **A subgraph**, not a flat node. Reach for this only when the new work is
  itself a bounded *loop* with several internal steps and its own state you
  don't want polluting the parent's `AskGraphState` — e.g. the RCA engine is
  `rca-graph.ts`, a whole compiled `StateGraph` invoked from the single `rca`
  node in `graph.ts` via `invokeRcaGraph()`. Its internal steering loop
  (`rcaSteer` → `rcaProbe` → `rcaSteer` …) demonstrates the loop-cap rule
  below. If your new work is a single step, don't reach for a subgraph.

## Steps 1–8 — adding a node

### 1. Write the node in `pipeline-steps.ts` or a sibling module

Prefer a step function in `pipeline-steps.ts`; reach for a sibling module
(`anomaly-gate.ts`, `named-day.ts`, `no-cause-guard.ts`) when the node's logic
is substantial and mostly pure (profiling, evidence-building, scoring) —
`graph.ts` should stay orchestration, calling into the module, not containing
the logic. The gate's evidence/triage/route computation lives in
`anomaly-gate.ts`; `graph.ts` only holds the two async node functions that
call it and handle the LLM calls:

```ts
// graph.ts — anomalyGate node (trimmed)
async function anomalyGate(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const plan = need(state.plan, "plan");
  const [primary] = selectRcaTargets(state.question, plan);
  if (!primary?.metric) return { gate: null };
  const profile = profileMetric(primary.table, primary.metric);
  if (!profile) return { gate: null };
  const outcome = await evaluateGate({ question: state.question, primary, /* … */ });
  return { gate: outcome, ...(usage.length ? { usage } : {}) };
}
```

A node returns **only the state fields it changes** (`{ gate: outcome }`,
never a full-state object) — see Step 4.

### 2. Wire it into the graph — `graph.ts`

`addNode`, then edges. Every conditional edge lists its **full target set**
as the third argument (LangGraph validates against it) and route functions
are **plain code**, never an LLM decision — the model narrates, it doesn't
steer:

```ts
function routeExecute(state: AskGraphStateT): "planQuestion" | "rca" | "answer" | "anomalyGate" {
  // ...
  if (ASK_GATE_V2 && !state.options.investigationOnRecord) return "anomalyGate";
  return "rca";
}
// ...
  .addNode("anomalyGate", anomalyGate, { retryPolicy: TRANSIENT_RETRY })
  .addNode("anomalyTriage", anomalyTriage, { retryPolicy: TRANSIENT_RETRY })
  .addConditionalEdges("executeMetrics", routeExecute, ["planQuestion", "rca", "answer", "anomalyGate"])
  .addEdge("anomalyGate", "anomalyTriage")
  .addConditionalEdges("anomalyTriage", routeTriage, ["answer", "rca"])
```

The recursion limit is LangGraph's default of **25** (nothing in `graph.ts`
overrides it) — any node that can revisit itself or its neighbours needs a
**cap counter carried in state**, not a hope that 25 is enough. Plain code
checks it in the route function. The gate itself doesn't loop, but the RCA
subgraph's steering loop is the canonical example — copy this shape, not a
`while` inside a node:

```ts
// rca-graph.ts
function afterFixedPass(s: RcaGraphStateT): "rcaSteer" | "collect" {
  if (!s.steer || s.targetIndex !== 0) return "collect";
  return s.steerCalls < RCA_STEER_CAPS.maxSteerCalls && s.probeCalls < RCA_STEER_CAPS.maxProbeCalls
    ? "rcaSteer" : "collect";
}
```

### 3. Flag it — `config.ts`, default = what prod runs

```ts
/**
 * Anomaly gate v2 (.agents/specs/anomaly-gate-v2.md) — OFF unless
 * ASK_GATE_V2=on. Off = today's v1 premise check inside the RCA engine,
 * byte for byte. On = the metric-typed, multi-level gate (anomalyGate +
 * anomalyTriage nodes in graph.ts) in front of RCA.
 */
export const ASK_GATE_V2 = process.env.ASK_GATE_V2 === "on";
```

- The env var reads a specific ON string (`"on"`), not any truthy value —
  `config.test.ts` pins this: `ASK_GATE_V2=true` must still resolve `false`.
- Pin the default in `config.test.ts` (`delete process.env.X; expect(...).toBe(<prod default>)`).
- Document the flag under "Harness flags" in `docs/features/ask.md` **and**
  in `.env.example`'s Ask block — both need the same default stated, see
  the "still owes" note below for what happens when they drift.
- Only add the var to `fly.intelligence-{dev,prod}.toml [env]` when the
  value there must **differ** from the code default (that file's own
  comment: "keep identical to fly.intelligence-prod.toml unless an
  experiment is running, and say so in the ledger label"). `ASK_GATE_V2`
  correctly appears in **neither** toml — off is what both environments
  already run, so there is nothing to override.

### 4. State — `AskGraphState` in `graph.ts`

New fields get a Zod shape and, if they accumulate across nodes rather than
being replaced, a reducer:

```ts
// undefined when the flag is off / not causal; null when the gate could
// not evaluate the primary (rca then runs as before).
gate: z.custom<GateOutcome | null>().optional(),

usage: new ReducedValue(z.array(z.custom<LlmUsage>()).default(() => []), {
  reducer: append<LlmUsage>,
}),
```

`gathered` uses a keyed-upsert reducer (`upsertByCall`) instead of plain
append, because a retried metric call should supersede the failed attempt,
not sit alongside it — copy whichever reducer shape matches your field's
semantics (replace-wholesale / append / upsert-by-key), don't invent a
fourth without a comment explaining why.

### 5. LLM calls — ledger name, `llm-usage-ledger.ts`

Every `ai.models.generateContent` call inside a node goes through
`usageFromResponse(node, model, response)` with a **stable, human-readable
node name** — that string is what `ask_llm_usage` rows and
`llm-usage-ledger.ts`'s `countNode()` group by, so it must not change once
it ships:

```ts
const usage = usageFromResponse("slice-select", GEMINI_MODEL, response);
// ... and in the triage call:
const usage = usageFromResponse("anomaly-triage", GEMINI_MODEL, response);
```

Push it onto the node's local `usage: LlmUsage[]` and return
`...(usage.length ? { usage } : {})` — the `append` reducer on
`AskGraphState.usage` does the rest; `writeLlmUsage` (called from
`finalize`) reads `result.usage.calls` and inserts one row per call. You do
not call the ledger yourself from the node.

Both gate LLM calls **degrade to a rule-based fallback on failure** — a
try/catch around the Gemini call, logged, never thrown up to the node's
`RetryPolicy`. That's deliberate here (a transient 503 must not turn an
LLM-triaged run into a rules-triaged one silently) but it also means the
node's own bounded retry (`gateLlmCall`, 3 attempts / 400ms·2^n) is doing
work the graph's `TRANSIENT_RETRY` policy never sees. If your node's LLM
call should instead fail the node (so LangGraph's retry policy fires), don't
swallow the error — see `pipeline-steps.ts`'s other steps for that shape.

### 6. Timing — `timing.stages`, usually nothing extra to do

`drain()` in `graph.ts` builds `timing.stages` from the raw node names
LangGraph reports on each `"updates"` chunk — a brand-new node name (like
`anomalyGate`, `anomalyTriage`) becomes its own stage key automatically,
with **no code change required**. The only place a new node needs explicit
handling is if it can be **visited a second time in one run** the way
`answer`/`planQuestion`/`executeMetrics` can (revise/replan/reexecute) — then
add its repeat-visit bucket name to `drain()`'s key logic:

```ts
const key =
  node === "answer" && stages["answer"] !== undefined ? "revise"
  : node === "planQuestion" && stages["planQuestion"] !== undefined ? "replan"
  : node === "executeMetrics" && stages["executeMetrics"] !== undefined ? "reexecute"
  : node;
```

...and the matching alias in `artifacts/api-server/scripts/draw-graph.ts`'s
`visitedFromStages()`, which the per-question path overlay
(`pnpm … run graph:draw -- --transcript <t.json>`) uses to fold a repeat
visit back onto its first-visit node when drawing `:::visited` on the
diagram:

```ts
const alias: Record<string, string> = { revise: "answer", replan: "planQuestion", reexecute: "executeMetrics" };
```

`anomalyGate`/`anomalyTriage` are visited at most once per run, so neither
file needed a change for them — don't add an alias entry unless your node
actually gets revisited under a different bucket name.

### 7. Tests — `graph.test.ts` (or a dedicated `graph-<feature>.test.ts`), `graph-diagram.test.ts`

Route logic that depends on a flag needs the flag mocked, not read from
`process.env` (module-load order makes env mutation unreliable across test
files). The gate's own `graph-gate.test.ts` mocks `./config.js` with a
hoisted, mutable object so each `it()` can flip the flag mid-suite:

```ts
const flags = vi.hoisted(() => ({ gate: true, policy: "strict" as "strict" | "deviation" }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real, ASK_DESIGN_REVIEW: false,
    get ASK_GATE_V2() { return flags.gate; },
    get ASK_GATE_RCA_POLICY() { return flags.policy; },
  };
});
```

Assert routing, not internals: flag off → the graph never visits
`anomalyGate` at all (no gate node, no gate LLM calls); flag on + a
"not-an-anomaly" verdict → `anomalyGate` → `anomalyTriage` → `answer`,
never `rca`; a "localized" verdict → `rca` runs with the triage's picks
attached. Whether to extend the existing `graph.test.ts` or add a sibling
file is a judgment call — the gate branch split it out because the flag
touches nearly every existing happy-path fixture's mock shape
(`invokeRcaGraph` now returns `{ investigation, usage }`, not a bare
`Investigation | null`), and mixing that churn into the pre-gate suite would
have made the diff hard to review.

`graph-diagram.test.ts` compares the **structural lines** (nodes + edges,
sorted, style boilerplate stripped) of the committed Mermaid
(`docs/features/ask-graph.md`) against `buildAskGraph().compile().getGraphAsync({})`'s
own `drawMermaid()` output. Any `addNode`/`addEdge`/`addConditionalEdges`
change makes this fail until you regenerate:

```bash
pnpm --filter @workspace/api-server run graph:draw -- --out docs/features/ask-graph.md
```

Run it, then re-run `graph-diagram.test.ts` to confirm the diff is exactly
your new nodes/edges — a diff touching unrelated lines usually means you
also changed `withStyles`/`curveStyle` options or langgraph's own Mermaid
formatting, not your node.

### 8. Eval bucket + harness changelog

A new node changes what Ask can answer or how it routes — that needs a
question bank an eval run can score, in the style of an existing bucket:

- `eval/ask-munim/questions/<feature>-N.jsonl` — one line per question, an
  `expect` object with whatever's code-checkable for this node (see the
  grammar comment atop `eval/ask-munim/checks/anomaly-gate-expect.mjs`:
  `gateVerdict`, `gateRoute`, `answerMustNotMatch`, …).
- `eval/ask-munim/checks/<feature>-expect.mjs` (or extend `gap-fixes-assert.mjs`'s
  pattern) — a deterministic, no-judge pass over the run's transcripts that
  prints PASS/FAIL per question and writes `<run>/expect-summary.json`. This
  is not a replacement for the Sonnet judge (`munim-ask-eval` skill) — it
  catches field-shape regressions a judge shouldn't have to notice.
- Run the bucket **before and after** your change, from **prod's flags**
  (`fly.intelligence-prod.toml [env]` plus only your flag under test — see
  `munim-ask-eval`'s "Config experiments" section) — an eval run under flags
  prod never runs measures a harness prod never ran.
- Add one line to `docs/harness-changelog.md`: `date · layer · change ·
  measured against · result · commit/branch`.

## Verify

```bash
pnpm run typecheck
pnpm --filter @workspace/api-server exec vitest run src/features/ask/graph.test.ts src/features/ask/graph-gate.test.ts src/features/ask/graph-diagram.test.ts src/features/ask/config.test.ts
pnpm --filter @workspace/api-server run graph:draw -- --out docs/features/ask-graph.md   # then re-run graph-diagram.test.ts; diff should be exactly your node
MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-bank.mjs --bank eval/ask-munim/questions/<your-bucket>.jsonl --out eval/ask-munim/runs/$(date -u +%Y-%m-%dT%H%MZ)-<label> --workers 5
node eval/ask-munim/checks/<feature>-expect.mjs --run eval/ask-munim/runs/<runId>
```

Also run `pnpm run check:ask`.

## The gate branch (`feat/rca-subgraph-steer`) still owes

Read against `origin/dev` on 15-Sep-2026, so the integrator doesn't have to
re-derive these:

- **The Mermaid diagram was never regenerated.** `docs/features/ask-graph.md`
  and `graph-diagram.test.ts` have zero diff on the branch despite `graph.ts`
  gaining two nodes and three new conditional-edge targets
  (`anomalyGate`/`anomalyTriage` plus `routeTriage`'s `["answer", "rca"]`).
  The structural-line comparison in `graph-diagram.test.ts` will fail on this
  branch today. Fix: Step 7's `graph:draw` command, then re-commit the doc.
- **No `docs/harness-changelog.md` entry** for the gate landing, even though
  `eval/ask-munim/runs/2026-09-14-anomaly-gate-v2/backtest.json` exists and
  the branch clearly measured something. Fix: one line per Step 8.
- **`ASK_GATE_RCA_POLICY`'s stated default disagrees with its actual
  default.** `.env.example` and `docs/features/ask.md` both say the default
  is `deviation`; `config.ts`'s own comment and `config.test.ts` say it was
  flipped to `strict` on 15-Sep ("judged 4/4 on the premise-false questions,
  while deviation let three answers name a cause… 6.0 vs 8.0 on the bank").
  Whichever is actually true in `config.ts` today, the other two files need
  the same sentence — this is exactly the drift Step 3 exists to prevent.
- **`draw-graph.ts`'s stage-name alias was correctly left untouched** — noted
  here only so it isn't mistaken for an oversight; see Step 6's reasoning
  (the gate nodes are single-visit).

## Anti-patterns seen in this repo

- **A flag set only in the eval driver, never in a `fly.*.toml` or the code
  default.** `ASK_DESIGN_REVIEW=on` lived only in an eval harness for seven
  weeks while prod and dev ran with it off — every eval "win" during that
  window measured a config nobody shipped. Prod's flags, from the `[env]`
  block, are the baseline every experiment must start from.
- **The LLM deciding the route.** The triage call in `anomalyTriage` returns
  a verdict and a `reason` string; the actual route (`answer` vs `rca`) is
  decided by `routeTriage`, plain code reading `state.gate.route.route` —
  never by asking the model "which node should run next."
  `SLICE_SELECT_SCHEMA`/`TRIAGE_SCHEMA` constrain the model to a fixed
  enum/pool precisely so it cannot invent a destination.
  It also cannot invent a *number* — the triage prompt is explicit that it
  may only cite evidence rows already computed in code, and every
  `investigate` entry it names is filtered against `known` slice keys from
  the evidence table before being trusted (`triageWithLlm`).
- **A loop with no cap counter in state**, relying on the recursion limit
  (25) to eventually throw. That surfaces as an opaque
  `GraphRecursionError` mid-answer instead of an honest "gave up after N
  probes" in the result — always carry the counter (`steerCalls`,
  `probeCalls`, `planAttempts`) in state and check it in the route function.
- **Computing a business number in the node instead of the data service.**
  A graph node orchestrates and narrates; it does not do the arithmetic. The
  gate's own evidence table is entirely data-service output
  (`anomaly_stats.py`/`anomaly_gate.py`, `POST /data/anomaly-gate`) — the
  node's job is to call it, rank slices, and hand the LLM a table to read,
  never to derive a deviation or a p-value itself.
- **Forgetting the diagram is a derived artefact.** Hand-editing
  `docs/features/ask-graph.md` (or skipping `graph:draw` after a graph
  change, as above) drifts it from the compiled graph until
  `graph-diagram.test.ts` catches it — treat that test failing as the
  regeneration reminder it's designed to be, not a flake.

## See also

- `.agents/specs/anomaly-gate-v2.md` — the full design this skill's worked
  example implements (metric kinds, baseline selection, the triage prompt).
- `docs/features/ask.md` — "Harness flags" and the per-feature prose every
  new flag must join.
- `docs/features/ask-graph.md` — the committed diagram; regenerate, don't hand-edit.
- `docs/harness-changelog.md` — log every harness change here, not just in a commit message.
- `munim-ask-eval` skill — running a bucket before/after, judged, from prod's flags.
- `munim-add-metric` / `munim-add-table` — the semantic-layer side; a node
  should call registered metrics, never invent a computation of its own.
