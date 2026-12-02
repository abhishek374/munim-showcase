# Feature: Pulse

Scheduled WhatsApp report delivery: report building, PNG rendering, cron scheduling, channels, subscriptions, and pulse tile configuration.

## Pages
- `/pulse` — unified Pulse surface: rendered card is the default view, a pulse selector switches tiles, inline **delivery controls** on the main surface, and a Configure drawer edits the definition. Scan view ("All pulses") lists every tile. Toolbar links to channel/subscription setup.
- Legacy URLs `/pulse-preview` and `/pulse-config` are client-side redirects to `/pulse` (API route paths unchanged).
- Pulse tile config (the former `/pulse-config` catalog, threshold editing, EditPanel, and AI drawer) is reachable from the Configure drawer and the All-pulses scan view; delivery controls (suggested channel chips, time chips, day summary, Start/Stop Delivering) render on schedulable tiles (R1/R2/R4/R5).

## Delivery model (pulse × channel × subscription)
- **Channel** — an admin-registered WhatsApp group or individual (`channel` table: jid, display name, function tag, owner, cached member count, registration audit). Registered channels are the *only* delivery targets anywhere in the product.
- **Subscription** — pulse × channel × scope with schedule (`sendTime`, `days`, cron). Unique on (reportType, channelId, scope). Nothing sends without an explicit, enabled, channel-linked subscription.
- Deactivating a pulse (or Stop Delivering) sets its subscriptions `enabled=false` but **preserves rows**; reactivation restores the previous audience and schedule.
- **Delivery editing and deletion:** when `PULSE_KEYED_DISPATCH=true`, the pulse owns its cadence, recipients, and enable/pause state. With legacy per-subscription dispatch, delivery edits remain protected with 409 because a partial write would diverge from the live subscription rows. Deleting a subscription-backed pulse is available in either mode, but requires `confirmScheduleDelete: true`: the API reconstructs its migration group from report type × scope × send time × days, disables every member, tombstones every member to prevent restart recreation, and reconciles their scheduler jobs before deleting the pulse. Composer-created pulses have no backing group and delete normally. Removing a single subscription-backed card remains protected in legacy mode. `PulseView.schedulable` reports whether a pulse can send. Pinned by `pulse-schedulable.test.ts`, including the multiple-subscription migration-group case.
- The founder test recipient is seeded as channel "Founder · test" (leadership) at startup.
- **A server that shares prod's database (dev) sends nothing on schedule (4-Oct-2026).** `DELIVERY_SCHEDULER=off` (set in `fly.intelligence-dev.toml`; default on, prod unset) stops the pulse scheduler and the digest scheduler registering any cron job, at boot or on a hot reload (`lib/delivery-gate.ts`). `WHATSAPP_TEST_ALLOWLIST` (optional, comma-separated numbers) fences every proactive WhatsApp send from that server to those numbers: scheduled pulses, digests, briefs, group sends, every Baileys send and any Cloud API send that does not answer an inbound message; any other recipient, groups included, is refused with a log line. **Exempt (8-Oct-2026):** a Cloud API message sent as a direct reply to the person who has just messaged the Munim number (the DM answer, the "not linked" reply, and the d2c link flow's "You're connected to <brand>" reply sent while that person's "hi" is being relayed). Meta's own test-number list already limits who can message the number, so the founder maintains only that list. The exemption needs an explicit reply context (`inboundReply(from)`, bound to the Cloud sender per inbound message in `whatsapp-cloud/routes.ts`, or the open inbound exchange the link route looks up) and applies only when the recipient equals that inbound sender; a reply context aimed at another number is refused. Pinned by `lib/delivery-gate.test.ts`, `whatsapp-cloud/link.test.ts` and `whatsapp-cloud/d2c-relay.test.ts`.

