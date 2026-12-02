"""
Munim data model v3 — Web Flow event model (supersedes gen_aggregates.py::gen_web()).

Redesign per the Shopify/ShopifyQL/Web Pixel architecture note (2026-08-31): event grain
with a child item table, an identity bridge that never overwrites client_id, and an
order-line source of truth that is independent of pixel tracking (Shopify Admin API has
order history from day one; the Pixel only went live 120 days before the dataset ends).

Reads directly from the already-committed data/v3/ universe (agg_trading_day.parquet for
daily web order/revenue ground truth, sales_sku_day.parquet for date x sku ground truth,
dim_sku.csv for the product catalogue). PilotStore has no separate variant tier, so dim_sku
IS the product/variant dimension — no new dim table.

Two tiers, deliberately different lengths:

  fact_order_line     full history (2025-02-15 -> latest, ~540 days) — orders exist
                       whether or not the Pixel was running.
  fact_web_event(+item), bridge_client_customer, native_session_funnel_hourly,
  native_search_daily  WEB_TRACKING_DAYS window only (last 120 days) — before that,
                       there is no session/event data, and fact_order_line rows in that
                       range carry a null checkout_id/client_id by construction (an
                       honest gap, not back-filled).

fact_order_line is generated FIRST, reconciled exactly (units AND net_sales_inr, per
date) to sales_sku_day's web-channel rows via the same force-correction discipline
gen_web() used for purchase counts. fact_web_event's purchase events are then matched
1:1 to that date's order_ids (only inside the tracking window) — so the event journey
and the order ledger are the same underlying story, not two independent randoms that
happen to agree on a total.

fact_web_event also carries (2026-09-02) the technical-experience columns (browser, os
per session; page_load_ms, interaction_latency_ms, had_error per event — had_error spikes
on checkout events inside fact_site_probe_minute's OWN incident window) and the payment
columns (payment_gateway, payment_method, payment_attempt_number, failure_reason) on
payment_attempt/purchase/purchase_failed rows, with a real retry model that only ADDS a
failed first attempt for ~15% of paying sessions — never changes who buys.

search_submitted rows additionally carry (2026-09-03) suggestions_shown / suggestion_clicked
— real autocomplete impression/click data, with the click rate tied to query quality (see
SUGGESTION_CTR_*), so a suggestion CTR metric reads a genuine signal, not a number
invented after the fact. Results-page clicks are still NOT modelled.

Run: python gen_web_flow.py --data data/v3
"""
from __future__ import annotations

import argparse
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

SEED = 20260831
WEB_TRACKING_DAYS = 120
# 90 days back from the dataset's latest date (2026-08-08) => 2026-05-11 onward: two
# FULL prior calendar months (June, July) plus month-to-date August, so the Site
# Health tile's 7d / MTD / prior-month columns all have real rows to read. Was 14,
# which couldn't populate a prior-month column at all. The single injected incident
# sits at PROBE_DAYS // 2 (see probe_incident_window) — one incident, mid-window.
PROBE_DAYS = 90
PROBE_URLS = [
    ("home", "https://goodgudi.com/"),
    ("collection", "https://goodgudi.com/collections/all"),
    ("product", "https://goodgudi.com/products/bearista-cup"),
    ("checkout", "https://goodgudi.com/cart"),
]
ZERO_RESULT_QUERIES = ["airpods case", "phone charger", "laptop sleeve", "wireless mouse",
                        "sunglasses", "wallet men", "perfume", "watch strap"]
# Search-suggestion (autocomplete) impressions/clicks — 2026-09-03. Two nullable
# 0/1 int columns on search_submitted rows only (same convention as search_query):
# suggestions_shown (~90% of searches get an autocomplete dropdown) and
# suggestion_clicked (only meaningful where shown=1). The click probability is
# tied to QUERY QUALITY, not flat: a well-matched catalogue term gets a per-query
# rate drawn once from SUGGESTION_CTR_MATCHED (so queries differ from each other,
# the way real autocomplete does), while the ZERO_RESULT_QUERIES — the dropdown
# has nothing relevant to offer — click at SUGGESTION_CTR_ZERO_RESULT. This is
# what makes the read-back CTR metric diagnostic instead of noise. It is
# SUGGESTION click-through only; a results-page click is still not modelled.
SUGGESTIONS_SHOWN_RATE = 0.90
SUGGESTION_CTR_MATCHED = (0.30, 0.55)      # uniform range, drawn once per vocab term
SUGGESTION_CTR_ZERO_RESULT = (0.05, 0.12)  # uniform range, drawn once per zero-result query

# ── Technical-experience + payment attributes (2026-09-02) ───────────────────────────
# All of these live as nullable columns on fact_web_event — per-event attributes,
# exactly like search_query (null except on search_submitted) and order_id (null
# except on purchase) — NOT a separate table.
#
# browser/os are SESSION-constant (same convention as device_type). The target
# marginals are the flat weights below; they are drawn CONDITIONAL on the
# session's device so a desktop session never reports "Chrome Mobile" — the
# within-device weights are these same numbers renormalised, and because the
# mobile share of the browser weights (0.82) matches the device split (0.83),
# the overall marginals land on the flat weights anyway.
BROWSER_WEIGHTS = {"Chrome Mobile": .50, "Safari Mobile": .28, "Chrome": .10,
                   "Safari": .06, "Samsung Internet": .04, "Firefox": .02}
