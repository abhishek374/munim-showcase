---
name: munim-ask-eval
description: Run the Ask Munim eval bank cheaply and fast — script-generated transcripts (zero tokens, parallel, real local API), Sonnet judges with a trimmed context, summary + CSV + per-question ledger diff. Use for any "did this change make Ask Munim better/worse?" question, config A/B, or model/prompt tuning.
---

# Ask Munim eval — the fast loop

Three steps, three files. Only step 2 spends tokens.

```
1. GENERATE (script, 0 tokens, parallel)   eval/ask-munim/run-bank.mjs
2. JUDGE    (Sonnet agents, parallel)      eval/ask-munim/judge.workflow.js
3. SUMMARIZE + LEDGER DIFF (script)        eval/ask-munim/summarize-run.mjs
```

## Preconditions
- Local data service on :8091 and the local API on :8080 (or any localhost port) —
  start the API DETACHED (see munim-dev-setup memory: `api-supervisor.cmd` via
  Task Scheduler / `Start-Process`), never from a tool shell that can take it
  down. Never point anything at the live deployed app.
- Dev login creds in env: `MUNIM_EVAL_EMAIL`, `MUNIM_EVAL_PASSWORD`.

## 1. Generate (no LLM)
```bash
MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-bank.mjs \
  --out eval/ask-munim/runs/$(date -u +%Y-%m-%dT%H%MZ)-<label> --workers 5
```
- Each question gets its OWN thread (`POST /api/conversation/threads` with
  `fresh: true`, via `eval/ask-munim/fresh-thread.mjs`), so N workers — and
  several run-bank processes against different local servers on the same
  account — never share one. Without `fresh` the server hands every caller the
  account's empty active thread (15-Sep threeway: 11 contaminated chains). A
  "predates fresh threads" warning means the server lacks the fix: run one
  stream at a time against it.
- Seed → `followUpDepth` real follow-ups (`followUps[0]`), per-turn `elapsedMs`,
  the full `/api/ask` JSON (incl. `usage` ¢ and `timing` per stage).
- `--ids a,b` for a subset (smoke: `num-01,num-02,v4par-01,root-05,board-05`).
- 29 questions × ~3 turns at 5 workers ≈ 8–10 min.
- Writes to a fixed `<out>/graph/` subfolder — Ask Munim has one engine (the
  LangGraph orchestrator); the folder name is kept only so it matches every
  existing `runs/` folder.

## 2. Judge (Sonnet, parallel, trimmed context)
Read `skills/evaluator/SKILL.md` (the rubric — source of truth, evolve it there) and the
transcripts, then:
```
Workflow({ scriptPath: "eval/ask-munim/judge.workflow.js",      // copy to a LF file if the repo copy is CRLF
           args: { transcripts: [ ...graph/transcripts/*.json ], evaluatorPrompt: <rubric>, judgeModel: "sonnet" } })
```
- The workflow `slim()`s each transcript to what the rubric needs (answer, table/chart,
  working, matched report type, followUps, iterations, investigation outcome/anomalyCheck,
  boardCard verdict, standingContext, trace, workingDetail, review) — big payloads are dropped so a Sonnet judge
  is cheap and consistent.
- `trace`, `workingDetail` and `review` are what the turn's OWN calls returned and what the validator flagged.
  Without them a judge calls fetched figures invented (27-Sep, first judging round of
  `runs/2026-09-27-standing-context`). Open one slimmed file and check these fields are there before judging.
- `standingContext` is the data snapshot and store list the answer prompt had (`AskResult.standingContext`).
  A figure found there is grounded even with no metric call in the turn (rubric: "What counts as grounded").
  Any other slimming script must keep it; without it a judge reads a true snapshot fact as invented
  (27-Sep, ctrl-01 and abs-05). `run-bank.mjs` warns when the server under test does not send it.
