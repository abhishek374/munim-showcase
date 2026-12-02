# WhatsApp quick replies

Flag: `WA_QUICK_REPLIES` (default **off**; `on` / `1` / `true` turn it on). Needs `TYPESAFE_API_KEY`.
Founder request, 8-Oct-2026.

An Ask answer on WhatsApp takes 30–90 s. Before this feature, every message that was not
one of a handful of exact commands started an Ask run. That included "thanks", "ok" and "?",
and the user saw nothing until the answer arrived. With the flag on:

1. A real question gets a short, fitting **acknowledgement** at once, before Ask starts.
2. Messages that need no Ask ("thank you", "what's the date", "are you a bot") get an **instant
   static reply** from a curated library, with no LLM call beyond the router.
3. Messages sent **while an answer is still running** never start a second Ask run. They get a
   holding reply, are queued, cancel the run, or **correct** it (the run is aborted and redone
   once with the correction; founder decision 8-Oct-2026, see "Corrections" below).

**Which route a message takes is a TypeSafe Jev judgement**, never a code word list (the founder's
rule that the meaning of text is decided by Jev). Code supplies the facts and the live values, and
applies thresholds. Our own exact formats stay as code matches: the d2c `hi, code XXXXXX` text, the
existing commands (`new`, `help`, `memory`, `forget me`, greetings, access questions), and
`cancel` / `stop`. The holding replies tell users about `cancel` / `stop`, so these are now our own words.

## Code

| File | What |
|---|---|
| `artifacts/api-server/src/features/whatsapp-cloud/quick-replies-library.ts` | The static, acknowledgement and holding libraries; placeholder filling; IST date |
| `.../whatsapp-cloud/quick-router.ts` | The flag; the Jev request; the flash-lite fallback; thresholds; `decide` |
| `.../whatsapp-cloud/in-flight.ts` | Per-identity running answer: the queue slot, cancel, the run's AbortController, the correction redo and its combined-question template, the holding rate rule |
| `artifacts/api-server/src/features/ask/ask-abort.ts` | The real abort: `askQuestion(q, { signal })` scoped over the run; checked by every graph node, the Gemini policy and the Jev client |
| `.../whatsapp-cloud/dm-handler.ts` | `answerQuestion` → `quickGate` → `askAndReply`; the run/queue loop |
| `.../whatsapp-cloud/quick-replies.test.ts`, `dm-quick-replies.test.ts` | Tests (Jev mocked) |
| `artifacts/api-server/src/features/ask/ask-abort.test.ts` | Abort tests: stops at the node boundary, no new Gemini/Jev call, ledger status `cancelled` |
| `eval/wa-quick-replies/` | `messages.jsonl` (223 labelled messages), `run.mts`, `scores.jsonl` (raw Jev scores), `last-run.txt` |

## Flow (flag on)

```
inbound text / transcribed voice note / photo
  └─ identity + brand gate (unchanged)
  └─ d2c "hi, code XXXXXX"  → fixed reply (code, unchanged)
  └─ bare greeting while an answer runs → holding reply (not the full greeting)
  └─ exact commands (help, new, memory, forget me, greeting, access question) → code, unchanged
  └─ "cancel" / "stop" (exact)  → abort the running answer for real, or "nothing is running"
  └─ photo → no routing (the "seen" echo is its acknowledgement); held if an answer runs
  └─ ONE Jev request (~0.3 s) → scores → decide():
        nothing running:  static entry | status ("nothing pending") | cancel ("nothing running") | ASK
        answer running:   repeat | queue | cancel | correction | static (or silence) | holding (status)
  └─ ASK: register the run → send the acknowledgement → assemble context → askQuestion …
        → answer sent (unless cancelled / corrected) → run finished
        → a correction's redo, if any, runs next (one rerun, combined question)
        → then the queued question, if any
```

The run is registered **before** the acknowledgement is sent and before Ask starts. A second
message that arrives while Jev is still routing the first one sees the run after its own Jev
call, and it is queued or held instead of starting a second Ask. Exact text equality with the
running question counts as a repeat. That is a structural check, not a judgement of meaning.

## Scenarios

