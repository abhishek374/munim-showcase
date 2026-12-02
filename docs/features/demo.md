# Feature: public demo (sample workspace "GG Gifts")

The no-sign-in demo the Munim Intelligence website links to ("Try the live demo"). Founder
decisions, 28-Sep-2026 (d2c-analytics-agent handoff §14): Munim's sample universe, branded
GG Gifts; predefined questions with saved answers only; no WhatsApp; no LLM call per visitor.

## Pages/routes

- Web `/demo` (`features/demo`): **one long page** (founder, 29-Sep): **Pulse**, then **Agent**, then
  **Boards**. `/demo/<section>` scrolls to that section (`/demo/products` → Boards). Registered above the
  protected catch-all in `App.tsx`, so a visitor is never sent to `/login`.
  - Pulse: both cards of the 09:00 Morning Brief (`morning-brief`, `morning-brief-2`), PNGs from
    Munim's own renderers. Nothing is sent.
  - Agent (`DemoAgent.tsx`): Ask's conversation, replayed. The app's own `MessageRow` / `AnswerCard` /
    `ThinkingSteps` / ASK NEXT. A picked question replays the thinking recorded when it was captured
    (`demo-steps.ts`: about 6 s; the "Thought for Ns" chip reads the real run), then the answer, then
    ASK NEXT: that answer's own follow-ups that were captured, then other starting questions. Typed text
    runs the saved question it clearly matches; anything else gets an honest "the demo answers only its
    saved questions" turn with the closest ones.
  - Boards: a Sales / Products toggle over `sales-hourly` and `product-catalogue`. Munim's real
    `SpecBoard`, read-only.
- API `/api/demo/*` (`features/demo`), mounted in `routes/index.ts` before every `requireAuth` mount:
  `GET /boards/:slug`, `GET /v3/*` (board payloads), `GET /ask`, `GET /ask/:id`,
  `GET /pulse/morning-brief.png`.
- Contact (founder, 5-Oct): the demo's "Free check-up" and "Ask about your own store" open the
  Munim Intelligence website's request form, `https://munim-d2c-web-prod.fly.dev/?utm_source=demo#request`
  (`config.ts` `DOOR_URL`; `VITE_CHECKUP_URL` overrides), in the same tab. The guest banner, the Ask
  limit panel and the coming-soon screens use the API's `DEMO_CONTACT_URL` (same default, same tab).
  No wa.me link and no phone number of Abhishek's anywhere a visitor or guest can see
  (`config.test.ts`, `guest-access.test.ts`).

## Must not change

- `/api/demo` is GET-only (405 otherwise), rate-limited per address, and serves ONLY the frozen
  files in `artifacts/api-server/demo-fixtures/`. It never reads the DB, the session, the snapshot
  queue (`readThrough`), the data service, the LLM or WhatsApp. `routes.test.ts` pins this.
- Record mode (`DEMO_RECORD=1`) is refused when `NODE_ENV=production`.
- Fixtures are public: they never name or link to the real tenant (`fixtures.test.ts`). Two product
  images in `product/winners-losers` pointed at the tenant's Shopify CDN and are blanked (`image: null`);
  re-blank after a re-record.
- In demo mode (`lib/demo-mode.ts`, any path under `/demo`) the web app sends every `/api/v3`
  read to `/api/demo/v3`, throws on every v3 write, and hides Ask, Create-a-pulse, rename and
  snapshot-freshness controls. New board controls that write, ask or spend must check `isDemoMode()`.
  `AnswerCard` in demo mode keeps only copy / PDF / CSV / JSON and hides board and pulse proposals;
  `usePulses` does not fetch (`AnswerCard.test.tsx` pins both).
- Hour-of-day tiles read `DEMO_NOW_HOUR` (16:00) in demo mode, so every visitor reads the same
  recorded afternoon.
- Card footers read `pulse/brand.ts` (`MUNIM_CARD_BRAND`, default PilotStore); the demo card is
  rendered with "GG Gifts".
- Text the LLM reads names the business through `lib/brand.ts` (`MUNIM_BUSINESS_NAME`, default
  PilotStore, so the production prompt is unchanged); demo answers are captured with "GG Gifts".

