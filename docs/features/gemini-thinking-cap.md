# Small Gemini calls: the output cap counts thinking

Applies to every `generateContent` call outside the Ask graph that sets a
`maxOutputTokens`. The Ask graph's own nodes are configured in
`artifacts/api-server/src/features/ask/config.ts` (`NODE_GEN_CONFIG`).

## The rule

On Gemini 3, `maxOutputTokens` counts thought tokens. A call with a small cap
and no `thinkingConfig` can spend the cap thinking. The reply then finishes
`MAX_TOKENS`, and `response.text` holds a fragment or the tail of the model's
thinking.

- A JSON caller sees a parse error, logs "Gemini call failed" and ships its
  deterministic fallback. Nothing says truncation was the cause.
- A prose caller has no parse to fail. It returns the fragment as the summary,
  the draft, the transcript or the photo reading.

So a small call:

1. goes out through `generateLowThinking` (`artifacts/api-server/src/lib/gemini-reply.ts`),
   which sets `thinkingLevel: LOW` and asks once more without it when a model
   rejects the setting. `thinkingBudget: 0` is rejected as `INVALID_ARGUMENT`
   by the current models;
2. sets a cap its output cannot reach, thinking included;
3. sends a `responseSchema` when it expects JSON;
4. refuses a reply that did not finish (`cutShort`) when it expects prose;
5. logs `finishReason` and `thoughtsTokenCount` (`replyDiagnostics`) when the
   reply is unusable.

## The call sites (27-Sep-2026)

| Call | Old cap | New cap | Schema | A reply that is unusable |
|---|---|---|---|---|
| `pulse/answer-card.ts` `narrateAnswerNote` | 512 | 2,048 | yes | deterministic note |
| `digest/digest-service.ts` `narrateCard` | 2,048 | 4,096 | yes | deterministic narration |
| `ask/persona-memory.ts` `extractPersonaUpdate` | 1,024 | 4,096 | yes | nothing written, fold retried later |
| `ask/skillify.ts` `skillFromTurns` | 2,048 | 4,096 | yes | null, route answers 422 |
| `ask/conversation-memory.ts` `summarizeOlderMessages` | 2,048 | 8,192 | prose | old summary kept, batch stays verbatim |
| `ask/summarize.ts` `summarizeTurns` | 2,048 | 8,192 | prose | null, route answers 422 |
| `boards/instructions-draft.ts` | 1,024 | 8,192 | prose | null, route answers 422 |
| `whatsapp-cloud/read-image.ts` | 1,024 | 4,096 | prose | `reason: "error"` |
| `whatsapp-cloud/transcribe.ts` | 2,048 | 8,192 | prose | `reason: "error"` |

`pulse/wa-adapt.ts` has the same fix with one retry at twice the cap. It is on
branch `fix/wa-adapt-json-robust` and not on `dev` as of 27-Sep-2026.

Two behaviour changes beyond the config:

- **Prose calls refuse a cut-short reply.** Before, a reply cut at the cap was
  returned as if it were whole.
- **The WhatsApp media calls report a cut-short reply as `error`.** Before, an
  empty starved reply read as "nothing in the photo" or "no speech". The user
  sees the same "unclear" message either way; the outcome and the log differ.

## Measured

One real call per site with the new config, then the same prompt replayed once
with the old config. gemini-3.6-flash, 27-Sep-2026, 18 calls. Raw rows:
`eval/ask-munim/runs/2026-09-27-thinking-cap/measure.json`.

| Call | Old config: finish, thought + output tokens | New config: finish, thought + output tokens |
|---|---|---|
| `narrateAnswerNote` | **MAX_TOKENS**, 490 + 18 of 512, JSON cut | STOP, 0 + 56 |
| `extractPersonaUpdate` | **MAX_TOKENS**, 950 + 69 of 1,024, JSON cut | STOP, 0 + 84 |
| `instructions-draft` | **MAX_TOKENS**, 981 + 39 of 1,024, fragment returned as the draft | STOP, 994 + 116 |
| `read-image` | STOP, 792 + 220 of 1,024 (12 tokens spare) | STOP, 0 + 199 |
| `summarizeOlderMessages` | STOP, 1,402 + 212 of 2,048 | STOP, 877 + 232 |
| `summarizeTurns` | STOP, 1,168 + 117 of 2,048 | STOP, 741 + 102 |
| `skillFromTurns` | STOP, 1,088 + 61 of 2,048 | STOP, 0 + 54 |
| `narrateCard` | STOP, 975 + 141 of 2,048 | STOP, 0 + 149 |
| `transcribe` | STOP, 119 + 25 of 2,048 | STOP, 0 + 24 |

Read it as one sample per cell, not a rate.

- Three of nine were starved on the old config. One more was 12 tokens from
  the cap.
- `thinkingLevel: LOW` took thinking to zero on the six calls that send a
  schema or media. The three plain-prose calls still thought 741 to 994 tokens
  at LOW, which is why their cap is 8,192.
- The six calls that stopped thinking answered in 1.9 to 4.1 s, against 3.3 to
  7.6 s before.

## Not measured by the eval bank

The four Ask-side calls cannot be reached by `eval/ask-munim`:

- the conversation fold needs 17 prior messages in one thread, and the deepest
  bank chain is 3 follow-ups (8 messages);
- no bank question asks to summarize or to save a skill, and both are separate
  routes;
- eval servers run `ASK_DURABLE_MEMORY=off`, so a stored persona never reaches
  an eval answer.

The table above is the measurement for those four. No prompt text changed.

## Tests

Gemini mocked, no database:

```sh
cd artifacts/api-server
npx vitest run src/lib/gemini-reply.test.ts \
  src/features/pulse/answer-card-note.test.ts \
  src/features/digest/narrate-card.test.ts \
  src/features/ask/memory-calls-robust.test.ts \
  src/features/boards/instructions-draft.test.ts \
  src/features/whatsapp-cloud/media-calls-robust.test.ts
```