| Scenario | Nothing running | An answer running for this sender |
|---|---|---|
| A real data question | Acknowledgement by kind → Ask | **Queued** (one slot), "I'll take this one right after …" |
| The same question again (repeated, reworded) | Ask | Holding reply (`repeat`), rate-limited; no second run |
| `?`, `hello??`, `any update`, `kitna time lagega`, `still there?` | "Nothing pending, ask me something" | Holding reply (`nudge`), rate-limited |
| A bare greeting (`hi`, `hello`) | The existing greeting (code) | Holding reply (`nudge`) |
| `cancel` / `stop` (exact) | "Nothing is running right now" | Run **aborted** (no further LLM call; partial cost recorded as `cancelled`): its answer is never sent; the queued question is dropped |
| A correction: `I meant last month`, `only for socks`, `make it September`, `nahi, GoKwik wala`, `by channel please` | Ask, with the thread's context (no `correction` route is offered) | Run **aborted**, its answer never sent; one correction holding reply; then **one** rerun of "Original question: … Correction: …". A queued question still runs after it |
| `rehne do`, `never mind`, `leave it` (Jev `cancel`) | "Nothing is running right now" | Same as above |
| `thanks`, `ok`, `cool`, `bye` | Static reply | **Silence** (the answer is coming anyway) |
| `who are you`, `are you a bot`, `talk to a human`, the date, … | Static reply | Static reply (does not touch the run) |
| `that's wrong` | Static reply asking which figure looks off, plus a `whatsapp-feedback` warn log | Static reply |
| A third question while one is already queued | — | The newer one **replaces** the queued one, and the reply says so |
| A photo | Ask (no extra acknowledgement: the "seen" echo is one) | Holding reply; not queued (resend after the answer) |
| Jev and the fallback both fail | Ask with the general acknowledgement | Holding reply |
| Unsure (top option below threshold, or `other`) | **Ask** | Holding reply |

### Queue or wait: **queue (one slot, newest wins)**

A different question sent while one is running is queued and answered straight after the
current answer, in the same thread. The user is told this happened. Why queue rather than
"please wait and resend":

- On WhatsApp people send questions in bursts. Asking them to resend later is friction, and
  they forget, so the question is lost.
- The follow-up often depends on the running answer ("and last week?"). Running it **after**
  the first answer, in the same thread, gives it that context. Running it concurrently would
  race two writers onto one thread and interleave the replies.
- One slot, newest wins: a burst of three questions costs at most two Ask runs, not three. The
  user is told the newer question replaced the earlier one. A deeper queue would mean minutes
  of silence followed by a stream of answers.
- `cancel` / `stop` drops both the running answer and the queued question.

### Holding messages: variation and rate

**At most one holding message per 45 s per run, at most 3 per run; after that, silence until
the answer arrives** (`WA_QUICK_HOLDING_GAP_MS`, `WA_QUICK_HOLDING_MAX`). The first follow-up
gets a reply at once. Variants rotate per run and per kind, so two holding replies in a row
never read the same. Queue and cancel confirmations are state changes and always go out. The
existing progress pings (`progress-notice.ts`, at 2, 3, 4 and 5 minutes) are unchanged.

## The libraries