## Fixtures (`artifacts/api-server/demo-fixtures/`)

| Path | What |
|---|---|
| `v3/index.json`, `v3/*.json` | board payloads, keyed `<endpoint>?<sorted query>`; tenant names/links scrubbed on write |
| `pulse/<file>.png` | the sample cards in `features/demo/boards.ts` `DEMO_CARDS` (Morning Brief · Overall, Catalogue health, Top contributors), drawn by Munim's own pulse renderers; the demo's Pulse tab and the **Munim Intelligence website** show these images |
| `ask/index.json`, `ask/<id>.json` | the saved conversation: each starting question, then its follow-ups (`<id>--1`, `<id>--2`, `parent: <id>`), asked as the next turn of the same thread. Each `AskResult` also carries `steps`, the stage events Ask streamed while answering (answers captured before 29-Sep have none; the demo then replays their `timing` stages and `workingDetail` metrics) |

## Keeping the demo in step with Munim

The demo renders Munim's real components (`SpecBoard`, `AnswerVisual`, the pulse renderers), so a
UI change reaches it on deploy. Its **data is frozen** (no cost, no compute per visitor), so after
new sample data, a metric fix or a card change, refresh it:

```bash
# a data service on this checkout's data (port 8187), then:
pnpm --filter @workspace/api-server run demo:refresh                 # boards + cards (free, no DB)
pnpm --filter @workspace/api-server run demo:refresh -- --answers stale  # re-capture only answers whose figures moved (LLM spend ~8 US cents each; a starting question re-asks its 2 follow-ups too; states it and asks)
pnpm --filter @workspace/api-server run demo:refresh -- --answers    # re-capture every answer
pnpm --filter @workspace/api-server run demo:refresh -- --add "<keys>"   # record board requests the test names
```

**Stale answers are flagged for free.** Every refresh replays each saved answer's executed metric
calls (`lastMetricCalls`) through Ask's own no-LLM executor and compares them with the baseline
written when the answer was captured (`ask/<id>.calls.json`, `scripts/demo-answer-numbers.ts`,
`scripts/check-demo-answers.ts`). Any answer whose figures moved by more than 0.1% is named with what
changed, and `--answers stale` re-captures only those. (28-Sep: Munim PR #121 regenerated the sample
data and left three answers quoting old rupee figures; this is what now catches that.)

`artifacts/web/src/features/demo/demo-fixtures.test.tsx` renders each demo board in demo mode
against the fixtures and **fails listing any request with no recorded file** (the exact `--add`
line to fix it), and renders every saved answer. Run it after changing a demo board or a tile:
`cd artifacts/web && npx vitest run src/features/demo/demo-fixtures.test.tsx`.

Lower-level scripts the refresh uses: `scripts/render-demo-pulse.ts`, `scripts/capture-demo-answers.ts`;
`scripts/demo-record-server.ts` (record/replay server for browsing the demo locally).

## Open

- Follow-ups are captured one level deep (founder, 29-Sep: 8 starting questions × 2 = 24 answers). A
  third level would be 32 more answers (~US$2.60).
- The 29-Sep capture stopped on Gemini `402 RESOURCE_EXHAUSTED` (prepaid credits depleted) before any
  spend; until it re-runs, the 8 answers have no follow-ups and replay their fallback trail.

- A board with the Meta Ads tiles (spend below breakeven) is not built; Meta shows in the Agent tab.
- Founder decision 28-Sep: keep the full business (retail + web) in the demo.
- `/api/boards?meta=1`, `/api/actions/insights` and `/api/auth/me` 404 on the demo page; harmless
  today (no visible error), silence them if a component starts surfacing it.

## Verification

- API: `npx vitest run src/features/demo/routes.test.ts`, `npx tsc -p tsconfig.json --noEmit`.
- Web: `npx tsc -p tsconfig.json --noEmit`; the board/tile/freshness tests by name.
- Browser: `/demo/pulse|agent|boards|products` against the replay server with the data service
  stopped; every `/api/demo/*` request 200, no `/login` redirect, phone width without horizontal scroll.

