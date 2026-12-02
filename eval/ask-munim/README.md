# Ask Munim eval

Tests the *product's* Ask Munim feature — the real `/api/ask` endpoint on a
running local API server — not a standalone prompt. Two independent agents:

- **generator** (`skills/generator/SKILL.md`) drives a conversation against
  the live API: asks a seed question from the bank, then chains
  `followUpDepth` real follow-ups (each drawn from the previous turn's own
  `followUps[0]`, never invented, always carrying the real `threadId`), and
  records the full multi-turn transcript.
- **evaluator** (`skills/evaluator/SKILL.md`) reads a transcript cold — no
  access to the generator's reasoning — and scores it against a rubric,
  independently, the way a real user unfamiliar with the internals would
  judge whether the answer was actually useful.

Kept as two separate agents on purpose: the generator has no incentive to
grade itself charitably, and the evaluator has no visibility into what the
generator was "trying" to prove.

## Folder contract

```
questions/bank.jsonl      — the test bank. One question per line, see below.
skills/generator/SKILL.md — generator agent instructions (prompt source of truth)
skills/evaluator/SKILL.md — evaluator agent instructions + rubric (prompt source of truth)
runs/<timestamp>-<model>/ — one folder per eval run
  transcripts/<question-id>.json   — what was asked, what came back, both turns
  verdicts/<question-id>.json      — the evaluator's score + reasoning per question
  summary.json                     — pass/fail counts, category breakdown
run-eval.workflow.js      — the Workflow script that pipelines bank → generator → evaluator
```

**Run output stays local; a run commits its readout only (Abhishek,
28-Sep-2026).** The readout is the Markdown in the run folder — `README.md`
or `report.md`: what was asked, what changed, the counts, the misses worth
reading, the spend. Everything else a run writes (`transcripts/`,
`verdicts/`, `generation.json`, `summary.json`, `results.csv`) stays on the
disk of whoever ran it. `.gitignore` ignores it (`eval/*/runs/**` except
`*.md`) and `.claude/hooks/guard-shell.mjs` refuses `git add -f` on those
paths, so there is no judgment call left to make. If a finding needs one
exact answer preserved, quote it in the readout.