Live values are filled by code. `{brand}` comes from the brand profile (falling back to "your
store"). `{today}` is today's date in IST (`Intl`, `Asia/Kolkata`). `{dataAsOf}` comes from the
brand's freshness (`lib/freshness.ts`). A variant whose value is missing is skipped. **No
template contains a figure.** The test checks that no template holds a digit, `₹` or `%`.

### Static library (12 entries: 9 with 23 own variants, 3 answered by existing code replies)

| id | When it applies (Jev's criterion) | While an answer runs | Reply variants |
|---|---|---|---|
| `greeting` | Only a greeting or salutation with nothing else asked: 'hi munim', 'hello ji', 'namaste', 'gm', 'hey there', 'good morning sir'. | nudge | the existing *greeting* reply (dm-core.ts) |
| `how_are_you` | Small talk asking how the assistant is: 'how are you', 'kaise ho', 'how's it going', 'sab badhiya?'. | own reply | 1. Doing well, thanks for asking! What would you like to look at for {brand} today?<br>2. All good here. Ask me anything about {brand}'s sales, products or customers.<br>3. I'm good, thank you! Ready when you are. |
| `thanks` | Only thanks or appreciation for an answer: 'thank you', 'thanks', 'thx', 'shukriya', 'dhanyavaad', 'great, thanks', 'very helpful', 'superb'. | silent | 1. You're welcome! Ask me anything else whenever you like.<br>2. Glad that helped. I'm here when you need the next number.<br>3. Happy to help! |
| `ok_ack` | Only an acknowledgement or reaction with no request: 'ok', 'okay', 'cool', 'got it', 'theek hai', 'hmm', 'achha', 'lol', 'nice', a thumbs-up. | silent | 1. Sounds good. Send a question whenever you're ready.<br>2. Okay! I'm here when you need me.<br>3. Noted. Ask away any time. |
| `goodbye` | Only a goodbye or sign-off: 'bye', 'good night', 'talk later', 'chalo bye', 'see you', 'ttyl'. | silent | 1. Bye for now! Message me any time you want a number.<br>2. Talk soon. I'll be here when you need me.<br>3. Good night! Ask me anything tomorrow. |
| `date_today` | Asks only today's date or day, not any store data: 'what's the date today', 'aaj kya date hai', 'what day is it', 'aaj kaunsa din hai'. | own reply | 1. Today is {today} (India time). {brand}'s data is complete up to {dataAsOf}.<br>2. It's {today} (IST). My data for {brand} runs up to {dataAsOf}.<br>3. Today is {today} (India time). |
| `what_do_you_do` | Asks what the assistant does or can do, in general, with no specific data request: 'what do you do', 'what can you do', 'what is munim', 'kya kar sakte ho', 'what is this'. | own reply | the existing *capabilities* reply (dm-core.ts; help text in legacy mode) |
| `who_are_you` | Asks who or what the assistant is: 'who are you', 'tum kaun ho', 'what's your name', 'who made you'. | own reply | 1. I'm Munim, the analytics assistant for {brand}. I read the store's own data and answer questions about sales, products, customers and trends, right here on WhatsApp.<br>2. Munim here, {brand}'s data assistant. Ask me about sales, best sellers, slow movers, customers or why a number moved. |
| `are_you_bot` | Asks whether the assistant is a bot, an AI or a real person: 'are you a bot', 'is this AI', 'am I talking to a human', 'insaan ho ya machine'. | own reply | 1. Yes, I'm an automated assistant, an AI that reads {brand}'s data. Every figure I give comes from the store's own records.<br>2. I'm an AI assistant, not a person. I answer from {brand}'s own data, so ask me anything about the store. |
| `help_usage` | Asks how to use the assistant or how it works: 'how do I use this', 'how does this work', 'kaise use karu', 'what should I ask', 'any tips'. | own reply | the existing *help* reply (dm-core.ts) |
| `complaint_wrong` | Says only that a previous answer was wrong, unhelpful or confusing, without asking a new data question: 'that's wrong', 'galat hai', 'this doesn't make sense', 'not correct', 'bakwas'. | own reply | 1. Sorry about that. Tell me which figure looks off and what you expected, and I'll recheck it. I've also noted it for the team to review.<br>2. Thanks for flagging it. Reply with the number that looks wrong and what you think it should be, and I'll look again. The team will review this one too. |
| `human` | Asks to talk to a human, a person, support or the team, or for a call: 'talk to a human', 'can I speak to someone', 'call me', 'connect me to support'. | own reply | 1. I'm an automated assistant, so I can't put you through to a person from here. Please reach out to whoever set up Munim for {brand}; they can bring the team in. I can still answer questions about the store's data right away.<br>2. I can't connect you to a person from this chat. The best route is the colleague who set up your Munim access; they can reach the team. Meanwhile, ask me anything about {brand}'s numbers. |

The `human` reply never shows a phone number (a test enforces it).

### Acknowledgement library (8 kinds, 16 variants)

| kind | When | Variants |
|---|---|---|
| `trend` | How something moved over time: a trend, growth or decline, day by day or month by month. | 1. Got it, pulling the trend for you now. Give me about a minute.<br>2. On it. Lining up the numbers over time; back in a minute or so. |
| `why` | Why a number moved: a reason, a cause, what drove a rise or a fall. | 1. Good question. Digging into what drove it; this one takes a minute or so.<br>2. On it. Checking what changed behind that number; give me a minute. |
| `ranking` | A list or ranking: top, best, worst, slowest, which products or stores lead or lag. | 1. On it, putting that list together now. About a minute.<br>2. Got it. Ranking them for you; back shortly. |
| `comparison` | A comparison between periods, stores, channels or products. | 1. Got it, setting the two side by side. Give me a minute.<br>2. On it. Comparing those now; back in about a minute. |
| `lookup` | One figure for one period: how much, how many, what was the total. | 1. On it, fetching that number now.<br>2. Got it. Looking that up; back in a moment. |
| `breakdown` | A split or mix: by category, channel, store, payment mode or customer type. | 1. Got it, breaking that down for you. About a minute.<br>2. On it. Splitting the numbers now; back shortly. |
| `forecast` | What will happen: a forecast, projection, expected sales or a target. | 1. Got it. Working through the projection now; this one takes a minute or two.<br>2. On it. Projections take a little longer, so give me a minute or two. |
| `general` | Any other question about the store's data or what to do next. | 1. Got it, working on it now. Give me about a minute.<br>2. On it. Checking the data; back in a minute or so. |

### Holding library (9 kinds, 24 variants)

| kind | Used for | Variants |
|---|---|---|
| `repeat` | the same question again | 1. Still working on that one. Give it another minute.<br>2. Got it, it's the same question I'm on right now. The answer is coming shortly.<br>3. Still on it, no need to resend. Almost there. |
| `nudge` | '?', 'hello??', 'any update', unclear messages, a photo | 1. Still working on your last question. Give it another minute.<br>2. Almost there, thanks for waiting. A little longer.<br>3. Still crunching the numbers. I'll send it the moment it's ready. |
| `queued` | a different question (queued) | 1. Noted. I'll take this one right after the answer I'm working on.<br>2. Got it, that's next in line once the current answer is out. |
| `queue_replaced` | a different question when one is already queued (the newer one replaces it) | 1. Noted. I'll answer this one next, in place of the question you sent before it.<br>2. Got it, swapping that in as the next question. |
| `queued_next` | sent just before the queued question starts | 1. Now on to your next question.<br>2. Next up, your other question. Working on it now. |
| `cancelled` | 'cancel' / 'stop' / 'rehne do' while running | 1. Okay, I've dropped that question. Send a new one whenever you like.<br>2. Stopped. Ask me something else any time. |
| `correction` | a correction of the running question (always sent: a state change) | 1. Got it, redoing that with your change: "{correction}".<br>2. Got it, starting over with your correction now.<br>3. Understood, I'll redo it with "{correction}" applied.<br>4. Understood. I've stopped the earlier answer and am redoing it with your change.<br>5. Okay, switching to "{correction}". Redoing the answer now.<br>6. Okay, redoing that with your correction. Give me about a minute. |
| `cancel_nothing` | 'cancel' with nothing running | 1. Nothing is running right now. I only message you when you ask, so send a question whenever you like. |
| `nudge_nothing` | 'any update?' with nothing running | 1. I don't have a question in progress for you right now. Send me one and I'll get going.<br>2. Nothing pending on my side at the moment. What would you like to know? |

## The Jev request and the thresholds

One request per routed message (`quick-router.ts`, node `wa-quick-route`, pinned `JEV_MODEL`,
the shared per-process circuit breaker in `jev-client.ts`, timeout `WA_QUICK_JEV_TIMEOUT_MS` =
1.5 s).

- **State:** `assistant` (one line on what Munim is), `message`, and `pending_question` (the
  running question, or null).
- **Questions:**

| Name | Type | Options / criteria |
|---|---|---|
| `route` | choice | `data_question`, `status_check`, `cancel`, each static id (its `when`), `other`; **while an answer runs only**, also `correction` |
| `is_data_question` | noul | true = asks for any store data, figure, list, reason or analysis, even alongside a greeting, thanks or complaint |
| `ack_kind` | choice | `trend`, `why`, `ranking`, `comparison`, `lookup`, `breakdown`, `forecast`, `general` |
| `same_as_pending` | noul | only when an answer is running: is this the same question again? |

`decide()` applies these rules, in order:

- **Data-question veto.** `P(is_data_question) ≥ DQ_VETO` (0.3), or a top route of
  `data_question`, means **no canned reply**. With nothing running, the message goes to Ask.
  With an answer running, it is a repeat if `same_as_pending ≥ SAME_MIN` (0.6), and is queued
  otherwise.
- **Correction (an answer running).** Checked first: the top route is `correction` with
  `P ≥ CORRECTION_MIN` (0.7). A lower `correction` pick is treated as a data question (queued, or a
  repeat): when unsure between a correction and a new question, queue. A stale but correct
  answer is safer than a wrongly merged one.
- **Static reply.** The top route is a static entry with `P ≥ STATIC_MIN` (0.6).
- **Status and cancel.** `status_check` needs `P ≥ STATUS_MIN` (0.5). `cancel` needs
  `P ≥ CANCEL_MIN` (0.6).
- **Everything else** goes to **Ask** when nothing is running, and gets a holding reply when an
  answer is running.
- **Missing scores.** A missing `is_data_question` score is read as 1, so a gap in the reply
  never produces a canned answer. Acknowledgement kind: the most likely kind when its
  `P ≥ 0.35`, otherwise `general`.

All thresholds can be overridden by env (`WA_QUICK_STATIC_MIN`, `WA_QUICK_DQ_VETO`,
`WA_QUICK_STATUS_MIN`, `WA_QUICK_CANCEL_MIN`, `WA_QUICK_SAME_MIN`, `WA_QUICK_CORRECTION_MIN`).

**Fallback.** When Jev fails (no key, breaker open, timeout, HTTP error or an unreadable reply),
the same questions go once to `gemini-3.5-flash-lite` with structured output
(`WA_QUICK_FALLBACK_MODEL`, timeout 2.5 s). A pick maps to P = 0.95, so the same thresholds
apply. If the fallback also fails, the message goes to Ask (or gets a holding reply while an
answer runs).

**Shared breaker.** The breaker is per process and shared with Ask's rulebook and issue checks.
A failed routing call also pauses Jev for those checks for 30 s, doubling per further failure.
They already fall back to flash-lite.

## Corrections and the real abort (founder decision, 8-Oct-2026)

While a person's answer is running, a message that **changes the running question** ("I meant
last month", "only for socks", "nahi, GoKwik wala", "by channel please", "no, do this instead: …")
used to be queued as a new question, so the person got the stale answer and then the new one.
Now:

1. Jev's `route` offers `correction` (only while a run is in flight). `decide` returns
   `correction` at `P ≥ CORRECTION_MIN`; anything less is queued. With nothing running the option
   is not offered, so a correction-like message goes to Ask with thread context, as before.
2. The running Ask run is **aborted for real** (`InFlightRun.abort`, `correctRun`), and the
   WhatsApp layer stops waiting for it at once. Its answer is never sent.
3. One holding reply from the `correction` library. It may echo the user's own correction text,
   cleaned (formatting characters and links stripped) and only when ≤ 40 characters; otherwise a
   variant without the echo. No figures.
4. **One** rerun with a deterministic combined question (`combineCorrection`):

   ```
   Original question: sales last week
   Correction: only for socks
   Answer the original question with the correction applied.
   ```

   A second correction before the rerun starts joins the same rerun ("Correction: …" twice), and
   the combined text is always rebuilt from the original question, so it never nests. A question
   queued before the correction still runs after the rerun.

A genuinely new question ("and what about refunds?", "what about indiranagar", "compare with
august as well") is still queued, as before. "cancel" / "stop" / Jev `cancel` use the same abort.

### Why a template, not the thread context

The thread context alone is not reliable here. The aborted run's question is stored in the
thread with no reply after it; the router's previous-answer lookup skips such unanswered turns
(`router.ts` previousAnsweredTurn), and the active-context block is built from answers only. So
"only for socks" would reach the planner as the current question with the thing it modifies
present at best as an unanswered user turn in the history, which the planner may or may not join
to it. The template puts both texts into the one question the planner reads, deterministically
and with no extra LLM call. The rerun still gets the thread's earlier turns as history, as any
question does.

### Why cancel-and-redo, not live injection

Ask is a LangGraph run with a Postgres checkpointer (`graph.ts`, checkpoint per run id). Injecting
a correction into the running workflow would need: an interrupt point the graph checks between
nodes, a state patch (`graph.updateState`) that rewrites `question` and invalidates everything
derived from it (the plan, executed metrics, RCA, answer drafts), and rules for which completed
nodes may be kept. Almost every correction changes the plan (period, product, channel, split), so
nearly all of that work is redone anyway; the saving is the context load (seconds). Cancel and
redo is simple, uses the existing paths only, and its cost is bounded: at most the node in flight
when the correction arrived. Live injection stays out of scope until the ledger shows corrections
are frequent and late.

### What the abort stops, and what it does not

`askQuestion(question, { signal })` (`features/ask/ask-abort.ts`) scopes the signal over the run.
Once it fires:

| | Stopped? |
|---|---|
| Graph nodes not yet started | **Yes.** Every node is wrapped (`abortable` in `graph.ts`): the next node throws `AskAbortedError` (not transient, so no retry) and the run ends at that node boundary |
| New Gemini calls, including a chain fallover or the Flex → standard retry, also inside the node in flight | **Yes.** `policy.ts` `setRequestAbortCheck` (installed in `request-deadline.ts`) refuses to send |
| New Jev calls (issue check, rulebook) | **Yes.** `askJev` returns "no call made" (the breaker is untouched) |
| The Gemini or Jev call already in flight | **No.** It finishes and is metered (cutting it client-side would not stop the bill, and its usage would be lost) |
| Non-LLM work inside the node in flight (a data-service query, the RCA subgraph's scans) | **No.** It runs to the end of that node |
| The ledger | The run row is written with status **`cancelled`** and the partial cost: every completed node's usage (read from the stream) plus any Gemini response seen after the last completed node |

The WhatsApp layer does not wait for the aborted run: it returns at once (`untilAborted`), and the
rerun starts while the aborted run finishes its node in the background and writes its own ledger
row. The two never write the same thread turn: only the WhatsApp layer persists answers.

## Eval (`eval/wa-quick-replies`, 8-Oct-2026)

223 labelled messages in English, Hindi and Hinglish, with typos:

- 80 real PilotStore-style questions, including traps: "thanks, and what about last week?",
  "wrong, check again for jayanagar", "what's the date of highest sales this month",
  "who are my top customers", "how's business".
- 68 static-library messages.
- 35 follow-ups with a pending question.
- 40 more with a pending question (8-Oct, corrections): 22 corrections, 12 new questions (traps:
  "and what about refunds?", "what about last month too", "compare that with august as well",
  "and indiranagar?") and 6 repeats.

Jev only, no Ask runs. Run it with:

```
artifacts/api-server/node_modules/.bin/tsx eval/wa-quick-replies/run.mts [--rescore] [--fallback-probe]
```

| | Result |
|---|---|
| **Real questions given a canned reply** | **0 / 137** (80 ask + 21 queue + 14 repeat + 22 correction) at the shipped thresholds; the earlier result holds |
| **New questions wrongly merged as corrections** | **0 / 35** (every pending non-correction) at every `CORRECTION_MIN` from 0.5 to 0.9 |
| `correction` precision / recall | **100% / 95%** (21 / 22). The miss, "September ka dikhao" (P 0.42), is queued: the safe direction |
| Exact route | 220 / 223 |
| Misroutes (both safe: they go to Ask) | "what is this number for" (expected `what_do_you_do`), "these numbers look off" (expected `complaint_wrong`; P(data) 0.36 ≥ veto) |
| `ask` precision / recall | 98% / 100% |
| Every static entry, `status`, `cancel`, `queue`, `repeat` | precision 100%; recall 100%, except `complaint_wrong` 80% and `what_do_you_do` 75% (the two misroutes above) |
| Jev latency | p50 393 ms, p90 537 ms, max 1016 ms, 0 failures (8-Oct rerun of all 223) |
| Jev cost | 1.64¢ for 223 messages = **0.007¢ a message** (≈1,500 input tokens at $0.042/M) |
| Fallback probe (flash-lite, 12 messages, incl. a correction and a queue trap) | 12 / 12 correct; ~1.0 s (0.85–1.5 s); 0.044¢ a message |

**`CORRECTION_MIN` = 0.7.** The highest `correction` score among the 35 pending
non-corrections is 0.43 ("what about last month too"), then 0.35 ("and last week?"). The lowest
recalled correction is 0.72. Recall is 95% from 0.5 to 0.7 and falls to 86% at 0.9; merges stay
at 0 throughout. 0.7 keeps the widest margin on the costly side (0.27 above the worst new
question), as the founder asked: unsure means queue.

**Threshold choice.** At `DQ_VETO` 0.4–0.6, one real question was canned: "wrong, check again
for jayanagar" scored P(data) 0.32 and was routed to `complaint_wrong`. At 0.3 none is, and
exact matches stay at 181. The cost is that one pure complaint ("these numbers look off", 0.36)
goes to Ask, which is the safe direction. `STATIC_MIN` from 0.4 to 0.8 makes at most one
message's difference, so 0.6 was kept for margin. The lowest real-question P(data) is 0.22
("how do I increase sales next month"), but its top route is `data_question`, so it still goes
to Ask.

## Latency and cost per message

- **Acknowledgement time:** Jev ~0.3 s plus one Graph send, so the acknowledgement goes out
  well within 2 s of the handler starting. When Jev fails, the flash-lite fallback adds ~1 s
  (worst case: 1.5 s timeout + 2.5 s).
- **Cost:** ~0.007¢ a message on Jev (measured; the 0.03¢ estimate was conservative). About
  0.04¢ more when the fallback runs. A static reply replaces an Ask run that cost cents.
- **Ledger:** every routing call is written with `recordLlmCall`: source `whatsapp-quick`, label
  `wa-quick · <route>`, node `wa-quick-route` or `wa-quick-route-fallback`. Failed Jev calls
  leave the zero-token `wa-quick-route-failed` row from `jev-client.ts`.
- **Log:** one `whatsapp-cloud: quick route` info line per message, with the route, entry, P,
  P(data question), acknowledgement kind, checker (`jev` / `fallback` / `none`), whether an
  answer was running, `routeMs` and any failure. The phone number is masked.

## Known limits

- **In-flight state is in process memory.** With more than one API machine answering the
  webhook, two machines can each see "nothing running". On 8-Oct both `munim-intelligence`
  and `munim-dev` run one machine (`fly scale show`). Check this again before scaling out.
- **One webhook POST holding several messages is processed in order** (`routes.ts`), so a
  follow-up batched with its question waits for that answer. Meta normally sends one POST per
  message. This is unchanged.
- **Cancel and correction abort the Ask run**, but the LLM call in flight and the non-LLM work of
  the node in flight still finish (see the table above). A cancelled run is counted under
  `failed` in the ledger summary's `status <> 'ok'` count.
- **A cancelled run stays resumable** in the checkpoint store like any failed run. WhatsApp never
  resumes it; only the web route's Retry would.
- **The `complaint_wrong` reply says the team will review it.** The record of the complaint is
  the `whatsapp-feedback` warn log line; there is no feedback table yet.

## Switching it on

1. Set the `TYPESAFE_API_KEY` Fly secret on **prod** (`munim-intelligence`). As of 8-Oct it is
   set on `munim-dev` only.
2. Set `WA_QUICK_REPLIES = "on"` in `fly.intelligence-dev.toml` (dev first), deploy, and send a
   few test DMs: "thanks", "aaj kya date hai", a real question followed by "?", "cancel", and a real question followed by "only for <a category>".
3. Read the `whatsapp-cloud: quick route` log lines and the `whatsapp-quick` rows in
   `ask_llm_usage`, then do the same on prod.

## Verification

```sh
cd artifacts/api-server
npx vitest run src/features/whatsapp-cloud/quick-replies.test.ts src/features/whatsapp-cloud/dm-quick-replies.test.ts src/features/whatsapp-cloud/dm-handler.test.ts src/features/ask/ask-abort.test.ts
pnpm run typecheck
```
