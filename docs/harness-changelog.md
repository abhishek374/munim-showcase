# Harness changelog

Every change to the harness around Ask Munim's model calls, with what it was
measured against and what moved. The harness is five layers: control flow
(`graph.ts`), what the model sees (semantic layer, prompts, column values),
what it may do and how it is checked (executor, validator, card contract,
guards), how we learn (banks, judge, ledger), and which flags run where (Fly
`[env]`). A change that is not measured is not finished; a change whose eval
ran under different flags than prod measured a harness prod never ran.

Format: date · layer · change · measured against · result · commit/branch.

## 2026-10-09

- **What it may do / what the model sees · default comparison (`ASK_DEFAULT_COMPARISON`, off unless `on`) and metric gotchas (`ASK_METRIC_GOTCHAS`, off unless `on`).**
  A period answer whose question names no comparison gets one in the same units. Additive metrics are compared per day: 1 day against the 7 days before, 2–7 days against the 30 days before, longer windows against the previous period. Ratios are compared with the same ratio over that window. With a dimension, the comparison is per row.
  The rule is declared on the metric (`MetricDef.defaultComparison`, defaulting by spec kind) and built in code (`default-comparison.ts`, after named-day normalisation in `planner.ts`). The planner returns `comparison`: named | none | default. The executor computes per-day figures, shares and deltas (`attachSameUnitComparisons`).
  The gotchas flag prints a metric's own gotchas in the planner index and under its gathered result. A Jev rule, `period_without_comparison` (route planner, prompt false), was added to the rulebook.
  Measured against: 11 PilotStore questions (`questions/default-comparison-11.jsonl`), Sonnet judges. Prod flags scored 8/11 with 5/11 comparisons present; with the flags on, 11/11 with 11/11 present, same units, and the named comparison respected. Cost was 3.0¢ against 2.7¢ per question. Readout: `runs/2026-10-09-default-comparison/README.md`. `feat/ask-default-comparison`.

## 2026-10-05

- **How it is checked · per-issue answer check (`ASK_ISSUE_CHECK`: off | shadow | drop | revise; dev shadow, prod off).**
  One TypeSafe Jev request after finalize (`issueCheck` node, `issue-check.ts`, `jev-client.ts` with the circuit
  breaker from feat/jev-shadow-eval) scores the answer on nine issues plus two logged ones and points at the
  sentence; definitions and thresholds in `issue-check.v1.json`. Measured against: 83 saved PilotStore answers,
  offline (d2c `Claude outputs/ask-issue-checker/readout.md`): AUC ≥ 0.93 on the nine, pointer ~85%, 0.033¢ and
  0.45 s per answer. Not yet measured in Ask: shadow on dev first; thresholds are set from shadow data on two new
  judged batches before drop / revise. Same branch: the "Next, compare these figures" close, the custom-formula
  tag request and the anomaly gate's verdict wording fixed at source; brand follow-ups say AOV / orders; a
  settling claim carries the brand's refund-lag share. `feat/ask-issue-check`.
