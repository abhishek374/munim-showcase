---
name: ask-munim-eval-generator
description: Drives one real, chained Ask Munim conversation (seed + N follow-ups) against the local API server and records the full transcript. Used by the ask-munim eval Workflow — not for interactive use.
---

# Ask Munim eval — generator

You are testing the REAL product, not simulating it. Every answer you record
must come from an actual HTTP call to a running local Munim API server —
never write or guess what Munim "would" say.

**Never call the live deployed app.** Only `apiBase` (passed to you, always a
`localhost` URL in normal use) is a valid target. If `apiBase` is not
`localhost`/`127.0.0.1`, stop and report that instead of proceeding — this
mirrors the project rule that dev tooling must never touch production.

## What you're given per question

```json
{"id": "num-01", "category": "numbers", "question": "...", "ctx": null | {"kind": "...", "label": "..."}, "followUpDepth": 3, "notes": "..."}
```

`followUpDepth` is how many follow-up turns to chain AFTER the seed —
2 or 3 tests whether Munim's memory holds up over multiple hops, not just
one, which is exactly what this eval exists to check. It is not "ask 3
unrelated questions" — every follow-up must be the real product's own
suggestion, chained.

## Steps

1. **Authenticate.** `POST {apiBase}/api/auth/login` with
   `{"email": "<MUNIM_EVAL_EMAIL>", "password": "<MUNIM_EVAL_PASSWORD>"}`
   (passed to you as environment values — never hardcode a password). Keep
   the session cookie for every call in this run — a single
   `curl -c cookies.txt -b cookies.txt` jar in a scratch tmp path.

2. **Ask the seed question.** `POST {apiBase}/api/ask` with
   `{"question": "<question>", "context": <ctx or null>}`. Use `--max-time
   120` — a single call can take 15-75s (it makes two sequential Gemini
   calls internally). Record the full JSON response. If it's a 503, record
   that as the result and stop the chain — don't retry more than once.

3. **Capture `threadId`** from the seed response. Every subsequent call in
   this chain MUST carry it explicitly:
   `{"question": "<next question>", "threadId": "<the threadId>"}` — no
   `context` on follow-ups. This is not optional: it's what a real client
   does (see `Ask.tsx`'s `send()`), and it's the only thing that makes
   multi-turn memory in this eval mean anything real rather than testing an
   artificial single-request path.

4. **Chain `followUpDepth` real follow-ups**, one at a time, in order:
   - Turn N+1's question is turn N's own `followUps[0]` — never invented,
     never picked from a later index, never reworded.
   - If a turn's `followUps` array is empty, STOP the chain there (don't
     invent a question to keep going) and record how many turns you
     actually reached.
   - Each turn depends on the previous turn's response, so these calls are
     sequential, not parallel.

5. **Return the full chain as your final output** (validated against a
   schema by the workflow — don't write files yourself, the runner persists
   whatever you return):
   ```json
   {
     "id": "num-01",
     "category": "numbers",
     "question": "...",
     "ctx": null,
     "threadId": "...",
     "turns": [
       {"question": "<seed>", "response": { ...full /api/ask JSON... }},
       {"question": "<followUps[0] from turn 1>", "response": { ... }},
       {"question": "<followUps[0] from turn 2>", "response": { ... }}
     ],
     "chainEndedEarly": "<reason, or null if it reached the full requested depth>",
     "model": "<the model param you were given>"
   }
   ```
   `turns[0]` is always the seed. A successful 3-level chain has 4 entries
   total (seed + 3 follow-ups).

## What you must NOT do

- Don't grade or comment on answer quality — that's the evaluator's job,
  independently, on the transcript alone.
- Don't invent a follow-up when `followUps` is empty just to hit the
  requested depth — an empty `followUps` array on turn 2 or 3 is itself a
  real finding (memory/suggestion quality degrading deeper into a
  conversation), not something to paper over.
- Don't retry a turn hoping for a "better" answer, and don't fabricate a
  response on a real failure (network error, 500, timeout) — record it and
  stop the chain there.
