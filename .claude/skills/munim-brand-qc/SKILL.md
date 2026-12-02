---
name: munim-brand-qc
description: Quality check for a NEW brand on Munim (brand mode, MUNIM_BRAND_DIR) — run after onboarding or migrating a brand folder and before the brand sees it. Walks every board, pulse card and action surface on the brand's real data against a fixed checklist (long lists, ₹0 rows, channels, case duplicates, real hours, hidden boards, card sizes, DuckDB spot checks, retail wording, product names, forecast tile, capabilities.json, business context). Use whenever a brand folder is new or regenerated, after a connector change, or when someone asks "is this brand ready?".
---

# Munim — new-brand quality check

A brand's first look at Munim decides whether it trusts the numbers. The demo
data is small and tidy; a real export is neither (PilotStore, 2-Oct-2026: 180
categories, 4,078 SKUs, orders round the clock, one channel, no stores, no
costs). This checklist is what that first test found, so the next brand does
not find it again. Run it every time; write the findings down.

## 0 — Setup (never the shared database, never live Munim)

- Your own worktree, your own ports. Local Postgres (`C:/munim-eval-pg`, port
  5444, role `munim`): a FRESH database per run, cloned from a clean one with
  its boards, pulses, materializations and actions truncated, so everything
  seeds in brand mode:
  ```sh
  createdb -h 127.0.0.1 -p 5444 -U munim -T munim_int munim_<brand>_qc
  psql ... -c "truncate board, board_card, board_generation, board_version, board_pin,
    board_actions_mute, pulse, pulse_card, pulse_subscription, pulse_recipient,
    pulse_retirement, pulse_delivery_log, digest_card, digest_subscription,
    materialization_job, materialization_snapshot, action_insight, refresh_window,
    user_sessions cascade"
  ```
- Data service with `MUNIM_BRAND_DIR=<brand folder>`; API with the same
  `MUNIM_BRAND_DIR`, `DATA_SERVICE_URL`, `DATABASE_URL` (local),
  `ALLOWED_ORIGINS` for your web port (CORS only allows fixed ports otherwise),
  `ACTIONS_INVESTIGATION=off`, and a dummy `GEMINI_API_KEY` unless the check
  needs the LLM (state the cost first). Web with `API_PORT`.
- Never `SET` anything through a shared `DATABASE_URL`. Never point at Neon.
- Screenshots at 1440 px (desktop) and 390 px (phone) of every visible board,
  plus every pulse card through `/api/pulses/:id/wa-preview`. Keep them with
  the run notes (`Claude outputs/<brand>-munim-test/`).

## 1 — The checklist

Mark each PASS / FAIL / N/A with the evidence (screenshot, query, file:line).

1. **Long lists paginate.** Every table tile with more than 20 rows pages 10
   at a time with numbered controls, top rows by the tile's ranked measure
   (Sales by category, Top sellers, attributes, Winners & losers quadrants,
   Days of cover, Inventory index, GMROI breakdown, Search / Product
   opportunities). No pulse card grows with the catalogue (category card is
   top 12 + "+K more"). Rule: `munim-board-tile-template`, "Long lists".
2. **No ₹0 / empty rows.** No column, row or line that is all ₹0, 0% or "—"
   because the brand lacks a source (Retail column without stores, a flat ₹0
   Retail line, "Today" all "—", attribute values with no sales, categories
   with no sales on a card). Hidden, never zero.
3. **Channels shown correctly.** One channel → Overall alone with the note
   "Overall = <channel> (<source>), the only channel connected" on Sales Live
   (now band, How today is filling, Week and month), Sales Deep Dive (hours,
   category / product switches) and Product Catalogue (no channel switch), and
   the Live and Catalogue-health pulse cards. Several → Overall plus each,
   named from the data. Never Overall and Website side by side with the same
   numbers. Model: `docs/features/boards.md`, "Channels".
4. **Category and vendor case duplicates.** Query the distinct values and
   look for case / whitespace twins ("Bottle" / "bottle", "Soft Toys" /
   "Soft Toy" / "soft toy", a vendor with a trailing space, a blank vendor):
   ```sql
   select lower(trim(category)) k, list(distinct category), count(*)
   from 'dim_sku.parquet' group by 1 having count(distinct category) > 1;
   ```
   Same for `vendor`, `product_type` and attribute values. Fix in the
   connector / exporter (normalise), not on the board.
5. **Hourly from real timestamps.** Sales through the day, Sales Live and the
   Live pulse must reproduce `sales_line.hour` sums over 0–23 (an online brand
   trades round the clock; PilotStore does ~35% of orders 21:00–09:00). Spot
   check "sold by HH:00" against `sum(net_sales_inr) where hour < HH` on the
   latest day. A 10–20h spread is the retail model leaking in.
6. **The clock is the brand's real hour.** After 21:00 the board reads
   "by 22:00 / 23:00", never "by 21:00" (brand mode is not clamped to 10–21).