- **How it is checked / what the model sees · RCA key drivers, change points, regime-aware gate, dimension
  profile (four flags, each off unless `on`; dev on, prod off).** Design and evidence:
  `.agents/specs/rca-augmented-analytics.md` §12–§16, `eval/ask-munim/runs/2026-10-05-rca-known/README.md`.
  `ASK_RCA_KEY_DRIVERS`: each scan contributor of an additive metric carries its move against the rest
  (BigQuery's AI.KEY_DRIVERS unexpected difference); the scan keeps the top mover with the change and the
  top one against it; date attributes are not scanned except the weekday on whole-week windows (timing,
  never cause-eligible); a value at 90% of the scope makes its dimension non-discriminating; a contributor
  that leads only by size is not cause-eligible; orders borrows net sales' proxies; the Shopify order metrics
  open products inside the category that moved (`productProxies`) and the evidence states that line first.
  `ASK_RCA_CHANGE_POINTS`: a `locate` node in the RCA subgraph asks `POST /data/change-points` where the
  level shifted and compares either side of it. `ASK_GATE_REGIMES`: the gate measures "normal" only since
  the latest settled level shift (dense in-regime backtest; a trend-following and a last-7-days baseline
  join the candidates), recomputed per call. `ASK_RCA_DRIVER_PROFILE`: `POST /data/dimension-profile` per
  candidate dimension decides what the scan skips and what it scans first. No LLM call added by any of them.
  Measured against: no-LLM evidence checks on PilotStore (`checks/rca-evidence.sh`, `checks/gate-evidence.mts`)
  and three narrated questions, one run each, standard tier (Flex returned 503 all day), read by me, not
  Sonnet-judged. Result: the gate's band for a September week of orders ±61.3% → ±10.3% and the week is
  flagged; the July answer dates the change (9–17 Jul) with daily levels; the September answer went from
  "within its normal range" to naming the category and the product (Jigsaw Puzzle Chibi CP 90 → 2). One
  narrated run regressed in the answer-checking layer (a price-band label read as an untraceable amount, a
  stock-check advice stripped), fixed separately on `fix/check-false-positives`. Not done: unit fixtures for
  the flags-on paths, stage timing for `locate`, the Sonnet-judged bank. `feat/rca-augmented-analytics`.
- **How it is checked · the weekday baseline since the level change (founder decision, 6-Oct-2026; a
  published number moves).** `agg_trading_day.baseline_inr` (Ask's `v4_trading_day.baseline`, the board
  tiles' "vs baseline") drew its four same weekdays from before a jump to a new level: Friendship Day's
  window on PilotStore read ₹5.58L against a ₹2.67L baseline from June and early July, "+109%". Now a day's
  baseline is drawn only from days at its own level: `derived_sales.level_floors` locates each member's
  level changes with `change_points.detect` (the gate's and RCA's detector) and the one SQL partitions its
  window by the regime; while fewer than two same weekdays exist since a change it is the mean of the
  preceding seven days at that level, else NULL. Two new columns say which (`baseline_since`,
  `baseline_basis`). Measured against: PilotStore (floors 6 Mar and 17 Jul) — Friendship Day's window now
  reads ₹5.58L against ₹5.96L (−6.3%; the event measure says −2.3%), the round-6 week and Raksha Bandhan's
  window unchanged, 168 of 1,488 rows moved (the four weeks after each change), the SQL equals the pandas
  reference on every row; the legacy demo has no located change, so `data/v3/agg_trading_day.parquet` is
  republished with every existing value identical and only the two columns added (the manifest version
  moves with it). Tests: `test_level_floors.py`, `tests/baseline_reference.py`, `test_derived_sales.py`.
  The brand folders on dev hold the old column until their next build. `feat/rca-augmented-analytics`.
- **How it is checked · one idea of "normal" per answer (`ASK_GATE_REGIMES`; found in round 6, r1).** A
  second metric of a gated question, and every driver, went through the v1 weekday check while the primary
  went through the regime-aware gate: one answer called net sales "within its normal range" (expected
  ₹3.80L) and the same sales under another table "anomalous" (expected ₹3.27L, +27.1%), with orders "+38.2%,
  outside". With regimes on they are now judged by the gate too (`gateJudged`), and a component is held
  against the baseline the primary's backtest chose where it can be computed (`profile.preferBaseline`).
  Measured against the r1 window on PilotStore, no LLM: the second copy of net sales reads +9.4% within
  ±14.4%; orders 955 against 848 expected (+12.6%, within ±17.4%). Open: average order value keeps its own
  baseline (the 7-day one is not offered for a ratio) and reads 435 against 496, outside ±4.1%. Also:
  a verification whose filter matched no rows is "not tested", never refuted (a gate pick's merged
  spelling, "DIY kit", matched nothing as an exact filter and read 0 → 0); and `investigationDigest` gives a
  checking prompt the investigation without the gate's full row table (r1: 327k characters → 33k, 464 rows
  → 12, every flagged row kept) — for design review to adopt. `rca-digest.test.ts`,
  `test_anomaly_gate_regimes.py`. `feat/rca-augmented-analytics`.
- **How it is checked · event effects (`ASK_RCA_EVENTS`, off unless `on`; off everywhere until a narrated
  run).** What a dated event did to a metric, measured against the days around it instead of the period
  before: a named occasion (the calendar's pre/post days are only the range searched; the effect is taken
  on the days that stood out), something that began on a date the question gives, or a period. The
  reference never crosses a level shift or another occasion's days; the band comes from the reference days'
  own spread; the verdict is lift, drop, no-measurable-effect or cannot-tell, with what else was near. A
  question about an event's effect is investigated whatever the gate says and the scan compares the event's
  days with its reference days; other investigations get the occasions near their window measured. No LLM
  call; one or two data-service calls per event. Measured against: `test_event_effect.py` (23 cases),
  `rca-events.test.ts` (10), `rca-parity.test.ts` unchanged with the flag off, and the no-LLM evidence check
  on PilotStore — GoKwik checkout from 5 Aug reads no measurable effect on orders (+4.0%, band ±18.4%; the
  naive before/after is about +33%), Friendship Day and Raksha Bandhan no measurable effect, Christmas 2025
  above expected but indicative, Diwali 2025 cannot tell, Google free listings from 16 Sep above expected
  (+27.9%, band ±21.1%). Narrated on 6-Oct (three questions, then one re-run; 47.61 cents): the first round
  showed the GoKwik question routed as a comparison and never measured, and Friendship Day measured on a
  series filtered to the occasion's own days; both fixed (an event question is a causal turn; the measure
  drops a calendar filter), after which the GoKwik answer says +4.0% over 28 days is within normal
  variation. Not done: a narrated re-run of Friendship Day, events derived from the data (launches,
  restocks, price steps), fixtures in `rca-test-world.ts`. `feat/rca-augmented-analytics`.