- Keep `judgeModel` CONSTANT across any two runs you compare. Default sonnet.
- Write the returned verdicts ONLY through `node eval/ask-munim/judge-out.mjs write <run> <arm|-> <id> < verdict.json`
  (one object each; lands in `<run>/verdicts/<arm>/<id>.json`), and judge notes through `judge-out.mjs note <run> judge-*.md`.
  It writes only inside a run the driver opened (`run-brand-eval.sh` runs `judge-out.mjs open <run>`; any other driver
  must too) and never overwrites a verdict without `--replace`. Close the round with `judge-out.mjs close <run>` once
  the judge report is written: nothing can write into it again.
- **Judges write only inside their own round's folder** (round 6, 6-Oct-2026): batch 5's scratch scripts `wv.py` / `w.py`
  (verdicts pasted into Python, the batch-5 path hardcoded) re-wrote batch-5 files after that round was judged. Never
  write a verdict-writing script with a run path or verdict text baked in, never re-run one from an earlier round, and
  never write into another round's folder — compare against an older round by READING its verdicts.

## 3. Summarize + compare with the ledger
```bash
node eval/ask-munim/summarize-run.mjs --run eval/ask-munim/runs/<runId>
node eval/ask-munim/summarize-run.mjs --run … --accept --label "graph default @ <commit>"
```
- Produces `summary.json`, `results.csv` (engine, id, turn, question, answer, verdict,
  score, judge reasoning, server/client latency, ¢), `report.md`.
- `eval/ask-munim/ledger.json` = last ACCEPTED verdict per question for the current best
  config. The report shows ▲/▼ per question vs the ledger. `--accept` overwrites the
  ledger with this run — only when this run IS the new best config (gate passed).
- Scoring: pass 1 · partial ½ · fail 0. Gate for a change: points ≥ ledger, fails ≤ ledger,
  and read every ▼ reasoning before accepting.