Why: the 28-Aug rule here ("summary tier always, transcripts a judgment
call") was a guideline with nothing behind it, and it was not followed. By
28-Sep the run folders were 1,402 of the repo's 2,960 tracked files (20 MB),
and three PRs in a row carried 59, 65 and 116 files of run output. They
were removed from git that day; the readouts stayed.

The scripts below still read `runs/<id>/…` from disk, so they work on any
run you made or restored. To get the removed output of an older run back
into your working tree (it comes back ignored, not staged):

```bash
git restore --source=prod-2026-09-28-0350-bca602b --worktree -- eval/ask-munim/runs/<run-folder>
```

Commit `questions/*.jsonl` and the two `SKILL.md` files; that's the part
meant to evolve deliberately and be reviewed like code.

## Question bank format

One JSON object per line in `questions/bank.jsonl`:

```json
{"id": "num-01", "category": "numbers", "question": "How did the network trade on the most recent day?", "ctx": null, "expectFollowUp": true, "notes": "baseline sanity check"}
```

- `category` — one of `numbers`, `root-cause`, `create-pulse`, `create-board`.
- `ctx` — `null`, or `{"kind": "pulse"|"board"|"tile"|"new-board", "label": "..."}` to match
  how the real app carries context (see `MsgContext` in `artifacts/web/src/features/ask/api.ts`).
- `expectFollowUp` — when `true` (the default expectation for this bank — see
  the product requirement this exists to catch), the generator must drive one
  real follow-up and the evaluator scores it too, not just the seed answer.

## Running it

The Workflow tool has no filesystem access, so a human (or the invoking
session) reads the current skill files and bank first, then passes them in
as `args` — this is what keeps "skills evolve over time" real: edit the
`.md` files, next run picks up the new prompt automatically, no code change.

```
1. Read questions/bank.jsonl, skills/generator/SKILL.md, skills/evaluator/SKILL.md,
   and run-eval.workflow.js's own content.
2. Workflow({ script: <run-eval.workflow.js content you just read>, args: {
     questions: [...parsed bank.jsonl lines...],
     generatorPrompt: <generator SKILL.md content>,
     evaluatorPrompt: <evaluator SKILL.md content>,
     apiBase: "http://localhost:8080",   // LOCAL dev server only — never the live deployed app
     model: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
     email: <MUNIM_EVAL_EMAIL env var>,
     password: <MUNIM_EVAL_PASSWORD env var>,
   }})
3. The Workflow returns { model, apiBase, totalQuestions, totalEvaluated, byCategory, results }.
   Write that to runs/<timestamp>-<model>/summary.json (byCategory + counts) and split
   `results` into transcripts/<id>.json + verdicts/<id>.json per question — the
   workflow itself has no filesystem access, so this persistence step is the
   invoking session's job, done once after the run completes.
```

Pass `script` (file content), not `scriptPath` pointed at this repo path — `scriptPath` in the Workflow tool is meant for a script the tool itself already persisted this session; reading and passing the content directly always works regardless of session boundaries.

**Always point `apiBase` at local dev.** This eval calls the same Gemini
backend real users hit; running it against the live deployed app would mix
test traffic into production data and cost. See the "Never point to the live
app for testing" rule this repo already follows.

## Comparing models

Re-run with a different `model` (and, when other providers are wired in,
compare there too). Each run writes its own `runs/<timestamp>-<model>/`, so
`summary.json` files sit side by side — diffing pass rates and per-category
breakdowns across runs is the comparison, no separate tooling needed.

## Known findings

**Concurrent conversations for the same account can cross-contaminate
(found 2026-08-15, first real run — FIXED same day).** Every generator agent
authenticates as the one configured account — there's no per-run test user
— and Ask Munim's server-side "active thread" is a single pointer per
account (`ensureActiveThread`/`startThread` in
`artifacts/api-server/src/features/ask/conversation-store.ts`). Four
concurrently-run questions in the smoke test collapsed into ONE shared
thread (`root-01`, `pulse-01`, and `board-01`'s seed calls, plus `num-01`'s
follow-up, all landed in the same `threadId` despite being asked with
different `context`) — a follow-up sent right after would inherit whatever
thread most recently won the race, not necessarily its own. This is a real
product bug, not just an eval artifact: any two concurrent browser tabs open
to Ask Munim for the same account would hit the same race. It was invisible
before the planner/history work landed this session (follow-ups previously
carried zero conversation history regardless, so a wrong thread and no
thread looked the same from the outside) — this eval's multi-turn history
made the mix-up visible for the first time.

**Fix shipped 2026-08-15**: the client (`Ask.tsx`) now sends its
`activeThreadId` on every `/api/ask` call; the route uses it directly via
the new `markThreadActive` (`conversation-store.ts`) instead of inferring
"the active thread" via `ensureActiveThread` — that inference only remains
as the fallback for a genuinely new conversation with no threadId yet.
Verified directly: two fully concurrent conversations (concurrent seed
calls + concurrent follow-ups, same account) each stayed in their own
thread and each follow-up correctly built on its own seed's context, not
the other conversation's.

The eval script still runs generation sequentially (see the comment in
`run-eval.workflow.js`) — that's no longer working around this bug
specifically, but it's still the right default: it keeps each question's
verdict attributable to that question alone rather than interleaved with
whatever else was running. A dedicated concurrency regression test (fire N
conversations in parallel, assert no thread/content cross-contamination)
would be a good addition to the bank if this is worth guarding permanently.

**Concurrent eval PROCESSES still shared threads (found 2026-09-15 — FIXED on
fix/eval-thread-isolation).** Routing by explicit threadId was right, but the id
itself came from `POST /api/conversation/threads`, which hands back the
account's active thread while it is still EMPTY. That row lives in the shared
Postgres, so run-bank processes against DIFFERENT local api-servers (same
MUNIM_EVAL_EMAIL) were handed the same blank thread; run-bank's in-process
`threadsHandedOut` Set could not see the other processes. The threeway run had 7
shared threads, 11 of 150 judged chains contaminated
(`runs/2026-09-15-threeway/contamination.md`). The postfix run had 4; there, gate-05's planner read
alert-01's ₹70L alert as part of its own question. Fix: `{ fresh: true }` makes
`startThread` insert a new row every time (`reuseEmpty: false`; the web's New
still reuses a blank thread), and every harness gets its thread from
`fresh-thread.mjs`. It warns when a server predates the flag. Tests:
`conversation-store-fresh-thread.test.ts`, `conversation-fresh-thread-route.test.ts`.
To audit an older run, group its raw transcripts by `threadId`.

**Topic drift within a chain is silent (found 2026-08-15, first 3-level run —
open).** In a `create-board` chain, `working.filters` silently drifted from
the user's actual topic ("gift hamper" sell-through) to an unrelated category
(`Candles & Fragrance`, never mentioned) across turns, while every individual
answer stayed fluent and confident. A user reading the prose would not
notice; only comparing `working.filters` across turns exposes it. Separately,
a `create-pulse` chain's 4th turn claimed a `sourceFunction` for one metric
while reporting numbers from a different one. Full detail:
`runs/2026-08-15T0944Z-gemini-2.5-flash-depth3/report.md`. Next step: add a
cheap automated filter-changed-without-being-asked check rather than relying
on the evaluator to catch drift by eye every time.

**Boards under-deliver was investigated further and is NOT systematic
(2026-08-15).** The `create-board` seed above that returned prose instead of
`tableData`/`chartData` turned out to be an outlier, not a pattern — 3
follow-up `create-board` questions all delivered real table data. Working
theory: the seed asked about "gift hampers," a category that doesn't appear
to exist in the actual product catalog; when the requested concept isn't in
the data model, Munim falls back to describing a board instead of delivering
one with the closest available data. That's a real (edge-case) gap, but not
a category-wide defect. See
`runs/2026-08-15T1030Z-gemini-2.5-flash-boards-broader/report.md`.

**Conversation memory drops structured turn content — only prose carries
forward (found 2026-08-15 — FIXED same day).** `conversationMessage.text` (what feeds the next turn's history and
`buildActiveContextBlock`) only ever stores the prose `answer` string. A
turn's `tableData`/`chartData` is persisted for the UI to re-render but never
fed back to the model. Concretely: a board seed delivered an 11-row
store-by-store table; the very next turn in the same thread, asked to name
the stores from that table, said the breakdown "is not itemized in the
current data snapshot" — the model genuinely could not see its own prior
table, only its prose summary. This is more general than boards — it affects
any "which one of those" follow-up after a table/chart answer. **Fix shipped 2026-08-15**: `buildActiveContextBlock` (`ask-service.ts`) now
includes the most recent turn's actual `tableData`/`chartData` rows verbatim
(capped at 40 rows/points), not just `working`/`matchedReportName`, plus a
new core guideline explicitly forbidding "isn't itemized" when the data is
sitting in ACTIVE CONTEXT. Verified the mechanism directly (unit-level: a
synthetic answer with a tagged table produces the correct prompt block).
Live end-to-end reproduction of the exact original scenario is inherently
hard to force — the seed question doesn't reliably produce the same
per-store status/tag column across runs (Gemini's own non-determinism) — so
this is mechanism-verified rather than bug-reproduction-verified. See
`runs/2026-08-15T1030Z-gemini-2.5-flash-boards-broader/report.md` for the
original finding.

**Numeric self-contradiction across turns — a distinct failure mode from topic drift or
memory loss (found 2026-08-15, coverage-completion run — open, top of the list).** `num-03`
("which store earns the most per square foot?") stayed correctly on-topic across all 4 turns
(filters narrowed properly turn to turn) but the *numbers themselves* didn't hold together: a
store's stated daily baseline appears to bleed into a different store's answer two turns
later, and a claimed "this baseline anchors that density" relationship doesn't reconcile
arithmetically (₹162,000 ÷ 1,100 sqft ≠ ₹162). All four turns delivered at "high" confidence,
no hedging. This is the first result that makes the validation-layer idea concrete: a cheap,
deterministic check — does a cited rate × base reconcile with the cited total, within rounding
— would catch this class of error without needing an LLM judge at all. See
`runs/2026-08-15T1200Z-gemini-2.5-flash-remaining10/report.md`.

**Registry match phrased as a completed action (found 2026-08-15, same run — open, minor).**
`pulse-02` and `pulse-04` both say "I have configured this pulse..." when a registry match was
found but nothing was actually created — that still requires a user click in the UI
(`AnswerCard.tsx`'s "Create a pulse from this"). Small wording fix to the answer-generation
guidelines (`core-guidelines.ts` or the response-rules section of `buildSystemPrompt`), not a
new mechanism — the registry-matching itself is correct in both cases.

**Coverage: all 17 bank questions have now been tested at least once (2026-08-15).** Combined
tally: 8 pass, 7 partial, 2 fail. Full breakdown in each run's `report.md`; the eval-ledger
artifact (see conversation) has every question and every turn's answer, if you want to read
them directly rather than the aggregate.

**Pulse-match overclaiming, fixed (2026-08-15).** The wording issue flagged above (`pulse-02`/
`pulse-04` saying "I have configured this pulse...") is fixed: `plannerContextBlock`
(`planner.ts`) now tells the answer call explicitly that a registry match is "not a completed
action," and `ASK_CORE_GUIDELINES` (`core-guidelines.ts`) gained a standing rule 7 with the same
instruction, so it holds even if the planner block is absent. Not yet re-verified against a live
rerun of pulse-02/pulse-04 — next eval pass should confirm the wording actually changed.

**A stronger model does not fix num-03's failure mode (2026-08-15, targeted retest — settles the
"would a better model help?" question, doesn't fully resolve num-03).** Re-ran `num-03` alone on
`gemini-pro-latest` (a stronger model than the bank's default `gemini-2.5-flash` — note
`gemini-2.5-pro` itself 404s on this API key as "no longer available to new users," same gating
already documented for flash). Result: still a fail, and *worse* (1/5 vs flash's 2/5) — a
different symptom (an invented, ungrounded causal narrative in turn 2; a wrong invented network-
average number in turn 4) but the same root cause: a confident, unhedged claim not actually
derivable from the data it was given. This is direct evidence that the validation-layer idea
(deterministic checks: does a cited number reconcile with its own inputs, does a causal claim
trace to `sourceFunction`/`working`) is the right fix, not a model upgrade. See
`runs/2026-08-15T1834Z-gemini-pro-latest-num03/report.md`. One-question caveat: this is a single
targeted retest, not a full-bank re-run on the new model — enough to answer "does a stronger
model alone fix this," not enough to rank `gemini-pro-latest` against `gemini-2.5-flash` overall.

## Consistency checks

Three code-verified checks (no LLM judge) from Phase 8c, in
`checks/run-consistency-checks.mjs` (plain node, no deps). Run manually
against LOCAL servers only — never the live deployed app:

```bash
MUNIM_EVAL_EMAIL=<email> MUNIM_EVAL_PASSWORD=<password> \
  node eval/ask-munim/checks/run-consistency-checks.mjs
```

Optional `API_BASE` / `DATA_SERVICE_BASE` env vars override the default
`http://localhost:8080` / `http://localhost:8091`. Exits 1 if any check
fails.

1. **Determinism** — POST /api/ask twice with the same question (fresh
   threads), assert `tableData`/`chartData` are deep-equal.
2. **Cross-surface consistency** — `/data/metric`'s total for yesterday's
   sales must equal `/data/v3/pulse/network-summary`'s `totalSalesYesterday`.
3. **Typed board intent** — "Make me a board of dead stock by store" must
   resolve `intent === "board"` (new additive field on `AskResult`, sourced
   from `plan.intent`) with no `investigation` and an attachable-or-errored
   `boardCard`.

**Known finding: determinism holds for numbers, not for presentation
(found 2026-08-17, first run of check 1).** Asking the identical question
twice, back to back, produces identical VALUES every time (checks 2/3 both
passed consistently, and every number in both tableData rows matched
exactly across repeated runs) but a DIFFERENT table shape: column sets
varied (one run added a "Zone" column, another added an "Avg Bill" column,
neither always present) and number formatting varied for the same value
(`₹1.2K/sqft` vs `₹1,246.9` vs `₹1,246.90` for the identical figure). This
is the answer-writing Gemini call's own JSON output, not the executor —
`metric-tool.ts`/`/data/metric` numbers are exactly reproducible (confirmed
by check 2 passing every run), but `answerType`/`tableData`'s column choice
and string formatting are model-generated per call, at whatever temperature
the answer call runs at (not the planner's temperature 0). A user who asks
the same question twice today would see the same numbers presented two
different ways — not wrong, but not identical, which is what check 1 was
built to catch. Not yet fixed; candidates: pin column set + number format at
the schema/prompt level for a given metric combination, or relax check 1 to
compare parsed numeric values rather than raw table shape/formatting (the
latter would weaken what the check catches, so the former is preferred).

## Extending

- New question → append a line to `bank.jsonl` with a unique `id`.
- Generator behavior feels wrong (asks a bad follow-up, doesn't try hard
  enough to trigger a publish action) → edit `skills/generator/SKILL.md`.
- Evaluator is too lenient/strict, or missing a check → edit
  `skills/evaluator/SKILL.md`'s rubric section.
- Neither requires touching `run-eval.workflow.js` — that file only orchestrates.

## v2 fast loop (23-Aug-2026) — use this, not the agent generator

Everything lives in THIS folder; the skill `.claude/skills/munim-ask-eval/SKILL.md` is the
runbook. Generation is a script (zero LLM tokens, parallel, explicit thread per question):

```
node eval/ask-munim/run-bank.mjs --out eval/ask-munim/runs/<runId> --workers 5
Workflow({ scriptPath: "eval/ask-munim/judge.workflow.js", args: { transcripts: [...], evaluatorPrompt: <skills/evaluator/SKILL.md>, judgeModel: "sonnet" } })
node eval/ask-munim/summarize-run.mjs --run eval/ask-munim/runs/<runId> [--accept]
```

- `run-bank.mjs` — generator (login → POST /api/conversation/threads per question → seed →
  chained followUps[0]; records elapsedMs, usage, timing). Writes to a fixed `<out>/graph/`
  subfolder — Ask Munim has one engine (the LangGraph orchestrator); the folder name is kept
  only so it matches every existing `runs/` folder.
- `judge.workflow.js` — the only LLM step; Sonnet judges slimmed transcripts in parallel.
- `summarize-run.mjs` — summary.json, results.csv (question/answer/verdict/score/reasoning/
  latency/¢ per turn), report.md, and the ▲/▼ diff vs `ledger.json` (last accepted verdict per
  question for the current best config; `--accept` updates it).
- `run-eval.workflow.js` — the OLD agent-driven generator+judge (sequential); kept for history.

(`checks/engine-bench.mjs`, a paired latency/determinism A-B between the graph and legacy
engines, was removed when the legacy orchestrator was deleted — see git history if you need
the pre-removal comparison methodology.)

## Latency battery (8-Sep-2026) — a repeatable TIME baseline, no judge

Measures wall-clock TIME so the **data-service compute engine** (pandas
originally, DuckDB since — see `docs/design/data-architecture-2026-09.md`)
can be compared like-for-like before and after. It measures TIME only — no
LLM judge, no answer-quality scoring. (The Ask *engine* A/B this once also
ran, legacy vs graph via the now-removed `checks/engine-bench.mjs`, is a
different, retired axis — see git history.)

**The bank** (`questions/latency-10.jsonl`, 10 questions, single-turn —
`followUpDepth: 0` on every line so each measurement is exactly one
`/api/ask` call, not a chain): 7 Web Flow questions, each phrased from what
an actual Web Flow BOARD tile shows (a `"tile"` field on each line names
which one — see `board-specs.ts`'s `"Web Flow"` board and
`web_flow_routes.py`'s endpoint docstrings), since those are the tiles that
will get cached first. Two of the original seven had no real tile behind
them (landing pages, new-vs-returning) and were replaced 8-Sep so the
funnel/payment/mobile/search/journeys tiles are each exercised by at least
one question. Plus 3 non-Web-Flow controls so a regression that ISN'T
Web-Flow-specific still shows up. See
`docs/features/metric-frame-caching.md` for the pandas-era
`_cached_frame`/`_web_event_frame` mechanism most of these exploit, and
`docs/design/data-architecture-2026-09.md` §4c/§4b for the settled-vs-recent
split the DuckDB engine is expected to formalize:

| id | tile | purpose | cache path |
|---|---|---|---|
| `lat-wf-settled` | Web journeys | funnel by device, previous full week (fully settled) | journeys' device_type breakdown over an offset window — every day stable on disk |
| `lat-wf-recent` | Payments funnel | payment failures yesterday (most-recent/least-settled day) | payment-funnel daily series over the newest slice of `_web_event_frame`; no prior run can already have this exact day cached |
| `lat-wf-span` | Why net sales moved | checkout conversion, this week vs the week before | the identity block's website_conversion_rate term — two `_cached_frame` keys (current + baseline window) built and combined in one call |
| `lat-wf-dim28` | Search (REPLACED 8-Sep) | search queries with the biggest revenue gap vs baseline | `search_revenue_exposure`/`search_query_diagnosis`, a wide evidence window plus its own baseline |
| `lat-wf-journeys` | Mobile experience (REPLACED 8-Sep) | mobile error rate / load speed trend over the last few weeks | `mobile_conversion_loss_by_period` and friends across yesterday/7d/30d periods in one call |
| `lat-wf-repeat` | Web journeys (repeat) | same question and window as `lat-wf-settled`, asked again in a fresh thread later in the run | WARM-CACHE repeat — should be the cheapest Web Flow call once the first run built the frame; if it isn't faster, look there first |
| `lat-wf-rca` | Why net sales moved | why did checkout conversion drop last week | Web Flow root-cause / investigation pipeline — multiple chained metric-tool calls, the heaviest single question in the bank |
| `lat-sales-01` | — (control) | total network sales last month | `agg_trading_day`/`sales_sku_day`, nothing to do with `fact_web_event` |
| `lat-inv-01` | — (control) | SKUs out of stock right now | `v3.py`'s `_inventory_base` + stockout velocity |
| `lat-rca-store` | — (control, RCA) | why did Whitefield trade below baseline last week | store-level sales RCA, `agg_trading_day` + weekday baseline |

### Running it

```bash
MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-latency.mjs \
  --api http://127.0.0.1:<api-port> \
  --out eval/ask-munim/runs/<date>-latency-<label> \
  --run-id "<date>-<machine>-<engine>-<what-changed>" \
  --repeat 3 --warmup 1 \
  --data-service-commit <sha> --api-commit <sha>
```

- `--warmup` (default 1) runs the whole bank once, throwaway, before timing —
  so the service's first-touch cache/JIT cost is never counted.
- `--repeat` (default 3) then runs the bank that many times, **each repeat a
  brand-new thread** (never reusing a thread — a warm conversation history is
  not the thing being measured), and the ledger keeps the MEDIAN client-side
  `elapsedMs` per question.
- `METRIC_ENGINE` env var (unset today = `pandas`; the DuckDB change will set
  it) is recorded in the ledger as-is — the runner does not interpret it, it
  only labels the row.
- Every repeat's full `/api/ask` response is written to
  `<out>/transcripts/<id>-<label>-r<rep>.json`; `<out>/summary.json` holds
  the per-question median/min/max. Both stay local (see "Run output stays
  local" above); the ledger row below is the committed record.
- Appends one row per question to `eval/ask-munim/latency-ledger.csv`
  (columns: `runId, dateUtc, dataServiceCommit, apiCommit, engine,
  questionId, cachePath, medianMs, minMs, maxMs, httpStatus,
  chainEndedEarly`) — this file is never overwritten, only appended to, so
  every run stays in the record.

### Comparing two runs

Filter the ledger to one `questionId` and diff the `medianMs` across two
`engine`/`dataServiceCommit` values — e.g. in a spreadsheet or:

```bash
awk -F',' -v q='"lat-wf-settled"' '$6==q {print $1,$5,$8}' eval/ask-munim/latency-ledger.csv
```

(columns are `runId,dateUtc,dataServiceCommit,apiCommit,engine,questionId,cachePath,medianMs,...`
— quoted CSV, so a plain `awk -F','` split works only because none of these
fields contain a comma; use a real CSV parser if that ever changes). Read
`minMs`/`maxMs` too before concluding anything moved — laptop runs are noisy
enough that only a median shift larger than the min-max spread across
repeats is worth acting on. `chainEndedEarly` non-empty means the question
errored or hit a retryable failure that run — exclude it from the
comparison rather than reading its (partial/absent) timing as real.

### Data-service resident memory

`--repeat`/`--warmup` above only time `/api/ask`; they don't sample RSS. Use
`artifacts/data-service/scripts/mem_probe.py`'s pattern directly (psutil,
sum descendants — a venv's `python.exe` is a launcher stub with the real
interpreter as a child on Windows) before and after a run against the
data-service's own PID (`netstat -ano` for the port → PID). `psutil` is
dev-only, not in `requirements.txt` — `pip install psutil` into the venv
first.

### Per-request timing header (data-service)

`main.py` has an additive `X-Process-Time-Ms` response header + one
`munim.timing` INFO log line (`timing path=<path> ms=<elapsed>`) per
request, so a run's data-side time can be summed straight from the service
log (`grep "timing path=" data-service.log`) without instrumenting every
handler. The logger is scoped to `munim.timing` only (no global
`logging.basicConfig`, so it doesn't touch uvicorn's own log setup); it
attaches its own minimal handler only when nothing else has configured
logging yet. This is server-side compute time only (not the LLM/network
time `elapsedMs` in the ledger measures) — the two together separate
"the model was slow" from "the data service was slow" when a question's
latency moves.