- **How it is checked · the lever block (`ASK_RCA_LEVERS`, off unless `on`; dev on, prod off).** For the
  product the drill names, RCA measures price per unit, availability from sales and demand by source over
  the two windows (stock and landing sessions where the brand has them) and decides a reading in code:
  launched, stopped-selling, price-moved, one-source-fell, demand-fell-everywhere or no-clear-lever. Four
  to six executor calls, no LLM call. Measured against: `rca-levers.test.ts` (nine cases) and the no-LLM
  evidence check on PilotStore — September reads Jigsaw Puzzle Chibi CP as stopped-selling (price 335 → 334,
  sold on 6 of 7 days → 1 of 7, every source to zero together), the founder's known stock-out; July reads
  the DIY kit lead as a launch on 17 Jul. No narrated run yet. `feat/rca-augmented-analytics`.
- **How it is checked · driver checks follow the question's dates (unconditional fix).** `checkDrivers`
  measured every driver over the latest n days whatever the investigated window was, so a July question
  asked in October measured September and could rule the real driver out. Drivers now use the investigated
  windows whenever they are concrete dates; a relative "last n days" question is unchanged. Measured
  against: `rca-parity.test.ts` — fixture re-recorded, only `explicit-date-b6` changed, in its executor
  calls. Also unconditional and additive: `DimensionScan.offsets` (the two largest contributors moving
  against the total, for the answer layer's "Offsets:" line). `feat/rca-augmented-analytics`.

## 2026-10-04

- **What the model sees · first-order category is the highest-TOTAL category (founder decision).**
  customer_facts.first_order_category goes back to the category with the highest summed net sales across
  the first order's lines (ties by name), reverting ac91e9e5's largest-single-line rule; everything else
  ac91e9e5 did stays. Gotcha, column meaning, RATE BASIS prompt line and retrieval gold reworded; data/v3
  customer_facts rebuilt (1,840 of 45,000 customers move back, file byte-identical to the 478bc096 build);
  golden re-pin d55c3e87 reverted (Bags & Totes 1205). Measured against: fresh DuckDB SQL from raw
  sales_line + dim_sku reproduces all eight golden categories. Ask not re-run. `fix/stale-tests`.

## 2026-10-03

- **Control flow / what the model sees / how it is checked · Ask v2 roles (`ASK_ROLES`, off unless `on`; workstream C).**
  The router's one call also returns the reading, the registered fit (candidates by code search over a knowledge
  graph) and the difficulty; a near / none fit goes to the metric composer (an agent loop over the existing
  custom-metric machinery with on-demand tools and its own budgets); a custom-formula edit runs from code; the
  planner gets a shorter prompt (PilotStore 131,352 → 78,283 characters static); answer rule 20 (as-of, elapsed days,
  default windows, rate bases, no invented thresholds, two driver senses). Always on: stale-error routing, the finish
  guard reads custom-query rows, per-engine rejection caps, orderBy re-shaped, every gathered row cell grounds a
  figure, subset-rate breakdowns keep zero-numerator groups (goldens: restock_rate by sku, session_to_view_rate by
  page_type). Off: every prompt byte-identical in both modes. Measured against: the PilotStore join bank on the
  folder's own window (`runs/2026-10-03-ask-v2/README.md`): J3, J8, J14, jn02 exact (J3 was wrong in all earlier
  rounds); J1 / J17 / J18 / J20 right but for a stated-convention or definitional gap; J9, J13 partial; spot checks
  J2, J5, J6, jn01-ag unchanged or exact. 138.6¢ metered. Sonnet judges pending (`judge-args.json`). `feat/ask-roles`.