## Ownership paths
- Frontend: `artifacts/web/src/features/pulse/` (DeliveryPanel lives in `components/DeliveryPanel.tsx`).
- Backend: `artifacts/api-server/src/features/pulse/` — data-service-adapter, report-builder, report-renderer, scheduler, channels, suggestions, subscription-lifecycle, plus routes for subscriptions, channels, pulse-config, pulse-agent.
- Routes (paths unchanged): `/api/whatsapp/subscriptions/*`, `/api/channels/*`, `/api/pulse-config/*`, `/api/pulse-agent/*`, `/api/whatsapp/render-report`.
- New subscription endpoints: `/matrix`, `/suggestions`, `/activate`, `/deactivate`, `/for-pulse` — all static, registered **before** `/:id` routes.

## Pulse drafts and naming
- **New pulse** (and a board/tile seed) creates a SERVER draft from the first click — `POST /api/pulses` with `status: "draft"` — and opens it on `/pulse/new?open=<id>` (row 249, 2-Sep; the same path Ask-origin pulses took since 30-Aug). A draft has no digest row, delivery or subscription until **Create pulse** publishes it. The session-local `?draft=<key>` route still renders for old links but nothing produces those drafts any more.
- A pulse name is unique per client after trimming surrounding whitespace and ignoring case. This is enforced by the database as well as the create endpoint, so concurrent requests cannot create indistinguishable rows.
- Drafts remember their origin (`sourceKind` / `sourceLabel`). On the create step every "ask Munim" affordance opens the Studio dock in place; an Ask-origin pulse's back link resumes its originating conversation via `originThreadId`.

## A pulse card drafted from Ask (15-Sep-2026, `draft_pulse`, agent engine)
- **One spec shape.** `ReportDraft` (`semantic-layer/metrics-registry.ts`) — a `ReportSpec` without
  id/status/priorityOrder plus `filters`, `previewData`, `agentReasoning`, `registryId`, `metricCalls` — is what
  the drawer's regex route (`routes/pulse-agent.ts`, now `name`, not `title`) and the agent's `draft_pulse` tool
  (`features/ask/draft-pulse.ts`) both emit, and what `POST /pulse-config` accepts. The new-tile gate
  (`validateNewTile`) moved to `features/pulse/report-draft.ts` so the tool runs the same one.
- **Real previews only.** A draft's numbers come from evidence the Ask loop gathered, or from ONE
  `executeMetricCalls` call for the latest window (`draftPreviewData`, which the regex route uses too). The random
  preview arrays in `pulse-agent.ts` are gone; a preview the data service does not back is null (the route) or a
  refused draft (the tool — a metric must be a computable dictionary metric).
- **Decision 2: a draft PULSE, not a config tile.** With no pulse in context, Ask's `AskResult.pulseDraft` renders on
  the answer card as "Munim drafted a pulse card … Nothing is created until you accept it"; **Open in Pulse Studio**
  previews it in the reused `AgentDrawer` (real numbers, no prompt) and **Accept** creates a draft pulse — `POST
  /api/pulses` with `status: "draft"` and the draft's one card (a registered report's `kind: "report"` card, or an
  `kind: "answer"` card refreshable from its calls) — then opens `/pulse/new?open=<id>`. With a pulse in context a
  registered report becomes the Phase D `pulseProposal` (`computePulseProposal`). The accept carries the answer's
  `askId` (`ask_llm_run.proposal_accepted`); so do `POST /pulses/:id/cards` and `POST /pulse-config`.
- The Pulse Config page that used to mount `AgentDrawer` is not routed (`/pulse-config` redirects to `/pulse`), so
  the drawer is reused from the Ask answer card; the typed-prompt path (`/pulse-agent`) stays as its fallback until
  the bank says the tool matches the eight patterns better (spec §7 P4).

## Pulse card shape standard (Abhishek, 3-Sep-2026) — every new pulse card, Ask Munim included

