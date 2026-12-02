# Pulse Surface v2 — Data Boundary, Renderer & Unified UI

> **Status:** Planning — approved 2026-08-10
> **Demo target:** Live WhatsApp demo on dummy data with a working connection
> **Production boundary:** Dummy CSV data must be replaceable by an automated POS feed without rewriting report logic
> **Dashboard/chart redesign:** Explicitly deferred to a later refactor

---

## Context — what Task 77 already delivered

The channel-and-subscriptions refactor (Task 77) is merged and should not be re-specced. Treat the following as done:

- `channel` table, CRUD API, search-first registration picker
- `pulse_subscription` table, CRUD API with strict cron validation
- Subscription matrix UI (Channels page + Subscriptions page)
- Inline DeliveryPanel on pulse cards (suggested chips, time/day controls, Start/Stop Delivering)
- Durable pre-send dispatch claims with partial unique index
- Server-side JID resolution; all send paths enforce `verifyChannelAuthorization`
- Scheduler: ±90s jitter, same-slot sequencing, stale-skip notification, boot-time orphan recovery
- Connection status pill + drawer; WhatsApp Setup navigation collapse
- Seeded "Founder · test" channel; full feature-module docs and check scripts

---

## Remaining work — four phases

### Phase 0 — One source of truth for every business figure (demo-blocking)

**Problem:** Two systems currently compute the same business numbers independently.

The dashboard path is already the correct production boundary and must not be rebuilt:

```text
CSV / future POS feed
  → Python Data Service cache
  → Data Service endpoints
  → Node analytics proxy routes
  → dashboard
```

The data source is configurable by environment variable, and the loader is isolated so a future S3 or REST feed can replace one loading function while preserving the cache and endpoint contracts.

The Pulse path bypasses that boundary:

```text
TypeScript constants + seeded formulas
  → report-builder
  → report-renderer / WhatsApp
```

`report-builder.ts` currently synthesizes sales from seeded math over hardcoded baselines and a hardcoded per-store variance map, approximates network bills by dividing sales by a fixed constant, and gets inventory totals from a hardcoded pair of numbers in an analytics route file that is annotated as mirroring the Python service. The Python generator script exists partly to keep the CSVs reproducing those TypeScript formulas. Editing a row in `sales_daily.csv` therefore changes the dashboard but not the WhatsApp report, with no cross-system check to catch the disagreement.

**Goal:** Pulse report view models must be built from Data Service responses. Nothing in the Pulse feature may compute a business figure independently.

**Required outcomes:**
- `getNetworkSummaryData()` and `getStorePulseData()` source their inputs from the Data Service rather than local seeded formulas.
- The seeded generator functions and the store variance map are removed from the report builder.
- The hardcoded inventory headline is removed; aging totals come from the Data Service.
- A typed adapter converts Data Service response shapes into Pulse report view models. It is the only place where those two shapes meet.
- Store metadata (names, baselines, hourly profile) resolves to one definition instead of being duplicated across TypeScript data, Python config, and the generator script.
- Alert and slippage wording lives in one place instead of being duplicated across TypeScript and Python.
- Missing store-days, gaps in dates, empty results, malformed rows, and Data Service timeouts fail visibly with a logged error. They must never render as zero or as a plausible but incorrect report.
- The local demo continues to run with the local CSV source. On the dashboard path, changing the data-source environment variable remains the only source-layer change required to move toward a POS feed.

**Acceptance criteria:**
- Editing a row in `data/sales_daily.csv` changes both the dashboard and the WhatsApp report.
- No file in the Pulse feature computes a sales, bill, or inventory figure.
- The dashboard and Pulse report show the same number for the same store and day, verified by an automated test.
- A missing or malformed data row produces a logged failure rather than a silently wrong report.
- The renderer receives real aggregates from the same service-backed view models that power analytics; otherwise the generic renderer would have to be built twice.

**Out of scope for Phase 0:** Rebuilding the dashboard data path; changing the Data Service cache contract; implementing a live POS connector; generic per-pulse layout work; dashboard/chart redesign.

**Production constraint:** The target is production-ready boundary design, not a temporary demo bridge. The dummy CSV is the current source implementation; replacing that source with an automated POS layer must not require rewriting report logic.

---

### Phase 1 — Per-pulse renderer (demo-blocking; depends on Phase 0)

**Problem:** Once Phase 0 provides canonical service-backed aggregates, `report-renderer.ts` still resolves every pulse to one of two hardcoded layout branches.
Pulses with different names and different metric lists in the registry produce an identical PNG, because the renderer switches on a two-value enum rather than reading the pulse's actual metrics.

**Goal:** Make the rendered output derive entirely from the pulse's registry entry — its metric list and visualisation type — so each pulse looks distinct and correct.

**Required outcomes:**
- The renderer reads the pulse's `metrics` array and `visualisationType` from the registry for every pulse it renders; no hardcoded layout switching on pulse ID or type code remains.
- The caption/summary line is composed from the same metric list so it stays in sync automatically.
- The existing render cache, midnight flush, and `payload_hash` idempotency behaviour are preserved. The hash must change whenever the metric list changes so cached renders are invalidated on config edits.
- The renderer consumes the typed Phase 0 report view models and does not add business calculations of its own.
- All currently renderable pulses still produce valid PNGs; no regressions.

**Depends on:** Phase 0 (the renderer must read canonical real aggregates, or it would need to be built twice).

**Out of scope for Phase 1:** Adding new pulses to the registry; UI changes; the merged Pulse surface; dashboard/chart redesign.

---

### Phase 2 — Full pulse coverage (demo-blocking)