- **Run output stays local.** Commit the run's `README.md` / `report.md` and nothing
  else from `runs/<runId>/` — transcripts, verdicts, `generation.json`, `summary.json`
  and `results.csv` are gitignored and `git add -f` on them is refused by the shell
  hook (Abhishek, 28-Sep-2026; `eval/ask-munim/README.md` has the why and how to
  restore an older run's output). A finding that needs an exact answer quotes it in
  the readout.

## Consistency checks without a judge
`eval/ask-munim/checks/run-consistency-checks.mjs` — determinism, cross-surface, typed
board-intent (no LLM judge).

## Config experiments — models, routing, prompts (10-Sep-2026)

"Which planner model / which routing / does this prompt change help?" is a
different loop from the ledger gate above: the SAME questions under N server
configurations, each labelled so the spend ledger separates them, then judged
once. Ask Munim's cost target is 2–3¢ per ordinary question, so cost is a
first-class result, not a footnote.

1. **Pin builds, never `-latest`.** `gemini-flash-latest`/`gemini-pro-latest`
   resolve to the newest builds, which are where capacity is thinnest (10-Sep:
   3.8-flash and 3.1-pro-preview returned 503 "high demand" and 7–120 s for one
   word while Google's status page was green). Time candidates first with a
   3-call ping (`lib/integrations-gemini-ai/_both_ping.mjs`-style); on 10-Sep
   `gemini-3.6-flash` was the stable one. `gemini-2.5-*` is 404 for this key.
2. **One server per configuration, labelled via `MUNIM_ENV=exp-<cfg>`.** Start
   the built api-server with the main checkout's env files plus overrides
   (`GEMINI_MODEL`, `PLANNER_MODEL`, `PLANNER_MODEL_TOUGH`, `DESIGN_REVIEW_MODEL`,
   `ASK_PLAN_CACHE_TTL_MIN=0` so every config plans for itself,
   `DATA_SERVICE_URL` = a local data service, or a tunnel to dev's if there is
   none — the deployed data services have no public address since 28-Sep-2026,
   so `flyctl proxy 18097:80 munim-data-dev.flycast -a munim-data-dev` in the
   background and `DATA_SERVICE_URL=http://127.0.0.1:18097` (AGENTS.md,
   "Reaching the data services"), a spare `PORT`). **Start from prod's harness flags** — the `[env]` block of
   `fly.intelligence-prod.toml` — and change only the variable under test; a
   flag set only in the eval driver is an eval of a harness prod does not run
   (14-Sep: `ASK_DESIGN_REVIEW=on` lived only here for seven weeks while prod
   and dev never ran the node; it is on by default now, `off` is the ablation).
   The label lands on every `ask_llm_run` row, so cost/latency/
   retries per configuration are one SQL group-by away — no transcript parsing.
   Reference driver: scratchpad `run_routing_experiment.ps1` (A/B/C matrix).
3. **Generate with `run-latency.mjs`** (single-turn, fresh thread per question,
   `--repeat 1 --warmup 0`) over the banks that matter: `latency-10` (Web Flow
   cache paths + controls), `model-routing-6` (causal / custom-formula / board /
   control — the cases a tougher planner might earn its price), `layers-8`
   (settled / live / union / median / ratio / snapshot routing).
4. **Compare cost + latency + retries from the ledger**:
   `SELECT env, count(*), avg(estimated_cost_cents), percentile_cont(0.5) WITHIN GROUP (ORDER BY total_ms),
    count(*) FILTER (WHERE replans>0), count(*) FILTER (WHERE status<>'ok') FROM ask_llm_run WHERE env LIKE 'exp-%' GROUP BY 1`
   (or `GET /api/ask/llm-usage`). Plan agreement: diff `lastMetricCalls` between
   configurations per question (same table/metric/dimension/dateRange = same plan).
5. **Judge quality the same way as the ledger gate.** Reshape the run-latency
   transcripts into the run-bank layout with
   `node eval/ask-munim/checks/shape-latency-run.mjs <RUN> <run-dir prefix>`
   (writes `runs/<RUN>/<config>/transcripts/*.json` and `judge-args.json`), run
   `judge.workflow.js` with `judgeModel: "sonnet"` — constant across the
   configurations — then `summarize-run.mjs --run runs/<RUN>` for the per-config
   pass/partial/fail table. A configuration wins on quality first, then cost,
   then latency; a cheaper config that drops a pass is not a win.
6. **Then the winner alone gets the full bank** (`run-bank.mjs`, 29 questions
   incl. create-board / create-pulse / create-alert / root-cause) and the ledger
   gate above, before its config goes to prod. Only the winner: the full bank is
   ~90 turns.
7. Say what a round will cost before running it (questions × configs × ~2–5¢).
   Google-side capacity (per-model 503s, one-word latency > 10 s) makes latency
   numbers meaningless — wait for a stable ping before measuring latency; cost
   and plan agreement stay valid.

## Gap-fix bank (gap-fixes-20) — 10-Sep-2026

`questions/gap-fixes-20.jsonl` (24 questions, all `followUpDepth: 0` — single-turn)
targets four concurrent fixes: verifiable arithmetic (`feat/arith-verify`),
calendar-month `dateRange` windows (`feat/calendar-months`), the `week` virtual
dimension (`feat/week-dim`), and honest board/pulse-card prose (`feat/card-prose`).
Run it once each branch has merged to the same server — one run per code state.

```bash
MUNIM_EVAL_EMAIL=… MUNIM_EVAL_PASSWORD=… node eval/ask-munim/run-bank.mjs \
  --bank eval/ask-munim/questions/gap-fixes-20.jsonl \
  --out eval/ask-munim/runs/$(date -u +%Y-%m-%dT%H%MZ)-gap-fixes --workers 5
Workflow({ scriptPath: "eval/ask-munim/judge.workflow.js",
           args: { transcripts: [ ...<run>/graph/transcripts/*.json ],
                    evaluatorPrompt: <skills/evaluator/SKILL.md>, judgeModel: "sonnet" } })
node eval/ask-munim/summarize-run.mjs --run eval/ask-munim/runs/<runId>
```

What each id family proves, and the transcript fields a runner (human or judge) must
actually open — `results.csv`/`report.md` alone will NOT show these, read the raw
transcript JSON in `<run>/graph/transcripts/<id>.json`:

- **`arith-*`** — a stated difference/%/share/per-unit/sum is correct AND traceable.
  Check `turns[].response.review.validatorFindings` and `.iterations.findings` /
  `.residualFindings`: none should contain "does not trace" for the arithmetic
  figure itself. `arith-05` is the trap — it MUST still produce a "does not trace"
  finding (or an honest non-answer) for any stated "full August" total; an empty
  `validatorFindings` there is a fail, not a win, because the fix would have let an
  invented number through.
- **`cal-*`** — the resolved window is a real calendar month/months, not a rolling
  N-day lookback. Check `turns[].response.lastMetricCalls[].dateRange` for the
  literal grammar the fix ships (expected shape noted per-question as
  `{"calendarMonths": N, "offsetMonths": k}` — confirm the actual field names
  against a live transcript, they were not verified pre-fix) and cross-check
  `.working.dateRange` (free text) for the same window in prose. `cal-05` additionally
  needs the answer text to say the window truncates "up to 2026-08-08".
- **`week-*`** — `turns[].response.lastMetricCalls[].dimension` must include
  `"week"`; week-ending labels are Saturdays (latest day 2026-08-08 is itself a
  Saturday). `week-03` (the original failing board-tile request) additionally
  needs `turns[].response.boardCard.attachable`/`.errors` — attachable should be
  true or fail only on a genuine design finding, never a missing-metric error.
- **`card-*`** — `turns[].response.boardCard.attachable` decides what the prose is
  allowed to say. When `false`, `response.answer` must contain no save/add/schedule
  offer (grep for "save this", "add this to", "schedule this weekly" style phrases);
  when `true` (the `card-04`/`card-05` controls), such an offer is fine and must
  survive unedited. `card-02` is a known pre-fix regression — read
  `runs/2026-09-10-winner-B/graph/transcripts/pulse-04.json` turn 1 for the exact
  before state (offer sentence present despite `attachable: false`).
- **`ctrl-*`** — plain questions with no month/week language and no derived
  arithmetic; notes say what must stay unchanged. If a control's behavior moves,
  one of the four fixes has a side effect outside its intended scope.

Optional deterministic pre-check before spending judge tokens:
`node eval/ask-munim/checks/gap-fixes-assert.mjs <run-dir>` (see `checks/` — plain
node, no deps, same style as `shape-latency-run.mjs`) prints per-id pass/fail for
the machine-checkable expectations only; it does not replace the Sonnet judge for
prose-quality or honesty-of-reasoning checks. It reads both transcript shapes
(run-bank `turns[]` and run-latency's flat `response`).

**How it was actually run the first time (10-Sep-2026, run `2026-09-10-gapfix`):**
no login needed — the config-experiment driver (`run-latency.mjs` behind a local
api-server on 8093 with the flash config, data service local on 8097 built from
the same branch) ran the bank single-turn; then
`node eval/ask-munim/checks/shape-latency-run.mjs 2026-09-10-gapfix 2026-09-10-gapfix gap-fixes-20`
(third arg = bank list) reshaped it into `runs/2026-09-10-gapfix/B-flash/transcripts/`;
then the file-reading judge workflow (one Sonnet agent per transcript, reads the
transcript and its `notes` field, writes `<run>/B-flash/verdicts/<id>.json`)
instead of `judge.workflow.js`, which needs every transcript inline in `args`.
Results: checker 23/24 pass + 1 info; revise rate 6/23 (26%) vs 53/103 (51%) on
the winner-B bank before the fixes; 2.48¢ vs 3.12¢ per answer; median 30 s vs 52 s.
Verdicts in `runs/2026-09-10-gapfix/B-flash/verdicts/`. The one real miss the
first pass found — a surviving "approve this proposal card … add the comparison
tile to your board" (card-05) — is pinned in `card-offer-guard.test.ts`.

## Known product findings the judge will keep hitting (fix, don't re-discover)
- v4 `transfer_freeable` ignores the store filter → every store "can free ₹6.04L".
- Deep follow-ups on RCA questions tend to over-attribute; the anomaly gate only guards the seed.

## Gemini tier for eval servers (15-Sep-2026)
Live traffic runs STANDARD by default. For ACCURACY runs, start eval servers with
`GEMINI_SERVICE_TIER=flex` (half price; answers take minutes, and the harness waits 30 min per ask).
For LATENCY runs leave it unset, so the numbers match what users see. The backup-model chain
(GEMINI_MODEL_FALLBACKS) is on by default either way.