MOBILE_BROWSERS = ["Chrome Mobile", "Safari Mobile", "Samsung Internet"]
DESKTOP_BROWSERS = ["Chrome", "Safari", "Firefox"]
# os follows the browser (Safari Mobile only exists on iOS, Samsung Internet
# only on Android, desktop Safari only on macOS); Chrome Mobile splits so the
# overall marginals hit Android .50 / iOS .30 / Windows .15 / macOS .05.
OS_BY_BROWSER = {
    "Chrome Mobile": (["Android", "iOS"], [.96, .04]),
    "Safari Mobile": (["iOS"], [1.0]),
    "Samsung Internet": (["Android"], [1.0]),
    "Chrome": (["Windows", "macOS"], [.97, .03]),
    "Safari": (["macOS"], [1.0]),
    "Firefox": (["Windows", "macOS"], [.97, .03]),
}
PAGE_LOAD_MEDIAN_MS = 900
PAGE_LOAD_MOBILE_FACTOR = 1.3
INTERACTION_EVENTS = ["add_to_cart", "checkout_start", "payment_attempt"]
INTERACTION_MEDIAN_MS = 120
# had_error base rates, per event. NOT one flat rate: a flat per-event rate
# makes "sessions with an error" a proxy for "long sessions" (more events →
# more chances of any error), and long sessions convert MORE — so the
# with-error vs without-error conversion comparison would read backwards
# (errors "helping" conversion). Real frontend errors cause abandonment, so
# the abandonment association is encoded here: carted-but-never-purchased
# sessions carry the highest per-event rate, converting sessions the lowest.
# The event-weighted overall rate still lands ~2-3%. Calibrated so the
# session-level "had any error" probability of a converting session (~10
# events) is clearly BELOW the network's — at 0.01/event it came out equal to
# it (9.2% vs 9.2%, first run) and the with/without-error conversion gap read
# as zero, which is the length artifact this split exists to avoid.
ERROR_RATE_BASE = 0.02          # sessions that never added to cart
ERROR_RATE_ABANDONED = 0.07     # added to cart / reached checkout, did not purchase
ERROR_RATE_CONVERTED = 0.006    # sessions that purchased
ERROR_RATE_INCIDENT = 0.17      # checkout-related events inside the probe incident window
CHECKOUT_EVENTS = ["checkout_start", "payment_attempt", "purchase_failed"]
PAYMENT_EVENTS = ["payment_attempt", "purchase", "purchase_failed"]
GATEWAY_WEIGHTS = {"Razorpay": .55, "PayU": .25, "Stripe": .15, "CCAvenue": .05}
METHOD_WEIGHTS = {"UPI": .55, "Card": .25, "Wallet": .12, "COD": .08}
FAILURE_REASON_WEIGHTS = {"otp_timeout": .30, "insufficient_funds": .20, "gateway_timeout": .20,
                          "card_declined": .15, "network_error": .15}
# Retry model: ~15% of sessions that attempt payment first hit a FAILED attempt
# (payment_attempt #1 → purchase_failed), then retry — their main attempt
# becomes #2. The share is skewed by gateway (normalised so the overall rate
# stays 0.15) so "failure rate by gateway" has a real signal to find.
RETRY_RATE = 0.15
RETRY_GATEWAY_MULT = {"Razorpay": 0.8, "PayU": 1.2, "Stripe": 0.9, "CCAvenue": 1.8}


def log(m): print(m, flush=True)


def _categorize(df: pd.DataFrame, cols: list[str]) -> pd.DataFrame:
    """Cast repeated-value string columns to category before writing parquet.

    Measured on fact_web_event (3.3M rows): plain object dtype loads back at
    2.56GB in pandas — a ~47x blowup over the 55MB on-disk parquet, since
    columns like event_name (9 distinct values) or client_id (674K distinct
    over 3.3M rows) store a full Python string per row instead of a small
    per-row code into a shared dictionary. category cut that to 684MB (3.7x).
    Excludes columns that are ~1:1 with rows (event_id, line_item_id) — a
    dictionary buys nothing there. pyarrow round-trips category dtype through
    parquet's own dictionary encoding, so pd.read_parquet gets it back for
    free; nothing downstream (data-service) needs to change.
    """
    for c in cols:
        if c in df.columns:
            df[c] = df[c].astype("category")
    return df


def _weighted(rng, weights: dict, n: int) -> np.ndarray:
    keys = list(weights)
    p = np.array([weights[k] for k in keys], dtype="float64")
    return rng.choice(keys, n, p=p / p.sum()).astype(object)