A pulse card is EXACTLY what was asked — one visual. Written three times so it cannot drift:
the answer prompt (pipeline-steps.ts rule 15, model-facing), the design-review checklist
(graph.ts, the critic), and `features/pulse/lib/card-shape.ts` (deterministic, at the card
boundary; chat is never touched).

- Default is a TABLE. A single number is one summary tile. A chart ONLY when the user says
  chart/graph/plot/trend — never inferred from the data. No stat band above a table, no extra
  chart, no second table, no breakdown the user did not ask for.
- Orientation: entity/date column first, metrics as columns, ≤8–10 columns. One metric across
  dates → Date rows. One metric across dates × a few entities → dates as rows, entities as
  columns. Many entity values or several metrics → entities as rows, metrics as columns. Dates
  newest first.
- Baseline: the user's if named; otherwise a DEFAULT the user can drop ("no baseline"). For
  a date-scoped ask (yesterday, a given day) the default is the SAME DAY LAST WEEK; for
  anything else the average of the rows shown; a % where it helps. Never a placeholder
  column ("No baseline available" down every row) — omit and say so in the summary line.
- How the same-day-last-week baseline is gathered (3-Sep): the main call repeated with
  `"offsetDays": 7` on its dateRange — `{"lastNDays": 1, "offsetDays": 7}` — the SAME window
  shifted back seven days, on the same table, dimension and filters. Because it is the same
  call over an earlier window it exists at any grain (SKU, category, store); the
  weekday-matched `orders.baseline` is only for explicit above/below-baseline questions. The
  planner prompt asks for the call, and `ask/pulse-card-baseline.ts` GUARANTEES it in code
  after planning (pulse destination + a single-day window + no "no baseline" / named
  baseline in the question + no comparison call already planned) — live runs at
  temperature 0 emitted it for one question and dropped it for the next, and a default the
  user can drop has to be there to drop.
  The data service resolves the window in one place (`artifacts/data-service/date_window.py`,
  echoed back as `meta.window`), and the gathered block labels it
  "same day last week, 2026-08-25" / "2026-08-01, 7 days earlier". The grammar is
  documented in `metric-tool.ts` (`MetricDateRange`) and `main.py`'s `/data/metric` header;
  `offsetPeriods` (whole N-day periods back, used by RCA) still works and adds to `offsetDays`.
- Title = a short name. One summary line under the table (the answer prose, clamped to two
  lines on the card).