**Problem:** Only four pulses currently have `reportType` codes, so the remaining registry entries cannot be scheduled at all and show no delivery controls in the UI.

**Goal:** Every pulse in the registry is schedulable without a second edit outside the registry.

**Required outcomes:**
- `reportType` codes are derived from the registry at boot; adding a pulse to the registry makes it schedulable without a separate code change in the scheduler, routes, or renderer.
- All registry pulses appear in the Pulse Config tile catalog with functioning delivery controls.
- The renderer (built in Phase 1) handles every code the registry can produce.
- No hardcoded allowlist of schedulable report types remains anywhere in the dispatch, subscription, or suggestion paths.

**Depends on:** Phase 0 and Phase 1 (registry-derived coverage must render canonical service-backed aggregates).

---

### Phase 3 — Unified Pulse surface (post-demo, before dashboard refactor)

**Problem:** Pulse Config and Pulse Preview are separate pages. Ops must navigate between them to understand what a pulse looks like and how it is configured. The three-tap setup target is undermined by the split.

**Goal:** Merge the two pages into a single `/pulse` surface. Old routes redirect.

**Surface layout:**
- **Top:** pulse selector dropdown listing all registry pulses; each entry shows whether that pulse is currently delivering (active subscription count badge).
- **Main area (default):** the rendered PNG message for the selected pulse, as it would appear in WhatsApp. This is the view ops see first.
- **Delivery controls** (stay on the main surface, not in the drawer): channel chips, time, days, Start/Stop Delivering. These change often; burying them costs the three-tap target.
- **Top-right:** "Configure" button opens a **config drawer** over the render (not a navigation). The drawer contains definition settings: metrics list, cadence, fire rule, trigger condition, grain, name, description, backtest results.
  - Editing metrics in the drawer must update the visible render **before** saving — this is why Phase 3 depends on Phase 1.
- **Scan view:** accessible from the dropdown as a "All pulses" grid card view. Each card shows name, last delivered, and active/inactive state. Replaces the current Pulse Config tile grid as a secondary view.

**Routing:** `/pulse-config` and `/pulse-preview` redirect to `/pulse`. Sidebar nav updated to one "Pulse" entry.

**Out of scope for Phase 3:** Dashboard layout, chart redesign, visualisation improvements — those are a separate later refactor.

**Depends on:** Phase 0, Phase 1 (live render preview in drawer), and Phase 2 (all pulses must appear in the dropdown).

---

## Task alignment summary

| Task | Action | Rationale |
|------|--------|-----------|
| #29 — Stale morning brief after date rollover | **Raise to demo-critical** | Demo centres on the morning brief; a date-rollover failure would surface live |
| #78 — Keep WhatsApp linked across restarts | **Reinstate, mark demo-blocking** | Without durable auth state scheduled delivery stops silently after any restart; the demo requires a live WhatsApp connection |
| #33 — Keep tile edits after restart | **Fold into Phase 3 (Pulse surface)** | The config drawer is effectively the tile editor; edits that vanish on restart would make it broken by construction |
| #50 — Send test report from setup page | **Close** | Activation already sends a sample to every selected channel from the Pulse surface; connection diagnostics are intentionally off the delivery path |
| #49 — Show configured alert channels | **Rescope** | Delivery channels are now covered by the Channels page; this task should cover only disconnect-alert transports (email, webhook) |
| #42 — Send board card to WhatsApp subscriber | **Defer until after Phase 1** | As currently written it would build a parallel send path; it must reuse the per-pulse renderer once that exists |
| #25 — Show scheduled jobs and next fire time | **Keep open, note absorption** | Largely absorbed by the Subscriptions page; remaining work is a next-fire timestamp field only |
| #28 — Store alert thresholds vs network narrative | **Keep open, post-demo** | — |
| #51 — Disconnect alert fires after restart | **Keep open, post-demo** | — |
| #79 — Snooze channel deliveries | **Keep open, post-demo** | — |
| #80 — Real group member counts | **Keep open, post-demo** | — |
| #41 — Custom boards survive restart | **Keep open, tie to dashboard refactor** | — |
| #43 — Reorder/remove board cards | **Keep open, tie to dashboard refactor** | — |
| #34 — Undo threshold edit | **Parked** | — |
| #35 — Keep Ask thread on navigation | **Parked** | — |
| #36 — Open Ask with ⌘K | **Parked** | — |
| #37 — Blank Ask answer cards | **Demo-critical only if Ask features in demo** | — |
| #79 / #80 — Pause deliveries / member counts | **Reinstate after Phase 3** | These remain post-demo follow-on work after the unified Pulse surface; they are not part of the source-of-truth boundary |

---

## Demo readiness checklist

1. ☐ **Phase 0** — Dashboard and Pulse read the same service-backed business figures; failures are visible
2. ☐ **Task 78** — WhatsApp credentials persist across restarts; connection restores automatically (runs in parallel and blocks the demo)
3. ☐ **Task 29** — Morning brief survives a date rollover; test coverage in place
4. ☐ **Phase 1** — Per-pulse renderer live; each pulse produces a distinct correct PNG from Phase 0 aggregates
5. ☐ **Phase 2** — All registry pulses schedulable and visible with delivery controls
6. ☐ **Phase 3** — Unified Pulse surface (nice-to-have for demo, required before go-live)

---

## Deferred explicitly

- Dashboard layout redesign
- Chart redesign and improved visualisations
- Better data visualisation patterns
- Non-WhatsApp delivery transports
- Digest / message combining
- Per-store automatic fan-out UI
- Phase 0's live POS connector itself; only the source-layer boundary is required now