## The full app as a guest ("Explore the full demo app", 5-Oct-2026)

Founder, 5-Oct: "exactly like the Munim app, with all the features apart from WhatsApp (coming soon)",
and visitors can type their own questions. `GET|POST /api/demo/enter` (web `/demo/enter` redirects
there; linked from the `/demo` page and the Munim Intelligence website) starts a **guest visit** to the
whole app on the demo brand, then redirects to `/`.

- **Identity, no schema change** (`features/demo/guest.ts`): a random visitor id in a signed cookie
  (`munim_demo_vid`, 30 days) and one throwaway `users` row per visitor,
  `guest-<vid>@demo-guest.munim.invalid`, no brand, no usable password. Per visitor, not one shared
  guest, because Ask keeps conversations per user. Rows older than two days are pruned on later entries
  (conversations cascade). The session carries `guest: { vid, exp }`; the visit lasts
  `DEMO_GUEST_TTL_HOURS` (24) — cookie and server check both.
- **Demo brand only**: `requireAuth` runs every guest request as `DEMO_BRAND_ID` whatever the row says
  (a tampered `brand_id` changes nothing). A deployment without the demo (single-brand) sends
  `/demo/enter` to `/demo`.
- **Read-only on the server** (`features/demo/guest-access.ts`, checked in `requireAuth`): every
  non-GET is 403 `demo_read_only` except `POST /ask` (capped), starting / opening the guest's own
  conversation, and the two read-only pulse preview POSTs. `/whatsapp*` and `/channels` are 403
  `demo_coming_soon`, reads included (real phone numbers); `/auth/users` and the spend meter are
  refused. Emails, WhatsApp ids and phone numbers in every JSON reply are masked. The web shows a
  "Demo · sample data" banner, "coming soon" for Channels and Delivery Log, and turns a refused write
  into the demo toast (`features/demo/components/GuestChrome.tsx`). The digest reads as if the guest
  followed every demo pulse.
- **Live Ask caps** (`features/demo/guest-quota.ts`, `guest-ask.ts`): per visitor
  `DEMO_ASK_PER_VISITOR` (5), per address `DEMO_ASK_PER_IP` (3× per visitor), per day
  `DEMO_ASK_DAILY_TOTAL` (20, founder 5-Oct), India's calendar day; `DEMO_ASK=off` pauses live questions. Counted
  before the model runs, in Postgres — rows of `user_sessions` with sid `demo:…` (atomic upsert that
  refuses past the cap; pruned with expired sessions). Past a cap: "Today's demo
  questions are used up", the saved sample questions and the check-up form (`DEMO_CONTACT_URL`). Guest requests run every Gemini call on
  **Flex** (`features/ask/request-tier.ts`; the router keeps STANDARD) and the ledger tags their spend
  `source = 'demo'` (`lib/demo-guest-scope.ts`). New guest visitors: `DEMO_GUESTS_PER_DAY` (500),
  `DEMO_GUESTS_PER_IP` (20). `DEMO_GUEST=off` turns the entry off.
- **Separate billing (`GEMINI_API_KEY_DEMO`, optional).** When set, every Gemini `generateContent`
  call a guest's request makes goes out on this key (its own Google Cloud project and billing
  account); every other request, and every guest call when it is unset, uses `GEMINI_API_KEY`.
  The key is chosen per call from the guest scope (`lib/demo-guest-scope.ts` →
  `setRequestKeyResolver` in `lib/integrations-gemini-ai/src/policy.ts`; the second client is built
  in `client.ts`, direct Google only). Embeddings and graph.db builds stay on the main key. A guest
  question on the demo key sends the Ask agent's static prefix inline instead of using the explicit
  context cache (that cache lives in the main key's project). The startup line `gemini request
  policy` says `demoKey: true|false`; the key is never logged. Test: `lib/gemini-demo-key.test.ts`.
- Tests: `features/demo/guest-access.test.ts` (rules, masking, caps) and
  `lib/demo-guest-isolation.db.test.ts` (local Postgres: never brand A, every write refused, caps in
  Postgres, Ask as demo/Flex/guest with the model stubbed).
