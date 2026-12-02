---
name: munim-prod-smoke
description: Smoke-test the deployed Munim app (prod munim-intelligence.fly.dev or dev munim-dev.fly.dev) through the real UI after a release — the journey checklist, the Ask question set, the pass criteria, and the browser-driving tricks that work when screenshots time out.
---

# Munim — prod smoke test

Run this after every `main` release (deploy-prod finishes) and after any dev deploy
that changes a surface you cannot cover with unit tests. It is a **journey** check,
not an eval: it proves the deployed build serves, authenticates, renders real
numbers and answers a question. Accuracy work belongs in `munim-ask-eval`.

Budget: ~15 minutes, 4–6 Ask questions (≈2–3¢ each — see [[munim-llm-cost]]).

## 0 — Before you start

- **Abhishek signs in.** Claude cannot pass `/login` ([[munim-verify-without-login]]).
  Ask him to open the target app in the Browser pane and sign in, then drive that tab.
- Targets: prod `https://munim-intelligence.fly.dev`, dev `https://munim-dev.fly.dev`.
- **Dev and prod share one Neon database.** Boards, conversations, channels and
  subscriptions created on dev are visible on prod and vice versa. A leftover test
  board shows up in both; a conversation you started on dev appears in the prod
  sidebar. Do not read "it is on prod" as "prod created it", and never leave test
  boards or pulses behind.
- Confirm the build you think you are testing:
  `gh run list --workflow deploy-prod.yml --limit 1` and the commit it names.

### Driving the browser

The Browser pane's screenshots time out when the Claude window is behind another
window. Do not fight it — drive by JavaScript and read with `get_page_text` /
`read_page` ([[munim-browser-pane-testing]]):

```js
// Radix menus do not open on .click() — they listen for pointerdown.
const pd = {bubbles:true, cancelable:true, pointerId:1, pointerType:'mouse', button:0, isPrimary:true}
el.dispatchEvent(new PointerEvent('pointerdown', pd))
el.dispatchEvent(new PointerEvent('pointerup', pd))
el.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true}))
// then read: [...document.querySelectorAll('[role="menuitem"]')].map(e => e.textContent.trim())
```

Useful test ids: `board-menu`, `board-print`, `visibility-toggle`, `save-a-copy`,
`transfer-owner`, `board-ownership`, `private-chip`, `view-only-chip`.

Ask questions run 40–90 s — longer than the 45 s `javascript_tool` timeout. Fire
them without awaiting, park the result on `window`, and poll in a later call:

```js
window.__pt = window.__pt || {}
const t = await fetch('/api/conversation/threads', {method:'POST', headers:{'Content-Type':'application/json'},
  credentials:'include', body: JSON.stringify({context:{kind:'general'}, fresh:true})}).then(r=>r.json())
const tid = t.startedThreadId
const t0 = Date.now()
fetch('/api/ask', {method:'POST', headers:{'Content-Type':'application/json'}, credentials:'include',
  body: JSON.stringify({question: Q, threadId: tid})})
  .then(r=>r.json()).then(j => { window.__pt.q1 = {ms: Date.now()-t0, res: j} })
```

**Always create a fresh thread per question** (`fresh:true`). Without it concurrent
asks share the account's active thread and the router reads the second question as
an edit of the first ([[munim-eval-shared-thread]]).

## 1 — The journey checklist

Copy this block into the session and tick each line with the evidence (status code,
figure, latency). A journey without a number beside it did not get tested.

### A. Serving and session
- [ ] `GET /api/healthz` → 200, under ~3 s (first hit after a deploy can be slow)
- [ ] `GET /` → 200 and the app shell renders (not a blank page, no 502)
- [ ] Signed-in session survives a reload; `GET /api/boards` returns the board list
- [ ] Browser console has no uncaught errors on first load

### B. Boards
- [ ] Home board renders with real figures (₹ values, not "—" or an error tile)
- [ ] Each built-in board opens and every tile resolves: Sales Deep Dive,
      Sales Live Tracking, Product Catalogue, Inventory & Cash, Web Flow
- [ ] Tile numbers are plausible (net sales in ₹L/₹Cr, stock units, days of cover)
- [ ] Sort a table tile — the order changes and the footer shows the sort state
- [ ] "View as chart" switches a table tile to a chart and back
- [ ] Board options (⋯) → **Print / Save as PDF** opens the print dialog; in the
      preview the sidebar, top bar, Ask pill and tile controls are gone and the
      board title, freshness line and full tables remain, on a light background
- [ ] Create a board, add one tile through Ask, then delete the board
      (sidebar "Actions for <board>" → Delete board) — leave nothing behind
