# Feature: Meta Ads (sample)

Added 28-Sep-2026 for the public live demo of the D2C agent (sample store "GG Gifts"),
whose first question is "where is ad money burning". Synthetic, like every table in data/v3.

## Tables

| Table | Layer | Grain | Built by |
|---|---|---|---|
| `dim_meta_ad` | dimension | one row per ad: 3 campaigns, 7 adsets, 14 ads | `scripts/gen_meta_ads.py` |
| `fact_meta_ad_day` | raw | ad × day, 11-Apr → 8-Aug-2026: spend, impressions, link clicks, Meta's own purchases/value | `scripts/gen_meta_ads.py` |
| `bridge_order_meta_ad` | dimension | one row per attributed order (18,653): order → ad by utm_content | `scripts/gen_meta_ads.py` |
| `agg_meta_ad_day` | aggregate (SQL view, `v3.SQL_VIEWS`) | ad × day: the fact beside joined orders' net sales and gross margin | runtime |

## Must not change

- Attributed sales are **joined orders only** (bridge → `fact_order_line`). The generator never
  writes a sales figure; the view computes it. `tests/test_meta_ads.py` ties the view to the ledger.
- The bridge is exactly the instagram-session purchases in `fact_web_event`, one ad per order.
  Meta's own purchase count over-reports joined orders (~1.4×) on purpose.
- ROAS = attributed net sales ÷ spend. Breakeven is `business_targets.meta_roas_breakeven` (2.0).

## Metrics

Semantic table `meta_ads` in `schema.ts`: `meta_spend`, `meta_attributed_net_sales`,
`meta_attributed_orders`, `roas`, `meta_reported_roas`, `meta_cost_per_order` (simple/ratio), and
two registry metrics in `metrics/meta_ads.py`:

- `meta_spend_below_breakeven`: spend in the window (default 30 days) on adsets whose window ROAS
  is under breakeven and that were under it on at least 6 spending days.
- `meta_adset_days_below_breakeven`: per adset, spending days under breakeven.

Headline figures (last 30 days to 8-Aug-2026): spend ₹52.9L; ROAS 2.17; ₹20.4L on two adsets
below breakeven (Broad · Drinkware ₹14.5L, Journaling ₹5.9L). A 7-day window reads ₹0 because no
adset reaches 6 days below in 7, although three are under breakeven for the week.

## Verification

```bash
cd artifacts/data-service
python -m pytest -q tests/test_meta_ads.py tests/test_layers.py tests/test_manifest.py
python scripts/goldens.py --check
cd ../api-server && pnpm run check
```