- THE CARD CONTRACT (3-Sep, `card-contract.ts`): every answer carries `card` — `title` (a name, 2–8
  words), `headline` (one sentence that reads the data — the summary line), `baseline` (what the
  comparison column is), `suggestions` (kind metric | baseline | formatting | question — recommendations
  the reader may pick, never applied silently; the answer's followUps fold in as "question"). The model
  fills it (answer rule 16); the server validates the shape (zod) and REPAIRS deterministically — an
  imperative/narrated/sentence title falls back to the spec name, then a code title, then the question
  minus its preamble; a long headline is cut to one sentence; repairs are logged. No model retry. Blocks
  stay the typed list (several tables/charts are fine); the pulse profile decides what renders. Client:
  `card.title` leads the title order, `card.headline` is the bottom note, suggestions show on the
  proposal card as "Suggested next".
- Derivation is ONE general rule (core rule 8, be589eb): derive anything from numbers gathered this
  turn, label the column, every derived cell must reconcile — the gate checks each table cell
  row-locally against its own row, gathered scalars, and the column's sum/mean. No whitelist.
- In code as well: `breakdown-shape.ts` shapes any breakdown the prose→table safety net lifts (entity/date
  first, store names, ₹ formatting, the orientation rules, a code title); `metric-tool.ts` sends the model a
  breakdown whole (series cap 120, was 40 — an 11-store × 7-day series was arriving truncated).
- Derived figures the standard asks for (unit price, share %, Total/Average rows, vs baseline) are the ONLY
  arithmetic the model may do (core rule 8) and each is re-checked column-aware in `answer-validator.ts`; the
  planner gathers their inputs (window total, units, `orders.baseline`) for pulse-card asks.
- If the exact data is not recorded (e.g. SKU sales exist only for web orders) the answer says
  so and gives the closest honest table — never a silent swap to a different breakdown.

## One source of truth (Phase 0) — do not regress
- **Every business figure in a Pulse report comes from the Python Data Service** via the typed adapter `data-service-adapter.ts` — the same source the dashboard reads through the analytics proxy routes. The Pulse feature contains NO sales/bill/inventory math, no seeded formulas, no hardcoded figure mirrors.
- The adapter returns an explicit `Result<T>` (`{ ok: false, kind, error }` on timeout/service_error/empty_data/malformed_row/unknown_store/date_gap/partial_day/network_error) and logs every failure. The service reports per-store and network `baselineDays` plus `storesReporting`/`storesExpected`; a store with no same-weekday baseline (null pct fields) or an incomplete latest store-day fails visibly — never a fake 0% variance or a partial-day network total. The PNG render cache keys on view-model content, so fresh figures can never be served a stale image. `getNetworkSummaryData()`, `getStorePulseData()`, `buildFounderMessage()`, and `buildManagerMessage()` are all **async** and return `null` on failure; `renderReportCard()`/`buildCaption()` throw. Callers must surface the failure (failed delivery log, 5xx response) — never substitute zeros or plausible demo values.
- Report dates and the baseline weekday come from the service's `reportDateLabel`/`baselineWeekday` fields (the CSV's latest store-day), **not** the wall clock.
- Alert and slippage wording has one authoritative copy: `artifacts/data-service/config.py` (`ALERT_SPECS`, weekday-parameterized, with `type`). Do not duplicate these strings in TypeScript.
- Parity is enforced by `parity.integration.test.ts` (CSV row ↔ data service ↔ rendered report; auto-skips if the local Data Service is down) and adapter failure modes by the failure-taxonomy suite in `pulse.test.ts`.

## Model prose is verified before it ships (27-Sep-2026, `PULSE_NARRATION_VERIFY`, default on)