- [ ] Private/public toggle and "Save a copy" work on a board you own

### C. Ask Munim
- [ ] A plain lookup answers with a figure and a source line
- [ ] A "why" question returns an investigation, not a bare restatement
- [ ] A chart question renders a chart (not a table fallback)
- [ ] A follow-up in the same thread is treated as a follow-up (no re-planning
      from scratch, the answer references the previous turn)
- [ ] Attach a small CSV from the browser and ask about it — the upload itself
      (a `PUT` to the bucket, status 200) is part of the check: it was broken
      for weeks while every server-side test passed
- [ ] Save an answer as a card to a board, then open the board and see it
- [ ] No answer contains a placeholder, an offer ("I can add…"), or a figure that
      does not appear in the data table beneath it

### D. Pulse, digest and delivery (read-only unless asked)
- [ ] `/pulse` lists pulses and a preview renders a card image
- [ ] `/digest` lists subscriptions and recent cards
- [ ] `/channels` shows the WhatsApp connection state and registered channels
- [ ] **Do not send** a WhatsApp message unless Abhishek asks for it in that session

### E. The rest of the surfaces
- [ ] `/metrics` — the dictionary lists metrics with definitions
- [ ] `/targets` — targets load
- [ ] `/boards/actions` — "What needs you today" renders items or an honest empty state
- [ ] `/config` — analytics config loads
- [ ] Dark mode toggle: no unreadable text on any board

## 2 — The Ask question set

Four to six questions, one thread each. Rotate the last two so the set does not
become a memorised path. Every question below is answerable from `data/v3`.

**Fixed three (run every release):**
1. `What were yesterday's network net sales?` — scalar, fastest path, proves the
   whole chain is alive.
2. `Chart net sales by store for the last 7 days versus the 7 days before.` —
   chart + baseline pairing (the offset-window bug class).
3. `Which store had the biggest drop in net sales last week compared with the week
   before, and why?` — RCA path; the answer must name verified drivers only.

**Rotating pool (pick two or three):**
- `Which product categories have more than 60 days of stock cover, and how much
  capital is tied up in each?` — threshold + two measures in one table.
- `How many SKUs are available on each sales channel?` — semantic-layer gap; on a
  build with `ASK_WORKFLOW_PROFILE_TABLE=on` the trace should show `profile_table`.
- `Show stock movement for the last 30 days by store.` — date-window regression
  check (a known bug once answered with all-time totals).
- `Which SKUs are out of stock in more than three stores today?` — entity attribution.
- `What is the sell-through of the current drop, and is it ahead of the last one?` —
  drop metrics + comparison.
- `Which day of the week earns the most, and has that changed this month?` —
  weekday grouping, a shape the executor has rejected before.
- Then a **follow-up on the previous thread**: `Now show that as a chart.` /
  `Break the worst one down by category.` — proves thread context and the edit path.

**How to read the result.** For each: latency, cost (from the ledger row), whether
the validator flagged anything, and whether the numbers in the prose appear in the
table beneath it. A wrong number is a P1 finding; a slow answer is a note.

## 3 — What counts as a failure

| Symptom | Almost always means |
|---|---|
| 502 / blank app | The Fly machine is down or the deploy failed — check `flyctl status -a munim-intelligence` and the Actions run |
| Sign-in 500, `endpoint has been disabled` | The shared Neon endpoint is disabled — only Abhishek can re-enable it at console.neon.tech |
| Board tiles error, Ask works | The data service (`munim-data`) is down or cold — dev's auto-suspends. It has no public address (28-Sep-2026): check it through a tunnel, AGENTS.md "Reaching the data services" |
| `upstream-unavailable`, `retryable: true` | Gemini 503 "high demand" — the 3.7→3.6→3.8 fallback chain exhausted; retry once in a fresh thread |
| 429 on every Ask | The Gemini monthly spend cap ([[munim-llm-cost]]) |
| Attaching a file fails; console says "blocked by CORS policy" on a `tigris.dev` URL | The bucket's browser-upload rule is missing or does not name this app's address — AGENTS.md "Product boundaries". Found 28-Sep-2026: no rule had ever been set |
| Tiles under a "previous data" header | Snapshot poisoning from the other environment ([[munim-shared-neon-snapshot-poisoning]]) |

## 4 — Write the result down

- Report per journey: what passed, with the number that proves it.
- Anything broken goes to the master tracker ([[munim-master-tracker]]) as a row in
  the current group, with the question or route that triggered it.
- Note the commit and the flag set the run tested — prod and dev run different Ask
  flags, so "works on dev" is not "works on prod" ([[munim-harness-flag-parity]]).