7. **Hidden boards really hidden, and no links to them.** `/api/capabilities`
   lists the hidden boards; they are missing from the nav, 404 by URL, not
   warmed at startup (no data-service 404/500 in the API log), not counted in
   "Actions across boards", and no tile copy, action line or Ask suggestion
   points at them ("see Inventory & Cash", "store allocation").
8. **Pulse card sizes.** Every card renders (200) and stays phone-sized: no
   card taller than ~2,500 px, no cut-off titles or sub-lines, no tofu glyphs
   (≥, ₹ in a font without them), labels in ₹k below a lakh, no "see card 2"
   that does not exist, no gainers / decliners card permanently empty because
   of a rupee floor sized for another business.
9. **Numbers spot-checked against DuckDB.** At least three figures from the
   brand's own Parquet, independently: yesterday's sales and bills (stat
   band), one product's yesterday sales and share (contributors card and
   board must agree), and "sold by HH:00" (Live). Write the query and both
   numbers down. A mismatch is a bug in the one computation, not a rounding
   note.
10. **No Retail where there are no stores.** `has_physical_stores=false` →
    no Retail column, toggle, line, "retail ₹0", footfall, store allocation,
    "per store" copy, store-pace / profit-per-store / areas tiles, or Ask
    suggestions about stores and ageing stock.
11. **Product names, not ids.** Every product row shows the real title
    (Shopify `title`), not a SKU id, variant id or handle; duplicates keep a
    distinguishing tail. Images are either real or absent (no broken images).
12. **The forecast accuracy tile is present** when `has_forecast` is true
    (and hidden, not empty, when it is not), and its numbers are not 0% /
    100%. As of 3-Oct-2026 this branch has no dedicated forecast-accuracy
    tile: the forecast shows as "What is coming" (Sales Deep Dive) and the
    "vs expected" sub-lines. Until one lands, record its absence as a FAIL
    with that note, and check the forecast the board does show against
    `forecast_network_day` for the latest day.
13. **`capabilities.json` statuses sane.** Every `yes` metric renders a real
    number; every `no` is hidden; `partial` carries a note. Flags match the
    data: `has_physical_stores`, `has_sessions` (sessions days > 0),
    `has_customer_ids`, `has_forecast`, `stock_reliable`, `cost_coverage`
    (0 → no margin anywhere: a "100% margin" is 1 − 0/sales). `data_window`
    matches the Parquet's real min/max date.
14. **Business context reviewed.** `business_context.md` and
    `semantic_overlay.json` describe THIS brand (channel, catalogue, price
    points, seasonality), contain no numbers (framing only), and no retail
    copy left from a template. Sample questions answer on this brand's data.

## 2 — Lessons from the first brand (PilotStore, 2-Oct-2026)

From `d2c-analytics-agent/Claude outputs/pilotstore-munim-test/README.md`. Each
was a real defect on first contact; check the class, not just the instance.

- **An online-only brand crashed Sales Live**: the data service omits the
  `stores` channel and the web indexed it blind. Any code that indexes a
  channel / store / pane by a fixed key must tolerate its absence.
- **A false 100.0% margin** with no unit costs. Every derived ratio needs its
  inputs' capability, not just its own.
- **Invented hours**: the trading-hour aggregate spread the web day over
  10–20h; "sold by 16:00" read ₹44.2k against a true ₹38.8k.
- **A number computed in the API server** (units × average price, share of
  the listed rows only) disagreed with the board (5.3% vs 5.4%). Pulse
  figures come from the data service.
- **A fixed ₹10k floor** sized for an 11-store chain left gainers / decliners
  empty forever. Thresholds scale with the brand.
- **A 72-row, 10,674 px category card**; a 180-row category table. Long-list
  rule.
- **Category labels duplicated by case; a vendor duplicated by a trailing
  space.** Normalise in the connector.
- **Hidden boards still warmed at startup** (11 failed jobs) and still linked
  from tile copy and actions ("4 boards" when 2 could contribute).
- **No action item could open an investigation**: product items carried no
  target. An action surface that can never act is a finding.
- **Holistic-scan LLM spend was unmetered** (no ledger row). Any LLM call the
  QC run triggers must appear in `ask_llm_usage`.
- **"Stands at 18:00" used the wall clock against 1 Oct data**; the clock was
  clamped to 21:00. Read "now" from the data's latest day and the brand's own
  hour.
- **Local dev**: CORS allows fixed ports only — set `ALLOWED_ORIGINS`.

## 3 — Report

A short README in the run folder: setup (commit, ports, DB, brand folder,
data window), one table per surface (boards, pulse cards, actions) with
PASS/FAIL and evidence, the DuckDB spot checks with both numbers, the cost
(normally zero), and the bugs: fixed (commit) or open (file:line + proposed
fix). Stop every server you started.
