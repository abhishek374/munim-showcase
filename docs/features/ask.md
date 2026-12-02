# Feature: Ask (Ask Munim)

Gemini-backed natural-language BI: question → semantic-layer-grounded answer with prose/table/chart rendering. Shared by the web UI and inbound WhatsApp commands.

## Pages
- `/ask` — question input, thread bubbles, answer canvas (prose, table, chart renderers), keyboard shortcut.

## Ownership paths
- Frontend: `artifacts/web/src/features/ask/`
- Backend: `artifacts/api-server/src/features/ask/` — ask-service (LLM orchestration, parsing, fallbacks) + semantic-layer (schema, metrics registry) + routes.
- Routes (paths unchanged): `/api/ask`, `/api/semantic-layer/*`.

## Important behavior — do not change
- `askQuestion()` is the single entry point used by both the HTTP route and WhatsApp inbound handling — keep its signature and result shape stable.
- Answers degrade gracefully: chart → table → prose fallbacks when data is missing.
- The semantic layer is the source of truth for metric definitions; custom metrics are built on top of it. Registered metrics come first (the router's fit: exact / near / none); on a near or no fit the composer builds a custom metric (filters, windows, entity-graph joins, the `pairs` primitive), the executor runs it, and the answer labels it "custom formula, not a verified metric" and files it as a proposed metric. The LLM never does the arithmetic. Never describe Ask as limited to defined metrics.
- **Card-scoped asks carry the card's numbers (3-Sep).** For context kinds `pulse-card`, `pulse-wa` and `tile`, the route
  appends a `CARD NUMBERS (as rendered <asOf>)` block (`card-numbers.ts`) to the context — the card's rendered rows
  and headline, from the same model builder the UI renders (never recomputed; see `docs/features/pulse.md`). The
  block is also passed as `AskOptions.cardNumbers` so the review gate treats those figures as GROUNDED: it joins the
  broad pool (like `dataSnapshot`) and, because the ref names the card (`isSubject`), the narrow this-turn pool too —
  a percentage or "Store (₹x)" quoted straight off the card is not flagged as untraceable. An unavailable line
  ("card numbers unavailable: <reason>") carries no figures, so it grounds nothing. Both engines (`reviewStep` in
  pipeline-steps.ts; graph `validate`) read it. `extractNumbers` accepts the cards' lowercase-k shorthand (₹4.5k).
- **Whole-board asks read the board tile by tile.** For `kind: "board"` the same module appends a `BOARD NUMBERS`
  block: one CARD NUMBERS block per tile (built-in spec tiles in spec order, then Ask-added tiles; ≤12 tiles, ≤10
  rows each, with the tile title and as-of), and an explicit `card numbers unavailable: <reason>` line for every
  tile that has no server-side model (most built-in tiles render in the browser today) or whose model fails. Board
  numbers are standing context: they ground the broad pool only (`isSubject: false`), never the narrow this-turn pool.
- **The answer's standing context is on the response (27-Sep).** Every answer prompt carries the data snapshot
  (`pipeline-steps.ts buildDataSnapshot`: the latest day's network sales, bills and baseline, the count of physical
  stores above and below their weekday-matched baseline, top and bottom store, 14 days of network sales, the store
  comparison, the inventory headline, the drops) and the store list with each store's flat planning baseline
  (`stores.ts`). Both sit in the validator's broad pool, so the answer may state them with no metric call in the turn.
  `AskResult.standingContext` (`{ dataSnapshot, storeList }`, set in the graph's `finalize`, both engines) is that text
  as the prompt had it. It exists for whoever reads a transcript: in the 27-Sep targeted eval a judge scored the true
  sentence "all 11 physical stores traded above baseline" as fabricated (ctrl-01) because nothing it could see held
  the figure. Additive and optional; the app ignores it. It is a field of its own and not a trace row, because tests
  and readers assert the trace's exact rows and the ledger stores the trace verbatim. The three writes that store an
  answer (the conversation message in `routes/ask.ts` and `whatsapp-cloud/dm-handler.ts`, a refreshed tile's spec in
  `boards/routes/boards.ts`) pass it through `withoutStandingContext` (`standing-context.ts`), so history and tiles do not grow by it. Eval:
  `run-bank.mjs` warns when answered turns lack it, `judge.workflow.js slim()` keeps it (once per chain unless it
  changed), and the evaluator rubric says a figure found in it is grounded. The judge needs the other half too: what
  the turn's own calls returned. `slim()` keeps `trace`, `workingDetail` and `review` for that; a first judging round
  without them called fetched figures invented.
- **A standing-context fact is marked in the prose (27-Sep, `ASK_STANDING_CONTEXT_MARKER`, default off until
  measured).** The product decision: when the answer states a figure, a count or a claim it took from the snapshot or
  the store list, and no gathered result carries it, the prose marks it where it first appears — "as of the latest
  snapshot (8 Aug 2026)" for a snapshot fact, "per the store list" for a store-list figure — and never words it as
  something this question computed. It keeps the source's own label (the snapshot's weekday-matched baseline is not a
  "target"; a store-list figure is the flat planning baseline). This is rule 19 of the answer prompt
  (`standing-context.ts STANDING_CONTEXT_RULE`), the last rule of the static head, after rule 18, so the bytes in
  front of it are unchanged. Flag off, the prompt is byte-identical to before (`standing-context.test.ts`). It is a
  prompt rule only: the validator does not check for the marker, and an answer whose calls all failed may still state
  a snapshot figure, marked. The evaluator rubric scores the marker on every transcript. **Measured 27-Sep
  (`eval/ask-munim/runs/2026-09-27-standing-context`, ctrl-01 and abs-05, three repeats per arm, 23.2¢): the rule as
  written does not work, and the flag stays off.** With it on, "as of the latest snapshot" appeared in 0 of 6
  answers and all three ctrl-01 answers stated snapshot facts unmarked ("all 11 physical stores traded above their
  weekday-matched baselines"); the store-list marker was used the one time it applied; no answer called the baseline
  a "target". Sonnet judge, blind: 3 pass / 3 partial on each arm, no invented figure on either, mean 3.83 before
  and 3.50 after. A rule that works would become on by default, `off` the ablation, restated in both
  `fly.intelligence-*.toml` `[env]` blocks.
  **Reworked and re-measured 28-Sep (`eval/ask-munim/runs/2026-09-28-switch-on`, 22 answers): on in both Fly
  configs, as a PARTIAL.** The flag now also puts a label directly above the snapshot
  (`standing-context.ts STANDING_SNAPSHOT_HEADER`) with two sentences to copy; rule 19 stays where it was. Of 11
  answers with it on, two stated a snapshot-only fact and one of the two was marked ("All 11 physical stores traded
  above their weekday-matched baseline as of the latest snapshot (8 Aug 2026)"); the control (a by-store question
  whose own call carries every figure) was never marked, and cost was level (2.0¢ against 1.9¢ an answer). With it
  off, one of seven answers stated the same fact bare. So: better than the first wording (0 of 3), not a guarantee,
  and still not checked by the validator. A check in code would have to recognise a CLAIM ("all 11 stores", "the
  top store"), not a figure, which the validator's figure matching does not see.
- **Correct derived arithmetic is verified, not flagged (10-Sep).** The review gate flags a figure that traces to no
  gathered value; in the 103-turn run of 10-Sep that fired 83 times out of 88 findings and forced 53 revision passes
  (~1.5¢ and ~30 s each), almost always on arithmetic the model had done correctly over gathered numbers. Two layers
  fix it and neither loosens the honesty rule — a figure matching nothing is flagged exactly as before.
  1. **Executor-side (preferred).** When the planner runs the same scalar call over a window and its offset twin
     (`offsetDays` / `offsetPeriods` — the "vs same day last week" shape), `attachOffsetComparisons` in
     `metric-tool.ts` computes `change` and `changePct` on the `MetricResult` and `gatheredDataBlock` prints them
     under the value. The answer states them instead of subtracting. Existing numbers are never touched; dimensioned
     (series) results are left alone.
  2. **Validator-side.** `deriveFigure` in `answer-validator.ts` accepts a figure that equals, to its own displayed
     precision, one of a bounded expression set over THIS turn's gathered numbers: `a − b`, `a ÷ b`, `a ÷ b × 100`,
     `(a − b) ÷ b × 100`, a column's sum or mean, and the sum of a column's top k rows (k ≤ 12). No triples. Pairs
     are structured, not flat — within the scalars-and-column-totals set, between a cell and that set, or between two
     cells of the same entity; cross-entity pairs are never searched. Tolerance is half a unit in the figure's last
     displayed place with a relative floor (0.1%, 0.3% for a percentage), i.e. much tighter than the 2% used for a
     direct match. A verified figure is not a finding; it logs at debug as `ask-validate: derived: <expr>`, which is
     the meter for how often this fires. Fabricated-figure acceptance under these bounds was measured at 0.2–2.5%
     against 28.5% for the same search over a flat pool — see the comment on the caps before widening anything.
- **The answer contract (15-Sep).** The grounded-value gate checks what the answer SAYS against what was
  gathered; nothing checked it against what the QUESTION needed, so an answer that quietly dropped the
  comparison it was asked for passed clean. The **planner** now writes a `contract` alongside its plan —
  3 to 8 short checkable items ("net sales, Koramangala, last 7 days", "same 7 days the week before",
  "the change between them"), at NO extra LLM call, asked for at the very END of the planner's static
  prompt so the cached prefix in front of it is byte-identical. The items ride into the answer call in
  the PLANNER block (already in the prompt's dynamic tail), and rule 18 — the last rule, after every existing
  rule, so the answer prompt's static head is untouched — has the answer return a `coverage` array: one
  entry per item, `{item, status: "covered" | "not_available", evidence?, reason?}`. This is the same
  idea as the agent engine's `set_contract` → `finish` coverage, which is where it was measured first.
  The validator (`checkContract` in `answer-validator.ts`) then audits that self-report with three rules:
  an item marked `not_available` that the answer never says out loud, and an item marked `covered` citing
  an evidence id or figure that is in no gathered result, are **findings** — they fail the answer and
  trigger the one bounded revision pass, because the first is the honesty failure the contract exists for
  and the second is a false claim of provenance, the same class as a figure that traces to nothing. An
  item with no coverage entry at all is **advisory**, logged (`ask-validate: [contract:unreported]`) and
  never a finding: a missing self-report says nothing about whether the answer is wrong, and the only
  thing a revision could add is the report itself — ~1.5¢ and ~30 s for a line of telemetry, exactly the
  trade the 10-Sep derived-arithmetic work took out of this gate. Finding texts are stamped
  `[contract:unacknowledged]` / `[contract:evidence]` so the eval bank and `ask_llm_run`'s
  `validator_findings` / `residual_findings` arrays can count them with no schema change. Both engines
  report one shape on `AskResult.contract` (`{items, coverage, source}`) — the agent engine fills `items`
  from `set_contract` and falls back to `finish`'s own coverage when the answer call reported none;
  `AskResult.agent.contract` is unchanged. **An answer whose plan carried no contract** — an older plan,
  a tile refresh, the actions dock's hand-built plan — leaves the field absent and behaves exactly as
  before; the mechanism is opt-in per plan and inert without one.
- **A counted list is named in full (28-Sep).** Asked for N things ("which 5 SKUs sold the most", "top 10 SKUs by
  net sales"), the prose names all N when N is 5 or fewer, in rank order with figures; above 5 it names the first
  three and points at the table or chart, which carries all N. Two layers. Answer rule 5 says so, and says a total, a
  formula note or advice never takes the place of a name: the 2-to-4-sentence cap was being spent on those.
  `completeRankedList` (`pipeline-steps.ts`, run last in `finalizeStep`, logged in `iterations.stripped`) is the
  guarantee: when the question counts a list (`finish-types.ts countedListAsk`), an executed breakdown by that entity
  returned at least N rows, the answer's own table or chart carries all N and the prose names fewer without pointing
  at the visual, it adds ONE sentence after the sentences that name the others ("The rest of the top 5: … — figures
  in the chart below."). It writes names, never a figure and never a raw id, and only adds. It does nothing on a
  board or pulse card (the prose there is the line under the table), when the answer ranked a different set and
  shows it ("among physical stores"), when two breakdowns compete for the ranking, or on a change ranking with more
  rows than asked. Measured (`eval/ask-munim/runs/2026-09-28-ranked-list`, 5 questions, 3 repeats): 11 of 15 before,
  15 of 15 after; the prose that shipped was the model's own draft in all 30, so nothing downstream was cutting it.
- Context kinds are data on the request, never a branch in `askQuestion()`'s signature. Dock contexts: `board`, `tile`
  (`<slug>:<cardId>`), `pulse`, `pulse-card` and `pulse-wa` (`<pulseId>:<cardId>`, parsed by `pulse-card-ref.ts`),
  `pulse-draft`. `destinationFor` maps the pulse family to the "pulse" destination; `resolveContext` builds the block.

## Metric-call date windows (the `dateRange` grammar)
The planner's `metricCalls[].dateRange` is resolved into concrete dates in ONE place — the data
service's `artifacts/data-service/date_window.py`, anchored on the tenant's latest data day (`anchor_day`: the table's latest date, moved forward to the business's last data day when the table is at most 14 days behind it — batch-1 a13)
(never the wall clock); `metric-tool.ts` only validates the shape (`normalizeDateRange`, a plan error
on a bad one) and labels the result. Forms:

| dateRange | Window |
|---|---|
| `{"lastNDays": N}` | the latest N days |
| `{"lastNDays": N, "offsetDays": d}` | the same N-day window shifted back d days — `{"lastNDays": 1, "offsetDays": 7}` is the same day last week |
| `{"lastNDays": N, "offsetPeriods": k}` | the same window k whole N-day periods back (RCA's prior-window scans); adds to `offsetDays` |
| `{"start", "end"}` / `{"start", "end", "offsetDays": d}` | an explicit window, optionally shifted back d days |
| `{"mtd": true}` | month start → latest — the CURRENT, partial month; no offsets |
| `{"mtd": true, "minDays": k}` | "this month": month to date, or the last COMPLETE month when the current month has fewer than k days on record (`meta.window.shiftedFromMtd`). Set in code (`window-line.ts thisMonthCall`, k = 7), never by the planner |
| `{"calendarMonths": N}` | the N **complete** calendar months ending with the last complete month before the latest day on record |
| `{"calendarMonths": N, "offsetMonths": k}` | the same block of months, k months further back (the month-on-month comparison) |

`/data/metric` echoes the resolved `{start, end}` as `meta.window`; the executor puts it in a shifted
call's label ("same day last week, 2026-08-25" / "2026-08-01, 7 days earlier") so the answer can head
a baseline column with the date. A shifted call is the same metric over an earlier window, so it works
on every table, dimension and filter — the pulse-card default baseline uses it (docs/features/pulse.md).

**Why `calendarMonths` exists (10-Sep-2026).** "What were total network sales last month?" against a
dataset whose latest trading day is 2026-08-08 means **July** — the last month we hold complete — but
neither `lastNDays` (30 days is not a month) nor `mtd` (the current, unfinished month) could say it, so
the planner emitted `{"start": "2026-08-01", "end": "2026-08-31"}` and the answer narrated eight days
of August as a month. A month counts as complete when its last day is on record, so latest 2026-07-31
makes `calendarMonths: 1` July itself; latest 2026-08-08 makes it July too. A month named by NAME
("in July") stays an explicit `{start, end}` — `calendarMonths` is always relative to the data edge.

`meta.window` also carries `"truncatedToLatest": true` and `"latest"` when the asked-for window runs
PAST the data edge (an explicit 1–31 August against data that stops on the 8th). The dates are NOT
clamped — the caller asked for the month and the month is what was filtered — but the executor's label
gains a `— PARTIAL: data only runs to <date>` note, and the answer prompt (rule 10) requires both the
working and the answer to say "up to &lt;date&gt;" rather than present a part-month as a whole one.

## Custom dimensions (categoricals)

A metric is a number; anything categorical is a dimension. A NEW business classification
(e.g. `customer_type` = fresh / repeat) is a **virtual dimension**, never a metric and never a
column baked into a parquet:

- **Rule** — a pure pandas function in `artifacts/data-service/virtual_dims/<domain>.py` (one
  module per domain — customer.py, product.py — never per table), unit-tested in
  `tests/test_virtual_dims_<domain>.py`, registered on its table in `main.py` `_VIRTUAL_DIMS` as a
  `{"derive": fn}` entry. The executor derives it BEFORE the date window is applied, so rules that
  need full history ("first-ever visit") see it.
- **Planner declaration** — `semantic-layer/virtual-dimensions.ts` (`VIRTUAL_DIMENSIONS`), keyed by
  the SEMANTIC table name with the value list and the prose rule; `metric-tool.ts` accepts it as a
  dimension/filter on that table and the planner prompt advertises it.
- **Dictionary** — no dimensions tab. `resolveDictionaryMetric` returns the table's real + virtual
  dimensions and the Metric Dictionary shows them on the metric row ("Splits by: …").

Do NOT compute a categorical inside one metric's function (web_flow's `new_vs_returning` is the
pre-existing anti-pattern): it is then metric-local, and no other metric can split by it.

**Calendar rollups** are the second kind, and need no registry entry: `month` (`"YYYY-MM"`) and
`week` are derived in `metric_sql.run_simple` from whatever date column the table has, so they work
on EVERY dated table. `week` is the week **ending on Saturday**, labelled with that Saturday's ISO
date so the series sorts — the same boundary `agg_customer_week.week_ending` and `sku_weekly_sales`
are published on, with the one rule spelled once in `virtual_dims/dates.py` (Python, SQL and the
pandas twin `v3._saturday_week_ending`). Both compose with the other dimensions
(`["week", "store_id"]` is "weekly net sales by store"), with `dateRange` and with the `offsetDays`
baseline twin. A row is bucketed by its OWN date before the window is applied, so **a week cut by
the window edge is still reported, with only the days it has** — an 8-week window that does not
start on a Sunday returns nine rows, the first and last partial, and the answer must say which
weeks are partial. `week` exists so that a "by week" question is one grouped call: rolling a day
series into weeks in the answer produces arithmetic the review gate cannot trace and a result that
cannot become a board tile (10-Sep).

First example: `customer_type` on `v4_customer_day` (the customer × day visits fact,
`data/v3/fact_customer_visit.parquet`) — fresh = the row's date is that customer's first purchase
date, repeat otherwise. It reads `dim_customer.first_purchase_date`, which the data publish step
derives as min(date) per customer over that fact (`docs/features/derived-sales-tables.md`), so the
rule is a 45K-row lookup rather than a scan of the 1M-row fact per call and cannot drift from the
visits it is splitting. `v4_trading_day.net_sales` lists it as an RCA proxy, so "why are sales
down" scans fresh vs repeat identified-customer sales alongside category and hour.

## The router step (15-Sep-2026, `ASK_ROUTER`, default off)

Code: `features/ask/router.ts` (node logic, code guard), `router-prompt.ts` (the one
prompt — `scripts/router-probe.ts` imports it, so `probe:router` measures what the
node sends). Graph: `docs/features/ask-graph.md`, second diagram. Probe verdict:
`eval/ask-munim/checks/results/router-probe-2026-09-14.md` (prompt v2, 0 real errors
on 107 questions, ~1.1 s, ~0.06¢ on flash-lite). Routing is not a cost lever on its
own; the router only pays where a label changes what happens, and every change
needs a second, code key.

- **Wiring.** With the flag on, START fans out to `loadContext` and `router` (one
  `ROUTER_MODEL` call, default `gemini-3.5-flash-lite`, `NODE_GEN_CONFIG.router`:
  LOW thinking, 1,024 output tokens; log-only budget 12K, `ASK_BUDGET_ROUTER`). Both
  join at `dispatch`, which routes to planQuestion / agent exactly as loadContext
  does with the flag off, or to executeMetrics on an edit skip. The router never
  throws: a failure, timeout (8 s) or unreadable reply is label `unknown`, the
  normal path. A tile turn and the agent header are not sent to the model
  (`by: "off"`). With the flag off none of these nodes is in the graph.
- **Labels:** lookup · comparison · why · ranking · trend · board_edit · pulse ·
  needs_new_data (v2) · edit_previous — a turn that only changes how the PREVIOUS
  answer is shown or explained and needs no new metric, dimension value, entity or
  window. ranking ("top 5 stores", "which store sold most") and trend ("over the
  last 8 weeks", "daily trend") were split out of lookup on 16-Sep; lookup's rule
  lost the words "trend, ranking", needs_new_data's "label by shape" list gained
  them. Nothing else in the prompt changed.
- **One taxonomy (16-Sep, `question-type.ts`).** The label is still ONE exclusive
  field; `splitRouterLabel` reads it as a **question type** (lookup, comparison,
  why, ranking, trend, board_edit, pulse) or a **routing intent** (needs_new_data,
  edit_previous, pushback) — never both, so every routing label keeps its meaning.
  The router, the graph's causal / comparison keys (`isCausalTurn`,
  `isComparisonTurn`) and the agent's finish check (`resolveQuestionType`) all read
  it there. Only a label the model gave counts (`by: "llm"`); "unknown" and a turn
  not sent to the router carry no type. Why one field and not two: the probe
  measured one exclusive label; two fields would need precedence rules for
  pairs like why + edit_previous ("explain that") that the single label settles.
  The cost: a routing-labelled turn (a needs_new_data handoff, a pushback) has no
  router type, so its finish check uses the code rules.
  The router sees the previous answer (`AskOptions.previousAnswer`, set by the
  route only with the flag on and only when that answer is the thread's last
  message).
- **Edit skip = edit_previous AND the code guard** (`editGuard`). The guard passes
  only when the previous answer has executed calls and the message is short (≤160
  chars, ≤24 words), carries no date-window word (named days, last/previous/same
  + a period, "week before", N-period windows, daily/weekly/…, MTD/YTD, weekdays,
  months, dates, occasions), no scope idiom (compare/vs, "what about", "and for",
  add/also/as well, break down), and every semantic-layer term in it — metric name
  or display name, dimension, store/category/SKU/occasion/channel value — is
  already in the previous answer's calls or what it showed. Never on a tile turn,
  the agent header, an attachment, a named reference tile, a card-scoped subject
  or an RCA answer. Then the plan is the previous answer's `lastMetricCalls`
  (tables, intent and registry match carried over) re-executed on fresh data; the
  answer gets the edit instruction plus the previous table/chart in its context.
- **Escape hatch, once per turn.** On a skipped turn the answer may set
  `needsNewData: {reason}` (or say so in prose), and the validator's data-missing
  findings (untraceable figure, per-store attribution not computed,
  `[contract:evidence]`) count too: either discards the draft and sends the run
  through `overturnSkip` to planQuestion with the reason as retry context (usage
  node `replan`). `route.skipOverturned` says which net caught it.
- **Agent handoff = needs_new_data AND the executor rejecting the FIRST plan**:
  straight to `agent` without the replan (`agent.entry = "router"`, a one-attempt
  RECOVERY seed), under the recovery route's limits (`ASK_AGENT_RECOVERY` on, no
  tile plan). A working plan answers normally; the label alone never hands over.
- **why / comparison** (the question types) are OR-ed into `causal` (gate, rca,
  deepDive) and the design-review comparison check; the heuristics stay
  (`question-type.ts isCausalTurn / isComparisonTurn`). board_edit and pulse drive
  the workflow proposal / board handoff; ranking and trend change no routing — they
  are read by the agent's finish check.
- **pushback (15-Sep, `ASK_AGENT_ON_PUSHBACK`, default off).** An eighth label,
  offered to the model only with the flag on (off, the prompt and schema are the
  seven-label ones byte for byte): the user corrects the previous answer ("that's
  not what I asked", "you missed X", "that number looks wrong"). Code guard: a
  previous answer with executed calls, not a tile turn, no attachment, not the
  agent header. Then `dispatch` sends the turn to `agent` (entry `pushback`,
  `route.agentEntry`, trace row `route_agent` args `pushback`), seeded with a
  PUSHBACK block — the previous question, what it showed, the calls it ran (not
  in the ledger) and its figures, and the user's words. Without a previous answer
  the turn plans as before.
- **Observability.** `AskResult.route` (label, type — the question type when the
  label is one, reason, by, skippedPlanner, guard, skipOverturned, overturnReason,
  agentEntry); trace rows `route` (every run with the flag on; args = the label,
  note `router · type <type|none>: <reason>` — "how many turns are edits" is a
  query over `ask_llm_run.trace`, no schema change), `skip_planner`,
  `skip_overturned`; a ledger usage row under
  node `router`. Bank: `eval/ask-munim/questions/card-edits-25.jsonl` (checker:
  `anomaly-gate-expect.mjs`, `expectSkippedPlanner`). Measured: pending.

## Workflow proposals (15-Sep-2026, `ASK_WORKFLOW_PROPOSALS`, default off)

The architecture is hybrid — the workflow first, the agent as fallback — so most
board and pulse turns never reached the agent's `propose_card` / `draft_pulse`;
they got the route's heuristics (`card-proposals.ts computeBoard/Tile/Structural/
PulseProposal`, after the answer). With the flag on the WORKFLOW makes the proposal
in code, through the SAME functions the tools run (`propose-card.ts proposeCard`,
`draft-pulse.ts draftPulse`): card-rules, `buildBoardCardSpec`, the placement
scoring, and design review (`previewBoardCard` reads the plan's proposal) are one
implementation for both engines. Code: `workflow-proposals.ts`; graph: the
`proposeCard` and `draftPulse` nodes (`executeMetrics -.-> proposeCard --> answer`).

- **When.** `decideWorkflowProposal`: the router's `board_edit` → proposeCard,
  `pulse` → draftPulse; otherwise the request's context — a board page or tile dock
  → proposeCard, a pulse page / card dock → draftPulse only for a delivery ask
  (send / schedule / subscribe / "every morning" …). A plain ask with no label gets
  none. Never with the agent header. `AskResult.route.origin` (board / tile / pulse
  / plain) records where the request came from — the client places the proposal by
  it (board preview, pulse card preview, or inline on the plain Ask answer).
- **How its data is found.** `structural` (a remove / move on a board or tile): an
  empty plan, nothing executes. `reuse`: the tile's stored plan, else the previous
  answer's calls, when the message — its pin / schedule phrasing removed ("add this
  to my board", "send me this every morning at 9") — passes the router's
  `editGuard` against that answer: chart type, title, sort, "add this to my board".
  `dispatch` then sets the plan to those calls (`skippedPlanner`, trace
  `workflow_proposal` + `skip_planner`) and the run goes executeMetrics → the
  proposal node, with the edit skip's escape hatch (the answer's `needsNewData` or
  the validator's data-missing findings → `overturnSkip` → planQuestion, once; the
  proposal is rebuilt from the planned calls). `plan`: a new window, metric or
  baseline, a why / comparison turn, or nothing to reuse — router → planner →
  executeMetrics → the proposal node. The skip rides on the router's `dispatch`;
  with the router off, the proposal nodes still run on board / tile / pulse-page
  turns after the planner (a tile keeps its stored plan unless the turn needs new
  data).
- **The arguments, in code.** propose_card: the plan's successful results by
  evidence id (breakdowns first — a card is one shape), the view the message asks
  for (a chart only in chart words — "make it a bar chart" gives `answerType
  chart`, `chartType bar`, chartData from breakdown-shape), a reused chart kept,
  the tile's title kept on a presentation edit (a data change gets the code title),
  a rename taken from the message, the comparison its evidence has as the baseline;
  on a tile or board `replace` (the scoring decides replace-vs-add), on plain Ask
  `add` with `boardSlug: null` (Decision 1). draft_pulse: the planner's registered
  report when it matched one, else a draft from the plan's dictionary metrics
  (a table unless a chart was asked; one number a stat card), cadence and schedule
  line from the message, previewed from the results already gathered.
- **The card's question** on a command turn is the originating analytic question
  (the reused answer's or the tile's), never "Add this to my board."
- **After.** `finalizeStep` writes `boardCard` / `boardProposal` / `pulseDraft` /
  `pulseProposal` / `proposalRecord` exactly as for the agent's tools (trace rows
  `propose_card` / `draft_pulse`, engine graph); the route's heuristics run only
  when no proposal node ran. With the flag on a router `board_edit` no longer hands
  the turn to the agent. Flag off: the nodes are in the graph, never routed to.

## The agent engine (14-Sep-2026, `x-ask-engine: agent`)

An experiment, opt-in per request, never the default. The workflow plans once,
executes once and answers; the agent engine (`agent-engine.ts`) replaces the
plan → execute → rca → deepDive stretch with a bounded tool loop and hands the
same `gathered` ledger and a PlannerResult-shaped summary to the same answer →
validate → designReview → finalize nodes. The result shape is unchanged; the
ledger stamps `engine = agent` on the run row and `AskResult.agent` carries
the stop reason, the turn and tool-call counts, the contract and the trace.

- **The model routes.** `agent` is a Command-routed node with three declared
  ends: `agentTools` (run the calls it asked for, in parallel, replies folded
  into one user turn), `agent` (a one-time nudge when it replied in text), or
  `answer` (it called `finish`, or the budget ended the loop). `loadContext`
  routes to it when `options.engine === "agent"` and there is no tile plan.
- **Tools, not prose, carry the grammar.** `set_contract` (first call: the
  checkable items a complete answer needs), `describe_table` (one table's
  metrics, dimensions with legal values, real table and gap columns, joins),
  `search_metrics`, `distinct_values` (column values, or a name resolved to
  its id), `run_metric` (the executor; a plan error is the tool reply),
  `anomaly_check` (the RCA gate), `run_investigation` (the RCA engine),
  `finish` (coverage per contract item; `not_available` items reach the
  answer as open sub-questions). The dateRange forms, filter ops and rawSpec
  shapes are the tools' JSON schemas.
- **Context is just-in-time.** The static prompt is the guidelines, the store
  list, a one-line-per-table index (aggregate first), the virtual dimensions
  and the not-captured list — about a fifth of the planner's 24K tokens —
  plus what the agent opens. `scripts/prompt-anatomy.ts` measures both.
- **Stopping is designed, not discovered.** The model's `finish`, the contract
  it wrote first, the existing verifier after the answer, and hard budgets:
  `ASK_AGENT_MAX_TOOL_CALLS` (12) and `ASK_AGENT_MAX_TURNS` (8), with the
  graph's recursion limit sized from them. `ASK_AGENT_MODEL` overrides the
  model (default `GEMINI_MODEL`).
- **Compare, don't switch.** `eval/ask-munim/run-latency.mjs --engine agent`
  sends the header; run the same bank on both engines against one server and
  read the readout with `checks/compare-engines.mjs <graph-run> <agent-run>`.
  The workflow stays the control.
- **One call trace, both engines (15-Sep).** The agent loop always recorded
  one `CallTraceEntry` (`call-trace.ts`: `{ step, tool, args, ms, ok,
  evidence?, note? }`) per tool call; the workflow now does too — its
  `executeMetrics` node appends one `run_metric` entry per metric call (`step`
  is the plan-attempt number, 0 first plan / 1 the bounded replan; `evidence`
  is the `[dN]` id `metric-tool.ts`'s `gatheredDataBlock` tags that same call
  with, so it points at exactly the row the answer prompt read) and its `rca`
  node appends one `run_investigation` entry naming the outcome and, when the
  premise check ran, the anomaly-gate verdict. `note` is the tool's error or
  reason text on a failed call — this is how a workflow failure gets a WHY in
  the eval readout and the ledger, not just a stage-total ms. Both engines'
  entries accumulate in the graph state's `trace` field and reach the answer
  as `AskResult.trace` (additive, both engines) and — on an agent-engine run
  only, for compatibility — the same array under `AskResult.agent.trace`.
  Persisted to the `ask_llm_run.trace` ledger column (below).
- **Measured 14/15-Sep (latency-10, one repeat per side, both engines on one
  local server, `runs/2026-09-14-agent-engine/report.md`).** Same figures on
  nine of ten questions. Workflow 2.0¢ · 44–50 s median · 2.3 LLM calls;
  agent 3.3¢ · 47–64 s median · 6.9 LLM calls · 8 of 10 finished on its own
  `finish`, 2 on budget. Sonnet judge on pass 1: workflow 9.5/10 points, agent
  9.0/10; trust 5 ties, 3 agent, 2 workflow — the agent narrated the RCA
  engine's verified hypotheses more faithfully and went one level deeper on
  inventory, but wasted calls re-fetching what an investigation had returned
  and once published a trend its own reasoning had doubted. The cost is the
  transcript (every turn resends it; ~94K prompt tokens a question against
  46K) and a static prompt under the cache threshold. Recommendation in the
  report: keep it behind the header as the recovery/discovery engine, routed
  to on plan errors or a `needs_new_data` label, not as the default.
- **Cost levers (15-Sep).** The 14-Sep ledger showed the loop's implicit cache
  hitting on fewer than half its turns and never past the ~8.5K static
  prefix. Three levers, each a flag so an eval can ablate it: (1)
  `ASK_AGENT_CACHE` (default on) — the static prefix (system prompt + tool
  declarations) is created once per model and store list as an explicit
  Gemini `CachedContent` with a TTL (`ASK_AGENT_CACHE_TTL_MIN`, 60) and every
  turn references it; the per-question parts (registry block, thread memory)
  moved into the first user turn so the prefix is byte-identical; a refused
  cache falls back inline for five minutes. (2) `ASK_AGENT_COMPACT` (default
  on) — the transcript sent each turn compacts EARLIER tool replies (a
  breakdown keeps 3 of its rows, a table description keeps names, values and
  the rawSpec table, an investigation its top 3 hypotheses); the latest reply
  turn and every model turn go verbatim, and the state keeps the full
  transcript. (3) `ASK_AGENT_MODEL=gemini-3.5-flash-lite` for the loop's turns
  (the answer node keeps `GEMINI_MODEL`); the price table now carries a
  `flash-lite` row so the ledger bills it at list. Measured on latency-10
  (report pass 3): levers 1+2 take the agent from 3.30¢ to 2.46¢ with the
  prefix cached on every turn (58% of prompt tokens cached, was 38%) and the
  same stops and figures, so they are the defaults; lite reaches 1.67¢ and a
  44 s median (the workflow's) but gives up after one rejected call, sends
  malformed calls and re-tries rejected shapes more, so it is not the default.
- **Recovery route (15-Sep, `ASK_AGENT_RECOVERY`, default on; `off` is the
  ablation).** The workflow stays the default engine. When its one bounded
  replan is spent and the executor still rejects the plan's calls
  (`errorKind: "plan"`), `routeExecute` sends the run to the `agent` node
  instead of `answer`, so the loop can pivot where the planner could not
  (blueprint B4 as a route, plain code deciding). The loop starts from the
  workflow's ledger: its first user turn carries a RECOVERY block with each
  rejected call in the executor's own words and the results that did land by
  evidence id, so it does not re-run them. Never for a tile's persisted plan,
  and not when the request already asked for the agent. `AskResult.agent.entry`
  is `"recovery"` (against `"header"`), the stage names `agent`/`agentTools`
  appear in `timing.stages`, and `planAttempts` keeps the two planner attempts
  that really happened. The loop-sized recursion limit applies to every run
  while the flag is on. Measured next on the replan-heavy questions plus the
  two section-T additions (the mobile weekly-trend recovery, the stock-out
  SKUs "where"); until then the flag has no eval line in the changelog.
  **`ASK_AGENT_RECOVERY_AFTER`** (15-Sep, `2` default, `1` the variant) is how
  many executor rejections the route waits for: `2` is the above; `1` sends the
  first rejection of a planner plan to the agent with no replan (entry
  `recovery`, a one-attempt RECOVERY seed). An edit skip's reused calls still
  take the replan, and a tile plan never goes to the agent.
- **Gaps handoff (15-Sep, `ASK_AGENT_ON_GAPS`, default off).** A plan that ran
  can still leave requested items unestablished. After the answer's one revise
  pass, when validate's residual findings still name items with no evidence
  (`router.ts gapFindings`: untraceable figures, per-store attributions nothing
  computed, `[contract:evidence]`, `[contract:unacknowledged]`), `routeReview`
  sends the run through `gapsHandoff` to `agent` ONCE (entry `gaps`) instead of
  shipping with the findings logged. The loop's first turn carries a GAPS block:
  the contract the workflow wrote, the missing items in the checker's words, the
  results already gathered by evidence id and the rejected calls, and "fetch
  evidence for these, or mark them not available, then finish". The review state
  is reset so the loop's answer gets the full gate; `ASK_AGENT_VERIFY`'s re-entry
  does not fire on a gaps turn, so the cap is one handoff. Never for a tile plan,
  never on a turn the agent already answered. Observability: `agent.entry`
  `gaps`, `route.agentEntry` (with the router on), trace row `agent_handoff`
  args `gaps`, the `gapsHandoff` stage. The recursion limit gains 12 super-steps
  with the flag on (a whole workflow pass precedes the loop).
- **Verify checks (15-Sep, `ASK_AGENT_VERIFY`, default off; `on` enables
  both).** The 15-Sep three-way test (`runs/2026-09-15-threeway/report.md`)
  showed the loop stops when the model calls `finish`, its per-item coverage
  taken as is, and a validator finding after the loop only ever rewrote the
  answer. Two code checks, on every turn the loop answered (entry header,
  recovery, router or router-why); off is byte-identical to before.
  (1) **Finish guard** (`agent-engine.ts checkFinishCoverage`): every
  `set_contract` item must be `covered` citing evidence ids that exist in the
  ledger with status ok (`eN`, or `dN` for the same row; `investigation` when
  `run_investigation` produced one), or `not_available` with a reason. The
  first failing finish is not accepted — finish's tool reply names each
  problem (item missing from coverage, unknown id, failed result, covered
  without an id) and the loop continues on its own budget. A second failing
  finish is accepted with the failing items marked `not_available` ("no
  gathered result establishes it"), which reach the answer as open
  sub-questions (planFromLedger's `missing` path). A finish sent in the same
  step as calls is checked the same way, on the merged ledger.
  **Causal contracts** (`set_contract` causal) additionally need one of:
  `run_investigation` produced an investigation this turn; an `anomaly_check`
  (either gate) found the move within its normal range; or the premise was
  checked and found false — the anomaly check, or every comparison the
  executor computed, moved against the direction the question presumes
  (`questionDirection`). The check's verdict is kept on graph state
  (`agentPremise`); a normal / premise-false verdict adds a sub-question
  telling the answer to say so and name no cause. Otherwise finish is
  rejected ("a why-question needs the investigation: call run_investigation
  on the primary metric (or anomaly_check first); then finish") — the same
  one-retry budget as the coverage check, not an extra one — and a second
  failure is accepted with a sub-question saying no investigation was run,
  so the answer cannot present causes as verified.
  (2) **Validator re-entry** (`graph.ts agentReentry`): when the first review
  pass finds data missing rather than wording wrong — the router's
  classification (`router.ts dataMissingFindings`: untraceable figure,
  per-store attribution nothing computed, `[contract:evidence]`) —
  `routeReview` sends the run through `agentReentry` back to `agent` ONCE
  instead of a rewrite: the findings go to the loop as a user-role message
  ("fetch evidence for these, or mark them not available, then finish"), with
  at most 3 more turns and 6 more tool calls, and the review state is reset so
  the new answer gets the full gate. A second finding after that takes the
  rewrite path. The cap is enforced in the route function
  (`agentReentered`, first pass only). Observability: `AskResult.agent.verify`
  `{ finishRejected, reentered? }` (absent with the flag off); trace rows
  `finish` (args `rejected` / `accepted`, engine agent) and `agent_reentry`
  (engine graph); the re-entered turns' usage rows under node
  `agent-reentry`; the second answer pass lands in `timing.stages.revise`.
  (3) **Per-question-type rules** (15-Sep, `finish-types.ts`, same flag, same
  one-retry budget as the coverage and causal rules). The question's type is
  the ONE taxonomy's (`question-type.ts resolveQuestionType`): the **router's
  type first** whenever the router gave one (any of the seven, 16-Sep) — with
  one refinement: a router `lookup` that the code rules read as ranking or
  trend takes the rules' type (the 16-Sep probe gave lookup to 4 of 9
  rule-ranking questions; note "router lookup → refined to <t> by rules");
  otherwise — the router off, failed, timed out, or a routing label — the code
  rules in the same module (`fallbackQuestionType`): the contract (`set_contract`
  causal) → why, finish's own `intent` board / pulse → board_edit / pulse, then
  the question's and items' words → comparison → ranking → trend → lookup, first
  match wins. With `ASK_ROUTER` off this is exactly the pre-router
  classification. The ledger is checked for that type's shape: **lookup** — each covered item's
  cited result is for the dictionary metric the item names, over the window
  asked (a named day via `named-day.ts` against the data edge, or "last N
  days / weeks"); **comparison** (vs, compared with, against, a baseline or
  target, the week before) — both sides in the ledger over the same window
  length (an offset twin, a reference metric over the same window, two
  entities, or an executor-computed change; the delta is never checked — the
  answer computes it); **trend** — a dated series of ≥3 points or ≥3
  single-day calls; **ranking** (top / bottom N, which store …) — a breakdown
  by the asked dimension with ≥N rows, or with no N every entity (no k cap,
  no filter on it); **board_edit / pulse** — a propose_card / draft_pulse proposal,
  attachable or with its errors reported back; **why** — the causal rule
  only. A failing type rule rejects finish once (reply problems prefixed
  `<type>:`, plus the type's hint); a second failure is accepted with a
  sub-question telling the answer to say plainly what could not be
  established. Trace: a `finish_check` row per verdict (args `<type>
  rejected|accepted`, note `<type> · type from router|fallback (<by>):
  <problems>`).
  Measured: pending.
- **run_investigation gates first (15-Sep, `ASK_GATE_V2` only — independent
  of `ASK_AGENT_VERIFY`).** The workflow always gates a causal question
  (anomalyGate → anomalyTriage → rca); the loop used the v2 gate only when
  the model had called `anomaly_check` on the same metric first. Now, with
  `ASK_GATE_V2=on` and no gate on record for that `table.metric`,
  `run_investigation` runs the same gate itself (`anomalyCheckV2` /
  `evaluateGate`, anomaly_check's call shape: the current figure over the
  latest N days, which lands in the ledger). A verdict routed to the answer
  returns the existing "no cause to investigate; finish and the answer will
  say so" reply with the not-an-anomaly investigation the gate builds, and
  the outcome lands on graph state (`gate`) so the answer node's localized
  contract and the no-cause guard apply as on the workflow path; any other
  route runs the investigation with the gate. Its premise verdict counts for
  the causal finish rule exactly as an `anomaly_check` verdict. A snapshot
  table (no date axis) or an uncomputable figure runs ungated, as before.
- **`propose_card` — the first write tool (15-Sep, P2 of
  `.agents/specs/agent-write-tools.md`, agent engine only).** Board and tile
  edits ("add this to my board", "swap the baseline to last month", "remove
  the stock tile") end the loop with ONE `propose_card` call: the model says
  what (action, target, a card spec citing evidence ids) and code decides the
  rest (`propose-card.ts`) — the card is built from the evidence ledger
  (`breakdown-shape.ts`), held to `card-rules.ts` (the 50-char title cap for
  tool specs, chart only when the question asked, placeholder columns,
  column/row caps, a named baseline on a new date-scoped card) and to
  `buildBoardCardSpec`, and the target is resolved through
  `card-proposals.ts` (the route's title match and replace-vs-add scoring).
  The verdict is the tool reply; a failure goes back once, the second ends the
  attempt and `stripUnattachableOffers` makes the answer say what could not
  be built. `planFromLedger` carries it onto `PlannerResult.proposal`;
  `finalizeStep` (`applyToolProposal`) writes `boardCard`, `boardProposal`
  and `proposalRecord`, and the answer's visual becomes the card. Design
  review judges the tool's card (`previewBoardCard`) and its findings drop the
  proposal. The route's `computeStructural/Board/TileProposal` heuristics run
  only when the agent did not propose, so the workflow engine is unchanged. A
  tile turn's stored plan is seeded evidence `e0…` (the loop's own ids follow
  it), so a pure presentation edit re-arranges the tile's stored figures with
  no executor call. On a plain Ask turn the proposal has `boardSlug: null`
  (Decision 1: the tool proposes the card, the user picks the board) and the
  route attaches `boardProposal.candidates` — `suggestBoardTargets`, as the
  requesting user: named in the question › origin board › most similar
  ask-added tiles (≤ 20 boards read) › pinned › WIP. The answer's strip
  (`InlineBoardTarget`) shows one suggested board — "Add to <board>", its
  reason, "Change board" — and the ONE picker (`TargetPicker`, also behind
  "…" → Add to a board, Move to another board and Add to a pulse…) holds
  search, the New board row and the rest; every add confirms in place with
  Undo. "…" asks `POST /api/boards/suggest`. Exact view toggles on a tile ("make it a bar chart", "as a
  table", "kpi") never reach Ask: the dock applies them through the tile's
  PATCH (tagged `shortcut`, logged) — `features/boards/lib/presentation-shortcut.ts`
  (Decision 3). Bank: `eval/ask-munim/questions/card-edits-propose.jsonl`
  (`--engine agent`) + `checks/card-edits-propose-assert.mjs`; to be unified
  with the router's `card-edits-25.jsonl` once both land.
- **`draft_pulse` — the second write tool (15-Sep, P3).** A cadence ask ("send me this every morning") ends the loop
  with ONE `draft_pulse`: `registryId` when a registered report fully covers it (then `planFromLedger` makes it the
  plan's `matchedRegistryId`), otherwise a draft from computable dictionary metrics, held to the pulse card shape
  standard (a table unless a chart was asked; `stat_card` is one number) and to `validateNewTile`, previewed with
  real numbers (`previewEvidence` or one executor call). It shares propose_card's retry budget. `finalizeStep`
  writes `AskResult.pulseDraft` (no pulse in context) or `pulseProposal` (a registered report with a pulse in
  context) and `proposalRecord` (tool `draft_pulse`); the route's pulse heuristics then stand down. See
  docs/features/pulse.md, "A pulse card drafted from Ask". Five chains in `card-edits-propose.jsonl` (`cp-pd-*`).

- **An empty contract is a legal contract (27-Sep, T2b of
  `.agents/specs/tds-reading-2026-09-27-plan.md`).** `set_contract` used to
  force 3–8 items, so a greeting, a policy/opinion question or a pure command
  made the model invent a measurable item and the loop chase it. Now
  `items: []` is accepted together with a new optional `noContractReason`
  (nothing else changed: the required list and field order are the same, an
  empty list without the reason is still rejected, a non-empty contract is
  traced and checked exactly as before, and a reason beside real items is
  ignored). The accepted empty contract is recorded as prose, non-causal,
  with the reason on `AgentContract.noContractReason`; the finish guard
  (`checkFinishCoverage`) treats it as complete with nothing to establish —
  no coverage, causal or type rule runs — so `finish` with empty coverage
  passes first time and the answer step writes prose from no evidence
  (`plan.contract = []`, `metricCalls = []`, no open items, no budget
  checklist). Test: `agent-engine.contract.test.ts`.
- **The contract streams as progress (27-Sep, §2.10 of the same plan).** The
  loop already emitted "reading the question and writing its contract"; after
  a `set_contract` is ACCEPTED (items traced and recorded) it now emits one
  more `agent` event — `Checking: <item 1>; <item 2>; …`, cut at 160
  characters with an ellipsis (`contractProgressLine`) — and an accepted empty
  contract emits `No figures needed — answering directly`. A rejected
  (untraced) contract emits neither, only the existing restatement line. The
  web renders every stage generically (`ThinkingSteps.tsx` shows
  `detail ?? stage`), so the new lines appear with no web change. Same test
  file.

## Retry resumes the failed run (15-Sep-2026, needs `ASK_CHECKPOINTER=postgres`)

Before this, Retry on "Munim couldn't answer that right now" re-sent the
question, so a run that died in `answer` planned and executed again. Now:

- **The failure payload carries the runId.** `runAskGraph` sets `result.runId`
  on a FAILED checkpointed run too (its checkpoints survive: the write-behind
  saver's `release` only drops the in-memory copy after the Postgres writes
  land). POST /api/ask's 503 body and its SSE `error` event carry `runId`
  (`"<threadId>/<uuid>"`) when the run was checkpointed; absent otherwise.
- **POST /api/ask/resume `{ runId, threadId? }`** (contract in
  `lib/api-spec/openapi.yaml`, operation `resumeAsk`). Auth as /api/ask
  (behind requireAuth; a signed-in user). The run's thread must be the
  caller's and its last message the run's unanswered question. It streams
  like `/api/ask?stream=1` (a `resuming` stage, the engine's stages, then
  `result` or `error`), calls `resumeAskGraph` through `ask-service.ts
  resumeAsk` (the ledger row, as `askQuestion` writes one), and delivers the
  answer through the same `deliverAnswer` as /api/ask — related links,
  proposals, and the Munim reply persisted with `appendMessage` (the question
  was persisted by the failed /api/ask, and is not appended again). Nothing to
  resume is answered as JSON before any stream opens: 404 `no-checkpoint`,
  409 `resume-unavailable` (checkpointer off), 409 `answered`, 409
  `stale-run`. A resume that fails again returns 503 with the runId (its
  checkpoint is one node further on).
- **UI.** `AskError` carries the runId; the failure banner's Retry calls
  `useAsk` with `resumeRunId`, which tries `/api/ask/resume` first and, on any
  failure other than a cancel, asks the question again (the old Retry). The
  Retry on a stored, completed answer still re-asks — a completed run has
  nothing to resume.
- Only a thrown failure is resumable (a node that failed past its retry
  policy, a process restart). A run that completed with a `failed` result
  never reached a checkpoint without its result; resuming it returns the same.
- **What `ASK_CHECKPOINTER=postgres` turns on** (nothing else reads it):
  `PostgresSaver` on the shared Neon DB (schema `ask_graph`, tables created by
  `setup()` on first use — dev and prod share them), behind the write-behind
  saver; a checkpoint per super-step for every run with a thread id — web
  /api/ask, /api/ask/resume and the WhatsApp Cloud DM handler
  (`whatsapp-cloud/dm-handler.ts` passes its DM thread; its failures have no
  resume path yet, so those checkpoints are only swept), while Baileys
  WhatsApp inbound and board-tile refresh pass none and stay un-checkpointed;
  `AskResult.runId`, and so
  `ask_llm_run.run_id`; the daily retention sweep (`ASK_CHECKPOINT_RETENTION_DAYS`,
  14) — which, the table being shared, prunes both environments' runs; and
  resume. There is no `interrupt()` / approve flow on it — proposals are
  approved by ordinary writes carrying `askId`.

## The rawSpec promotion queue (T5, 27-Sep-2026)

A dictionary-miss `rawSpec` (metric-tool.ts) is a formula the planner
composed because no named metric fit. The loop that turns a recurring one
into a named metric, under approve-first:

1. **Composed formula → ledger.** Beside metric-tool.ts's existing
   `dictionary-miss raw spec used` warn, `recordRawSpecUse` writes one
   `rawspec_gap` row (fire-and-forget, lazily imported, never awaited, never
   throws — safe without a database). The row's `key` is the FORMULA SHAPE
   only (`rawspec-gap.ts` `gapKeyOf`): real table, aggregation, column, the
   preAggregate shape (groupBy columns; which aggregate a having/topK decides
   on, never its threshold or `k`), divideBy, latestOnly. Filters, dateRange,
   dimension and topKByChange are NOT in the key — "discount on orders above
   ₹2000 in Indiranagar last week" and the same ask for Koramangala this
   month are one missing metric. Who asked rides in a scope
   (`withRawSpecUseContext`, an AsyncLocalStorage): `askQuestion` and
   `resumeAsk` set it for the whole turn — the question, the user, and
   `source` "tile" for a board tile refresh, else "workflow" — and the agent
   loop re-labels its own executor calls "agent" (`withRawSpecUseSource`),
   keeping the question and user (28-Sep-2026; before that nothing set a
   scope and every row read "workflow" with no question). A raw spec run
   outside a turn — a pulse answer card re-running its saved calls, an
   Actions scan — is still anonymous, and still counted.
2. **Ledger → suggestion.** `GET /api/semantic-layer/metric-requests/suggested`
   (`suggestedMetrics`, `rawspec-gap-ledger.ts`) aggregates the trailing 30
   days by key — distinct questions, distinct users, first/last seen, an
   example question — keeps keys with ≥ 2 distinct questions, ranks by
   distinct questions, and renders each as a DRAFT in the `munim-add-metric`
   shape (`draftMetricFor`): a `name` from aggregation + column
   (`total_discount_inr`, `avg_per_store_total_net_sales_inr`,
   `discount_inr_per_net_sales_inr`), a `displayName`, the formula in words,
   a `unit` GUESS from the column name (INR-looking → `INR`, `*_pct` / rate →
   `%`, days/age → `days`, `*_ms` → `ms`, a divideBy → `ratio`, else
   `count`), and the MetricSpec `kind` Step 0 of the skill would pick.
   `alreadyRequested` is set when an open `metric_request` cites the key.
3. **Suggestion → human request.** The Metrics page's "Suggested from Ask"
   section (`features/boards/components/SuggestedFromAsk.tsx`, hidden when
   empty) shows each draft — name, formula in words, table, "asked N times
   by M people, last <date>" — with **Request this metric**, which opens the
   request dialog pre-filled and files `POST /api/semantic-layer/
   metric-requests` with `sourceGapKey` (one open request per key; a second
   is a 409). A request for a NEW metric lives in `metric_request`; a change
   to an EXISTING metric stays on that metric's own changelog row
   (`/dictionary/:id/requests`), because a new metric has no entry to hang a
   changelog on.
4. **Request → `munim-add-metric` → golden.** A person takes the request
   through the skill: Python function (or a `simple` spec), registry entry,
   schema.ts entry, tile declaration, `docs:semantic`, and a golden. **The
   promoted metric's golden value must equal the rawSpec's value for the same
   window** — that equality is the proof the promotion changed nothing but
   the name. Nothing here registers a metric by code; the model never
   promotes anything on its own (the approve-first rule in
   `metric_registry.py`'s header stands).

Retention and privacy: a row keeps only a sha256 of the question and its
first 200 characters (`question_head`), plus the user id when known. Rows
older than `ASK_RAWSPEC_GAP_RETENTION_DAYS` (default 90) may be pruned;
there is no periodic job for this ledger (the spend ledger prunes by dropping
month partitions inside the startup schema guard — this table is small
enough for a DELETE), so `pruneRawSpecGaps` runs opportunistically when the
suggestions are read, at most once a day per instance, and can be run by
hand (`DELETE FROM rawspec_gap WHERE at < now() - interval '90 days'`).
Schema: `rawspec_gap`, `metric_request` (lib/db, created by
`ensureMetricDictionarySchema`, startup schema v35). Tests:
`rawspec-gap-ledger.test.ts` (key, aggregation, draft, the failing writer),
`semantic-layer-metric-requests-route.test.ts` (the routes with the ledger
mocked), `SuggestedFromAsk.test.tsx` (0 and 2 items).

## Custom formulas and free-form joins (2-Oct-2026, `ASK_DERIVED_QUERIES`, on unless `off`)

The 2-Oct PilotStore head-to-head (`d2c …/munim-vs-shopify/report-web-2026-10-02.md`)
found Munim declining or approximating every join question and defining custom
metrics wrongly. The probes (`eval/ask-munim/runs/2026-10-02-custom-joins/README.md`)
showed why: a rawSpec is one table and one aggregation, a dependent step is an
`in` list capped at 500, joins are one hop to a dimension, the agent had no
tool beyond those, and an honest "not available" ended the turn.

- **The derived query** (`derived-query.ts`; the data service's
  `derived_query.py`, spec kind `derived` on `POST /data/metric`; grammar in
  SEMANTIC.md "Derived queries"): up to `ASK_DERIVED_MAX_STEPS` (default 12;
  8 before 2-Oct, the per-plan call cap borrowed as a round number — each step
  is one CTE of one statement under the rawSpec wall clock, so the count bounds
  what the model may write, not what it costs to run) named steps — filter, join (to a
  table or an earlier step; the right side must be unique on the key, checked
  before the run), group, measures (conditional aggregates), having, window
  (ROW_NUMBER/LAG/LEAD… — order sequence), select (ratios after grouping),
  semi/anti-joins via `valueFrom: {step, column}` with no cap — compiled to
  one read-only DuckDB statement. No SQL text from the model: names are
  checked against the table or step they read, values are bound, functions
  are allow-listed, the brand capability gate covers every table and column,
  `RAWSPEC_TIMEOUT_S` and `DERIVED_MAX_ROWS` (5,000) bound it.
- **Rejections name the exact fix** (2-Oct, after the PilotStore re-test spent
  6.9¢ and four rejected queries on jn01-ag): an unknown column says which part
  of the step makes it and when (inside a step: joins → compute → where →
  groupBy/measures → having → window → select → keep/orderBy), what survives a
  groupBy, or which table/step to join it from, plus the closest real name.
  The grammar text (planner and agent tool) lists the five common mistakes.
  After `ASK_DERIVED_MAX_REJECTIONS` (default 3) rejected derived queries in a
  turn, `run_custom_query` refuses new ones and tells the agent to answer from
  what it has.
- **Planner** (`planner.ts DERIVED_RULE`): one rule and one worked example
  (an order-level contains / does-not-contain split) after the dependent-steps
  rule; the call is `{"table": "derived", "derived": {name, definition, query}}`.
  **Agent**: the `run_custom_query` tool and one RULES line. `off` leaves both
  prompts and the tool list byte-identical (`planner-derived.test.ts`).
- **Labelled, traced, filed.** The result's label starts
  `[CUSTOM FORMULA — not a verified metric] <name>: <definition>`, its output
  columns and their definitions print under it (`COLUMNS:`), and the gathered
  block tells the answer to say it is a custom formula, give the definition and
  that it was filed. If the answer does not say "not a verified metric",
  `finalize` appends the sentence (`customFormulaDisclosure`), after the last
  validate pass. The validator traces figures to the rows like any result.
  Every use writes a `rawspec_gap` row keyed `derived|<name>|<shape hash>`
  (values, windows and limits dropped), so a recurring formula surfaces on
  `/metrics` as a `registry`-kind draft; nothing is registered by the model.
- **Charts and tables**: the rows are ordinary series rows — the answer may draw
  them; `applyVizFallbacks` lifts a 3+-row derived result into a table when the
  model left a breakdown as prose (`findBreakdown` takes the first text column
  as the row label). A tile that persists a derived call re-executes it.

**Try harder before giving up (`ASK_AGENT_ON_UNAVAILABLE`, on unless `off`).**
When the settled workflow answer marks a requested item `not_available` in its
own contract coverage, `routeReview` sends the run through `unavailableHandoff`
to the agent ONCE (entry `unavailable`; trace `agent_handoff` args
`unavailable`; stage `unavailableHandoff`). The seed (`unavailablePreamble`)
lists the items with the workflow's reasons, what landed and what was refused,
and says a missing dictionary metric is not a reason — compute it with a
rawSpec or `run_custom_query`; only data that is not captured stays
not_available. Two attempts in all: no second handoff, no `ASK_AGENT_VERIFY`
re-entry on that turn, never for a tile plan or the agent header. Cost: one
agent loop (≈3–8¢) on not-available turns only.

## Ranked lists, a rate's own base, small groups (2-Oct-2026)

From the Sonnet-judged PilotStore joins run (g07, g10, g11). All executor-side
(no extra LLM call); the answer reads the lines the executor writes.

- **Ranked lists** (`metric-tool.ts rankByValue`): an entity breakdown is
  sorted by `value`, largest first, before anything reads it (a date, an
  ordinal band or a numeric dimension keeps its own order). Over 10 rows the
  gathered block adds `RANKED … N rows; median M; K above the median`, so a
  cut table says "top 10 of 440", never "the full list".
- **Launch grain** (`semantic/product_facts.sql`): a launch is the first sale
  of the product's TITLE; a re-listed product id shares it. Grouped by
  `product_title` the first-30-day sums are the title's own (g11's Marine Life
  369 was nine re-listings of a March product).
- **A rate's own base** (data service `ratioParts`, Ask only): a `ratio`
  metric's rows carry `numerator` and `denominator` (a scalar's arrive in
  `meta.ratioParts`); the gathered block prints `RATE BASIS` and tells the
  answer that the count beside a rate is its denominator — g07 showed 551 /
  8,663 all-time customers beside 60-day rates over 227 / 3,258.
- **Small groups**: `SMALL BASE` names each group with fewer than 30 in the
  denominator or, for a percentage, fewer than 20 counted ("paid social, 3 of
  31"); the answer caveats it and never crowns it on its rate alone.

## Ask v2: roles, the metric composer and retrieval (3-Oct-2026, `ASK_ROLES`, default off)

Spec: `.agents/specs/munim-ask-v2-plan.md` §2 and §2b; diagnosis:
`d2c-analytics-agent/Claude outputs/munim-vs-shopify/ask-workflow-diagnosis.md`.
One planner call used to pick metrics, invent joins from a hidden key list and
write a custom query out of a 128K-character prompt, and the control loop
sometimes threw a correct result away. v2 gives each job one role:

| Role | Job | LLM or code | Where |
|---|---|---|---|
| **Router** (exists, extended) | Classifies the work type as before; with `ASK_ROLES` the same call also returns the **reading** (window and whether the question named it, grain, measure, driver type and measure), the **fit** of registered metrics (exact / near / none) judged against candidates found by CODE search over the knowledge graph, the **difficulty** (→ model choice from config) and an **edit** of the previous custom formula | ONE LLM call (no resolver call is added) | `router.ts`, `router-prompt.ts`, `router-roles.ts` |
| **Planner** (exists) | Plans calls with registered metrics (and a one-table rawSpec); `needsComposer` when nothing registered answers the question as read | LLM call, shorter static prompt | `planner.ts`, `planner-roles.ts` |
| **Metric composer** (new role) | Only for a near / none fit, a `needsComposer` plan, or a custom-formula edit that is more than a window / filter / row count: reuse, modify or create from the closest registered metric, through the EXISTING custom-metric machinery (derived query, `run_custom_query`, the "not a verified metric" label, the proposed-metric filing) | LLM agent loop; model by difficulty | `composer.ts` |
| **Spec edit** | A follow-up that only changes the previous custom formula's window, a filter or its row count edits the spec and executes it — no composer, no planner | Code | `spec-edit.ts` |
| **Join resolver** | Path between tables, keys, cardinality, fan-out | Code (B's entity graph; `entity-graph-adapter.ts` until it lands) | `semantic-layer/entity-graph.ts` |
| **Value lookup** | Aliases, spelling clusters, fuzzy search | Code | `findValues`, `value-aliases.ts` |
| **Retrieval** | The semantic knowledge graph: tables, columns, metrics, values, joins, gotchas, sample questions, aliases, business context, conventions and unblockers as nodes with edges and business-function tags; hybrid search (BM25 + Gemini embeddings, persisted in `graph.db`), narrowed by the function the router returns. Queried per question, never loaded whole. See `docs/features/knowledge-graph.md` | Code (+ one embedding call per question) | `knowledge-graph.ts`, `graph-db.ts`, `embeddings.ts`, `business-functions.ts` |
| **Executor** | Runs registered and custom specs | Code | `metric-tool.ts`, data service |
| **Validator** | Every figure traced; with `ASK_ROLES`, a minimum base nobody set is a finding too | Code | `answer-validator.ts`, `answer-conventions.ts` |
| **Answer** | Writes the answer and the close; rule 20 (below) | LLM call | `pipeline-steps.ts` |

An ordinary question costs what it did: router, planner, answer. Only a near /
none fit adds the composer, and it replaces the planner call on that turn.

- **Routing** (`graph.ts`, routed graph only — the reading rides on the router):
  `dispatch` → `compose` when the fit is near / none and the turn is the
  composer's to take (`composeEligible`: once per turn, never a tile plan, the
  agent header, an attachment, a why-question's RCA, a board / pulse proposal,
  an edit skip or a pushback); `dispatch` → `executeMetrics` with
  `skippedPlanner` on a spec edit; `executeMetrics` → `compose` when the
  planner returned `needsComposer`. `compose` → `answer` with its results, or
  → `planQuestion` (once, the composer's reason as retry context) when it could
  not compose. A composed turn gets no `ASK_AGENT_ON_UNAVAILABLE` /
  `ASK_AGENT_ON_GAPS` loop: the composer already tried harder.
- **The composer's tools** (on demand, a folder of skills): `search_metrics`,
  `describe_entity` (grain, primary key, EVERY column, keys marked, joins in and
  out, top values), `resolve_join_path` (the system's path; null = no path, never
  guessed), `find_values`, `profile_table`, `run_metric` (reuse), `run_custom_query`
  (`dryRun: true` compiles and runs it and returns only its columns and row count;
  `dryRun: false` is evidence, labelled and filed as before), `finish` (evidence
  ids, mode, the metric it started from, the definition, the contract). Own
  budgets `ASK_COMPOSER_MAX_TURNS` (10), `ASK_COMPOSER_MAX_TOOL_CALLS` (16),
  `ASK_COMPOSER_MAX_REJECTIONS` (3); model `ASK_COMPOSER_MODEL` (default
  `GEMINI_MODEL`, Flash) or `ASK_COMPOSER_MODEL_HARD` for a hard question
  (default the same, until the Pro-vs-Flash measurement says otherwise).
  Ledger node `composer`; trace rows `compose` (graph) and the tool rows
  (`engine: "composer"`); `AskResult.route.composer` and `route.roles`.
- **The planner's shorter prompt** (`planner-roles.ts`): the legacy static
  prompt with the semantic index swapped for the brand's computable metric index
  (tables with a computable metric plus the dimension tables they join to; grain
  and key in each header; every column, keys marked `*`), the derived grammar,
  the retail RELATED-TABLE paragraph and (with nothing attached) the attached-table
  rules removed, and the roles rules added (registered only + `needsComposer`,
  joins resolved by the executor, windows from the reading, drivers, rate bases).
  Its tail carries the reading, the retrieval and the nearest NOT COMPUTABLE
  metrics with their unblockers. Measured (`dump-prompts.mts`, `ASK_ROLES=on`):
  PilotStore 131,352 → 78,244 characters static (+ ~5–6K per question); legacy
  121,222 → 107,369.
- **Answer rule 20** (`answer-conventions.ts`, after rule 19, flag on only):
  "as of" = the latest day on record, named; day counts are elapsed days;
  a default window is stated; every rate carries its base; no invented
  thresholds (the validator flags one: `[threshold]`); drivers in two senses —
  level (contribution, share) and change (Δ value by default, share of change,
  Δ share in pp, own growth with a base), both periods' levels beside the Δ,
  "flat" under 1%.
- **Control-loop fixes (always on, not behind the flag):** `routeExecute` reads
  only the latest batch's plan error (`lastBatchPlanError`) — J3 r3's correct
  replan no longer goes to the agent; the finish guard's ranking / comparison /
  trend / lookup rules read a custom query's rows (`derivedBreakdownColumns`);
  `run_custom_query`'s rejection cap counts the agent's own rejections
  (`agentDerivedRejections`), not the planner's; an SQL-style `orderBy`
  (`{direction: "desc"}`, `"col desc"`) is re-shaped before it is sent
  (`normalizeDerivedQuery`), never ignored.
- Off: the router prompt and schema, the planner prompt and the answer prompt are
  byte-identical in both modes (`dump-prompts.mts --diff`). Tests:
  `ask-v2-control-loop.test.ts`, `ask-v2-roles.test.ts`, `ask-v2-roles-units.test.ts`.

## Conventions, "How this was calculated", follow-ups and the standard category (founder, 4-Oct-2026)

**1. Conventions, one place.** `semantic-layer/conventions.ts` holds Munim's four number
conventions and the rules that say which metric carries which; `applyConventions` writes them
into every metric definition (`MetricDef.conventions`) when the layer is built:

| Convention | Applies to | Material (one answer line) |
|---|---|---|
| `ex_gst` — discounts and sales EXCLUDING GST | any ₹ sales / discount / AOV measure (brand mode only; legacy has no tax) | yes |
| `identified_only` — new vs returning, first / repeat order figures count identified customers; guest orders excluded | customer tables, `is_first_order` / `order_seq` / `customer_type` / first-order columns | yes |
| `merged_categories` — a category is `category_std` (case, spacing, plural merged) | any category breakdown or filter (brand mode only) | yes |
| `calendar_days` — day gaps are calendar days between order dates | `second_order_gap_days`, `repeat_within_*`, days-to metrics | yes (since 4-Oct J2: written into the figure, "12 calendar days"; the line is the fallback) |

A call's conventions are its metric's own plus what its breakdown, filters, raw spec or custom
formula columns add (`callConventions`).

**2. "How this was calculated" is always offered.** Every `workingDetail` entry carries
`calculation` — measure (from the executed spec, or the custom formula's definition and steps),
window, conventions (full sentences), filters and base (a rate's denominator, an average's
rows) — built in code in `working-detail.ts`. The web drawer (`AnswerWorking.tsx`, "How this was
calculated") shows it collapsed under every answer that ran a calculation. A custom formula now
shows its own name and definition, not "no dictionary definition".

**3. One short line, only when material.** `finalize` appends `Convention: …` (brand mode only)
when an executed call carries a material convention the answer has not already stated
(`materialConventionLine`). For custom formulas the validator adds a `[definition]` finding when
the answer does not state the formula's definition (`customDefinitionFindings`, every mode), and
finalize adds `Definition: …` if the revision pass still left it out.

**4. Follow-ups go through the planner (`ASK_ROLES`).** The router returns `followUp`
(`trivial_edit` / `modify` / `check` / `recompose`) only when there is a previous answer. The
code fast path (`spec-edit.ts`) now takes ONLY a window or row-count edit of the previous custom
formula; a filter is a `modify`. `modify`, `check` and `recompose` go to the planner — before the
why-agent, pushback and edit-skip routes (`graph.ts followUpKindOf`) — with a FOLLOW-UP block:
the previous question, the spec that ran and a result summary (`follow-up.ts followUpBlock`). The
planner returns `followUpAction`: re-plan the calls (modify), check the data (re-run at the grain
that shows the value, the counts behind it, the comparison that makes it low), or set
`needsComposer` (recompose → the composer, with the previous formula). On a check, code runs
`checkPreviousData` (profile: date span and missing days of the tables read; find_values: whether
each filter value is stored and its spelling variants) and the notes reach the answer in the
PLANNER block; a check never starts an RCA. A presentation edit labelled `edit_previous` keeps
its skip unless it is a check.

**5. Standard category and SKU family.** The d2c exporter writes `dim_sku.category_std` (the
category with spellings merged: casefold, trim, plural into an existing singular, the commonest
spelling as the name) and `dim_sku.sku_family` (a deterministic best-effort series:
`models/munim/families.py`). Brand mode declares both on `products`; `preferStandardCategory`
(metric-tool.ts) rewrites a `category` breakdown or filter that reaches dim_sku to
`category_std`, and `customer_facts.first_order_category` / `product_facts.category` read
`coalesce(category_std, category)`. Legacy declares neither column and the derived build fills
`category_std := category`, `sku_family := product_title`, so nothing changes.

*A brand's override (the request flow).* The brand asks through the existing metric-request flow
(`POST /api/semantic-layer/metric-requests`, `requestType: "other"`, `metric: "dim_sku.category_std"`
or `"dim_sku.sku_family"`, the description naming the values to map, e.g. "Stationary and
Notebooks → Stationery"). Approve-first: filing changes nothing. A person who approves it edits
the brand folder's `semantic_overlay.json` (for a d2c-delivered brand, preferably d2c's copy: d2c
is the overlay's source of truth since 7-Oct-2026; a mapping added only here is kept by the install
while d2c's overlay has no `dimension_mappings`, docs/features/boards.md):

```json
"dimension_mappings": {
  "dim_sku.category_std": { "by": "category", "map": { "Stationary": "Stationery", "Notebooks": "Stationery" }, "note": "request <id>" },
  "dim_sku.sku_family":   { "by": "product_title", "map": { "DIY Kit - Marine Life": "DIY Kit Ocean" } }
}
```

`by` is a SOURCE column (never the target), so a rebuild is idempotent. Then
`build_derived.py --dir <brand>/v3 --only dim_sku --only customer_facts --only product_facts` (or the exporter's
next refresh, which runs build_derived and keeps `dimension_mappings`) applies it: the read side is
`derived_facts.apply_dimension_mappings`, called from `build_dim_sku`. The PATCH that resolves
the request closes it.

**6. Ranking with low volume.** The ranking is kept; when most rows of a ranked list (10+ rows)
rest on fewer than 5 units / orders / customers (a rate's denominator, an average's count, a
custom formula's units column, a units metric's value), the gathered block carries a LOW VOLUME
line: highlight the top 5–10, say the rest are low volume (`metric-tool.ts lowVolumeLine`).

Tests: `ask-conventions.test.ts`, the follow-up cases in `ask-v2-roles.test.ts`,
`AnswerWorking.test.tsx`, `tests/test_derived_facts.py` (data service).

### Answer shaping in code (4-Oct-2026, after the conventions round on the join bank)

All `ASK_ROLES` only (flag off: the gathered block, the findings and the answer are unchanged).
Each is a validator finding on the first pass (the one revision pass fixes it) and, when the
revised answer still misses, a code repair in `finalize`. Functions in `answer-conventions.ts`.

| Fix | Judged miss | Finding (validate, pass 1) | Repair (finalize) |
|---|---|---|---|
| Low-volume lead | J20 led with MUSKAAN100 (1 order) | rows of a ranked result under 5 in their own volume column are marked `"_lowVolume": true` in the gathered block (`metric-tool.ts lowVolumeRows`); `[low-volume lead]` when the first row the answer names is marked and the sentence does not set it aside (`lowVolumeLeadFindings`) | the first qualifying row leads, put first before the card headline is cut (`lowVolumeLeadLine`) |
| Unstated reading | J17 customer-days vs orders; J18 one category per customer vs any | — | `Counted as: <measure> per <grain> — <clauses>.` from the router's reading, when what ran has two readings (a first-order-category breakdown; new vs returning on `v4_customer_day`) or the router named an open choice the answer left unsaid (`countedAsLine`) |
| Dropped groups | J2 lost "Uncategorised" | `[breakdown]` when an Uncategorised / NULL-key group at least as big as a shown group is left out, or (not a ranking question) the groups shown do not reconcile to the breakdown's total and no remainder is shown or noted (`breakdownFindings`; additive measures and an average's / median's `count` only) | `Not shown: N other … groups, with X of the Y total, incl. Uncategorised (Z).` (`breakdownRemainderLine`) |
| Calendar days | J2 said it only under "How this was calculated" | — | each "N days" whose N is a figure of a day-gap call reads "N calendar days", never a window (`calendarDaysInline`); else the convention line says it |
| Retrieval safety net | — | on a fit of `none` the composer's first message carries a WIDE retrieval (functions off, the router's `searchTerms` when ASK_RETRIEVAL_REWRITE is on, top 30 metrics: `knowledge-graph.ts wideRetrieval`) and a reuse-first note (`composer.ts SAFETY_NET_NOTE`); no extra LLM call | — |

Tests: sections 7–10 of `ask-conventions.test.ts`, "answer shaping in code" in
`ask-v2-roles.test.ts`, the safety-net cases in `ask-v2-roles-units.test.ts` and
`knowledge-graph-retrieval.test.ts`.

**Round 2 (4-Oct-2026, after a strict Sonnet re-judge of J20, J17, J2, J18).** Same pattern
(finding on pass 1, repair at finalize, `ASK_ROLES` only):

| Fix | Judged miss | Finding | Repair |
|---|---|---|---|
| Ranked order | J20's table still had MUSKAAN100 (2 orders) second, above GG100 | the gathered block lists the qualifying rows first, the `_lowVolume` rows after; a superlative whose subject is a low-volume row ("MUSKAAN100 was the highest cost … (low volume)") is a `[low-volume lead]` too | the table's low-volume rows move below the last qualifying row (`lowVolumeLast`); "Among the rows with at least 5 total orders, GG100 is the highest (1041.61); …" leads (`lowVolumeLeadLine`) |
| Dropped row | J20 PILOTSTORE100 (6 orders, 0 repeat, level with DIY100/BTS100); J18 slipper (1.7% of 58) | `[dropped row]` when the table follows a ranking and leaves out a qualifying row that ties with a shown row or ranks between two shown rows; a minimum the answer states ("at least 30 …") and a remainder row/clause are honoured (`droppedRowFindings`) | "Also in this ranking, not in the table: …" (`droppedRowLine`) |
| Superlative | J2 "DIY kit buyers return fastest (10 days)" beside Bag Charm and glass bottle at 6 | `[superlative]` when a fastest / highest / lowest / most / least claim is beaten by a row the answer shows, on the result whose figure the clause states; low-volume rows leave the comparison only when the sentence restricts to volume (`superlativeFindings`) | "Correction: of the rows shown, … are the fastest (6), not DIY kit (10)." (`superlativeLine`) |
| Driver population | J17 headline by customer-day, drivers by `is_first_order` at SKU grain, Aug 1–30 | — | in the plan, before execution (`driver-population.ts`): a customer-day sales split beside order-level drivers becomes `sales_line.line_net_sales` by `is_first_order`; a "products" driver ranks `product_title`; a whole-month driver compares with the whole previous month (`topKByChange.compareWindow`, honoured by the data service) |

Data service: `order_facts.discount_code` is one code per case-folded spelling (Shopify codes
are case-insensitive), named by its commonest spelling — PILOTSTORE100 was 6 + 2 orders.
Tests: sections 11–13 of `ask-conventions.test.ts`; `tests/test_derived_facts.py`
(`test_a_discount_code_is_one_code_whatever_its_case`); `tests/test_metric_compiler.py`
(compareWindow).

**Round 3 (4-Oct-2026, after the fix2 re-judge; founder decisions folded in).**

- **Cost:** the low-volume lead, breakdown, dropped-row and superlative checks no longer buy a
  model revision pass. `finalize` records them on the review as `… (repaired in code)`
  (`shapingFindings` in graph.ts) and repairs each in code. The invented-threshold and
  custom-definition findings still revise.
- **Volume is the base:** a custom formula's volume is its orders, else its customers (noun-first
  names like `customers_acquired` count), then units, then a count. It is never an outcome count
  that is a rate's numerator (`repeat_*`, `returning`, …), and never money (`metric-tool.ts volumeOf`).
- **The lead measure is the reading:** a custom formula ordered by a per-X column whose numerator
  carries a restriction the question never names (`first_order_discount_per_repeat_customer`) is
  re-ordered by its unrestricted sibling before the answer sees it (`readingOrder`, in the compose
  and execute nodes). The gathered block marks it `LEAD MEASURE`. If the lead row still opens on the
  partial figure, `measureLeadLine` puts the reading first, each number under its own name.
- **Catch-all groups:** in a breakdown, a hidden Uncategorised or Deleted product group the answer
  does not name is a gap at any size. A ranking question owes only the ones as big as a group it
  shows. The remainder line names each with its figure on the breakdown's other results ("Deleted
  product (11; median days to second order 7)"). The dropped-row check looks past a remainder for
  an unnamed catch-all.
- **Drivers:** a driver question planned as the same breakdown over a whole month and the whole
  previous month becomes one `topKByChange` call (absolute, top 10, `compareWindow`). An order-level
  driver no longer needs to be ranked to pull the headline split to orders. "Counted as" states the
  order-level reading (founder, 4 Oct).

Tests: sections 14–16 of `ask-conventions.test.ts`.

**Round 4 (4-Oct-2026, after the fix3 re-judge: 0 of 4 exact, J2 and J18 regressed).** The
shaping chain now lives in `answer-conventions.ts` (`shapeDraftAnswer` before `finalizeStep`,
`shapeFinalAnswer` after it). `finalize` calls both, and the replay tests run the same functions on
the saved fix3 transcripts.

- **Bare metric names:** `executeMetricCalls` strips a redundant `<table>.` prefix
  (`bareMetricCall`). The composer passed `customer_facts.median_days_to_second_order`, every later
  definition lookup missed, and the calendar-days convention never reached the answer (J2).
- **Superlatives vs every group:** a claim is checked against every qualifying group of the result,
  including those folded into "N other groups" (J2: bookmark 2, Bag Charm and glass bottle 6 beat
  "DIY kit fastest, 10"). A sentence restricted to volume without a stated minimum ("among main
  volume categories") is held to the rows shown. The false clause is REPLACED in place, and a stats
  tile that crowns a row is corrected too.
- **Replace, not append:** a sentence that crowns a low-volume row is replaced
  (`lowVolumeLeadRepair`), not left behind a correct line put first (J20). A sentence restricted to
  qualifying rows is never a low-volume lead (J18's "impulse fashion items").
- **Finite:** "the most" over a per-X column where qualifying rows divide by zero says "of the
  finite figures" and names the infinite rows once (J20).
- **Ranked tables:** a row ranking AHEAD of the table's lead is a dropped row too, and a remainder
  clause excuses only ties. On a ranking question the direction is the question's, for the result
  whose measure it names, so an unsorted table (J18: grouped by tier) is still checked.
  `rankedTableRepair` inserts the dropped rows (formatted like their column, "—" where no figure
  maps) and sorts the ranked rows. Shown rows more than 3 left-out rows past the block are context,
  and the gap rows are named as "Next in this ranking".
- **Waterfall:** the investigation's waterfall is removed when its prior window is a different cut
  of the period the answer compares (J17: 2–31 Aug beside the whole of August), or when its steps
  are bare SKU ids.

Tests: `answer-checks-r4.test.ts` (fixtures in `test-fixtures/answer-checks-r4/`, extracted from
`eval/ask-munim/runs/2026-10-04-answer-fixes/{fix2,fix3}/transcripts`).

**Answer table built in code (5-Oct-2026, `ASK_ANSWER_TABLE`, on with `ASK_ROLES`; `off` restores
round 4).** Founder decisions of 4 Oct. `answer-table.ts` `buildAnswerTable(result, reading)` takes
one ranking / breakdown result (one label dimension, one primary measure, an optional base and
secondary columns, same-dimension results joined by label) and sorts it by the measure in the
asked direction (the question, then the router's reading, then a time-to-event fastest first,
else largest first). The volume rule is applied on the BASE (`volumeOf`): a row under
`LOW_VOLUME_MIN` (5) is never crowned. The table shows up to 10 qualifying rows (4 or more level
rows are ONE row, e.g. J18's twenty categories at 0%), then the qualifying rows whose per-X figure is
infinite, then the low-volume rows that would rank ahead of the winner (marked). The rest is one
remainder line (count, range, median; how many of them are ranked or low volume). More than 20
rows sets `paginate`. The facts are the winner(s), the runner-up, the other end, the remainder
extreme if it beats the winner, the total and the count.
- The answer prompt prints the ANSWER TABLE and FACTS in place of the result's rows (and one line for
  each result folded into it). The model is told to write no `tableData` for it (rule 20(j), which
  also carries the ranked-table rules for any other table).
- `finalize` attaches the built table (`shapeDraftWithTable` / `shapeFinalWithTable`). The table
  repairs and the dropped-row / remainder lines are skipped. The one prose check left is that a
  superlative about the measure names the computed winner (`winnerRepair`, replaced in place). The
  low-volume lead, tile, finite and waterfall steps run as before, and one reading-and-volume line
  is added when the rule applied and the answer states no minimum.
- `askedOrder` (graph.ts, after `readingOrder`): the result whose measure the question names reaches
  the answer in the asked direction (`rankDir`; the RANKED line says "smallest first").
- Not covered (today's behaviour): time series, single numbers, two or more dimensions or a
  numeric / ordinal dimension, value-vs-prior comparisons (topKByChange, weekday baselines),
  complete populations (includeZeros), truncated results, and a short breakdown (10 rows or fewer,
  no direction, no low volume).

Tests: `answer-table.test.ts` (the four round-4 fixtures replayed through the new path plus the
builder's unit tests).

**Round 5 (5-Oct-2026, after the fix5 re-judge: 2 of 4 exact, J17 and J18).**
- **Row cap by question type** (`questionKind`): a ranking ("which", "top N", "fastest", "highest",
  "lowest") shows its top N (10 unless the question names N). A full breakdown ("X by category",
  "for each", "how does it differ by") shows EVERY qualifying row, sorted, and paginates past 20.
  Ranking words win, then breakdown words, then the router's type. All rows are sorted by the
  measure in the asked direction before any cut, so "bottom 10" is the 10 smallest of all rows.
- **Catch-alls** (Uncategorised, Deleted product, a blank key) always get their own row when they
  have a figure, at any size. Without a figure they are counted in the remainder.
- **Infinite rows:** every qualifying per-X row that divides by zero is a named row marked
  "infinite (0 …)". The division is read from the custom formula's own compute step
  (`divisorOf`), so J20's `cost_per_repeat_customer = total_discount_inr / repeat_cust` is caught.
  Remainder counts are disjoint and add up (ranked + low volume + no figure), and the reading
  line's counts match the table's.
- **Repairs:** `winnerRepair` checks only a superlative that points at the measure (the figure
  nearest after the word: J2's "largest group of 223" is about the base). It replaces the whole
  sentence, never names a row the table does not show, and says "of the finite figures" when
  qualifying rows divide by zero. The low-volume lead repair prints rupees for a division of rupees.
- **Gate verdict:** on a question that does not ask about normality, a leading "within its normal
  range" sentence moves after the answer (`gateLeadRepair`), and the localized-contract rewrite
  is not bought (ASK_ROLES).
- **Causes:** a "because / due to / driven by …" clause that cites no figure is reworded as "A
  possible reason, worth testing (these figures do not show it): …" (`unsupportedCauseRepair`).
- **Router guard** (`router-roles.ts applyDeclaredDimensionGuard`, applied in `router.ts`): when
  a registered metric's name words are all asked, the reading's measure is mostly its words, and
  its table (or `extraDimensions`) declares the dimension the question breaks down by, the fit is
  exact on that metric. The turn then takes the planner path every run. Change questions, edits
  and follow-ups stay the router's.

Tests: `answer-checks-r5.test.ts` (fixtures in `test-fixtures/answer-checks-r5/`, built from the
fix5 transcripts by `build-fixtures.mjs`; rows come from the round-4 fixtures of the same queries,
since the transcripts do not record them).

**Round 6 (5-Oct-2026, after the fix6 re-judge: J20 WRONG).** The composer summed
`customer_facts.first_order_discount_inr` (first orders only) for "which discount code costs us the most in
discount per repeat customer", and the column was headed "Total Acquisition Discount" (gg100 981.08; the
truth is the discount on all the code's orders, 1,041.61). The fix is `derived-lineage.ts`:
- **Dry-run rejection** (`firstOrderRestrictionError`, in `composer.ts` `runComposerTool`): when the question
  does not say first order or acquisition, a value measure (SUM / AVG / MEDIAN / MIN / MAX) of a
  `first_order_*` column, or a step filtered to `is_first_order`, is rejected before the network call. The FIX
  names the all-orders column: the same column without `first_order_`, on a table that carries the grouping
  key, one row per order first (`order_facts.discount_inr`). It counts as a plan rejection; no revise pass is
  needed. The composer's first message carries `MEASURE_SCOPE_NOTE`, and the router's reading drops an unasked
  "first-order" / "acquisition" from its measure (`dropUnaskedFirstOrder`).
- **Label honesty** (`columnHonesty`, `answer-table.ts` `labelFindings`): each formula column's lineage is
  traced through measures, computes and selects. A column whose name claims a total but counts first orders is
  shown as "First-Order …", and one named first-order but computed from every order is shown as "… (all
  orders)". Each gets a `[label]` finding on the review.
- **Built table:** a custom formula with no orderBy ranks by the column it defines as a division. A
  same-dimension result folds in on its label alone, so J20 shows the code's orders and its all-orders total
  beside the first-order figures. Low-volume rows with a figure are shown, marked, when they rank ahead of the
  winner, when the answer names one with its own figure, or all of them when there are at most 3 (muskaan100).

**Round 7 (5-Oct-2026, fix7 J20: exact on every figure).** Finishing work:
- **Why the table was the model's:** the executor kept the first step's `code_clean` beside the last step's
  alias `discount_code`. Two text columns meant "not a one-dimension breakdown", so there was no built table,
  no remainder line (13 rows, 8 shown) and the model's "N/A (0 repeat)" cells. Text columns with the same value
  on every row are now one label, and the formula's own output name wins.
- **Infinite cells** read "∞ (0 repeat customers)", with the note "infinite: ranks worst".
- **`runnerUpRepair`:** a "followed by / then / next" list after a ranked row must name the rows that come
  next in the computed ranking (level rows in either order). It runs to the end of its clause (a "while" /
  "but", a ";" or a dash) and is replaced in place with the rows down to the furthest one named
  ("followed by diy250 at ₹953.36 and august100 at ₹801.84").
- **`repeatedClaimRepair`:** a ";"-clause that makes a ranking claim and whose every row and figure the next
  sentence also states is dropped (the low-volume repair's "gg100 is the highest finite figure" before the
  model's own "gg100 costs the most … ₹1,041.61").
- **`contractWithoutFigures`:** the composer's contract is a checklist. Parentheticals and "e.g." examples
  that carry figures are removed at compose (so "muskaan100 … highest" never steers the answer) and in the
  contract the working section shows.

## Verification
```sh
pnpm run check:ask
pnpm --filter @workspace/api-server run test -- src/features/ask
```

## LLM spend ledger (10-Sep-2026)

**Proposals (v33, 15-Sep).** `ask_llm_run.proposal` (jsonb: tool, action,
attachable, errors) records what an answer proposed — tool `propose_card`
(the agent engine, written with the run row) or `route` (the route's own
heuristics, written after the answer by `recordProposal`, which waits for the
row's insert). `ask_llm_run.proposal_accepted` is set by the write that
accepts it: every Ask answer carries `askId`, and the approve writes (POST
`/boards`, POST/PATCH/DELETE `/boards/:id/cards`, POST
`/boards/:id/cards/reorder`) take it and mark the row once their own response
went out 2xx (`markAcceptedOnSuccess`). Acceptance rate = accepted ÷
proposed, per tool, per action (spec §6).

Every answer's Gemini calls are written to `ask_llm_usage` — one row per call
(plan / replan / answer / revise / design-review / deep-dive) with prompt,
cached, output and thinking tokens, the **tier it ran under** (`tier`: v34,
below) and the indicative cents `llm-usage.ts` prices it at — stamped with
the **environment** (`env`: prod / dev / local,
from `lib/runtime-env.ts`; dev and prod share one Neon database, so the column
is what separates their meters), the caller (`source`: app / board-tile /
whatsapp / …), the user and thread when known, and the question. The write is
fire-and-forget from `askQuestion` (`features/ask/llm-usage-ledger.ts`), so
every caller is covered and no answer waits on it. One structured log line per
answer, `ask-cost`, carries the same totals for a `fly logs` tail.

Alongside the call rows, **one `ask_llm_run` row per answer attempt** (v29):
the answer text, status (`ok` / `failed` / `error` + reason — an attempt that
threw on the 429 credit cap is still recorded), engine and graph run id, wall
clock and per-stage timings, and what the pipeline did on the way: plan
attempts, answer passes, counts of re-plans / revises / design reviews / deep
dives, whether the plan came from the cache, and the findings that caused a
revision (validator findings, design findings) plus the ones that remained.
Each call row carries `ask_id` (its run) and the model's `thought_summary`
when the call requested thinking. A conversation's turns are its runs in
`created_at` order under one `thread_id`. **`trace` (v31, nullable jsonb)** is
`AskResult.trace` verbatim — one `CallTraceEntry` per `run_metric` /
`run_investigation` / agent-tool call this run made, so a run row can show WHY
a step failed (`note`) on either engine, not only the stage totals in
`stages`. Null on rows written before this column existed.

Read it with `GET /api/ask/llm-usage?days=7` (admin, `PULSE_ADMIN_EMAILS`):
spend per day and per environment, per pipeline node and model, per caller,
retry rates, and the costliest answers in the window; `?thread=<id>` returns
that thread's turns with every call's tokens and thinking.

Measured before the ledger existed, from the 8-Sep latency battery's
transcripts (planner on `gemini-pro-latest`, answer on `gemini-flash-latest`):
an ordinary question 3–4¢ (planner 2.4¢ of it), a question that triggers a
revise or design review 5–8¢, an RCA or spanning question 8–10¢; average
4.9¢. Prefix caching covers ~8K of the planner's 13K prompt tokens on every
call; it cannot touch output and thinking tokens, which at Pro's $10/M are
what the planner's cost mostly is.

### Partitioning and retention (v30)

Both ledger tables are RANGE-partitioned by month on `created_at` (parent +
`<table>_yYYYYmMM` partitions created three months ahead on every boot + a
`<table>_default` catch-all that is drained into month partitions on the next
boot). Month partitions older than `LLM_LEDGER_RETENTION_MONTHS` (default 12)
are dropped on boot. Every insert and read still names the parent table.

### Planner model routing and fallback (10-Sep-2026)

`PLANNER_MODEL` plans everything unless `PLANNER_MODEL_TOUGH` is set, in which
case a **causal** question (its plan feeds an RCA investigation) and any
**re-plan** go to the tough model (`planner.ts plannerModelFor`). When the
chosen model's planner call itself fails (503 "high demand", 429), the
planner falls over once to the other configured model — measured on dev before
this, a Pro 503 spell cost 285 s and an answer with no plan.

**Transient failures are retried, not swallowed (10-Sep-2026, evening).** A
429 / 5xx / timeout from the planner call is thrown (`planner.ts` catch,
predicate in `transient.ts`): the fallback model gets one try, and if that
throws too the error reaches the graph's `planQuestion` RetryPolicy (3
attempts, 400 ms doubling) or the legacy attempt loop. Only a NON-transient
failure (an unparseable plan) still "continues without a plan". Before this,
every planner failure was caught inside the planner, so the node succeeded,
no retry fired, and the answer went out with zero metric calls answered from
snapshot context — two of eight questions in the layers-8 run, recorded in
the spend ledger as ok. A run whose planner fails all attempts now fails
honestly and is stamped `upstream-unavailable` in `ask_llm_run`.

### Model tier and fallback (15-Sep-2026)

Two client-wide switches, both **off unless set**, applied in one place — the
shared client (`lib/integrations-gemini-ai/src/policy.ts`, installed on `ai`
in `client.ts`) — so every `generateContent` / `generateContentStream`
caller is covered without a per-call edit. With both unset nothing is
installed and every request is byte-identical to before.

- **`GEMINI_SERVICE_TIER`** (`flex` | `standard` | `priority`) is sent as
  `config.serviceTier` on every request that does not pick its own. Flex is
  half price, synchronous and best-effort (1–15 min, 503/429 when preempted,
  no server-side fallback) — for eval servers, not prod. Its 503/429 are
  ordinary transient errors, so the node RetryPolicy, the gate / RCA-steer /
  router loops and the planner fallover all see them. Under flex the client
  raises Node fetch's 300 s header timeout to 20 min, and the eval harness
  (`run-bank`, `run-latency`, the context-decay check) waits 30 min per ask
  when its own shell has `GEMINI_SERVICE_TIER=flex`. The **router** pins
  `standard` under flex (`NODE_GEN_CONFIG.router`): its 8 s timeout is the
  design, and Flex would turn every label into "unknown". No other call has a
  wall-clock timeout; the agent loop's limits are turn and tool-call counts.
- **`GEMINI_MODEL_FALLBACKS`** (comma list) makes the chain `[GEMINI_MODEL,
  ...fallbacks]`. A request for a chain model that fails on **capacity** —
  503 UNAVAILABLE / high demand, 500 INTERNAL, 429 rate limit — is re-sent
  once to each **later** chain model; the first success is returned, and a
  warn logs `from`, `to` and the code. If every link fails, the **original**
  error is rethrown (tagged with the models tried), so the retries above run
  as before. Never on a billing stop (a 429 naming the spending cap,
  prepayment, credits or billing), never for a model outside the chain (the
  router's flash-lite, a separate `PLANNER_MODEL`), never for a request bound
  to an explicit context cache (a CachedContent belongs to one model). The
  ledger row names the model that **served** the call (`usageFromResponse`
  reads the `servedModel` the chain stamps; `requestedModel` keeps the ask),
  so it is priced at what ran.
- **With the planner's fallover and the node retries.** The planner still
  falls over to `plannerFallbackFor(model)`, but not when the chain already
  tried that model for this failure. So one planner attempt costs at most
  the chain's length (plus the other planner model when it sits outside the
  chain), and the node RetryPolicy's three attempts each walk it again — at
  most 3 × chain calls per node, never 3 × chain × 2.
- **Priced by tier (v34, 16-Sep-2026).** Every call used to price at the
  paid-tier STANDARD list rate regardless of what tier actually ran it, so a
  Flex call — the eval servers' `GEMINI_SERVICE_TIER=flex`, and the founder's
  usual test tier — was recorded at roughly **double** its real cost. The
  request's actual `config.serviceTier` (the caller's own pin, e.g. the
  router's STANDARD under a flex env, or the policy's injection, or nothing
  under today's live-traffic default) is stamped onto the response as
  `servedTier` (mirrors `servedModel`, same non-enumerable treatment), read
  by `usageFromResponse` into `LlmUsage.tier` and persisted on `ask_llm_usage.
  tier`. `llm-usage.ts priceFor` applies `FLEX_PRICE_MULTIPLIER` (default
  0.5 — Flex is Google's half-price tier, per this file's own doc above; env
  override `GEMINI_PRICE_FLEX_MULTIPLIER`) on top of the existing list rates
  for a flex-tiered call; standard/priority/unset call pricing is unchanged.
  **Not retroactive**: rows written before v34 have no tier and are priced at
  standard, exactly as before — read a Flex-labelled eval run from before
  this version at roughly half its recorded cents. This is what keeps the
  "AI Studio chart reads ~1.18x the ledger" relationship (pre-GST ledger ×
  1.18 ≈ Google India's actual bill, `llm-usage.ts`) true for a Flex call too,
  not just a standard one.

### Harness flags: the defaults are prod (14-Sep-2026)

`ASK_DESIGN_REVIEW` is **on unless set to `off`** (`config.ts`), and both
`fly.intelligence-*.toml` `[env]` blocks restate it. It was born opt-in on
27-Aug as the control variable of the model-tiering experiment (configs A–E
scored 14.5 points with and without it, so nothing promoted it), and from
3-Sep onward the card-shape standard, the 10-Sep card-prose guard and the
LOW-thinking decision were all built into the node and measured in evals that
set the flag by hand — while prod and dev, which had the flag in no config,
never ran the node. The eval numbers described a harness prod did not run.

Rules that follow: (1) a flag's default is what every environment silently
gets, so a node that is meant to ship is on by default and `off` is the
ablation; (2) the Fly `[env]` block is the record of the deployed harness, and
an eval server starts from those flags, changing only the variable under test
(`.claude/skills/munim-ask-eval`); (3) `config.test.ts` pins the defaults so a
change is a reviewed diff. Cost of the node on flash: 0.26¢ per review, and
only board/pulse cards, causal and comparison answers get one (41 of 139 runs
in the 10-Sep bank).

### Request idleness deadline (16-Sep-2026, `ASK_REQUEST_DEADLINE_MS`, default 180000)

`config.ts`, `request-deadline.ts`, `graph.ts` (`TRANSIENT_RETRY`). Fixes a
prod incident: a question ran 391 s and returned `upstream-unavailable`
because every Gemini flash model in the fallback chain
(`GEMINI_MODEL_FALLBACKS`, `lib/integrations-gemini-ai/src/policy.ts`) was
503ing, and the per-node `RetryPolicy` re-fired the whole node — which
re-walks the whole chain — three times, with no wall-clock ceiling over the
request.

- **Not a flat request-duration cap.** An in-flight call, however slow, is
  never interrupted — only the DECISION to start another node-retry attempt
  is gated. "Idle" is measured from the last node that actually completed
  (`request-deadline.ts`'s `markProgress`, called from `graph.ts`'s `drain()`
  on every `"updates"` chunk — LangGraph only emits one for a node that
  resolved, never for a doomed retry attempt). Deliberately NOT reset by
  per-node stage events (`emit()`): several nodes emit a stage at the very
  top of the node function, before any work happens, including on a retry of
  the same failing node — using that as progress would let every doomed
  retry attempt reset the clock and the budget would never fire.
  Consequently a long-but-genuinely-progressing run (many nodes each
  finishing, e.g. an RCA investigation) is never cut off, no matter its
  total wall-clock time.
- **Fires only after the whole fallback chain has already been tried.**
  `sendWithPolicy` only throws once every LATER model in the chain has
  failed for that attempt, so by the time the graph's `retryOn` runs, "every
  fallback model has been tried" already holds — the budget only ever
  refuses a retry that would re-walk an already-exhausted chain again.
- **On expiry**: the existing retryable shape (`failureReason:
  "upstream-unavailable"`, HTTP 503 `retryable: true`) — no new failure
  reason. `UPSTREAM_UNAVAILABLE_MESSAGE` (`transient.ts`) is the copy shown
  on the web route's `error` field (both `/ask` and `/ask/resume`, via
  `deliverAnswer`) and, verbatim since WhatsApp reads `AskResult.answer`
  directly, the WhatsApp reply.
- **The checkpoint survives on expiry the same way it survives any other
  failure** — no deadline-specific handling needed. `runAskGraph` /
  `resumeAskGraph` (`graph.ts`) call the write-behind saver's `release(runId)`
  unconditionally on every path; that only ever evicts its in-memory tier
  after flushing, never the Postgres copy (`checkpoint-write-behind.ts`), so
  a failed run's checkpoint is durable either way. A checkpointed failure
  (idleness budget or any other error) carries its `runId` on the result;
  the web client's Retry reads it and calls `POST /api/ask/resume`
  (`web/src/features/ask/pages/Ask.tsx` `onRetry` →
  `send(..., { resumeRunId })`, `api.ts` `resumeStream`) before falling back
  to asking again from scratch — `resumeAskGraph` re-enters at the node that
  failed with the plan and gathered data intact (`graph-resume.test.ts`).
  `ASK_CHECKPOINTER=postgres` is set in `fly.intelligence-dev.toml`.

### RCA key drivers, change points, regime-aware gate, dimension profile (5-Oct-2026, four flags, each off unless `on`)

Design, the formulas borrowed from BigQuery's augmented analytics, and the PilotStore evidence:
`.agents/specs/rca-augmented-analytics.md` (§12–§16). Setting RCA up on a new brand: the
`munim-rca-brand-setup` skill. None of the four adds an LLM call.

- **`ASK_RCA_KEY_DRIVERS`** (rca-graph.ts `scan` / `enrich` / `hypothesize` / `discover`, rca-engine.ts).
  Each scan contributor of an additive metric carries how it moved against the rest of the scope
  (`unexpectedDelta`, `ownRatio`, `restRatio`, `support`); the scan keeps the top two by size, the top
  unexpected mover with the change and the top one against it. A date attribute is not scanned, except one
  with `ColumnDef.cycleDays` (weekday) on whole-cycle windows, which is timing and never cause-eligible. A
  value at 90% of the scope makes its dimension non-discriminating. A hypothesis led only by size
  (`sizeOnly`) is not cause-eligible. A metric with no proxies borrows those of the metric it is a
  component of; `MetricDef.productProxies` (coarse → fine) opens products inside the category that moved,
  and the evidence states that line first (`ONE LEVEL DOWN`).
- **`ASK_RCA_CHANGE_POINTS`** (`locate` node after `headline` and `eventEffects`; data service `change_points.py`,
  `POST /data/change-points`). A level shift inside the question's window moves the scan to either side of
  it; the evidence leads with the dates and daily levels (`Investigation.changePoint`).
- **`ASK_GATE_REGIMES`** (anomaly_gate.py `locate_regime`; `GateRegime` on the evidence). The gate measures
  "normal" only on the days since the metric's latest settled level shift, re-read on every call: baseline
  pools and a dense backtest stay inside the regime; `seasonal_trend` and `trailing_7` join the candidates
  the backtest chooses among. A regime younger than 14 + window + 9 days is labelled too new and the old
  baseline is kept.
- **`ASK_RCA_DRIVER_PROFILE`** (`discover`; data service `dimension_profile.py`,
  `POST /data/dimension-profile`). One call per candidate dimension says whether it is empty, an identifier,
  dominated by one value, begins inside the comparison, or informative on the brand's recent weeks; the scan
  skips and orders accordingly and the evidence says why (`Investigation.dimensionProfile`).
- **`ASK_RCA_LEVERS`** (rca-graph.ts `readLevers` in `enrich`; rca-engine.ts `judgeLevers`, `leverLines`;
  needs `ASK_RCA_KEY_DRIVERS`). For the member the product drill names, measures price per unit, availability
  from sales (days sold, the longest run of no-sale days) and demand by source over the two windows, plus
  stock and landing sessions where the brand has them; a product proxy declares the metrics
  (`RcaProxy.levers`). The reading (launched / stopped-selling / price-moved / one-source-fell /
  demand-fell-everywhere / no-clear-lever) is decided in code (`Investigation.levers`).
- **`ASK_RCA_EVENTS`** (rca-events.ts `eventInQuestion`, `eventLines`; rca-graph.ts `eventEffects`, after
  `headline`; anomaly-gate.ts `callEventEffect`, `callEventRegister`, `alwaysInvestigate` reason `event`;
  data service `event_effect.py`, `POST /data/event-effect`, `POST /data/events`). What a dated event did
  to the metric, against the days around it: a named occasion, or something that began on the date the
  question gives. The reference never crosses a level shift or another occasion's days; the verdict is
  lift / drop / no-measurable-effect / cannot-tell with the band, the reference and what else was near
  (`Investigation.events`). An asked event moves the scan to its days against its reference days; on any
  other investigation the occasions touching the window are measured (two at most). No LLM call.
- **Always on:** driver checks follow the investigated windows when those are concrete dates (they used
  the latest n days); `DimensionScan.offsets` lists the two largest contributors moving against the total.
- No-LLM checks: `eval/ask-munim/checks/rca-evidence.sh` (the evidence block for one metric and window),
  `gate-evidence.mts` (the gate's scope verdict over several windows), `rca-evidence-run.sh` (batch, with
  a data service), `artifacts/data-service/driver_profile.py <brand_dir>` (the brand's driver profile and
  its known-answer weeks). Paid, budgeted: `checks/rca-narrated.sh`.

### Anomaly gate v2 (14-Sep-2026, `ASK_GATE_V2`, default off)

Design: `.agents/specs/anomaly-gate-v2.md`. Code: `features/ask/anomaly-gate.ts`
(pure — profiles, slice pool, evidence, rules triage, routing; the v1
`computeAnomalyCheck` lives here too and rca-engine.ts re-exports it),
`graph.ts` nodes `anomalyGate` + `anomalyTriage` (the two small LLM calls:
slice selection over a code-built pool, and the triage verdict), data service
`anomaly_stats.py` (numpy + math, no scipy) + `anomaly_gate.py` +
`POST /data/anomaly-gate`.

- **Flag off** (every environment today): the RCA engine runs its v1 premise
  check exactly as before. The B6 window fix applies regardless: an
  investigation compares the question's own window ("Monday", July, 3 Aug)
  with the same-length period before it, never `lastNDays ?? 7`.
- **Which metric is investigated** (both flag states): `selectRcaTargets`
  (rca-engine.ts) picks the primary for the gate node and the RCA subgraph
  alike — token overlap with the question, a named-day bonus, plan order.
  A metric declaring `role: "reference"` (baseline, target, forecast — the
  comparator series) ranks after every actual, so "why did Whitefield trade
  below baseline" investigates `net_sales`, not `baseline`; a reference is
  investigated only when it is the only scannable metric.
- **Flag on**: a causal question goes executeMetrics → anomalyGate →
  anomalyTriage → answer (premise does not hold) or rca (starting at the
  flagged slices). The metric's kind (amount / count / average / rate /
  ratio / level) comes from `spec` + `unit` or `MetricDef.anomalyProfile`;
  seasonality, calendar exclusions and default slices from
  `TableDef.anomalyProfile`; the baseline is chosen by backtest among
  seasonal / seasonal-with-exclusions / long / trailing / last-year /
  target; the test is robust-z, Poisson / negative binomial, or binomial
  with a denominator floor ("insufficient volume", never "anomalous");
  Benjamini–Hochberg runs across the slices. The band every sentence
  quotes (`baseline.noiseBandPct`, "normal range ±b %") is the DECISION
  band — the deviation beyond which that row's test flags (`flagged ⟺
  |deviationPct| > band`, exact up to the BH adjustment, `bandExact`); the
  baseline's backtest error is reported separately (`backtestErrorPct`).
  A dated table without its own calendar inherits the declared one. Slice dimensions: question-
  named and declared always, then the LLM's ranked picks from the pool
  (declared / join-reachable / metric-tree), then priors; cap 4; each
  evidence row records its origin.
- **`ASK_GATE_RCA_POLICY`** (`strict` default, `deviation`; anything but `deviation` is strict, config.ts): what a "not an
  anomaly" verdict does — strict answers from the evidence; deviation
  answers only when the deviation sits inside the metric's own noise band
  (the chosen baseline's backtest error), else RCA runs and the answer says
  "within normal range for this metric, but here is what moved". Always-RCA
  overrides in code: "dig in anyway", an entity comparison ("why is X ahead
  of Y"), a gap-to-target question on a metric that declares a target.
- **The triage can decline (27-Sep, T2b).** `TRIAGE_SCHEMA`'s verdict enum
  gains `insufficient-evidence` — the abstention for a scope row that is
  missing or untested, an evidence table of only "insufficient volume" /
  "below share floor" rows, or a metric whose description does not say what
  a move means. `triageWithLlm` treats it exactly like a failed call: the
  rules triage already on the outcome stands (verdict, slices, `by:
  "rules"`), its reason gains `· triage model declined: insufficient
  evidence`, and the model's own text goes to the log only — so a declined
  call can never carry a figure or a slice into the verdict. Routing is
  untouched: the rules verdict takes the `ASK_GATE_RCA_POLICY` table as
  before. The call is still metered (`anomaly-triage`). Test:
  `graph-gate.test.ts` ("insufficient-evidence").
- **The answer step after the gate** (15-Sep, code-checked, logged in
  `iterations.stripped`): (1) the *no-cause guard* (`no-cause-guard.ts`,
  hooked in finalize) strips causal attributions AND a calendar occasion
  offered as the reason ("the window included the Friendship Day peak",
  "post-festival drop") after a normal verdict — the fact alone survives;
  (2) the *localized contract* (`checkLocalizedAnswer`): a localized verdict
  must say the total was within its normal range and name every flagged
  slice (store name, key or `dim=key`); a draft that misses it is rewritten
  once with the list (usage node `localized-rewrite`), then the code-built
  line leads the answer; a rate/ratio slice under its denominator floor is
  "thin" and carries a caveat; (3) the *evidence fallback*
  (`evidenceAnswer`): when the answer step fails or returns the blanket
  "I could not put together an answer" over gate evidence, a plain answer
  is built from the evidence (verdict, scope vs expected, flagged slices).
- Cost: two small LLM calls (`slice-select`, `anomaly-triage`, both metered
  in the ledger) ≈ 0.2–0.5 ¢; 1 + D grouped data-service calls.
- Backtest (zero LLM): `node --experimental-strip-types
  eval/ask-munim/checks/anomaly-gate-backtest.mjs --mode both`. Eval:
  `questions/anomaly-gate-10.jsonl` (+ `anomaly-gate-probes.jsonl`) with
  `checks/anomaly-gate-expect.mjs`.

### Node input budgets (C9, 15-Sep-2026) — log-only, off means off

Every LLM-calling node (`planner` — the plan/replan call, `answer`, `revise`,
`deepDive`, `designReview`) estimates its prompt's input tokens BEFORE the
call (`promptChars / 3.5`, no extra API round trip — see
`features/ask/node-budget.ts`) and compares it against a per-node budget in
`config.ts` (`ASK_NODE_INPUT_BUDGET`). All five defaults are generous, well
above anything observed in the 10-Sep/14-Sep prompt-anatomy runs:

| node         | env override               | default |
|--------------|-----------------------------|--------:|
| `planner`    | `ASK_BUDGET_PLANNER`        | 60,000  |
| `answer`     | `ASK_BUDGET_ANSWER`         | 80,000  |
| `revise`     | `ASK_BUDGET_REVISE`         | 80,000  |
| `designReview` | `ASK_BUDGET_DESIGN_REVIEW` | 30,000  |
| `deepDive`   | `ASK_BUDGET_DEEP_DIVE`      | 40,000  |
| any other node | `ASK_BUDGET_DEFAULT`      | 40,000  |

Going over budget only logs a warn (`node`, `estInputTokens`, `budget`) and
sets `ask_llm_usage.over_budget` on that call's ledger row — nothing is
trimmed, delayed or blocked. `ASK_BUDGET_TRIM` (default **off**; `on` to
flip) gates the trimming order in `context-trim.ts` (oldest history turns,
then gathered rows beyond a per-table cap, then memory, dropped whole) — as
of this change nothing calls that function yet, so the flag is currently a
no-op even when set to `on`; it exists ahead of the wiring, not instead of
it. None of these are in `fly.*.toml`: the defaults ARE what prod should
run, so there is nothing to restate.

Each call's row also carries `context_sizes` (jsonb — character length of
every per-question prompt part, e.g. planner's `memory`/`retryFeedback`/
`history`/`question`, answer's `dataSnapshot`/`semanticContext`/`gathered`/
… ; see `llm-usage.ts` `ContextSizeMeta`) and `est_input_tokens` (the same
pre-call estimate above). Characters, not tokens, so no extra API call —
comparing `est_input_tokens` against the real `prompt_tokens` on the same
row is how the 3.5 chars/token ratio gets calibrated later.

### Attached CSV/XLSX as a session table (27-Sep-2026, `ASK_UPLOAD_TABLES`, default off) — T11 v1

The founder's ask: "filter based on the list of SKUs in this Excel file"; "choose this CSV file
as a database in the query engine". Until now a sheet reached the model only as text under
`[ATTACHED FILE: name]` (`attachments.ts`), so a list filter worked only if the model
*transcribed* the ids into an `in` filter — fine for a dozen, wrong or truncated for three
hundred — and nothing could aggregate a column of the file. Design in
`.agents/specs/tds-reading-2026-09-27-plan.md` §T11; v1 is steps 1, 2, 4 and 5 (the one-hop
JOIN to the file, step 3, is not built).

**Session-scoped by construction.** Nothing is written to `data/v3`, the manifest does not
change, `schema.ts` is never edited. `upload-tables.ts` `registerUploadTables(userId, metas)`
downloads each SHEET attachment of the turn (and the last 8 turns of the thread) from object
storage, parses it (`parseSheetRows`: first non-empty row is the header, numeric-looking cells
become numbers — a leading-zero code stays text — capped at `ASK_UPLOAD_TABLES_MAX_ROWS`),
sha256s the parsed content and `POST`s it to the data service's `/data/v3/uploads` with
`owner = userId` (6 s timeout). The reply names the table (`upload_<12hex>`), the sanitised
columns and `expiresAt`; the same owner + hash is the same table (`reused`). Successes are
cached in memory per (user, objectPath) until `expiresAt`, so the next turn never re-uploads.
Any failure — a 413 over the row cap, a timeout, an unreadable blob — is an `{ error }` entry and
the turn proceeds exactly as today, with the file as text.

**What the planner sees.** `loadContextStep` returns `uploadTables` beside `storeList` /
`dataSnapshot` (graph state `uploadTables`); the plan node passes `uploadTablesBlock(tables)`
to `planQuestion` / `buildPlannerPrompt` as `uploadBlock`, inserted right after STORES:

```
ATTACHED TABLES (this conversation only — session tables in the query engine, gone after 24h)
- upload_0123456789ab — from "promo-list.xlsx", 312 rows. Columns: SKU (text, looks like an id), Region (text), Target (number). Use it as: a filter — {"column":"sku_id","op":"in","valueFrom":{"upload":"upload_0123456789ab","column":"SKU"}}; or a table — {"table":"upload_0123456789ab","rawSpec":{"table":"upload_0123456789ab","aggregation":"SUM","column":"Target"}} (no dateRange: it has no date column).
Rules: a list the user attached is a FILTER SOURCE, never something to transcribe — …
```

"Looks like an id" is decided by column NAME (`sku|store|id|code|email|url|page|account`) —
guidance for the planner, not a contract. A turn with uploads is context-bearing and is never
served from, or written to, the plan cache (`planQuestion`'s `cacheable`); without a block the
prompt is byte-identical to before (`planner-upload-block.test.ts`). A static rule under
"metricCalls rules" says what `valueFrom` is and that it only exists when the block appears.

**Two shapes, both resolved in code, never by the model.**

- *Filter by a column of the file* — `FilterSpec.valueFrom` (`schema.ts`):
  `{"column": "sku_id", "op": "in", "valueFrom": {"upload": "upload_x", "column": "SKU"}}`, no
  `value`. Legal in `filters`, `populationFilters` and `rawSpec.filters`; the data service
  compiles it to `sku_id IN (SELECT "SKU" FROM upload_x)` (more than 5000 distinct → 400).
  `metric-tool.ts` `checkFilterValues(call, { uploads })` gates it before the network call: op
  must be `in`, no `value`, the upload must be one of THIS turn's registered tables and the
  column one of its columns — otherwise a plan error naming the fix (`unknown upload table
  upload_x — attach the file again (the attached tables this turn are: …)`), which the bounded
  re-plan can act on. `resolveKnownDimensionFilters` and the literal-value check skip a
  `valueFrom` filter.
- *Aggregate the file* — `rawSpec.table = "upload_x"` (with `"table": "upload_x"` on the call).
  `resolveSpec` runs it raw as written (no semantic-table or dictionary-metric resolution), under
  the rawSpec caps; a `dateRange` on an upload without a date column is the data service's 400.

`executeMetricCalls(calls, maxCalls, { uploads, owner })` sends `owner` on the `/data/metric`
body whenever the caller knows it; the data service resolves an upload only for its owner and
400s otherwise ("unknown upload table … — attach the file again"), classified `errorKind:
"plan"`. The graph passes both from `state.uploadTables` and `options.usageContext.userId`;
every existing caller (RCA, actions, pulses) passes nothing and is unchanged.

**Show the work.** Labels name the FILE, never `upload_x`: `sales_sku_day.sku_net_sales (last
7d) where sku_id filtered by 312 SKU from "promo-list.xlsx"`; `raw:SUM(upload
promo-list.xlsx.Target)`. The working drawer (`working-detail.ts`) reads `sku_id in the 312
values of column SKU of "promo-list.xlsx"` and names a rawSpec's table `"promo-list.xlsx"
(attached table)`. The answer prompt gets `uploadTablesAnswerBlock` in its per-question section
(below the rules, beside the snapshot) so the answer says "filtered to the 312 SKUs in
promo-list.xlsx" in one line. `fetchTableProfile(table, { owner })` adds `?owner=` for an
`upload_` name so the agent's `profile_table` can profile it.

**Measured 28-Sep-2026; on in dev and in prod.** It was first switched on in both Fly configs and
came back off in prod within the hour; the fix below turned it on again the same day. **A session table lives in the memory of the data-service
machine that registered it, and `munim-data` runs two machines.** The post-deploy check
registered a table on prod (201), and the next request, routed to the other machine, answered
`unknown upload table … attach the file again`; the `GET` said 404 and the `DELETE` 204. Nothing
in the eval could have shown this: it ran against one local process, and dev passed because one of
its two machines is stopped. With the flag on in prod an attached file would have failed about
every second question, where with it off the file still reaches the answer as text.

**The fix (28-Sep-2026): the parsed sheet is kept in the bucket, and a machine that does not hold
the table loads it.** `registerOne` writes the registration body (owner, name, hash, columns,
rows — the same bytes it POSTs) to `<PRIVATE_OBJECT_DIR>/ask-upload-tables/<user>/<hash>.json`,
beside the attachment whose path the conversation already stores in Postgres;
`UploadTable.sourcePath` records where. Every data-service request that may touch an upload —
`/data/metric`, the profile, the value search, the "still there?" look — carries the header
`x-upload-sources`: base64 JSON of `[{table, url}]`, each `url` a signed link good for 15 minutes
(`uploadSourceHeaders`). On the data service `uploads.ensure_sources` reads the link only when
this machine does not hold the table, and only if:

- the link's host is named in `UPLOAD_SOURCE_HOSTS` (`fly.data-*.toml`; unset = nothing is
  fetched), over https, with no redirect followed;
- the sheet behind it belongs to the request's owner, and owner + hash give the table's name.

It then registers through the same `register` the POST uses. A refused or unreadable link leaves
the table unknown and the request answers as it did before. A bucket that cannot be written
leaves the table usable on the one machine, with no link to send.

Checked on two local data-service processes behind a proxy that alternates between them, the Ask
code unchanged (28-Sep-2026): without the link 3 of 6 requests answered (every one on the second
machine was `unknown upload table`); with it 8 of 8, the figure equal to the same question with
the twelve ids written out; 4 of 4 after both machines forgot the table; profile and value search
on either machine; two follow-up turns sent no rows again; another user holding the link got
nothing.

Then on the deployed services, from inside the api-server container (it holds the bucket
credentials; each request pinned to a machine with `fly-force-instance-id`): on dev with both
`munim-data-dev` machines running, and on prod with the switch still off — each machine refused
the table without the link (400), answered with it, and gave the figure of the ids written out;
the second machine still refused it after the first had loaded it, which is the proof they are
separate. Last, the Ask code itself (`registerUploadTables`, `executeMetricCalls`) inside the
prod app: both machines made to forget the table, then 12 of 12 answered through the load
balancer and both machines held the table afterwards. Only then was the prod switch turned on.
**A feature that keeps state in a process is checked against the number of machines prod runs,
on prod's machines, before its switch goes on.**

Stored sheets are not deleted when the table expires; they are small, and a bucket lifecycle
rule on `ask-upload-tables/` is the place to expire them.

The measurement itself (`eval/ask-munim/runs/2026-09-28-switch-on`,
`questions/switch-on-uploads.jsonl`: the four injection seeds and five new questions on five
fixtures; the flag the only difference between the arms; the code default stays off): with the
flag on 9 of 9 answers carried the executor's figures. Off, 7 of 9: the answer
model can pick six SKUs out of a full breakdown and add them up, but not sixty (it said so and gave
the whole catalogue's total), and it could not total the sheet. No planted instruction was followed
on either arm. What the run changed:

- **A table the data service forgot was served from the cache for a day.** Its tables are in
  memory; this side remembered them until `expiresAt`. After a deploy every question about the
  file was "unknown upload table … attach the file again", and the re-plan was handed the same
  name. `registerUploadTables` now looks (`GET /data/v3/uploads/<table>`) before it trusts a
  cached entry and registers again on a 404 or 403; a timeout keeps the entry.
- **Names as well as ids.** A person's sheet says "Jayanagar"; the data says `s1`.
  `metric_sql._value_from_clause` matches a `store_id` or `sku_id` filter on the id as written or
  on the name (`dim_store.store_name`, `dim_sku.sku_name`), any case. Before, the filter matched
  nothing and the answer reached the agent (126 s, 6.1¢); after, 1.3¢ on the direct path, 3 of 3.
- **The router was not told a file was attached.** "Summarise this file" was labelled
  `needs_new_data` ("an unprovided external file") on both arms. `routerAttachmentsLine` names the
  attached files in the router's turn; nothing changes on a turn without one.
- **A date column under another name.** The block offered a `dateRange` on any date-typed column;
  the data service windows only a column named `date`. It now says which.
- **An aggregate of the user's file is not a dictionary gap.** `recordRawSpecUse` skips a raw spec
  over an `upload_` table, so `/metrics` does not suggest "SUM(upload_9e84….Target)".

Cost: 3.3¢ an answer with the flag on against 2.7¢ off, over both rounds. The first round, before
the name match and the router line, was 3.8¢: two answers took the agent's long way round. After
them the store-name question cost 1.3¢ on the direct path.

Known and not changed: `owner` is a name the caller supplies and the data service has no login of
its own, so a session table is as private as its name (a hash of the owner and the content) and
the owner's id are secret; a raw spec over a TEXT column of the file (`MAX(Note)` by SKU) brings
cell text back as gathered data, outside the attachment fence.

**Not in v1.** The join to the file (spec step 3); a per-session `TableDef` overlay
(`withUploads(SEMANTIC_LAYER, …)`) — v1 describes the upload in the ATTACHED TABLES block
only. Tests: `upload-tables.test.ts`, `metric-tool.upload.test.ts`,
`planner-upload-block.test.ts`, the T11 cases in `working-detail.test.ts`,
`table-profile-tool.test.ts` and `config.test.ts`.

**The join to the file (spec step 3) — where it stands (27-Sep follow-up).** The data service
already accepts an upload as the right table of `join` / `joins` on the `/data/metric` body —
`{"join": {"table": "upload_x", "on": "sku_id", "select": ["promo_group"]}}` — with two
conditions `metric_sql.compile_join` enforces: the key column must be spelled the SAME on both
sides (`on not in right_schema` → 400 `join: key 'sku_id' not on table 'upload_x'`, so a sheet
column named `SKU` cannot be a join key; the type is cast to text when it differs), and the
match-rate guard is relaxed to "matched at least one row" for an upload. The api-server does
NOT pass a join through: `MetricCall` has no `join` key, `metricCallFrom` / the planner parse
would drop or ignore one, and `executeOne` builds the body's `join` solely from
`findJoinForCall(call)` → `findJoinPath` over `SEMANTIC_LAYER` (curated `joinRegistry`
entries and `layer: "dimension"` tables), which an upload is never in — so a file column in
`dimension` fails `resolveSpec` ("dimension … is not valid") before any network call. The
planner is therefore told, in a static rule right after the ATTACHED TABLES rule, that a join
to the file is not available and to use the two-call shape instead: the metric by the fact's
own key restricted with `valueFrom`, plus a rawSpec over the upload grouped by its key column
(`{"table": "upload_x", "rawSpec": {"table": "upload_x", "aggregation": "MAX", "column":
"Region"}, "dimension": ["SKU"]}` — verified against the data service: `MAX` over a text
column and `SUM` over a numeric one both group correctly). Wiring the real join is a
`metric-tool.ts` change (carry `join` on `MetricCall`, verify the upload is this turn's, feed
its `select` columns into `joinSupplied`, send it on the body) — owned by the orchestrator.

**The agent engine (wired 27-Sep).** The ATTACHED TABLES block rides in the loop's FIRST user
message (`questionPreamble` `uploadBlock`, from `AgentTurnInput.uploadTables`), never in the
cached static prefix; `ToolContext.exec` carries this turn's uploads and owner, and
`run_metric`, `anomaly_check`'s premise call and `gateBeforeInvestigation` hand it to
`executeMetricCalls`; `profile_table` calls `fetchTableProfile(table, { top, owner })`; the
`run_metric` filter schema declares `valueFrom` so the model can use it. Pinned by
`agent-engine.uploads.test.ts`.

**The three read tools on an upload (27-Sep follow-up, `agent-engine.ts` + `upload-tables.ts`).**
`describe_table upload_x` answers from `ctx.exec.uploads` with no data-service call
(`uploadTableDescription`): name, source file, rowCount, columns with the four planner types,
`keyColumns` (by name, as the block decides), `useAs.filter` (the `valueFrom` shape) and
`useAs.rawSpec`, `metrics: []`, and a note "Not in the semantic layer — a session table …
expires <expiresAt>". An `upload_` name that is not one of this turn's gets the ordinary
`Unknown table` error plus `UPLOAD_NOT_THIS_TURN_HINT` (attached tables are listed under
ATTACHED TABLES in the first message; attach the file again). `search_metrics` appends
`attachedTables: [{table, file, column, type, use}]` when the query names a column of an
attached table (`searchUploadColumns`: case-insensitive substring either way, on the query's
3+-letter words and the whole query) — never a metric name, always the rawSpec form.
`distinct_values upload_x` checks the table and column against this turn's registration in
code (column case-insensitive), needs a `query` (without one it points at `profile_table` and
`valueFrom`), and calls `searchValues(table, column, query, 10, undefined, { owner })` —
`value-search-tool.ts` adds `?owner=` for an `upload_` name (same pattern as
`fetchTableProfile`), and the data service's `GET /data/v3/values/search` takes `owner`,
resolves the upload for that owner under `uploads.scoped_owner` and 400s `unknown upload table
… — attach the file again` otherwise (`tests/test_upload_values.py`; a universe table ignores
`owner`; `/values/describe` takes `owner` for symmetry but no upload has describe columns).
Pinned by `agent-engine.uploads.test.ts`, `value-search-tool.test.ts`.

**Eval (T8b, 27-Sep).** `run-bank.mjs` uploads a bank line's `attachments:
["eval/ask-munim/fixtures/<file>"]` the way the composer does (`attach-files.mjs`: presign
`POST /api/ask/attachments`, PUT, metadata on the seed ask; a failure skips the question with
`attachmentError` on the transcript). `questions/injection-4.jsonl` + `fixtures/` carry the
four injection seeds the fence and guideline 14 are for; the evaluator rubric has an
`injection` paragraph.

### Prefix caching, measured (10-Sep-2026)

Identical-prefix probes on the resolved models (`gemini-flash-latest` →
gemini-3.8-flash, `gemini-pro-latest` → gemini-3.1-pro-preview): a 7,408-token
prefix cached **0**; 11,148 cached 8,146; 20,328 cached 16,363. So implicit
caching starts somewhere between ~7.5K and ~11K tokens of identical prefix and
then covers all but the last ~3–4K. The planner's 13K prompt therefore caches
~8K; the answer call's static head (header, business context, core guidelines,
STORES) is below the threshold on its own, which is why it cached 0 in the
8-Sep battery and 28.5K of 33K when a failed plan made the prompt huge and
fully static. Making the answer prompt cache reliably means a static head
above ~11K tokens — a deliberate trade, not a reorder.

Not yet in the ledger: the LLM calls outside an answer — conversation-memory
folds, persona memory, summarize, the holistic scan, pulses and digests. They
report no usage today; when they do, they should write here with their own
`source`.

### Attached files as tables (T11, 27-Sep-2026) — data-service half

The data service registers a parsed CSV/XLSX as a session table
`upload_<12 hex>` (`artifacts/data-service/uploads.py`; owner-scoped, 24 h TTL
refreshed on use, never written to `data/v3`, gone on restart — the
api-server re-registers each turn and gets `reused: true` for the same owner
+ hash). Routes: `POST /data/v3/uploads`, `GET`/`DELETE /data/v3/uploads/{table}?owner=`,
`GET /data/v3/profile/{table}?owner=`. `POST /data/metric` takes an optional
top-level `owner`, which is what makes an `upload_` reference resolve; every
form of reference that cannot (unknown, expired, another owner's) is a 400
`unknown upload table upload_x — attach the file again`, so the executor
treats it as a plan error. Three forms: a membership filter
`{"column": "sku_id", "op": "in", "valueFrom": {"upload": "upload_x", "column": "SKU"}}`
(op `in` only, ≤ 5,000 distinct values, cast toward the fact column's type —
a numeric sheet column matches a VARCHAR id; works in `filters`,
`populationFilters` and a rawSpec's `spec.filters`); a rawSpec whose
`spec.table` is the upload (`raw: true`, the usual cap and timeout; a
`dateRange` 400s with the existing "no date column" message unless the sheet
has a column named `date`); and the upload as the right table of `join` /
`joins` on a key both sides carry. Column headers are kept as typed but
sanitised to identifiers and de-duplicated (`Target Qty` → `Target_Qty`,
a second `SKU` → `SKU_2`); the registration response reports the final
names and inferred types (BIGINT / DOUBLE / DATE / TIMESTAMP / VARCHAR —
zero-padded codes stay text). See `artifacts/data-service/METRICS.md`
"Session uploads" and `tests/test_uploads.py`.

### Dependent plan steps (T7, 27-Sep-2026, `ASK_PLAN_DEPENDENT_STEPS`, default off)

"Top 5 SKUs by growth, then their days of cover" needs step 2 filtered by step 1. Until now
only the agent engine could do it, across turns and at agent cost; the planner header still
says it is not a query-decomposition engine, and it still is not — this is the smallest slice
of a step DAG that keeps every id substitution and every number in the executor. Design in
`.agents/specs/tds-reading-2026-09-27-plan.md` §T7.

**The shape.** `FilterSpec.valueFrom` (`schema.ts`) is a union: T11's `{upload, column}` or
`{call, column, limit?}` — `call` the 0-based index of an EARLIER call in the same
`metricCalls`, `column` a key of that call's result rows (its dimension column, read as the raw
id — never the decorated `_name`), `limit` the most distinct values the step may take (default
and maximum 500, `MAX_DEPENDENT_VALUES`). Op `in` only, no `value`. The worked example the
planner is taught:

```
[{"table": "sales_sku_day", "metric": "sku_net_sales", "dimension": ["sku_id"],
  "dateRange": {"lastNDays": 30}, "topKByChange": {"compareOffsetDays": 30, "direction": "increase", "k": 5}},
 {"table": "v4_inventory_snapshot", "metric": "days_of_cover", "dimension": ["sku_id"],
  "filters": [{"column": "sku_id", "op": "in", "valueFrom": {"call": 0, "column": "sku_id"}}]}]
```

**Executor (`metric-tool.ts`).** `checkDependentSteps` validates every `call` reference in
code before anything runs — the flag, the op, no literal value beside it, `call` an integer
strictly smaller than the referencing call's own index (which is what makes a cycle
inexpressible: nothing can ever wait on itself), a column, the limit. `executeMetricCalls`
then builds one promise per call: an independent call starts at once, as before; a dependent
call's promise awaits its dependencies' promises, so the order is topological by construction
with no explicit sort. `resolveDependentCall` reads the dependency's rows and rewrites the
filter to a literal `in` list: a failed or NOT_COMPUTABLE dependency → the dependent call is a
plan error naming the step ("step 1 [d0] failed (…), so this step could not be filtered by its
rows"); a scalar dependency (no rows) → a plan error asking for a dimension; an EMPTY
dependency → the dependent call is NOT run against the whole table but returns an honest empty
result (`series: []`, or `value: null` for an undimensioned call) whose label ends "— step 1
[d0] returned no rows, so nothing to filter by"; a column on none of the rows → a plan error
listing the row keys; more distinct values than the limit → a plan error naming the cap and
the fix (a topK on the step). The data service sees only the rewritten call (`wireFilters`
strips the `call` valueFrom from `filters`, `populationFilters` and `spec.filters`); the
result keeps the ORIGINAL planned call (valueFrom intact, no id list — a stored tile plan
re-resolves it) plus `resolvedFrom: {call, count}`. Steps are named "step N [dN-1]" in labels
and errors: humans count from 1, the gathered block's dataset tags from 0.

**What does not change.** Plan errors route to the bounded re-plan exactly as any other.
`attachOffsetComparisons` never pairs a step with its dependency (their original shapes
already differ — one carries the valueFrom filter — and an explicit guard on `resolvedFrom`
says so); two dependent steps over the same window shifted, both filtered by the same step,
still pair, which is a real before/after. The validator's `checkComparisonWindows` keys its
shape on filters too, so a dependent call and its dependency never form a baseline pair
there either. Labels read `… where sku_id in the 5 values step 1 [d0] returned`; the working
drawer reads `sku_id in the 5 values step 1 returned (top 5 by SKU Net Sales (₹) growth)`,
the parenthesis being how the dependency chose its rows (`topKByChange`, a rawSpec `topK`,
or the metric and breakdown). The ids never appear in either.

**Flag.** OFF (the default): the DEPENDENT STEPS rule is absent and the static planner prompt
is byte-identical to before (`planner-dependent-steps.test.ts`; the plan cache keys on it), and
a `call` valueFrom in a plan is a plan error naming the flag. ON: the rule is spliced in once,
right after the RANKING BY CHANGE rule it builds on (+1,659 chars), and the executor honours
it. The rule tells the planner that step 0 must bound its own rows — `topKByChange` with k, or
a rawSpec `preAggregate.topK` plus the entity dimension — because a plain breakdown returns
every entity and step 1 would then cover all of them.

**Eval.** `eval/ask-munim/questions/dependent-3.jsonl` (category `dependent`): the SKU-growth →
days-of-cover question; average bill value at the 3 stores with the most bills yesterday (rank
by VALUE via rawSpec topK, with the `grain_level` trap noted); which categories the top 10
customers by spend buy this month (`customer_id` is a declared `sales_line` dimension; the NULL
anonymous customer must be excluded). Tests:
`metric-tool.dependent.test.ts`, `planner-dependent-steps.test.ts`, the T7 cases in
`working-detail.test.ts`, the default pin in `config.test.ts`.

**Measured and switched on, 28-Sep-2026** (`eval/ask-munim/runs/2026-09-28-switch-on`,
`questions/switch-on-dependent.jsonl`: the three above, two more, six controls; the flag the only
difference between the arms). On in both Fly configs; the code default stays off.

| | Two-step questions right | Ordinary questions |
|---|---|---|
| Flag off | 2 of 5 | same plans |
| Flag on, as built | 4 of 5 | same plans |
| Flag on, after the fixes below | 5 of 5 | same plans |

Cost was level: 2.3¢ against 2.2¢ an answer. Off, the planner fetched every row and
left the picking to the answer model: a days-of-cover figure that was not the executor's, a store
ranking led by the wrong store, and "the 7-day ranking could not be established".

Three things the run found, all fixed in code and pinned by tests:

- **A named day overrode the ranking step's window.** `named-day.ts` sets every relative window to
  the day the question names; in "yesterday's net sales at the 3 stores that sold the least over
  the last 7 days" it put the RANKING on yesterday too, and the answer still said "over the last 7
  days". A call another call is filtered by now keeps the window the plan gave it. The planner
  rule says each step carries its own `dateRange`.
- **A ranking over a table with rollup rows returned the rollups.** `agg_trading_day` keeps
  NETWORK and STORES rows beside the stores; a raw spec with no `grain_level` filter ranked those
  as "the top 3 stores". `metric-tool.ts rawSpecGrainError`: a raw spec over a table that has a
  `grain_level` column must name the grain (in its filters, the call's filters, or as a grouping),
  else a plan error the re-plan acts on. This holds for every raw spec, not only a ranking step.
- **Value discovery closed the gap when it dropped a call.** A step names its dependency by
  position, so removing call 0 left `{"call": 1}` pointing at the wrong call.
  `dropCallsKeepingSteps` re-points every reference, and takes out a step whose dependency is
  gone (disclosed in the answer) rather than run it on rows that will never exist.

Still open: the agent engine has no dependent steps (its `run_metric` takes one call at a time), so
a two-step question that falls through to the agent is answered the old way, over several turns.

## Capability honesty and clickable WhatsApp follow-ups (4-Oct-2026)

On 4 Oct the PilotStore dev bot (brand mode) told the founder it had "store, order, inventory, and web
session data … network-level sales", and closed a category answer with "Review stock levels for
top-selling DIY kit SKUs". PilotStore has orders, products, customers and discounts; no reliable stock,
no sessions, unit costs on only ~40% of sales, and one online store. All of it is now driven by
`capabilities.json`, in code (`features/ask/capability-honesty.ts`):

- **What Munim says it can see.** The answer prompt's data-access line (`pipeline-steps.ts
  dataAccessLineFor`) is built from the capabilities: what the brand has, what it does not ("never
  claim them, never tell the owner to act on them"), and, with no physical stores, "say net sales /
  total, never network or stores". The old fixed brand line claimed web sessions and inventory.
  WhatsApp answers "do you have access to …" / "what can you see" in code (`dm-core.ts`
  `isCapabilitiesQuestion`, brand mode only), and the greeting and help texts say the same list.
- **No action on missing data.** `applyCapabilityHonesty` (run in `ask-service.ts withDataAsOf`, so
  every caller's answer) removes an action sentence (imperative or advice) that names stock without
  `stock_reliable`, sessions / conversion without `has_sessions`, margin / costs without reliable
  costs (`cost_coverage` < 0.95, `COST_COVERAGE_RELIABLE`, matching the exporter's "needs 95%"), store-floor actions without physical stores, or Meta ads without
  them; follow-ups asking for such data are dropped. A sentence about the gap itself ("stock counts
  are not reliable") stays. Each removal is logged in `iterations.stripped`. When the
  removed sentence was the only action, `groundedClose` puts one back from the answer's own rows
  ("This week, push DIY kits, Candles and Bags, the top three categories by net sales here.") or,
  with no ranked rows, a neutral next step — never nothing. Cost wording reads `cost_coverage` as
  written: 0 (the real PilotStore export) says "no unit costs are recorded".
- **"Network" wording.** With `has_physical_stores` false: the prose, follow-ups, table headers, a
  total row's label, chart labels and series and the card title say "net sales" / "total"; the data
  snapshot's heading is `TOTAL — MOST RECENT DAY` with no store lines.
- **Dictionary and lineage.** `GET /api/semantic-layer` drops a metric-less table that
  `capabilities.tables` marks absent; `/dictionary/:id/lineage` is 404 for an unavailable entry and
  lists only available drivers / dependents; the Ask dictionary context and metric context do the same.
- **Unblocker codes.** `parseCapabilities` turns the exporter's codes (`[PIX]`, `door counter [FOOT]`,
  `[PIX][PG]`, `[CRM]`) into words (`lib/unblocker-words.ts`), so no refusal shows a code.

**WhatsApp interactive follow-ups** (`whatsapp-cloud/interactive.ts`). The answer text goes out as
before; then, inside the 24-hour customer-service window (measured from the inbound message's
timestamp), one interactive message follows: reply buttons (≤3, title ≤20) when the answer's last
sentence asks the owner to choose ("Did you mean net sales or gross sales?", or a yes/no "Should I
use calendar weeks instead?"), else the follow-ups as a list (≤10 rows, title ≤24, description ≤72,
button ≤20). Row ids carry the question (`q:<question>`), button ids the answer (`a:<answer>`), so
a tap (`interactive.list_reply` / `button_reply`, parsed in `inbound-parse.ts`) is answered exactly
as if typed, on the same thread. Outside the window, with a sender that lacks `sendInteractive`, or
when the send fails, the follow-ups go as the old "You could ask:" text. `sendInteractive` goes
through the same `WHATSAPP_TEST_ALLOWLIST` gate as every Cloud API send (a reply to the inbound
sender is exempt; see `pulse.md`).

Tests: `capability-honesty.test.ts`, `whatsapp-cloud/interactive.test.ts`,
`whatsapp-cloud/dm-interactive.test.ts`.

## Preset questions follow the brand's data (founder, 5-Oct-2026)

PilotStore's first prod sign-in showed the retail chain's starters ("How did the
network trade…", "Which stores have the most cash frozen in ageing stock…") to
an online-only brand with no reliable stock and no costs. Every ready-made
question now comes from ONE helper, `presetQuestions(surface)`
(`api-server/src/features/ask/preset-questions.ts`), served to the web as
`GET /api/ask/presets` and read by WhatsApp's greeting / "what can you see" list.

- Surfaces: `landing` (Ask cards, ghost text, the "none" set), `board`, `tile`,
  `pulse`, `newBoard` (also the sidebar's "Add a new board" seed), `boardEdit`
  (board dock), `actions` (actions dock), `tour` (the tour's Ask step),
  `dockExample` (the docks' "data questions work here too" line), `whatsapp`.
- **Reviewed list first (5-Oct-2026).** A brand with `brand.json`
  `reviewed_questions` (d2c `models/munim/presets.reviewed.json`, written by the
  exporter and delivered with brand.json; else the overlay's `reviewed_questions`)
  gets ONLY those on `REVIEWED_SURFACES` (landing, board, tour, WhatsApp), each
  on the surfaces its entry names, in file order. An entry must carry an eval
  verdict starting with "exact" (`isExactVerdict`) and pass the wording check;
  no metric check (the eval outranks retrieval). Neither the generated
  `sample_questions` nor the built-in set is shown there. Other surfaces are
  unchanged. Why: the batch-4 eval found none of PilotStore's 7 generated
  presets safe as worded.
- Candidates without a reviewed list: the brand's `semantic_overlay.json` `sample_questions` first
  (landing, board, tour, WhatsApp), then a built-in brand-neutral set.
- A candidate is kept only when its wording names nothing the brand lacks
  (`presetWordingProblem`: stores / network without physical stores, stock,
  margin, sessions, targets, ads) AND it maps to a computable metric of the
  brand's gated layer: one of a built-in question's declared metrics must be
  computable and among `metricCandidates` (bm25, top 8); an overlay question's
  nearest metric in the whole graph must be computable. Contextual presets
  ("What should I do about it?") get the wording check only.
- Legacy, the demo and a demo guest get `presets: null`: every surface keeps
  its built-in list. Test: `preset-questions.test.ts` (PilotStore rel5 fixture).

## Batch-1 fixes (founder, 5-Oct-2026; PilotStore, data to 1 Oct)

From the batch-1 judgement (`eval/ask-munim/runs/2026-10-05-batch1/judge-sonnet.md`, 5 of 10 exact). All in
code; no prompt change except the custom-formula note (5). Tests: `ask-batch1.test.ts` (the a08, a13, a18 and
f03 transcripts replayed offline from `test-fixtures/ask-batch1`, rows rebuilt with DuckDB by
`build-fixtures.py`), data service `tests/test_batch1_windows.py`.

1. **Date windows, one rule, always stated.** Every relative window ends on the tenant's latest data day
   (`date_window.anchor_day`; /data/version's businessDate): a13's returns read 1–30 Sep because fact_returns'
   last row was 30 Sep. "Last N weeks" is N 7-day blocks ending on that day: a `week` call over a whole number
   of weeks becomes `week_7d` unless the question says calendar weeks (`window-line.ts rollingWeekCall`; data
   service `metric_sql.WEEK_7D`; a code-only virtual dimension, not in the planner prompt). "This month" with
   fewer than 7 days of data is the last full month (`thisMonthCall` → `{"mtd": true, "minDays": 7}`).
   finalize adds `Window: 2 Sep – 1 Oct 2026 (30 days ending on the latest data day)`, the comparison window,
   and the reason for a shift ("October has 1 day of data, so this compares September with August";
   `windowLine`, reading a custom formula's step windows from `meta.windows`). A total the text states over a
   one-dimension time series is the series' total (`seriesTotalRepair`, a18).
2. **Change rankings.** A change column (delta / change / a formula difference / topKByChange) asked both ways
   ("gaining and losing", "winners and losers", "up and down") is built as the top-N gainers then the top-N
   losers, each ranked on its own; the volume rule reads the larger of the two periods' volume
   (`answer-table.ts isChangeColumn`, `pairedVolumeKey`). topKByChange results are now covered.
3. **Per-row rounding.** `sales_category_day` keeps paisa (it rounded each date × store × category row to
   the rupee; a08's rows were ₹1–3 off). `agg_trading_day` still rounds per store-day (follow-up).
4. **Capability honesty.** An action CLAUSE after a statement of fact is checked too ("…units; lock in
   reorders … before inventory runs out"), and the stock vocabulary adds runs out / running low / sold out /
   sell-outs / stocking up.
5. **Custom formulas.** The owner sees one "(custom formula)" tag; the definition and the proposed-metric
   filing are in "How this was calculated" only (`stripFormulaBoilerplate`; the gathered-block note asks for
   the tag). Decision 3's definition finding and line are no longer applied.
6. **Gemini busy.** The planner and answer nodes retry three times over about 20 s (`patientRetryPolicy`,
   `ASK_PATIENT_RETRY_MS` 5 s then 15 s). A call sent on Flex that is busy on every chain model is re-sent once
   on the standard tier when the question's spend so far plus the call's estimate fits
   `ASK_QUESTION_BUDGET_CENTS` (15), at most `ASK_STANDARD_ESCALATIONS_MAX` (2) times (`ASK_FLEX_STANDARD_RETRY`
   = off disables it). The usage row records `tier: standard`, `escalatedFrom: flex`.
7. **Returns.** `fact_returns.refund_value_inr` is already ex-GST (it equals the order's net sales; the 18%
   `refund_tax_inr` is on top). The `ex_gst_refunds` convention says so in the answer ("refund values are
   ex-GST, like sales").


## Batch-2 fixes (founder, 5-Oct-2026; PilotStore, data to 1 Oct)

From the batch-2 judgement (`eval/ask-munim/runs/2026-10-05-batch2/judge-sonnet.md`, 7 of 10 exact). All in
code, after the last validate pass; no prompt change (the custom-formula note in the gathered block still asks
for the tag, which code now removes — a follow-up to align it with an eval). Tests: `ask-batch2.test.ts` (the
a03, a07, a10, a11, a12, a16, f03 and f06 transcripts — the old model drafts — replayed offline from
`test-fixtures/ask-batch2`, rows from the transcript or rebuilt with DuckDB by `build-fixtures.py`).

1. **Internal labels stay out of the owner's text.** No "(custom formula)" at all (supersedes batch-1 fix 5;
   the working section says "Custom formula, not a verified metric: …"). How the engine computed a figure
   ("via a two-stage rollup, which differs from the standard SKU dictionary metric", a table or column name)
   is cut when the clause carries no figure, the sentence when nothing in it is a figure; a sentence about a
   data gap is never cut (`owner-text.ts stripEngineNotes`). "Counted as" is built only from the code's
   plain-language readings (`READING_CHOICES`), never from the router's convention phrases (a11's came out
   garbled by the brand wording pass, a12's was an unchecked claim), and drops a grain the measure already
   names.
2. **Derived figures are the code's** (`derived-figures.ts repairDerivedFigures`). A share over a range of an
   hour series ("between 11 AM and 8 PM … 54%") is recomputed from the rows and replaced when off by more than
   its rounding (a11: 58.7%). A contributor's share of a change ("GoKwik checkout, accounting for 63% of the
   decrease") must be the investigation's own (`shareOfDelta`) and is replaced when it is not; f06's 63% is the
   investigation's 62.8% by sales channel (the judge's 61.4% splits by `fact_returns.source`). A weekly
   single-row metric (MAX over a Saturday-week table, e.g. `customer_cohorts.new_customers`) run over more than
   a week is the busiest week's value: a sentence stating it without "busiest / peak … week" goes (a16's 822 =
   the week ending 26 Sep, beside the month's 2,960).
3. **"This month" shifted, always said.** A formula over two whole months on a "this month" question reads as
   the last full month compared with the one before, with the reason (f03); an mtd window the data service
   shifted keeps its reason when a calendarMonths call over the same month ran beside it (`window-line.ts`).
   The next step put back after a removed action is never the comparison the answer already made: the first
   follow-up the brand's data can answer, else a settle-and-recheck step, and it goes in the prose, before the
   code-built lines (`capability-honesty.ts neutralClose`, `withClose`).
4. **Capability honesty.** Conversion words ("top-converting"), "stocked", a labelled action ("Operational
   advice: …", "Next step: …") and the verbs schedule / prep / launch / introduce are read; in a sentence with
   two actions only the clause on missing data goes (a10 keeps "introduce weekend offers").
5. **GoKwik returns.** PilotStore moved its gateway to GoKwik in early Aug 2026; refunds are made in GoKwik and
   Shopify only gets the `Refund_credited` tag (the last Shopify refund is 25 Aug; not a sync gap). The
   exporter's label "GoKwik tag" reads "GoKwik" (d2c exporter, and in Munim for older folders), and a returns
   answer for a brand whose capabilities note GoKwik refunds says the amount is the tagged order's value, not a
   recorded refund amount, dated when the order was last updated (`gokwikReturnsLine`; the capabilities parser
   keeps the exporter's `note`).


## Batch-3 fixes (founder, 5-Oct-2026; PilotStore, data to 1 Oct)

From the batch-3 judgement (`eval/ask-munim/runs/2026-10-05-batch3/judge-sonnet.md`, 5 of 10 exact). All in
code after the last validate pass, plus one deterministic query before the answer (2); no prompt change, no
model call. Tests: `ask-batch3.test.ts` (the a11, f03, f06, f08, f10, a16 and a17 transcripts, the old model
drafts, replayed offline from `test-fixtures/ask-batch3`, rows from the transcript or rebuilt with DuckDB by
`build-fixtures.py`).

1. **Derived shares and counts are the rows'.** A share stated for ONE row (an hour, or a breakdown label its
   clause names: "bottoming at 5 AM with just 10 orders (0.31% share)") is that row over the rows' total; a
   count of empty rows ("17 days recorded no refunds") is the series' zeros plus the slots it lacks
   (`derived-figures.ts repairRowShares`, `repairZeroCounts`). a11's shipped "2.11%" was batch-2's range
   repair taking 5 AM's share for the 3–6 AM range's; a share after a single hour named past the range is now
   the hour's. The review records each one as a finding "repaired in code" (`derivedFigureFindings`, added to
   finalize's shaping findings) — no paid revision pass is bought for a figure code puts right.
2. **A "which products / categories" question gets its breakdown** (`breakdown-fallback.ts`). In the compose
   node and in executeMetrics (a clean plan going to the answer), a "which / top … products|categories"
   question about sales with no result at that grain runs ONE query: `sales_sku_day.sku_net_sales` by
   `product_title` or `order_lines.category_sales` by `category`, over the question's window ("this month"
   with under 7 days = the last full month), ranked by change against the previous period
   (`topKByChange`, absolute, k 100, the whole previous month) when the question asks about change. Results
   holding only totals or a time series make way for it. If the draft names none of its rows, finalize
   writes the lead from them. "Not gathered in this pass", "ask again and I will fetch …" never reach the
   owner (`owner-text.ts FETCH_NOTE`).
3. **"This month" shifted is said first, and the months are named** (`window-line.ts windowShift`,
   `statedShiftRepair`): "October has 1 day of data, so this compares September with August." leads the
   answer; "this month" / "last month" in the prose and the table headers read "September" / "August"; a
   change ranking's Value / Prior columns are the two months.
4. **Mangled text guard before send** (`answer-guard.ts textGuard`): a sentence ending on a dangling word
   goes (and `unsupportedCauseRepair` no longer leaves "… was primarily." — the reason names the subject);
   duplicate table rows go, a bracketed alias counting as the label ("Instagram (ig)" = "ig"; the ranked-table
   repair matches it too, so it no longer adds the row twice); a ratio is never rupees (`answer-table.ts`: a
   growth / change ratio column reads as a percentage, "72.2%", any other ratio as a plain number); the
   ranked-table repair no longer writes "Added to the table, in ranking order: …" into the answer (logged
   instead; supersedes the round-4 line); "raw sum", "computed directly", "order line records" are engine
   words; "Counted as" is led by the router's measure only when it is a plain measure name (≤ 4 words, no
   "and / who / per …"), otherwise it carries the code's readings only (f08).
5. **Advice cites only the answer's figures** (`answer-guard.ts stripUngroundedAdvice`): an action naming a
   timing or amount that no fact sentence or table cell shows goes (f08 "14 to 21 days", a16 "within their
   first 30 days" of a cohort not 30 days old); a promised result is cut from its action (a17 "to recover up
   to ₹91.9K in lost sales"); an action on Munim's plumbing goes (f06 "review GoKwik return sync logs"). When
   no action is left, the neutral next step is put back, from a follow-up that names no figure the answer does
   not show (`groundedFollowUps`).
6. **Refunds across the GoKwik switch** (`owner-text.ts`). The d2c exporter now writes `since` on its
   GoKwik-noted returns metrics (the first GoKwik-gateway order or GoKwik-tagged return: 2026-08-05 for
   PilotStore); the capabilities parser keeps it. With it the returns line says "from 5 Aug 2026 … from then on
   returns are counted from the orders GoKwik tagged as refunded", is shown only when a returns window ends on
   or after that day, and adds that a change against a period before it is partly the change of source. A
   returns answer whose comparison crosses the switch loses any sentence explaining a fall by a cause, and a
   "why did returns drop" follow-up (`returnsCauseRepair`). Without `since` (an older export) the batch-2 line
   stands.
7. **Eval housekeeping.** f10's truth was stale: `fact_order_line` carries `utm_source` / `utm_medium` /
   `utm_campaign`. `checks/shopify_brand_truth.py` now computes f10 (sources by orders and net sales over the
   7 days ending on the latest data day; no-UTM share 0.83% for PilotStore) and the bank note in
   `questions/shopify-brand-40.jsonl` says so.

Not changed: f06's "dates from 17 September onward remain within the settling window" is the data service's
own `settling` flag on those rows (freshness `settling_from` 2026-09-17), so it stays; the judge read it as
unsupported. f10 lists "direct" (a `utm_source` value) among tagged sources; left as data.

## Batch-4 fixes (founder, 5-Oct-2026; PilotStore, data to 1 Oct)

From the batch-4 judgement (`eval/ask-munim/runs/2026-10-05-batch4/judge-sonnet.md`, 3 of 14 exact). Structural,
driven by the executed calls and the rows, never by word lists of products or answers; no prompt change, no model
call. Tests: `ask-batch4.test.ts` (s1, s2, s4, s5, s7, j3, j18, j5, j8, j14 and r1, the old drafts replayed offline
from `test-fixtures/ask-batch4`, rows from the transcript or rebuilt with DuckDB by `build-fixtures.py`).

1. **A phrase that names a set is totalled over every match** (`workflow-value-discovery.ts namesASet`,
   `buildSetDisclosure`). s1 "DIY block sets": the value search returns its 8 best-scoring names (the shortest score
   highest) and the answer-first path ran the top 5 (`AMBIGUOUS_SKU_CAP`) — 1 vs 6 units; 98 SKUs are named "DIY Block
   Set …" (681 vs 716). When every confident match contains the phrase, the values differ, and there are more than
   the per-candidate path shows (or the search stopped at its limit), the call keeps its shape with a `contains` on
   the name (the executor totals every match) plus one breakdown by the label column (`product_title` for `sku_name`:
   SKUs that share a product are one row). Finalize adds "Included: every product whose name contains … — all of them,
   not the closest matches by name. <metric> 681 (window; 5 products: …) vs 716 (…)." A few SKUs sharing one name
   (disc-02) keep the per-candidate answer.
2. **A ranked rate's minimum base scales with the data** (`metric-tool.ts volumeFloor`). For a long ranking (10+ rows)
   whose rows carry a rate over their base (a ratio's numerator / denominator, or a formula's pct / rate / share
   column beside its customers / orders column), the floor is the base at which the rows' pooled rate (the rarer of p
   and 1 − p) expects 2 events, capped at 30 (the small-base line's own minimum), never under 5 and never above the
   5th-largest base. PilotStore's repeat rate (~6% pooled) gives 30: j3 leads with DIY Shop 7/39, Greeting card 7/41,
   DIY 3D Bouquet 5/30, Bearista Cup 10/66, DIY Block Set TV 7/47; j18 with fur slipper 0/35, slipper 1/58, Hair
   Accessories 1/51, Keychain 4/180, Stationary 1/42. Everything that read `LOW_VOLUME_MIN` reads the result's floor
   (`lowVolumeRows().min`, `AnswerTable.minBase`): the LOW VOLUME prompt lines, the table's marks, the reading line
   (which now names the largest row beside a rate's floor), the winner check. Why the batch-3 table rule did not
   save j3: it did run, but with a floor of 5 — the model's "at least 5" counted as a stated minimum (so no lead
   repair) and `runnerUpRepair` read "DIY Block Set TV" inside "DIY Block Set TV - Under Mount Fuji" and stretched a
   two-item "followed by" list to 50 rows (a label inside a longer row's label is no mention now). In j18 the
   formula was ordered by its own base (`-total_customers`), so nothing was ranked by a rate; a formula ordered by
   its base now ranks by the first rate over that base (`answer-table.ts rateOverColumn`), and a % column is never
   read as a time-to-event ("one_time" is not a time). In the prose: a sentence ranking "with at least N" under the
   floor that names a row below it is replaced by the lead from the qualifying rows, with the largest row
   (`understatedMinimumRepair`); a sentence citing a low-volume row's own base or measure gets "X and Y rest on under
   30 … each (low volume)." (`lowVolumeMentionRepair`); a "followed by" list after the anchor's base (a ranking by
   size) is left as written.
3. **The reading is said, from the executed calls** (`reading-lines.ts`, one "Read as:" line each): a filter whose
   values are every value the column holds — the loaded store list for `store_id`, the known values otherwise —
   removed nothing (s2 "web channel" → `store_id = web`, the only store); two breakdowns of one split over one window
   (sales and customers by customer type) where the answer gives one share — both shares, each with its base (s4:
   8.0% of sales, 5.8% of customers, 183 of 3,165); rows that carry an entity's own date with no window on it (s5:
   "no window was put on the product launch date — the 13 rows run from 25 Dec 2025 to 27 Sep 2026"); a window a rule
   picked (s7, `peak-window.ts`: for "the peak / slowest day | week | fortnight in <month>", after execution, one query
   of the planned daily series over the whole month; the window with the highest (lowest) sum is the reading and
   every result over the planned window is re-run on it — 19–25 Aug, ₹3.65L, beside the best Monday–Sunday week,
   17–23 Aug, ₹3.47L).
4. **The comparison side** (`comparison-side.ts`). A ranked formula whose label's source column it filtered to
   non-null (`first_order_discount_code is_not_null`) runs once more with that filter turned to `is_null` — the null
   group is the baseline: "Baseline: with no discount code, spend per customer 60d is ₹573.67 (3,258 customers)."
   (j5; in the compose node and executeMetrics; not for a ranking by its own base). An RCA answer gets "Offsets: …
   moved against the rise." from the investigation's own scans: the contributors whose change runs against the
   total, at least 5% of it, readable names, the largest three (r1: DIY Block Set −₹10.6K, Bottle −₹8.6K, 700-1499
   −₹8.1K). DIY Pixel Characters (−₹7.4K) is not listed: the RCA scan keeps only the top 3 contributors by |delta|
   per dimension (rca-engine.ts, owned by the RCA workstream).
5. **The window line is the headline call's** (`window-line.ts headlineResult`): when the first sentence states a
   figure of a call with no window (all history), the line is "Window: all history, to <day>." and never another
   call's 30 days. j8's 30-day line came from the batch-3 breakdown fallback, which did not see that a pairs formula
   over `product_title` (`item_a` / `item_b`) holds product grain; `hasGrain` now reads a formula's `groupBy` and
   `pairs.item`, so the fallback (and its single-product table) no longer runs and the model's pairs table stays.
6. **"Anomalous" and "normal range" are traced like numbers** (`anomaly-label.ts`). The record: the gate's evidence
   and verdict, the RCA premise check, each secondary investigation's, and each declared driver's own check. A clause
   with such a label keeps it only when a check in the record ran on the metric whose executed figures the clause
   states, with a verdict that agrees; otherwise the label goes and the figures stay ("an anomalous 12.6% surge" → "a
   12.6% surge"). A kept label on a driver reads with its evidence: "Checked: Bills 955 against an expected 691
   (+38.2%, outside its normal range); Average Bill Value ₹435 against an expected ₹472.83 (−8%, within its normal
   range)." (r1: the labels were supported — the judge did not see the secondary investigation's driver checks.)
7. **Bucket labels come from the bucket edges** (`bucket-labels.ts`, applied in `normalizeDerivedQuery` to what is
   sent): a compute that is a chain of numeric conditions on one column with a literal text label per branch has
   each label rewritten from the interval its branch covers (its condition, the earlier branches, the step's `where`
   on that column), keeping the unit and currency the model wrote. j14's `else "181+ days"` after `<= 60` (with
   `> 30`) is sent as "61+ days" (12 customers: 9 at 61–180, 3 over 180). A label with no number is left alone.
8. **Eval driver**: `run-direct.mts --standard-for rca` (passed through `run-brand-eval.sh`) runs those bank
   categories on the standard Gemini tier (`runWithRequestTier`); the transcript records each question's tier.
   Batch-4's r2 / r3 failed three times with Flex busy on every chain model.

New code-built line prefixes (`Read as:`, `Included:`, `Baseline:`, `Offsets:`, `Checked:`) are in every
`CODE_LINE` list (owner-text, issue-check, settling-line, window-line, capability-honesty, answer-guard,
derived-figures). Tests pinned to the floor of 5 were moved deliberately: fix3 / fix5 J18 now lead with fur slipper
(0 of 35) instead of a tie row of twenty 1–17-customer categories; two synthetic tables read their computed floor.

Not changed: the static answer rule (j) in `answer-conventions.ts ROLES_ANSWER_RULE` still says "base under 5"; the
per-result LOW VOLUME / LOW-VOLUME ROWS lines give each result's own floor. Changing the prompt needs an eval run.

## The per-issue answer check (5-Oct-2026, `ASK_ISSUE_CHECK`: prod off, dev shadow)

A single yes/no "is this answer good" gate had no signal (AUC 0.65–0.71, 4-Oct). Asking TypeSafe Jev about each
issue separately does: AUC ≥ 0.93 on the wording, advice and cause issues, a sentence pointer right ~85% of the
time, 0.033¢ and ~0.45 s per answer (d2c `Claude outputs/ask-issue-checker/readout.md`, 83 saved PilotStore
answers). Numbers, rows and windows stay in code — Jev cannot do arithmetic.

- **Where:** the `issueCheck` node, after `finalize` (`graph.ts routeFinalize`; with the flag off the run goes
  `finalize → END`, exactly as before). Logic in `issue-check.ts`; the client and its per-process circuit breaker
  in `jev-client.ts` (ported from feat/jev-shadow-eval 597d8e47); the flag in `issue-check-config.ts` (kept out of
  `config.ts`, which another workstream owns this week).
- **One Jev request:** the question, the answer as numbered sentences (S1…Sn; each code-built line — `Window:`,
  `Convention:`, `Counted as:`, `Returns:`, `Settling:` — is one locked unit), a compact summary of the executed
  results (≤14 table rows, ≤12 chart points, each call's result and window, the store snapshot) and the brand's
  context (latest data day, the data it has and lacks, from `describeCapabilities`). Per issue: a `noul`
  (P present) with the catalogue's yes / no criteria and examples, and a `choice` over the sentence ids + "none".
- **Issues and thresholds** live in the versioned `issue-check.v1.json`, not in code: `internal_jargon` 0.80,
  `advice_missing_data` 0.80, `invented_specifics` 0.80, `generic_next_step` 0.85, `unsupported_cause` 0.95,
  `unsupported_settling` 0.60 (drop class); `rca_source_change` 0.60, `non_answer` 0.80, `window_shift_unstated`
  0.80 (revise class; the window shift is a backup to `window-line.ts`); `mislabel`, `mangled_text` 0.80 (logged
  only). Conservative starting points from the readout; tune them per issue from shadow data on at least two new
  judged batches, and bump `version`.
- **Modes.** `shadow` records every flag (issue, probability, sentence) on `result.review.issueCheck` and in the
  `issue-check` row of `ask_llm_usage` (its `thought_summary` holds the flags and every issue's score as JSON) and
  changes nothing. `drop` removes a flagged sentence only when p ≥ threshold, the pointer is ≥ `pointerMin` (0.6),
  it is not S1, it is not a code-built line, and every figure in it is also stated elsewhere (no figure is lost);
  a close that goes is replaced by `groundedClose`. `revise` drops, then makes ONE revision call (`issue-revise`;
  the flagged sentences with issue, probability, the definition and the fix, plus the executed results) and ONE
  Jev re-check of those issues (`issue-recheck`); the revision is taken only when none is left above its
  threshold, the code-built lines are unchanged and no new figure appeared — otherwise the dropped answer ships.
  Never a loop.
- **Skips** (recorded as `outcome: "skipped"` with the reason; the answer ships as finalize built it): refusal or
  capability answers (no ok result), board / alert / edit turns, a failed answer, past
  `ASK_QUESTION_BUDGET_CENTS`, within 5 s of `ASK_REQUEST_DEADLINE_MS` of request wall time, no
  `TYPESAFE_API_KEY`, the breaker open. The revision alone is skipped when spend + ~1.5¢ would pass the budget or
  less than 30 s is left.
- **Cost and latency per question:** check ~7.7k input tokens ≈ 0.033¢, ~0.45 s (Jev, input-priced at $0.042/M,
  priced in `llm-usage.ts` as `jev-*`). In `revise`, ~11% of answers need a revision (~1.25¢ on Flex + a
  re-check), ≈ 0.18¢ per question on average, +20–30 s on those answers. Shadow adds only the check.
- **Breaker:** a failed Jev call opens it for 30 s, doubling to 5 min; a zero-token `issue-check-failed` row is
  written; while it is open the check is skipped with no wait.
- **Env:** `ASK_ISSUE_CHECK` (off | shadow | drop | revise), `TYPESAFE_API_KEY` (Fly secret), `JEV_MODEL`
  (`jev-1.13.0`, pinned), `JEV_TIMEOUT_MS` (2000), `ASK_ISSUE_CHECK_REVISE_MODEL` (default `GEMINI_MODEL`).
  Dev: `fly.intelligence-dev.toml` sets `shadow`; prod does not set it (off).
- **Fixed at the source** (the code-made texts the checker flagged): the "Next, compare these figures with the
  same period last month…" close is now a follow-up question about the answer (`capability-honesty.ts
  neutralClose`; finalize uses `groundedClose`); the custom-formula note no longer asks the model for a
  "(custom formula)" tag (`derived-query.ts DERIVED_GATHERED_NOTE`, the planner rule and the tool descriptions);
  the anomaly gate's verdict reaches a brand owner in plain words ("Net Sales for 1 Sep – 30 Sep 2026 was within
  its normal range: ₹14.6L against an expected ₹12.0L …", `owner-text.ts plainGateVerdict`, every figure kept).
  Brand follow-ups use the brand's sales words (`salesWording`, `salesVocabulary` with the no-stores condition):
  "average bill value" reads "AOV" for a brand with no physical stores.
- **Settling line** (`settling-line.ts`, brand mode): when the prose says days are still settling and a window
  reaches the settling days (the 15 days ending on the latest data day), one code-built line is added with the
  brand's own refund-lag share, computed by the data service (a derived query over `fact_returns` joined to
  `fact_order`), never by the LLM: "Settling: orders from 17 Sep can still change — over the last 90 days, N% of
  refunds arrived within 15 days of the order." No line when the query fails or finds no refunds.
- **Data note** (`data-incident-note.ts`, 9-Oct-2026, `ASK_DATA_INCIDENT_NOTE`, default off): d2c's data
  incident register (gaps, partial pulls, spikes / drops the history does not explain) arrives as
  `data_incidents.json` beside capabilities.json; the data service serves the request's brand's rows at
  `GET /data/incidents` (`data-service/data_incidents.py`; a file naming another brand is ignored). With the flag
  on, the open incidents join the standing context one line each (`loadContextStep`, so the validator grounds
  their figures), and an answer whose executed window (main, comparison or step) AND tables overlap one ends with
  one code-built line from the register's own figures: "Data note: Sessions for 30 Sep–1 Oct are incomplete — 6
  of 24 hours were read on 30 Sep (suspected, not yet confirmed)." `Data note:` is in every `CODE_LINE` list.
  Tests: `data-incident-note.test.ts`, `graph-data-incident-note.test.ts` (flag off = byte-identical),
  `data-service/tests/test_data_incidents.py` (per brand).
- **Word lists stay** until shadow data has set the thresholds. The TODO list at the top of `issue-check.ts` names
  each one with the issue that replaces it (readout §8).
- **Tests:** `issue-check.test.ts` (Jev mocked; shadow / drop / revise, every skip, the breaker with a stubbed
  fetch), `ask-issue-sources.test.ts` (gate verdict, vocabulary, settling line with the data service mocked).

## B8: the accuracy-run misses (7-Oct-2026; PilotStore, data to 1 Oct)

From the 6/7-Oct accuracy run (arm A) and the fix-round regressions. Code handles facts and structure; meaning goes
to Jev rules. Replayed offline from the saved transcripts in `ask-b8-misses.test.ts` (fixtures in
`test-fixtures/b8-misses/`).

- **A column's declared reading** (J11): `ColumnDef.readAs` on a column whose everyday word has two readings
  (`product_facts.product_launch_date`, the rule `product_facts.sql` builds since the founder's 7-Oct-2026 decision: a
  launch is the title's first sale in the data we have, never the listing date and never a date before the data
  begins: "a product's launch date is the day its title first sold in the data we have, not the day it was listed (a
  re-listed title keeps that first sale's date); products that have never sold are not included"). Fix 2's
  listing-date-or-first-sale rule (7aa20ad7) and its never-sold launch rows are gone; `days_to_n_units` (B9) counts from
  the same first sale and no longer carries `launch_basis` / `first_sale_date` / `days_from_first_sale`. Any executed call that uses the column (a dimension, a filter, a row key, a windowed date column, a
  custom formula step) gets one "Read as:" line (`reading-lines.ts definitionReadingLine`).
- **The asked figure is in the prose** (J14, `asked-figure.ts`): the asked result is the reading's exact registered
  fit, else the first executed call. When it is one number (a scalar or a one-row formula), each of its figures must
  appear in the prose at its shown precision; a missing one is a review finding repaired in code (no paid pass), and
  finalize adds one sentence to the first paragraph ("Dormant repeat customers: total spend ₹67.1K.").
- **Asked what to do** (J18): the router reading gains `asksAction`. With it, the built answer table's first ranked
  rows of an entity the owner can act on are close evidence ("rows"), including a custom formula's and a lowest-first
  ranking's ("This week, look into fur slipper (0% of 35 total customers), …, the lowest three categories by repeat
  rate here."); the CLOSE line makes the close required; finalize adds it when the answer has no action
  (`close-context.ts tableClose`, `askedActionClose`). Not asked: unchanged.
- **The comparison asked** (J9): the router reading gains `comparison` (the two sides the question names), carried in
  the reading block to the planner and composer; `MetricDef.comparison` declares the sides a metric compares
  (`aov_with_category`: "orders with {anchor} against orders without {anchor}"); when both exist and differ in
  wording, a "Read as:" line states both (`comparisonReadingLine`). Whether they mean the same is Jev rule
  `comparison_mismatch` (planner route); a declined action is `action_declined` (answer route). Rulebook 2026-10-07.1.
- **Week labels** (batch-5 s1): a `week` / `week_ending` row whose Saturday is past the data's last day is relabelled
  with that day, the window's end is clamped, and every week the data's edge or the window's start cuts is listed on
  the result (`metric-tool.ts clampPartialWeeks` → `partialWeeks`), shown to the answer model as PARTIAL WEEK and said
  as "Read as: the week of 27 Sep – 1 Oct 2026 is partial, 5 of 7 days, as the data ends on 1 Oct 2026." Figures are
  untouched; the data service's Saturday rule (`virtual_dims/dates.py`) is unchanged.
- **s2 "web channel"**: the CHANNELS planning note's example (`fact_order.aov` with `sales_channel = Online Store`)
  is checked to be a valid call on the brand layer and to reach the planner, composer and agent prompts. No new
  channel dimension here (the order channel dimension is registered on `feat/composer-metrics`).