Three places ask Gemini for prose over already-computed numbers: the digest
card's title/why/driverSummary (`digest-service.ts` `narrateCard`), the
answer-card note (`answer-card.ts` `narrateAnswerNote`) and the WhatsApp
phone layout's hero/secondary/title (`wa-adapt.ts` `sanitize`). Each prompt
says "do not invent, adjust, or restate any number"; `narration-verify.ts` is
the check the prompt cannot be. Every figure in the model's text must bind,
within the precision it was displayed at (the answer validator's own
`extractNumbers`/`displayTolerance`), to a figure the card was given; a hero
or secondary VALUE must equal a given display string byte for byte. The hero
is resolved as ONE row (`backedHero`): its label, value and delta always
belong to the same given figure — a re-typed driver value becomes that row's
own, a hero that binds to no row ships the draft's headline whole, never the
headline value under a driver's label. When two rows show the same value
(two stores at ₹2.9L) the hero's label, then its delta, picks the row. A
secondary tile is kept when its value is a given string (the headline's
deltas included), states no number at all ("n/a"), or its first figure binds
to exactly one given string. Measured on real cards in
`eval/ask-munim/runs/2026-09-27-pr89` (Part D). Any miss
aborts the model's prose and ships the deterministic fallback that already
existed for a failed Gemini call, and the log names the rejected figure. A
digest `why` also loses a cause the driver rows do not name (the no-cause
guard's rules, scoped to that field). `off` restores the unchecked prose.
Pinned by `narration-verify.test.ts` and `wa-adapt-hero.test.ts`.

### The phone-layout call itself (27-Sep-2026)

Part D of that run found the Hourly Store Sales layout falling back 6 times
of 6. The reply was not malformed JSON, it was starved: `maxOutputTokens`
counts thought tokens, the call set no `thinkingConfig`, and the model spent
1,470 of its 1,536 tokens thinking (finish reason `MAX_TOKENS`). What came
back as text was the tail of its thinking. `adaptForWhatsApp` now sends a
`responseSchema`, `thinkingLevel: LOW` and a 4,096-token cap; a reply that is
not a layout (unparseable, empty, no hero) is retried ONCE at 8,192, then the
deterministic fallback ships. A call that throws is not retried. Measured
after: 3 of 3 valid, 123–200 output tokens, about 2.5 s (was about 1,530
tokens and 8–9 s).

The label beside a headline figure that the model did not label — the
fallback layout, and a model hero that bound to no row — is the card's own
name (from the pulse's card list) when the caller sent it, else the narrated
title shortened at a word and before its first figure, inside the same
24-character budget as every other label. Never the sentence cut at 24.
A label the model wrote that runs over the budget is cut at a word too, so
a figure is whole or absent (the plain cut shipped "Cumulative Sales at
17:0"). The call goes through `lib/gemini-reply.ts`, the helper every small
Gemini call shares (`docs/features/gemini-thinking-cap.md`).
Pinned by `wa-adapt-robust.test.ts`.

## Important behavior — do not change
- Express route order in subscriptions: static paths (`/matrix`, `/suggestions`, `/activate`, `/deactivate`, `/for-pulse`, `/delivery-log`) are registered **before** `/:id` and `/:id/delivery-log`.
- Scheduler dispatches **only enabled, channel-linked subscriptions**. Legacy rows without `channelId` are preserved but never dispatched.
- Scheduler: ±90s jitter; same-minute sends to one channel are sequenced anchor-first with 5–15s spacing; group sends require cached group metadata; stale data logs `skipped_stale` and notifies the channel owner.
- Idempotency: before each send the scheduler INSERTs a durable "sending" claim into `pulse_delivery_log`, protected by a partial unique index on (subscription_id, scheduled_for) over `sending`/`sent`/`unknown` rows — concurrent runners and restarts cannot double-claim a slot. Claims resolve to `sent` (slot closed forever) or `failed` (slot reopens for retry). Claims left in `sending` by a crash are marked `unknown` on boot and never auto-retried (the send outcome is uncertain).
- Registered channels are the only delivery targets on **every** send path: `POST /api/whatsapp/subscriptions` requires an active `channelId` and resolves the target JID server-side from the channel; a client-supplied `targetJid` that differs from the channel's registered JID is rejected. `/subscriptions/activate` likewise rejects deactivated channels. The dispatch pipeline enforces a non-bypassable channel authorization gate (`verifyChannelAuthorization`): scheduled sends, the in-group SEND NOW command, and manual `sendNow()` all refuse legacy/unlinked subscriptions and deactivated channels — `bypassSuppression` only skips idempotency/suppression checks, never channel authorization. `POST /api/whatsapp/send-report` accepts a `channelId` (preferred) or a `to` JID/phone, but `to` must match a registered active channel's JID; arbitrary raw targets are rejected.
- Upgrade path: production deploys have no drizzle-kit push step, so the API applies the delivery-model schema delta (channel table, subscription columns, claim index) idempotently on boot via `src/lib/ensure-schema.ts` before seeding and scheduling. New delivery-model DDL in `lib/db/src/schema/index.ts` must be mirrored there.
- Suggestions are deterministic: channels ranked by function-tag overlap, cadence affinity, and co-occurrence (top 2 pre-checked, each with a reason); times from store hours → modal send time → cadence default.
- Report renderer is **registry-driven**: `renderReportCard(registryId, storeId?)` and `buildCaption(registryId, storeId?)` take a metrics-registry id (R1…R7) and compose the card/caption from that entry's `metrics` array and `vizType` — there is no hardcoded layout switch on pulse ID or reportType code, and no route-level allowlist of renderable types. Legacy `founder`/`manager` aliases map to R1 (network/store scope). Store scope comes solely from the presence of `storeId`. Unknown registry ids throw. Every rendered tile resolves to a service-backed view-model value (`resolveMetric` in report-renderer), all on the data service's v3 universe (8-Sep-2026): v4_trading_day → `/data/v3/pulse/network-summary` / `/data/v3/pulse/stores` (or the weekly aggregate `/data/v3/pulse/weekly` for weekly-cadence pulses like R4 — a weekly pulse whose weekly fetch fails is refused, never silently backed by daily figures), hourly_billing → `/data/v3/pulse/store-hourly/{id}`, v4_inventory_current / v4_inventory_snapshot → `/data/v3/pulse/inventory` (the Inventory & Cash board's own registry numbers) or drop sell-through (`/data/v3/drops`, `/data/v3/drops/{id}/sellthrough`), order_lines → category mix (`/data/v3/pulse/category-sales`, R4), campaigns → holdout attribution (`/data/v3/campaigns/attribution`, R7 — lift/incremental revenue/ROI are agg_campaign's own columns; match rate is not measurable on v3 and renders as "n/a (all recipients identified)"). The retired `orders` / `inventory_snapshot` metric names are accepted as aliases so cards persisted before 8-Sep still render. All seven registry pulses (R1–R7) render end-to-end. A pulse whose metric list references a source the Data Service does not back is **refused with an explicit error**, never rendered with placeholder "—" values. `vizType` controls layout: `stat_card` (hero + tiles + alert box), `line` (pacing sparkline), `table` (one row per metric), `bar` (category share of week sales, drop SKU sell-through, or hourly bills-vs-expected).
- Report renderer caches PNG output server-side. The cache key AND the dispatch `payload_hash` both cover the pulse's metric list, so editing a registry entry's metrics invalidates cached renders and produces a new hash automatically. The registry id ↔ reportType code mapping has one authoritative copy: `report-meta.ts` (`registryIdForReportType`/`reportTypeForRegistryId`); `subscription-lifecycle.ts` re-exports it.
- Cron expressions are validated server-side before a subscription is saved.

## Pulse Studio — the Ask Munim dock on Pulse Config (2-Sep-2026)
Spec: `docs/design/pulse-studio/README.md` (+ `PLAN.md`, `OPEN-QUESTIONS.md`).
- The dock is the board dock: `EditChatPanel` (now in `features/ask/components/EditChatPanel.tsx`, re-exported from
  `BoardAskPanel.tsx`) in `variant="dock"`, consumed by `features/pulse/components/PulseDock.tsx`. Thread key
  `pulse-dock:<pulseId>`, history ref = pulse id. Layout by `PulseStudioFrame` (config 330px · chevron · preview · dock);
  state in `features/pulse/studio.ts` (`dockOpen`, context, collapse persisted as `pulse-dock-config-collapsed:<pulseId>`,
  the on-card preview).
- Every "ask Munim" affordance on `PulseCreateStep.tsx` opens the dock in context — no `navigate("/ask?ctx=pulse…")` remains:
  card-row glyph and digest-card header glyph → that card; "Ask Munim to create an additional card" → whole pulse,
  composer pre-filled; the Layout option and Redraw → whole pulse, sends "Convert this pulse for WhatsApp"; the pill →
  whole pulse; the glyph on a phone-pane card → the WhatsApp version of that card.
- Context kinds sent to `askQuestion()`: `pulse` (whole), `pulse-card` (ref `<pulseId>:<cardId>`; the server adds a
  FOCUSED CARD block and targets registry proposals at that card), `pulse-wa` (never reaches the model — the dock routes
  those messages to `wa-redraw` with the card id). Every new pulse is a server draft (row 249), so the dock mounts on
  the create step for new and existing pulses alike; the legacy browser-local `?draft=` route keeps its navigate-to-Ask
  round trip only for old links.
- TITLES ARE NAMES (Abhishek, 2-3 Sep). Order: tile-spec title → the model's report name (`answer.spec.name`) →
  headline → the question minus its "add a card that…" preamble; narration ("I have…", "This is a…") is never a
  name. Design review now checks title wording too (graph.ts checklist, ≤50 chars, no sentence/caveat). Residual
  design-review findings ride in `boardCard.errors`; the dock shows them on the proposal card ("Design review
  flagged") — visible, never blocking.
- TEXT BUDGET ON THE CARD (docs/BOARD-DESIGN-GUIDELINES.md; Abhishek, 3-Sep: it governs the rendered card, not the
  conversation). A frozen pulse answer card drops the model's note blocks from between the visuals and keeps ONE
  bottom note — headline, else first note, else prose — clamped to two lines (full text on hover). Chat is untouched.
- EVERY WHATSAPP ACTION IS SAID IN THE DOCK (Abhishek, 3-Sep). The "Also send to WhatsApp" accordion keeps only
  the Layout radio (Pulse Digest View / Update Pulse Digest to fit WhatsApp), the badge, the groups and the test
  send. The old tweak box, "Redraw", "Attach look" (reference screenshot), the undo stack and the "Update the
  WhatsApp layout" button are gone. Their jobs: convert → "Convert this pulse for WhatsApp" (Layout option or
  chip); update after a card is added → "Update the WhatsApp layout" (chip when the phone layout is in use; the
  card-added note says so); redraw one card → the WhatsApp-version context; questions → the dock. A Munim glyph
  next to the second Layout option (`wa-layout-ask`) reopens the dock in pulse context. No auto-close on approve.
- ONE CARD AT A TIME (Abhishek, 2-Sep): while a proposal is previewing, opening another card's context or sending
  another change is refused ("Approve or discard the change previewing on … first") and the page scrolls back to the
  card; "undo that" is still allowed. The pending preview is stored per pulse in localStorage
  (`pulse-dock-preview:<pulseId>`) so a refresh or a trip away brings it back on its card with Approve/Discard; it is
  cleared on Approve / Add / Discard. The digest and the send never see it.
- Card edit lane = preview → approve. The model returns the complete modified answer card; the proposal card's
  row/column diff is computed client-side (`features/pulse/lib/card-diff.ts`). The proposal previews ON the digest card
  automatically when it arrives and the pane scrolls to it (amber "Preview · not in the digest", struck REMOVED rows, NEW
  tags; a new card is a ghost at the end titled from the answer's spec/headline, never the raw question); Approve =
  `PATCH /cards/:cardId`
  (same card id, digest history continues). No pulse spec versions yet — "undo that" re-PATCHes a snapshot of the
  replaced card and the applied chip says so (a snapshot, not a version history).
- UNDO SURVIVES A RELOAD (3-Sep): every approve that replaces a card (dock approve, swap, and the restored-preview
  approve on the page) pushes `{cardId, title, card, at}` onto `pulse-dock-undo:<pulseId>` in localStorage (newest
  last, last 5); "undo that" pops from storage, so it works with the dock freshly opened; removing a card or deleting
  the pulse drops its entries and entries whose card is gone are ignored.
- The diff shows rows/remove/add only when it could key the change (`confident`); otherwise
  "Card recomputed — compare on the preview". Fixed cards (registry/template, delivery-wired) keep the digest glyph but
  the dock offers a rebuild as a NEW answer card, never an in-place edit.
- WhatsApp lane: convert = `wa-adapt` (+ `wa-redraw` when a description is typed) → the compare pane with an amber
  "Preview · not sending yet" badge and Use for WhatsApp / Keep digest view. Only "Use" flips `waLayout`; Keep leaves the
  variant saved and the Layout sub-copy says so. After an approved card edit while the phone layout is current or
  proposed, Munim posts the amber follow-through note with Redraw now / Keep it chips.
- The digest page (`/digest`) is untouched: `DigestCardShell`'s glyph, badge, tone and ring props are optional and only the
  pulse page passes them.
- **Card numbers in the dock (3-Sep).** A `pulse-card` / `pulse-wa` (and board `tile`) ask carries a `CARD NUMBERS (as
  rendered <asOf>)` block after the context description — the card's rendered rows / chart points (≤40 rows, ₹ and %
  exactly as the card prints them) plus its headline. Built by `features/ask/card-numbers.ts` as a TEXT PROJECTION of
  the same model the UI renders, never a recompute: registry/live cards go through `resolveSources` + `buildCardModel`
  (the `GET /cards/:cardId/model` path), answer cards read `cardSpec.answer` (what `AnswerCardPreview` draws), the
  WhatsApp variant reads `cardSpec.waVariant.spec`, legacy R-code cards use `buildCaption`. When the model cannot be
  built (snapshot missing, Data Service 502, no renderer) the block says `card numbers unavailable: <reason>` — never
  silently omitted. The same block grounds the review gate (see `docs/features/ask.md`).
- LAYOUT SWITCH IS OPTIMISTIC (Abhishek, 3-Sep: "Pulse Digest View" took 10–20s to take, nothing on screen). The Layout radio, its badges and the compare pane's "Use for WhatsApp" flip from local state on the click and show "Switching…" until `PUT /wa-state` returns; a failure rolls back with a toast. `useSetWaState` cancels in-flight `["pulses"]` refetches and patches the pulse in the cache from the PUT's response instead of invalidating, so the control never waits on the full list. Both options stay usable while wa-adapt/wa-redraw run (the second then opens the dock without re-sending the convert).
## Pulse Studio (Pulse Config)
- **Card preview has three honest states (3-Sep).** The digest pane's saved-card preview reads `GET /api/pulses/:id/cards/:cardId/model` (`DigestCardPreview` in `renderers/CardRenderers.tsx`). A non-2xx or network failure shows **"Couldn't load this card's numbers"** with the server's reason (materialization messages are translated: "Object not found: …" reads "snapshot not published for the current data version") and a **Retry** that refetches only that card. A 2xx whose model has no rows (every list empty, or no model) shows **"No data captured for this card."** A 2xx with rows renders. A failure must never be dressed as an empty dataset — the 3-Sep screenshot had three registry cards reading "No data captured" while the endpoint was answering 502. Model queries do not auto-retry; the Retry button is the retry. Draft registry chips (`meta/preview-model`) follow the same rule.
- **Refresh now.** `POST /api/pulses/:id/refresh` re-runs the pulse's digest refresh through `triggerDigestNow` — the same path a just-created pulse (`refreshDigestSoon`) and the digest board's all-pulses `POST /api/digest/refresh` use — waits up to 55s for the cards to rebuild, then answers `{ ok, pending, refreshed, refreshedAt }` (202 with `pending: true` if the rebuild is still running; `refreshedAt` is the newest `digest_card.run_at` for the pulse). 409 for drafts. Not owner-gated: like the digest's own refresh it recomputes shared cards from shared data and changes no configuration. The client hook `useRefreshPulse` (`pulses-api.ts`) invalidates that pulse's card-model queries and the digest board, so both surfaces update in place — no browser reload. Controls: **Refresh now** beside the PULSE DIGEST VIEW stamp on Pulse Config (the stamp reads "Refreshing…" while it runs, then "refreshed HH:MM" in IST), and **Refresh now** in the digest board's card menu. Pinned by `renderers/DigestCardPreview.test.tsx`, `pages/PulseCreateStep.refresh.test.tsx`, and `digest/components/DigestCard.refresh.test.tsx`.
- Out of scope of that change: why a `materialization_snapshot` row can point at an object missing from the payload store for the current data version (the v3 materialization / data-service work). Refresh now re-runs the digest build; it cannot republish an immutable snapshot row.

## Verification
```sh
pnpm run check:pulse
pnpm --filter @workspace/api-server exec vitest run src/features/pulse/channels.test.ts
```