## 2026-10-02

- **What it may do / what the model sees · PilotStore join-bank fixes.** Derived queries keep a shared
  join key once (USING), treat `{name: x, expr: x}` as a no-op, make a join that filters the column it
  brings in inner, and refuse a product key on customer_facts / order_facts with the real path;
  customer_facts takes the largest LINE's category (as documented; data/v3 rebuilt, 1,840 of 45,000
  move); `customer_facts.repeat_rate` (lifetime) is the default repeat rate; sales_line joins
  order_facts on txn_id; drivers of a change rank by topKByChange (planner rule); value discovery
  resolves known aliases (instagram → ig) and otherwise tells the answer the value was NOT FOUND;
  rate bases under 30 are "too small to rank"; median/average breakdowns carry each group's count.
  Planner prompt +1.8K chars, answer/semantic context +2.2K, both modes. Measured against: round 1 of
  the join bank, re-running only j2/j3/j6/j17/j18 and the six 503s
  (`runs/2026-10-02-join-bank-r2/README.md`): J2, J17 and jn01-ag match the truth; J18 now on lifetime
  rates; J3's own query matches the truth after `fdd8149d` (its transcript predates it); J5, J6 503'd
  three times. 48.93¢ metered. `fix/join-bank`.

- **What it may do · custom formulas and free-form joins (`ASK_DERIVED_QUERIES`,
  on unless `off`).** A `derived` call (planner) / `run_custom_query` tool
  (agent): named steps with joins between facts, semi/anti-joins with no cap,
  order sequence, conditional measures, ratios as columns — compiled by the
  data service (`derived_query.py`, spec kind `derived`) to one guarded,
  read-only statement; labelled "not a verified metric" (finalize adds the
  line if the answer did not) and filed in `rawspec_gap`. Planner prompt
  +4.5K chars in both modes; agent tool list +1 tool. Measured against: the
  9 failing PilotStore probes, once each (`runs/2026-10-02-custom-joins/README.md`):
  before 0 exact / 2 partial / 7 fail-or-no-answer, after 7 exact or within
  definition / 2 partial (own read; Sonnet judges pending). $0.43 for the
  re-test. `feat/custom-metrics-joins`.
- **Control flow · try harder before "not available" (`ASK_AGENT_ON_UNAVAILABLE`,
  on unless `off`).** A settled workflow answer that marks a contract item
  not_available goes to the agent once (`unavailableHandoff`, entry
  `unavailable`), two attempts in all. Offline: graph-agent-unavailable.test.ts.
  Not triggered live in the re-test (the planner now computes those questions
  itself). `feat/custom-metrics-joins`.

## 2026-09-15