def probe_incident_window(end_date) -> tuple[pd.Timestamp, pd.Timestamp]:
    """The ONE injected checkout incident, shared by gen_site_probe (5xx on the
    checkout probe) and gen_events (had_error spike on checkout events) —
    computed once from PROBE_DAYS so the two stories can never drift onto
    different dates."""
    end = pd.Timestamp(end_date) + pd.Timedelta(hours=23, minutes=59)
    start = end - pd.Timedelta(days=PROBE_DAYS) + pd.Timedelta(minutes=1)
    incident_start = start + pd.Timedelta(days=PROBE_DAYS // 2, hours=14, minutes=10)
    return incident_start, incident_start + pd.Timedelta(minutes=35)


def _money_reconcile(raw: np.ndarray, target: int) -> np.ndarray:
    """Proportionally rescale a money column to an exact integer total, residual on
    the largest line so every date's sum ties out exactly to the ground-truth table."""
    raw = raw.astype("float64")
    s = raw.sum()
    if s <= 0 or len(raw) == 0:
        return raw.astype("int64")
    scaled = np.round(raw * (target / s)).astype("int64")
    resid = target - int(scaled.sum())
    if resid != 0:
        i = int(np.argmax(scaled))
        scaled[i] += resid
    return scaled


# ── fact_order_line: full history, reconciled to sales_sku_day (web) ──────────────────
def gen_order_lines(data: Path, sku: pd.DataFrame, rng) -> pd.DataFrame:
    ssd = pd.read_parquet(data / "sales_sku_day.parquet")
    web_ssd = ssd[ssd.store_id == "web"].copy()
    atd = pd.read_parquet(data / "agg_trading_day.parquet")
    web_bills = atd[(atd.store_id == "web") & (atd.grain_level == "channel")][
        ["date", "bills"]].rename(columns={"bills": "n_ord"})

    price = sku.set_index("sku_id")["list_price"].to_dict()
    cost = sku.set_index("sku_id")["unit_cost"].to_dict()

    rows = []
    line_n = 0
    for date, day in web_ssd.groupby("date"):
        n_ord = int(web_bills.loc[web_bills.date == date, "n_ord"].iloc[0]) if (web_bills.date == date).any() else max(1, int(day.units.sum() / 2))
        # basket: partition the day's exact unit multiset across n_ord orders. The
        # first n_ord (shuffled) tokens are dealt one-to-one so every order gets >=1
        # line by construction — no post-hoc reconcile step that could zero an order
        # out and silently lose it (that happened with a trim/bump pass; caught by
        # comparing fact_order_line's order count against agg_trading_day's bills).
        sku_ids = np.repeat(day.sku_id.to_numpy(), day.units.to_numpy())
        rng.shuffle(sku_ids)
        n_tokens = len(sku_ids)
        n_ord_eff = min(n_ord, n_tokens) if n_tokens else 0
        date_key = str(date).replace("-", "")
        oids = np.array([f"o{date_key}{i:05d}" for i in range(n_ord_eff)])
        order_dt = pd.Timestamp(date) + pd.to_timedelta(
            np.clip(rng.normal(15, 3.5, n_ord_eff), 8, 23).astype(int), unit="h") + \
            pd.to_timedelta(rng.integers(0, 60, n_ord_eff), unit="m")

        order_idx = np.empty(n_tokens, dtype=int)
        order_idx[:n_ord_eff] = np.arange(n_ord_eff)
        if n_tokens > n_ord_eff:
            order_idx[n_ord_eff:] = rng.integers(0, n_ord_eff, n_tokens - n_ord_eff)

        d = pd.DataFrame({"order_id": oids[order_idx], "sku_id": sku_ids})
        lines = d.groupby(["order_id", "sku_id"], as_index=False).size() \
                 .rename(columns={"size": "ordered_quantity"})

        lines["unit_price"] = lines.sku_id.map(price).fillna(0)
        lines["unit_cost"] = lines.sku_id.map(cost).fillna(0)
        lines["gross_sales_inr"] = (lines.ordered_quantity * lines.unit_price).round().astype("int64")
        lines["cogs_inr"] = (lines.ordered_quantity * lines.unit_cost).round().astype("int64")
        disc_pct = np.clip(rng.beta(1.5, 6.0, len(lines)), 0, 0.35)
        lines["discount_inr"] = (lines.gross_sales_inr * disc_pct).round().astype("int64")

        target_gross = int(day.gross_sales_inr.sum())
        target_disc = int(day.discount_inr.sum())
        lines["gross_sales_inr"] = _money_reconcile(lines.gross_sales_inr.to_numpy(), target_gross)
        lines["discount_inr"] = np.minimum(
            _money_reconcile(lines.discount_inr.to_numpy(), target_disc), lines.gross_sales_inr)
        lines["net_sales_inr"] = lines.gross_sales_inr - lines.discount_inr
        lines["cogs_inr"] = _money_reconcile(lines.cogs_inr.to_numpy(), int(day.cogs_inr.sum()))

        refunded = rng.random(len(lines)) < 0.02
        lines["refunded_quantity"] = np.where(refunded, 1, 0)
        lines["refund_value_inr"] = np.where(
            refunded, (lines.net_sales_inr / lines.ordered_quantity.clip(lower=1)).round().astype("int64"), 0)

        lines["line_item_id"] = [f"li{line_n + i:08d}" for i in range(len(lines))]
        line_n += len(lines)
        lines["order_created_at"] = lines.order_id.map(dict(zip(oids, order_dt)))
        lines["order_date"] = date
        lines["sales_channel"] = "online"
        rows.append(lines.drop(columns=["unit_price", "unit_cost"]))

    fol = pd.concat(rows, ignore_index=True)
    # identity/journey linkage populated later, only inside the tracking window
    fol["checkout_id"] = None
    fol["client_id"] = None
    fol["customer_id"] = None
    return fol


# ── fact_web_event(+item), bridge_client_customer: tracking window only ───────────────
def gen_events(data: Path, sku: pd.DataFrame, fol: pd.DataFrame, rng):
    end = pd.Timestamp(fol.order_date.max())
    start = end - timedelta(days=WEB_TRACKING_DAYS - 1)
    window = fol[pd.to_datetime(fol.order_date) >= start].copy()

    n_k = len(sku)
    appeal = np.clip(rng.beta(2.2, 6.0, n_k), 0.02, 0.55)
    visibility = np.clip(rng.lognormal(0.0, 0.85, n_k), 0.12, 6.0)
    sku_ids = sku.sku_id.to_numpy()
    search_vocab = (sku.sku_name.str.split().str[-1].str.lower().dropna().unique().tolist()
                    + sku.subcategory.dropna().str.replace("-", " ").unique().tolist())
    # per-query suggestion click rate, drawn ONCE so a query's CTR is a stable
    # property of that query across the whole window (see SUGGESTION_CTR_*)
    suggestion_ctr = {
        **dict(zip(search_vocab, rng.uniform(*SUGGESTION_CTR_MATCHED, len(search_vocab)))),
        **dict(zip(ZERO_RESULT_QUERIES, rng.uniform(*SUGGESTION_CTR_ZERO_RESULT, len(ZERO_RESULT_QUERIES)))),
    }

    events, items, bridge_rows, sessions = [], [], [], []
    eid_n = sid_n = cid_n = 0
    incident_start, incident_end = probe_incident_window(end)
    retry_mult_norm = sum(GATEWAY_WEIGHTS[g] * RETRY_GATEWAY_MULT[g] for g in GATEWAY_WEIGHTS)
    orders_by_date = {d: g for d, g in window.groupby("order_date")}
    # persistent client pool across days — without this, every session would mint a
    # brand-new client_id and the identity bridge would degenerate to session grain,
    # defeating the whole point of client_id != munim_session_id (a client returning
    # across visits, sometimes not yet linked to a customer_id, sometimes already is).
    known_client_ids: list[str] = []           # may repeat — frequent visitors sample more
    client_to_customer: dict[str, str] = {}     # authoritative current link per client_id

    for date, day_orders in orders_by_date.items():
        oids_today = day_orders.order_id.unique()
        n_ord = len(oids_today)
        conv = rng.uniform(0.055, 0.085)
        n_sess = max(n_ord, int(n_ord / conv))

        is_return = (rng.random(n_sess) < 0.15) if known_client_ids else np.zeros(n_sess, dtype=bool)
        # a counter, not a random draw into a fixed-size string space — ~800k+
        # sessions get minted across the window, and a random 900,000-slot id space
        # collides constantly at that volume (this bit us: two unrelated visitors
        # would land on the same client_id and falsely look like one browser
        # bridging to two different customers). customer_id reuse across DIFFERENT
        # client_ids is the opposite and intentional — same real person, many
        # devices/incognito sessions — so only client_id needs a collision-free mint.
        n_new = n_sess - int(is_return.sum())
        client_id = np.array(["__pending__"] * n_sess, dtype=object)
        client_id[~is_return] = [f"cl{cid_n + i:07d}" for i in range(n_new)]
        cid_n += n_new
        if is_return.any():
            pool_idx = rng.integers(0, len(known_client_ids), int(is_return.sum()))
            ret_idx = np.where(is_return)[0]
            client_id[ret_idx] = np.array(known_client_ids, dtype=object)[pool_idx]
        # authoritative lookup by client_id, not by pool position — the pool list can
        # hold the same client_id from several visits ago, before it was identified;
        # indexing into a parallel customer_id array by that stale position previously
        # let an already-linked client roll a SECOND, different customer_id.
        customer_id = np.array([client_to_customer.get(c) for c in client_id], dtype=object)
        # newly identified THIS visit — only for sessions not already carrying a
        # customer_id in from a prior visit (identity, once linked, is never dropped)
        unlinked = pd.isna(customer_id)
        ident = unlinked & (rng.random(n_sess) < 0.34)
        new_cust = ("cu" + rng.integers(1, 45000, n_sess).astype(str).astype(object))
        customer_id = np.where(ident, new_cust, customer_id)
        known_client_ids.extend(client_id.tolist())
        for c, cu in zip(client_id, customer_id):
            if cu is not None:
                client_to_customer[c] = cu
        consent = rng.random(n_sess) > 0.03  # 3% decline analytics consent
        source = rng.choice(["instagram", "google", "direct", "whatsapp"], n_sess, p=[.34, .28, .27, .11])
        device = rng.choice(["mobile", "desktop"], n_sess, p=[.83, .17])
        hrs = rng.choice(range(9, 24), n_sess)
        sids = np.array([f"s{sid_n + i:08d}" for i in range(n_sess)])
        sid_n += n_sess
        session_dt = pd.Timestamp(date) + pd.to_timedelta(hrs, unit="h")
        # session-constant technical attributes, conditional on device (see BROWSER_WEIGHTS)
        is_mobile = device == "mobile"
        browser = np.empty(n_sess, dtype=object)
        browser[is_mobile] = _weighted(rng, {b: BROWSER_WEIGHTS[b] for b in MOBILE_BROWSERS}, int(is_mobile.sum()))
        browser[~is_mobile] = _weighted(rng, {b: BROWSER_WEIGHTS[b] for b in DESKTOP_BROWSERS}, int((~is_mobile).sum()))
        os_ = np.empty(n_sess, dtype=object)
        for b, (oses, p) in OS_BY_BROWSER.items():
            bm = browser == b
            if bm.any():
                os_[bm] = rng.choice(oses, int(bm.sum()), p=p)
        # payment attributes: gateway is per session (the store's routing, not the
        # shopper's choice); method is per ATTEMPT — a retry may switch method.
        gateway = _weighted(rng, GATEWAY_WEIGHTS, n_sess)
        method = _weighted(rng, METHOD_WEIGHTS, n_sess)

        sess_df = pd.DataFrame({
            "session_id": sids, "client_id": client_id, "customer_id": customer_id,
            "device_type": device, "utm_source": source, "hour": hrs, "consent": consent,
            "browser": browser, "os": os_,
        })
        sessions.append(sess_df[["session_id", "browser", "os"]])

        def emit(mask, name, sku_col=None, page_type="other", extra=None):
            """extra: {column: full-length (n_sess) array} — masked here, so
            callers pass session-level arrays and never re-index by hand."""
            nonlocal eid_n
            if not mask.any():
                return
            n = int(mask.sum())
            hh = np.clip(hrs[mask] + (rng.random(n) < 0.18).astype(int), 9, 23)  # ~18% roll into next hour
            eids = [f"e{eid_n + i:08d}" for i in range(n)]
            eid_n += n
            occurred = pd.Timestamp(date) + pd.to_timedelta(hh, unit="h") + pd.to_timedelta(rng.integers(0, 60, n), unit="m")
            events.append(pd.DataFrame({
                "event_id": eids, "event_name": name, "occurred_at": occurred, "event_date": date,
                "client_id": client_id[mask], "munim_session_id": sids[mask], "customer_id": customer_id[mask],
                "device_type": device[mask], "utm_source": source[mask], "page_type": page_type,
                "analytics_consent": consent[mask],
                **{col: arr[mask] for col, arr in (extra or {}).items()},
            }))
            return eids

        # consent-declined sessions produce session_start only — the honest gap the
        # doc calls out (a Pixel firing but the visitor opted out of collection).
        active = consent
        emit(np.ones(n_sess, dtype=bool), "session_start", page_type="home")

        viewed = active & (rng.random(n_sess) < 0.72)
        n_view = np.where(viewed, rng.integers(1, 7, n_sess), 0)
        atc = viewed & (rng.random(n_sess) < 0.24)
        chk = atc & (rng.random(n_sess) < 0.55)
        pay = chk & (rng.random(n_sess) < 0.85)
        buy_raw = pay & (rng.random(n_sess) < 0.85)
        # force purchase-eligible session count to equal today's real order count
        want = n_ord; have = int(buy_raw.sum())
        buy = buy_raw.copy()
        if have > want:
            idx = np.where(buy)[0]; buy[rng.choice(idx, have - want, replace=False)] = False
        elif have < want:
            idx = np.where(pay & ~buy)[0]
            if len(idx): buy[rng.choice(idx, min(want - have, len(idx)), replace=False)] = True

        if n_view.sum():
            rep = np.repeat(sids, n_view)
            rep_client = np.repeat(client_id, n_view)
            rep_cust = np.repeat(customer_id, n_view)
            rep_dev = np.repeat(device, n_view)
            rep_src = np.repeat(source, n_view)
            rep_hr = np.repeat(hrs, n_view)
            p = visibility / visibility.sum()
            picked = rng.choice(n_k, size=int(n_view.sum()), p=p)
            vh = np.clip(rep_hr + (rng.random(len(rep)) < 0.18).astype(int), 9, 23)
            n = len(rep)
            eids = [f"e{eid_n + i:08d}" for i in range(n)]; eid_n += n
            occurred = pd.Timestamp(date) + pd.to_timedelta(vh, unit="h") + pd.to_timedelta(rng.integers(0, 60, n), unit="m")
            events.append(pd.DataFrame({
                "event_id": eids, "event_name": "product_view", "occurred_at": occurred, "event_date": date,
                "client_id": rep_client, "munim_session_id": rep, "customer_id": rep_cust,
                "device_type": rep_dev, "utm_source": rep_src, "page_type": "product",
                "analytics_consent": True,
            }))
            items.append(pd.DataFrame({"event_id": eids, "sku_id": sku_ids[picked],
                                       "quantity": 1, "item_action": "viewed"}))

            atc_mask = np.isin(rep, sids[atc]) & (rng.random(n) < appeal[picked] * 1.8)
            if atc_mask.sum():
                sub = np.where(atc_mask)[0]
                aeids = [f"e{eid_n + i:08d}" for i in range(len(sub))]; eid_n += len(sub)
                events.append(pd.DataFrame({
                    "event_id": aeids, "event_name": "add_to_cart", "occurred_at": occurred[sub], "event_date": date,
                    "client_id": rep_client[sub], "munim_session_id": rep[sub], "customer_id": rep_cust[sub],
                    "device_type": rep_dev[sub], "utm_source": rep_src[sub], "page_type": "cart",
                    "analytics_consent": True,
                }))
                items.append(pd.DataFrame({"event_id": aeids, "sku_id": sku_ids[picked][sub],
                                           "quantity": 1, "item_action": "added"}))
                cart_sku = pd.DataFrame({"session_id": rep[sub], "sku_id": sku_ids[picked][sub]})
                removed = rng.random(len(sub)) < 0.12
                if removed.any():
                    reids = [f"e{eid_n + i:08d}" for i in range(int(removed.sum()))]; eid_n += len(reids)
                    events.append(pd.DataFrame({
                        "event_id": reids, "event_name": "remove_from_cart",
                        "occurred_at": occurred[sub][removed] + pd.Timedelta(minutes=2), "event_date": date,
                        "client_id": rep_client[sub][removed], "munim_session_id": rep[sub][removed],
                        "customer_id": rep_cust[sub][removed], "device_type": rep_dev[sub][removed],
                        "utm_source": rep_src[sub][removed], "page_type": "cart", "analytics_consent": True,
                    }))
                    items.append(pd.DataFrame({"event_id": reids, "sku_id": sku_ids[picked][sub][removed],
                                               "quantity": 1, "item_action": "removed"}))
                cart_sku = cart_sku[~np.isin(np.arange(len(cart_sku)), np.where(removed)[0])] if removed.any() else cart_sku
            else:
                cart_sku = pd.DataFrame({"session_id": [], "sku_id": []})
        else:
            cart_sku = pd.DataFrame({"session_id": [], "sku_id": []})

        # search: independent of the view/cart funnel, ~22% of active sessions
        did_search = active & (rng.random(n_sess) < 0.22)
        if did_search.any():
            n = int(did_search.sum())
            zero = rng.random(n) < 0.15
            q = np.where(zero, rng.choice(ZERO_RESULT_QUERIES, n), rng.choice(search_vocab, n))
            # autocomplete: shown for ~90% of searches; clicked at the QUERY's own
            # rate (zero-result queries near-never — nothing relevant to click)
            shown = rng.random(n) < SUGGESTIONS_SHOWN_RATE
            click_p = np.array([suggestion_ctr[x] for x in q])
            clicked = shown & (rng.random(n) < click_p)
            seids = [f"e{eid_n + i:08d}" for i in range(n)]; eid_n += n
            occurred = session_dt[did_search] + pd.Timedelta(minutes=1)
            events.append(pd.DataFrame({
                "event_id": seids, "event_name": "search_submitted", "occurred_at": occurred, "event_date": date,
                "client_id": client_id[did_search], "munim_session_id": sids[did_search],
                "customer_id": customer_id[did_search], "device_type": device[did_search],
                "utm_source": source[did_search], "page_type": "search", "search_query": q,
                "suggestions_shown": shown.astype("int64"), "suggestion_clicked": clicked.astype("int64"),
                "analytics_consent": True,
            }))

        emit(chk, "checkout_start", page_type="checkout")
        # Retry model: a retry session's FIRST attempt fails (payment_attempt #1
        # → purchase_failed, both a couple of minutes before the main attempt),
        # and its existing main attempt becomes #2. This only ADDS an extra
        # attempt/failed pair — `buy` (and therefore the 1:1 purchase→order
        # linkage below) is decided above and never touched here.
        retry_p = RETRY_RATE / retry_mult_norm * np.array([RETRY_GATEWAY_MULT[g] for g in gateway])
        retry = pay & (rng.random(n_sess) < retry_p)
        attempt_no = np.where(retry, 2, 1)
        pay_extra = {"payment_gateway": gateway, "payment_method": method, "payment_attempt_number": attempt_no}
        emit(pay, "payment_attempt", page_type="checkout", extra=pay_extra)
        if retry.any():
            main_attempt = events[-1]                      # aligned with sids[pay]
            first = main_attempt[retry[pay]]
            n_r = len(first)
            first_method = np.where(rng.random(n_r) < 0.65, first.payment_method.to_numpy(),
                                    _weighted(rng, METHOD_WEIGHTS, n_r))
            a_eids = [f"e{eid_n + i:08d}" for i in range(n_r)]; eid_n += n_r
            f_eids = [f"e{eid_n + i:08d}" for i in range(n_r)]; eid_n += n_r
            events.append(first.assign(
                event_id=a_eids, occurred_at=first.occurred_at - pd.Timedelta(minutes=3),
                payment_method=first_method, payment_attempt_number=1))
            events.append(first.assign(
                event_id=f_eids, event_name="purchase_failed",
                occurred_at=first.occurred_at - pd.Timedelta(minutes=2),
                payment_method=first_method, payment_attempt_number=1,
                failure_reason=_weighted(rng, FAILURE_REASON_WEIGHTS, n_r)))
        # purchase / purchase_failed, tied 1:1 to today's real order_ids
        oid_assign = dict(zip(sids[buy], rng.permutation(oids_today)[:int(buy.sum())]))
        if buy.any():
            eids = emit(buy, "purchase", page_type="checkout", extra=pay_extra)
            purchased_oid = [oid_assign[s] for s in sids[buy]]
            checkout_ids = ["co" + o[1:] for o in purchased_oid]
            # backfill order_id/checkout_id onto the purchase events themselves
            events[-1]["order_id"] = purchased_oid
            events[-1]["checkout_id"] = checkout_ids
            for i, s in enumerate(sids[buy]):
                lines_for_order = cart_sku[cart_sku.session_id == s] if len(cart_sku) else pd.DataFrame()
                if not len(lines_for_order):
                    continue
                n = len(lines_for_order)
                items.append(pd.DataFrame({"event_id": [eids[i]] * n, "sku_id": lines_for_order.sku_id,
                                           "quantity": 1, "item_action": "purchased"}))
            bridge_rows.append(pd.DataFrame({
                "client_id": client_id[buy], "customer_id": customer_id[buy],
                "first_linked_at": pd.Series(session_dt[buy]).values,
                "link_source": "checkout_completed",
            }))
            # link fact_order_line rows back to this session's identity
            fol_mask = fol.order_id.isin(purchased_oid)
            fol.loc[fol_mask, "checkout_id"] = fol.loc[fol_mask, "order_id"].map(
                dict(zip(purchased_oid, checkout_ids)))
            fol.loc[fol_mask, "client_id"] = fol.loc[fol_mask, "order_id"].map(
                dict(zip(purchased_oid, client_id[buy])))
            fol.loc[fol_mask, "customer_id"] = fol.loc[fol_mask, "order_id"].map(
                dict(zip(purchased_oid, customer_id[buy])))
            # the order's own timestamp must match the purchase event that
            # created it — fact_order_line's independently-drawn order_dt
            # (spread across the whole day) previously left an order dated
            # hours away from the session that placed it, so an hourly
            # heartbeat could show e.g. 69 orders vs 44 purchase sessions in
            # the SAME hour even though every order traces to exactly one
            # purchase event. Only orders linked this window get realigned;
            # pre-Pixel orders (checkout_id still null) keep their own timing.
            fol.loc[fol_mask, "order_created_at"] = fol.loc[fol_mask, "order_id"].map(
                dict(zip(purchased_oid, events[-1]["occurred_at"].to_numpy())))
        pay_failed = pay & ~buy
        emit(pay_failed, "purchase_failed", page_type="checkout",
             extra={**pay_extra, "failure_reason": _weighted(rng, FAILURE_REASON_WEIGHTS, n_sess)})

        # non-purchase identified sessions still link an identity (authenticated
        # visit, not necessarily a conversion) — bridge captures both link sources
        auth_only = ident & ~buy
        if auth_only.any():
            bridge_rows.append(pd.DataFrame({
                "client_id": client_id[auth_only], "customer_id": customer_id[auth_only],
                "first_linked_at": session_dt[auth_only], "link_source": "authenticated_visit",
            }))

    fwe = pd.concat(events, ignore_index=True)
    events.clear()  # the per-day frames are a full second copy of fwe — drop them before adding columns
    fwe = _with_technical_columns(fwe, pd.concat(sessions, ignore_index=True), rng, incident_start, incident_end)
    fwei = pd.concat(items, ignore_index=True)
    items.clear()
    fwei = fwei.merge(sku[["sku_id", "list_price"]], on="sku_id", how="left") \
               .rename(columns={"list_price": "unit_price"})
    fwei["line_value"] = fwei.quantity * fwei.unit_price
    fwei["line_sequence"] = fwei.groupby("event_id").cumcount() + 1
    fwei = fwei[["event_id", "line_sequence", "sku_id", "quantity", "unit_price", "line_value", "item_action"]]

    bridge = pd.concat(bridge_rows, ignore_index=True)
    bridge = bridge.dropna(subset=["customer_id"]).sort_values("first_linked_at")
    bridge = bridge.groupby(["client_id", "customer_id"], as_index=False).agg(
        first_linked_at=("first_linked_at", "min"), link_source=("link_source", "first"))
    bridge["last_linked_at"] = bridge["first_linked_at"]
    bridge["is_current"] = True

    return fwe, fwei, bridge, fol


def _with_technical_columns(fwe: pd.DataFrame, sess: pd.DataFrame, rng,
                            incident_start: pd.Timestamp, incident_end: pd.Timestamp) -> pd.DataFrame:
    """Session-constant browser/os (joined from the per-session draw) plus the
    per-event technical-experience columns: page_load_ms, interaction_latency_ms
    (interaction events only), had_error (0/1 int, not bool — same reason as
    fact_site_probe_minute.is_available)."""
    # map, not merge — a merge reindexes/copies the whole ~3.5M-row object frame
    # and ran out of memory on the dev box; two dict lookups cost almost nothing.
    sess = sess.set_index("session_id")
    fwe["browser"] = fwe.munim_session_id.map(sess.browser)
    fwe["os"] = fwe.munim_session_id.map(sess.os)
    n = len(fwe)
    is_mobile = (fwe.device_type == "mobile").to_numpy()
    # lognormal, median ~900ms, mobile ~1.3x slower; sigma 0.55 puts p95 at
    # ~2.2s desktop / ~2.9s mobile with a real several-second tail, uncapped.
    load = rng.lognormal(np.log(PAGE_LOAD_MEDIAN_MS), 0.55, n)
    load = np.where(is_mobile, load * PAGE_LOAD_MOBILE_FACTOR, load)
    fwe["page_load_ms"] = np.round(load).astype("int64")

    is_interaction = fwe.event_name.isin(INTERACTION_EVENTS).to_numpy()
    lat = rng.lognormal(np.log(INTERACTION_MEDIAN_MS), 0.6, n)
    slow = rng.random(n) < 0.03  # a slow-tail mixture so p95/p99 reach ~1s+, not a single tidy lognormal
    lat = np.where(slow, rng.lognormal(np.log(900), 0.45, n), lat)
    fwe["interaction_latency_ms"] = pd.array(np.where(is_interaction, np.round(lat), np.nan), dtype="Int64")

    # had_error: per-event rate by the session's funnel outcome (see ERROR_RATE_*),
    # elevated for checkout-related events inside the probe incident window.
    purchased = set(fwe.loc[fwe.event_name == "purchase", "munim_session_id"])
    carted = set(fwe.loc[fwe.event_name == "add_to_cart", "munim_session_id"])
    sess_bought = fwe.munim_session_id.isin(purchased).to_numpy()
    sess_carted = fwe.munim_session_id.isin(carted).to_numpy()
    rate = np.where(sess_bought, ERROR_RATE_CONVERTED, np.where(sess_carted, ERROR_RATE_ABANDONED, ERROR_RATE_BASE))
    in_incident = (fwe.event_name.isin(CHECKOUT_EVENTS) & (fwe.occurred_at >= incident_start)
                   & (fwe.occurred_at <= incident_end)).to_numpy()
    rate = np.where(in_incident, ERROR_RATE_INCIDENT, rate)
    fwe["had_error"] = (rng.random(n) < rate).astype("int64")

    # payment columns exist only on payment events — keep them nullable ints/
    # strings rather than the float-with-NaN pandas would otherwise coerce to.
    fwe["payment_attempt_number"] = pd.array(fwe.payment_attempt_number, dtype="Int64")
    # suggestion columns exist only on search_submitted rows — same nullable-int
    # treatment (concat coerced them to float-with-NaN across the other frames)
    fwe["suggestions_shown"] = pd.array(fwe.suggestions_shown, dtype="Int64")
    fwe["suggestion_clicked"] = pd.array(fwe.suggestion_clicked, dtype="Int64")
    return fwe


# ── fact_site_probe_minute: independent synthetic uptime series ───────────────────────
def gen_site_probe(end_date: str, rng) -> pd.DataFrame:
    end = pd.Timestamp(end_date) + pd.Timedelta(hours=23, minutes=59)
    start = end - pd.Timedelta(days=PROBE_DAYS) + pd.Timedelta(minutes=1)
    minutes = pd.date_range(start, end, freq="1min")
    # one injected incident: checkout endpoint degraded for ~35 minutes, mid-window
    # (same window gen_events uses for the frontend had_error spike)
    incident_start, incident_end = probe_incident_window(end_date)

    rows = []
    for probe_type, url in PROBE_URLS:
        n = len(minutes)
        rt = np.clip(rng.lognormal(5.6, 0.35, n), 120, 4000).astype(int)  # ~270ms median
        status = np.full(n, 200)
        during_incident = (minutes >= incident_start) & (minutes <= incident_end)
        if probe_type == "checkout":
            status[during_incident] = rng.choice([500, 502, 503], during_incident.sum())
            rt[during_incident] = rng.integers(3000, 9000, during_incident.sum())
        flaky = rng.random(n) < 0.0015  # background noise, unrelated to the incident
        status[flaky] = rng.choice([500, 502, 504], flaky.sum())
        is_avail = (status < 500).astype("int64")  # 0/1, not bool — schema.ts has no boolean-filter precedent yet
        rows.append(pd.DataFrame({
            "observed_at": minutes, "probe_type": probe_type, "probe_url": url,
            "http_status": status, "is_available": is_avail, "response_time_ms": rt,
            "error_type": np.where(is_avail, None, "http_5xx"),
        }))
    return pd.concat(rows, ignore_index=True)


# ── native_* aggregates: mirror ShopifyQL output, derived from the facts above ────────
def gen_native_session_funnel_hourly(fwe: pd.DataFrame) -> pd.DataFrame:
    # only the columns the funnel reads — copying the full ~3.5M-row frame
    # (now ~17 object columns with the technical/payment attributes) consolidates
    # every object block and ran out of memory on the dev box.
    fwe = fwe[["occurred_at", "event_name", "munim_session_id", "device_type", "utm_source"]].copy()
    fwe["period_start"] = fwe.occurred_at.dt.floor("h")

    def funnel(keys):
        g = fwe.groupby(keys)
        out = pd.DataFrame({
            "sessions": g.munim_session_id.nunique(),
            "view_sessions": fwe[fwe.event_name == "product_view"].groupby(keys).munim_session_id.nunique(),
            "sessions_with_cart_additions": fwe[fwe.event_name == "add_to_cart"].groupby(keys).munim_session_id.nunique(),
            "sessions_that_reached_checkout": fwe[fwe.event_name == "checkout_start"].groupby(keys).munim_session_id.nunique(),
            "sessions_that_completed_checkout": fwe[fwe.event_name == "purchase"].groupby(keys).munim_session_id.nunique(),
        }).fillna(0).astype("int64").reset_index()
        return out

    overall = funnel(["period_start"]); overall["segment_type"] = "overall"; overall["segment_value"] = "overall"
    by_device = funnel(["period_start", "device_type"]); by_device["segment_type"] = "device"
    by_device = by_device.rename(columns={"device_type": "segment_value"})
    by_src = funnel(["period_start", "utm_source"]); by_src["segment_type"] = "referrer_source"
    by_src = by_src.rename(columns={"utm_source": "segment_value"})
    out = pd.concat([overall, by_device, by_src], ignore_index=True)
    out["shop_id"] = "web"
    return out


def gen_native_sales_hourly(fol: pd.DataFrame) -> pd.DataFrame:
    fol = fol.copy()
    fol["period_start"] = fol.order_created_at.dt.floor("h")
    g = fol.groupby("period_start", as_index=False).agg(
        orders=("order_id", "nunique"), ordered_quantity=("ordered_quantity", "sum"),
        gross_sales_inr=("gross_sales_inr", "sum"), discount_inr=("discount_inr", "sum"),
        net_sales_inr=("net_sales_inr", "sum"))
    g["sales_channel"] = "online"
    return g


def gen_native_search_daily(fwe: pd.DataFrame, fwei_purchase_sessions: set) -> pd.DataFrame:
    s = fwe[fwe.event_name == "search_submitted"].copy()
    if not len(s):
        return pd.DataFrame(columns=["date", "search_query", "search_sessions", "searches",
                                     "zero_result_searches", "search_sessions_completing_purchase"])
    s["is_zero_result"] = s.search_query.isin(ZERO_RESULT_QUERIES)
    g = s.groupby(["event_date", "search_query"], as_index=False).agg(
        search_sessions=("munim_session_id", "nunique"), searches=("event_id", "count"),
        zero_result_searches=("is_zero_result", "sum"))
    s["completed_purchase"] = s.munim_session_id.isin(fwei_purchase_sessions)
    conv = s.groupby(["event_date", "search_query"], as_index=False).completed_purchase.sum() \
            .rename(columns={"completed_purchase": "search_sessions_completing_purchase"})
    g = g.merge(conv, on=["event_date", "search_query"]).rename(columns={"event_date": "date"})
    return g


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/v3")
    a = ap.parse_args()
    data = Path(a.data)
    rng = np.random.default_rng(SEED)

    log("loading catalogue + web ground truth…")
    sku = read_table(data, "dim_sku")
    sku = sku[sku.is_current]

    log("generating fact_order_line (full history, reconciled to sales_sku_day)…")
    fol = gen_order_lines(data, sku, rng)
    log(f"  fact_order_line {len(fol):,} rows, {fol.order_id.nunique():,} orders, "
        f"{fol.order_date.min()} -> {fol.order_date.max()}")

    log("generating fact_web_event(+item), bridge_client_customer (last 120 days)…")
    fwe, fwei, bridge, fol = gen_events(data, sku, fol, rng)
    log(f"  fact_web_event {len(fwe):,} | fact_web_event_item {len(fwei):,} | "
        f"bridge_client_customer {len(bridge):,}")
    # write + release the two frames nothing downstream reads — the native_*
    # aggregates only need fwe/fol, and holding fwei (2.3M rows) alongside the
    # ~3.5M-row fwe through them pushed the dev box out of memory.
    _categorize(fwei, ["sku_id", "item_action"])
    _categorize(bridge, ["customer_id", "link_source"])
    fwei.to_parquet(data / "fact_web_event_item.parquet", index=False)
    bridge.to_parquet(data / "bridge_client_customer.parquet", index=False)
    del fwei, bridge

    log(f"generating fact_site_probe_minute (last {PROBE_DAYS} days)…")
    probe = gen_site_probe(str(fol.order_date.max()), rng)
    log(f"  fact_site_probe_minute {len(probe):,} rows")

    log("deriving native_* aggregates (ShopifyQL-shaped)…")
    nsf = gen_native_session_funnel_hourly(fwe)
    nsh = gen_native_sales_hourly(fol)
    purchase_sessions = set(fwe[fwe.event_name == "purchase"].munim_session_id)
    nsd = gen_native_search_daily(fwe, purchase_sessions)
    log(f"  native_session_funnel_hourly {len(nsf):,} | native_sales_hourly {len(nsh):,} | "
        f"native_search_daily {len(nsd):,}")

    log("writing parquet…")
    # Cast repeated-value columns to category HERE, after every downstream
    # generation step (gen_native_*, purchase_sessions) has already run off
    # the plain-object frames — category dtype round-trips fine through
    # to_parquet/read_parquet, but there is no reason for the rest of this
    # script to carry it. See _categorize's docstring for the measured win.
    _categorize(fol, ["sku_id", "sales_channel", "order_date", "checkout_id",
                       "client_id", "customer_id", "order_id"])
    _categorize(fwe, ["event_name", "event_date", "device_type", "utm_source", "page_type",
                       "search_query", "payment_gateway", "payment_method", "failure_reason",
                       "browser", "os", "client_id", "munim_session_id", "customer_id",
                       "order_id", "checkout_id"])
    _categorize(probe, ["probe_type", "probe_url", "error_type"])
    fol.to_parquet(data / "fact_order_line.parquet", index=False)
    fwe.to_parquet(data / "fact_web_event.parquet", index=False)
    probe.to_parquet(data / "fact_site_probe_minute.parquet", index=False)
    nsf.to_parquet(data / "native_session_funnel_hourly.parquet", index=False)
    nsh.to_parquet(data / "native_sales_hourly.parquet", index=False)
    nsd.to_parquet(data / "native_search_daily.parquet", index=False)
    log("done.")


if __name__ == "__main__":
    main()