- **Control flow · RCA parity: the agent's run_investigation uses the
  workflow's RCA entry point.** It called `runRcaInvestigation(…, { steer:
  false })`, so ASK_RCA_STEER never applied on the agent path. It now calls
  `invokeRcaGraph` (what the rca node calls) with `steer: ASK_RCA_STEER` and
  the gate handed over as before (the deviation route still marks findings
  not cause-eligible); the not-an-anomaly build inside anomaly_check stays
  unsteered, as the workflow's anomalyTriage builds it. The subgraph's LLM
  usage now reaches graph state through agentTools, and the trace row carries
  the rca node's outcome/gate note (`investigationNoteOf`, moved to
  call-trace.ts). ASK_RCA_STEER off: the same call as before. Offline:
  agent-engine.test.ts. Measured against: pending (the three-way architecture
  test). `feat/ask-router`.
- **Control flow · the router step, behind `ASK_ROUTER` (default off).** A
  flash-lite label call (prompt v2 + `edit_previous`, one prompt shared with
  `probe:router` in `router-prompt.ts`) runs beside loadContext and joins at a
  `dispatch` node. Two keys for every change: edit_previous AND a code guard
  (the previous answer's calls cover every metric, value, entity and window in
  the message) skip the planner and re-execute `lastMetricCalls`, with an
  answer/validator net that re-plans once on a wrong skip; needs_new_data AND
  a rejected first plan go straight to the agent (entry "router"); why /
  comparison OR-ed into the causal / comparison decisions; board_edit / pulse
  logged. Flag off: the graph is byte-for-byte the pre-router graph (first
  diagram in ask-graph.md unchanged). Offline only: router.test.ts,
  graph-router.test.ts. Measured against: pending (enhanced test —
  `card-edits-25.jsonl` with ASK_ROUTER=on vs off, plus the 25-question
  `route-` bucket). `feat/ask-router`.
- **What the model sees · a card-scoped ask's figures reach the agent loop
  (agent parity 4/4).** Traced first: routes/ask.ts folds the CARD NUMBERS
  block into `contextBlock` (read by the answer step) and sets
  `options.cardNumbers` (read by the validator); the loop's first user turn
  read neither — only durable memory, summary, active context and the
  reference block. It now carries the same block verbatim, labelled as the
  card's figures ("the card this question is about" when the ref names one
  card or tile; "the board in context", background only, for a whole board),
  before the question; a subject card also grounds `set_contract`, a board
  does not; the ledger sizes it as its own `cardNumbers` part. Per-question,
  never in the cached prefix. Tile refreshes still never enter the loop
  (routeEngine, now tested with a card in context). Offline:
  agent-engine.test.ts, graph.test.ts. Measured against: pending (agent eval
  on integrate/ask-next). `feat/agent-parity`.
- **How we learn · the agent turn joins the C8b/C9 ledger (agent parity
  3/4).** `NODE_GEN_CONFIG.agent` at the values the turn already sent inline
  (`thinkingConfig: { includeThoughts: true }`, no output cap), read at the
  call site; a log-only `agent` budget, 24,000 tokens per turn (observed
  ~11–20K, 11.3K average; `ASK_BUDGET_AGENT` overrides via the existing
  rule); and every agent turn's `ask_llm_usage` row now carries
  `context_sizes` (staticPrefix, preamble, recovery, history, question,
  transcript, toolReplies — tool traffic counted as its JSON, which
  `contentsCharLength` would miss), `est_input_tokens` and `over_budget`,
  exactly as planner/answer write them. No request change. Offline:
  agent-engine.test.ts (config sent, sizes, over-budget flag),
  config.test.ts (budget default + override, gen config pinned). Measured
  against: pending (agent eval on integrate/ask-next). `feat/agent-parity`.
- **What it may do · the agent's anomaly_check runs the v2 gate (agent
  parity 2/4).** With `ASK_GATE_V2=on`, `anomaly_check` calls the same
  `evaluateGate` the workflow's anomalyGate node calls (profile → slices →
  evidence → rules triage → route under `ASK_GATE_RCA_POLICY` and the
  always-investigate overrides); rules triage only, no LLM slice ranking or
  LLM triage inside the loop. The reply is compact: verdict, scope
  observed/expected/deviation, the decision band (`noiseBandPct`), flagged
  slices, the route and a `next` derived from the route. The outcome lands
  on graph state (`gate`) so the answer node's localized contract and
  fallbacks apply; a route-to-answer verdict builds the not-an-anomaly
  investigation as anomalyTriage does, and `run_investigation` is refused
  for it; otherwise `run_investigation` hands the gate to the RCA engine, so
  a `deviation` route marks the findings not cause-eligible. Prompt step 4
  now follows the verdict (normal → finish, localized → name the slices,
  anomaly → investigate). Flag off: v1 `computeAnomalyCheck`, unchanged.
  Offline: agent-engine.test.ts (flag on/off, normal, localized, deviation),
  graph.test.ts (gate on state → localized contract). Workflow engine
  untouched. Measured against: pending (agent eval on integrate/ask-next).
  `feat/agent-parity`.
- **What the model sees · S3 table fields reach the agent loop (agent
  parity 1/4).** The planner and the answer node read `alwaysFilter` /
  `gotchas` / `sampleQuestions` (and metric `gotchas`); the agent loop read
  none of them. `describe_table` now returns all four as plain fields (the
  always-filter also survives transcript compaction); the table index line
  carries the always-filter's own clause (`· ALWAYS FILTER: is_current =
  true`) and a bare `(!gotchas)` marker, plus one RULES line telling the
  model to honour the filter and read the gotchas before querying. Static
  prefix +391 chars of flags + one rule line (~160 tokens, cached rate);
  deterministic, no reordering. Offline: agent-engine.test.ts (three S3
  cases). Workflow engine untouched. Measured against: pending (agent eval
  on integrate/ask-next). `feat/agent-parity`.
- **Control flow · recovery route to the agent loop (B4 as a route).**
  `ASK_AGENT_RECOVERY`, default on (`off` = ablation): when the one bounded
  replan is spent and the executor still rejects the plan, `routeExecute`
  sends the run to the `agent` node seeded with the ledger and the executor's
  reasons, never for a tile plan; `AskResult.agent.entry = "recovery"`. The
  workflow stays the default. Offline only so far: graph.test.ts (route on,
  route off, tile plan), config.test.ts, agent-engine.test.ts (the seed),
  diagram regenerated. Measured against: pending — the replan-heavy bank plus
  the two section-T additions (mobile weekly-trend recovery, stock-out SKUs
  "where"), after `integrate/ask-final` lands. `feat/agent-recovery-route`.
- **What the model sees · agent loop cost levers.** Explicit Gemini cache of
  the loop's static prefix (`ASK_AGENT_CACHE`, 7,664 tokens, 60-min TTL) and
  compaction of earlier tool replies in the resent transcript
  (`ASK_AGENT_COMPACT`), both default on; a `flash-lite` price row. Measured
  on latency-10, one server, one repeat (agent engine behind
  `x-ask-engine: agent`, not the default): 3.30¢ → 2.46¢, cached share 38% →
  58% with the prefix cached on every turn, same stops and figures. The loop
  on `gemini-3.5-flash-lite`: 1.67¢ and a 44 s median but 4 validator
  findings and less pivoting on rejected calls — not the default.
  `eval/ask-munim/runs/2026-09-14-agent-engine/report.md` pass 3,
  `feat/ask-agent-engine` 6386db8f / 4ce9ae8e.
- **Ask harness · anomaly gate v2.** A gate in front of RCA for causal
  questions: metric kind (level / flow / ratio), a baseline race (backtested
  per metric, the winner sets the noise band), statistical tests chosen by
  metric type, multi-level slices, and an LLM slice ranking + triage that can
  only cite evidence rows. Behind `ASK_GATE_V2`, default off;
  `ASK_GATE_RCA_POLICY` defaults to `strict`. Measured against the backtest
  in `eval/ask-munim/runs/2026-09-14-anomaly-gate-v2/` and the 10-question
  gate bank. Round 1 was judged 4.5/10 with the gate on (strict) against
  8.5/10 with it off; round 2 fixes pending; the final measurement is on
  `integrate/ask-final`. `feat/anomaly-gate-v2`.
- **What the model sees · S3 second pass, seven more tables.** `alwaysFilter`
  / `gotchas` / `sampleQuestions` on v4_inventory_current, order_lines,
  hourly_billing, customer_cohorts, sku_weekly_sales, fact_returns and
  native_session_funnel_hourly (15 of 30 tables now carry them). Every line
  was measured first with `scripts/profile_table.py` + DuckDB, not recalled:
  the returns ledger's last day holds ~340 rows against ~40 (latency clamp),
  hourly NETWORK rollup rows double any self-summed total, the funnel's three
  segment_types each partition all sessions (summing across them triples),
  inventory-current has no date and includes store 'web' (₹3.19Cr of ₹23.7Cr),
  the two weekly tables return one row for `lastNDays: 7`. Planner prompt
  25,096 → 26,467 tokens (+1,371, all static prefix; total S3 cost +2,318 =
  +9.6%, billed at the 25% cached rate). Typecheck, check:layers and the
  schema-reading suites pass; rca-engine.test.ts has two failures that
  pre-exist on origin/dev's own schema (conversion_rate tier, net_sales
  cannotCheck 'Footfall'). `feat/s3-second-pass`.
- **How it is checked · four internal-consistency checks (C6).** The validator
  now also asks whether the answer agrees with ITSELF and with the plan, which
  the grounding checks cannot see: a labelled Total row that is not the total
  of the rows shown; a share column on an exhaustive table that does not add to
  100; a figure stated as an average that is the unweighted mean of a per-entity
  ratio column whose weighted figure differs; and a figure attributed to a store
  no metric call this turn grouped by or filtered on. Four new exported
  functions, one call site (`runConsistencyChecks`), no existing signature
  changed. Measured with 30 new unit tests (`answer-validator.test.ts` 64 → 94)
  and an LLM-free replay (`eval/ask-munim/checks/validator-replay.mts`) over
  237 recorded answers in all 15 of the 10-Sep and 15-Sep run directories:
  **0 new findings, 0 false positives**, with a mutation probe confirming the
  checks fire on 58 of 89 eligible answers once the defect is injected. The one
  firing found on the way (root-05, winner-B) was a mixed-grain table — two
  channel rows that ARE the total, then five stores inside one of them — and
  produced the `rowsPartitionTheTotal` guard. Full table:
  `eval/ask-munim/checks/results/validator-replay-2026-09-15.md`.
  `feat/c6-validate-checks`.
- **What the model sees · answer prompt static-first (C1).** `buildSystemPrompt`
  puts every static block before any per-question block; positional wording
  in the rules rewritten. Measured with `prompt:anatomy` and `probe:cache`
  (three different questions in a row). Static head 2,453 → 7,669 tokens
  (8,950 with the TTL snapshot); cached tokens 0 → 8,113 (77%) → 8,142 (48%)
  against a 7% ledger baseline. ≈0.18¢ off every answer and revise call.
  `feat/router-probe` c1d1a127.
- **How it is checked · one displayed-precision tolerance (C5).**
  `isGrounded`, `isDerivedPercent`, `reconcilesRowLocal` use
  `displayTolerance` (half a displayed unit) instead of flat 2% / 5%.
  Measured with unit tests pinning the three 10-Sep escapes (33,048 for
  33,173; +123% for +205%; ₹1.78Cr for ₹17.84Cr) plus a 13-question live
  probe (`_c5-probe.jsonl`, ledger env `exp-D-c1c5`, prod flags). c1d1a127.
- **Control flow · loadContext reads in parallel.** Store list and snapshot
  were awaited one after the other; now `Promise.all`. 0.8 s per answer on
  the 10-Sep runs was the ceiling of the gain. 4fc9279c.
- **How we learn · graph diagram from code.** `graph:draw` renders the
  compiled StateGraph to `docs/features/ask-graph.md`; `graph-diagram.test.ts`
  fails when stale; `--transcript` / `--stages` overlay one question's path.
  4fc9279c.
- **How it is checked · group sums are derivable (C5 follow-up).** The
  tolerance change's first live run flagged correct per-store 8-week totals;
  `parseGatheredStructure` now keeps per-entity, per-column sums over a
  dimensioned result and `deriveFigure` checks them as unary aggregates only
  (in the pair pool they widened the coincidence space: ₹5.26Cr for a true
  ₹5.06Cr matched 57.8M − 5.2M). Re-probe on cal-02: five wrong crore/lakh
  figures in the first draft, all caught, final answer correct with zero
  residual. 19451ee6.
- **Claude Code harness · worktree setup script (D3).** `scripts/worktree-setup.sh`
  installs inside the worktree, builds libs, and proves the main checkout has
  no symlink pointing into `.claude/worktrees/`; `--check` runs the scan alone.
  First scan: 68 poisoned links in the main web `node_modules` (the known
  6-Sep state). aa0ebd8c.
- **Claude Code harness · skills into the repo (S1, S2, S4).** The four Munim
  how-to skills moved from `~/.claude/skills` into `.claude/skills/` (versioned,
  loaded in every session and worktree); feature-modules, new-business-app and
  demo-first-delivery moved from `.agents/skills`; the two older git skills
  deleted (rules restated in `.agents/memory/git-squash-divergence.md`); new
  `munim-profile-table` + `scripts/profile_table.py` profile any v3 table on
  DuckDB before onboarding. Benefit: the knowledge agents need to change a
  metric, a table or a tile ships with the code instead of one machine.
- **What the model sees · interview fields on the semantic layer (S3).**
  `TableDef` gains `alwaysFilter`, `gotchas`, `sampleQuestions` (and `MetricDef`
  `gotchas`), rendered into the planner's semantic index, the answer node's
  semantic block and SEMANTIC.md. Seeded on the eight tables whose traps were
  already known (products' non-unique names and is_current, the snapshot
  series, the aggregate-first layer rule, web-event sources and devices, the
  festival calendar, order-line dates and HAVING, the synthetic fresh-customer
  cutoff, sales_line's weight). Measured with `prompt:anatomy`: planner prompt
  24,149 → 25,096 tokens (+947, all in the static, cached prefix).
- **Which flags run where · guard hooks (D1).** `.claude/hooks/guard-shell.mjs`
  on every Bash / PowerShell call: no `git add -A`, no broad vitest reaching
  the api-server (live Neon), no hand `fly deploy` to the prod apps.
- **Decision · checkpointer stays off** (tracker row 315): the implementation is
  write-behind, so off costs nothing; enable on dev first when replay is wanted.
- **Decision · design review stays on** (A2 closed, C3 dropped): it fires only on
  attachable board/pulse cards, causal and comparison answers (41 of 139 in
  the 10-Sep bank), ≈0.26¢ and 5–9 s each.
- **How we learn · per-question context sizes on the usage ledger (C8b).**
  `ask_llm_usage` gains `context_sizes` (jsonb — character length of each
  per-question prompt part: planner's `semanticIndex`/`memory`/
  `retryFeedback`/`history`/`question`; answer/revise's `dataSnapshot`/
  `semanticContext`/`gathered`/`memory`/`summary`/`activeContext`/
  `contextBlock`/`plannerBlock`/`question`/`tablesInPlan`; design review's
  `question`/`gathered`/`answer` plus `card` or `investigation`/`table`/
  `chart`) and `promptChars`. Measured with `graph.test.ts`,
  `config.test.ts` and `context-trim.test.ts` (60 tests) plus a full
  typecheck: no prompt byte moved — every size is read off the same strings
  each node already built (reusing the side-effect-free
  `scripts/prompt-anatomy.ts` pattern of recomputing a pure prompt-part
  function purely to size it), never a second, different computation.
  `feat/c9-node-budgets`.
- **Control flow · per-node input-token budgets, log-only (C9).** Each
  LLM-calling node estimates input tokens (`promptChars / 3.5`) before its
  call and compares against a generous per-node budget in `config.ts`
  (`ASK_NODE_INPUT_BUDGET`, override via `ASK_BUDGET_<NODE>`); over budget
  only warns and sets `ask_llm_usage.over_budget` — nothing is trimmed or
  blocked. The trimming order for when it eventually is (oldest history,
  then gathered rows beyond a per-table cap, then memory) is a pure,
  unit-tested function (`context-trim.ts`) gated by `ASK_BUDGET_TRIM`
  (default off) but not yet wired to anything, so the flag is a no-op today.
  `maxOutputTokens`/`thinkingConfig` per node (previously scattered across
  planner.ts/pipeline-steps.ts/graph.ts) are centralised in `config.ts`
  `NODE_GEN_CONFIG` at exactly their prior values, pinned by `config.test.ts`.
  Measured: typecheck clean, the same 60 tests as C8b above pass, no default
  budget fires on any observed prompt size (planner ≤26.5K static+dynamic,
  answer 10–35K, both well under their 60K/80K budgets). `feat/c9-node-budgets`.

## 2026-09-14

- **Which flags run where · design review on by default.** `ASK_DESIGN_REVIEW`
  had been opt-in since 27-Aug and set only in the eval recipe, so prod and dev
  ran seven weeks without the node while every eval had it on. Code default
  flipped to on (`off` = ablation), both Fly configs restate it,
  `config.test.ts` pins it, eval skill starts from prod's `[env]`. Measured:
  none needed — this restored the harness the 10-Sep evals had measured.
  dev 842bde0e / 388d1904.
- **What the model sees · answer prompt no longer loads all 30 tables (C7).**
  An empty `plan.tables` pulled the whole semantic layer (24,543 tokens, a 33K
  prompt); now the executed calls' tables. Measured with `prompt:anatomy`.
  `feat/router-probe` 6a43dc5c.
- **How we learn · prompt anatomy and router probe (C8).** `prompt:anatomy`
  (planner 24,149 tokens: index 13,447, rules 6,735, guidelines 1,576) and
  `probe:router` (107 bank questions; flash-lite 0 real errors with prompt
  v2, 1.1 s, ≈0.06¢). Verdict recorded in
  `eval/ask-munim/checks/results/router-probe-2026-09-14.md`: routing is not a
  cost lever (planner 0.76¢ → 0.56–0.78¢); it pays through the discovery route.
  6a43dc5c, 4fc9279c.

## 2026-09-10

- **How it is checked · verifiable arithmetic, calendar months, week grain,
  card-prose guard, planner transient retry.** Gap-fixes bank (24 q, flash,
  design review on): checker 22/24, revise rate 51% → 26%, 3.12¢ → 2.48¢,
  median 52 s → 30 s. `eval/ask-munim/runs/2026-09-10-gapfix/report.md`.
  Note: measured with design review on, which prod did not run until 14-Sep.
- **Which model · planner + answer on pinned gemini-3.6-flash.** Routing
  experiment A/B/C: Pro planner 9.0 pts / 4.29¢ / 88 s vs flash 7.5 pts /
  2.19¢ / 38 s vs routed 9.0 / 2.56¢ / 46 s; flash chosen, prod + dev secrets
  pinned. `eval/ask-munim/runs/2026-09-10-routing`.
