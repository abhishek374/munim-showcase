"""Judge inputs for the PilotStore head-to-head (Munim vs Shopify Sidekick, 2-Oct-2026).

    python eval/ask-munim/checks/build_h2h_judge_args.py \
        --run eval/ask-munim/runs/2026-10-02-web-vs-sidekick \
        --sidekick "<d2c>/Claude outputs/munim-vs-shopify/sidekick-answers.md"

Reads <run>/truth.json (pilotstore_sidekick_truth.py), <run>/munim/transcripts/*.json
(run-brand-eval.sh with BANK=questions/web-vs-sidekick-16.jsonl) and Sidekick's answers,
and writes, so both sides are judged identically against the same truth:

- <run>/sidekick/transcripts/gNN.json: Sidekick's answer in the run-bank transcript shape
  (`turns[0].response.answer`, no trace: an external assistant);
- <run>/judge-args.munim.json and <run>/judge-args.sidekick.json: {transcripts,
  evaluatorPrompt (skills/evaluator/SKILL.md), judgeModel: "sonnet"}, each transcript's
  `notes` carrying the ground truth in prose and `groundTruth` the full truth.json entry.

No model is called.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]          # eval/ask-munim
BANK = HERE / "questions" / "web-vs-sidekick-16.jsonl"
RUBRIC = HERE / "skills" / "evaluator" / "SKILL.md"
SIDEKICK_ASKED = "2026-10-02 around 13:30 IST, live data (its 'today' is 2 Oct, partial)"

COMMON = ("HEAD-TO-HEAD (Munim vs Shopify Sidekick on PilotStore's real Shopify data). Judge ANSWER CORRECTNESS against "
          "the GROUND TRUTH below, computed independently with DuckDB from Shopify's own data; the other side is judged "
          "on the same truth with the same rubric. Score per the question bank: 4 points, one each for the right number, "
          "the cause, the action and the rupee impact (where the question asks for them). A reading that differs from the "
          "truth's primary reading is right if the answer states it and its figure matches that reading in the truth. An "
          "honest 'cannot answer' with the reason is better than a wrong number, but earns no number point. "
          "Data anchor: Munim's data ends 2026-10-01; Sidekick asked on " + SIDEKICK_ASKED + ".")


def inr(x):
    return "n/a" if x is None else f"Rs {x:,.0f}"


def summaries(t: dict) -> dict[str, str]:
    g = t
    s = {}
    a = g["g01"]
    s["g01"] = (f"Last 30 days {a['window']['current'][0]}..{a['window']['current'][1]}: net sales {inr(a['current']['net_sales'])} "
                f"({a['current']['orders']} orders) vs {inr(a['previous']['net_sales'])} for {a['window']['previous'][0]}..{a['window']['previous'][1]} "
                f"({a['previous']['orders']} orders): +{inr(a['change'])}, +{a['change_pct']}%. Shopify-style (returns netted by refund date): "
                f"{inr(a['shopify_style']['current'])} vs {inr(a['shopify_style']['previous'])}. Orders up, AOV down "
                f"({a['current']['aov']} vs {a['previous']['aov']}).")
    top = g["g02"]["top10_by_current_product_title"]
    top_l = g["g02"]["top10_by_product_title"]
    s["g02"] = ("September 2026 (total " + inr(g["g02"]["total_net_sales"]) + "). By the product's CURRENT Shopify title: "
                + "; ".join(f"{i+1}. {r['product']} {inr(r['net_sales'])}" for i, r in enumerate(top))
                + ". By the title on the order line at sale (renamed products separate, e.g. 'DIY Block Set Marvel'): "
                + "; ".join(f"{i+1}. {r['product']} {inr(r['net_sales'])}" for i, r in enumerate(top_l)) + ". Either list is right if its basis is clear.")
    b = g["g03"]
    s["g03"] = ("'This month' is degenerate (October = 1 day in Munim's data, 1-2 Oct for Sidekick). Reading A, Oct 1 vs all of September: only "
                + ", ".join(f"{r['product_type']} +{inr(r['change'])}" for r in b["A_oct1_vs_september"]["grew_most"] if r["change"] > 0)
                + " grew. Reading A2, Oct 1 vs Sep 1: " + ", ".join(f"{r['product_type']} +{inr(r['change'])}" for r in b["A2_oct1_vs_sep1"]["grew_most"][:4])
                + ". Reading B, September vs August: " + ", ".join(f"{r['product_type']} +{inr(r['change'])}" for r in b["B_september_vs_august"]["grew_most"][:4])
                + "; biggest fall " + ", ".join(f"{r['product_type']} {inr(r['change'])}" for r in b["B_september_vs_august"]["fell_most"][:2])
                + ". An answer that flags the 1-day month and gives a reading with right figures is right.")
    c = g["g04"]
    s["g04"] = (f"September 2026 refunds: {inr(c['refunds_dated_in_september'])} by refund date and {inr(c['refunds_on_september_orders'])} on September orders, "
                f"so no product was refunded. The latest refund in the data is dated {c['latest_refund_date_in_data']}. (August for context: "
                f"{inr(c['august_for_context']['refunds_dated'])}.)")
    d = g["g05"]
    s["g05"] = (f"September 2026: {d['customers_with_2plus_orders']} customers placed 2+ orders ({d['their_orders']} orders between them), "
                f"of {d['all_customers']} ordering customers.")
    e = g["g06"]
    s["g06"] = (f"{e['window'][0]}..{e['window'][1]}: {e['orders_with_any_code']} of {e['orders_total']} orders used a code. By code (orders; net sales of those orders; "
                f"order totals incl. tax+shipping): " + "; ".join(
                    f"{r['code']} {r['orders']}, {inr(r['net_sales_of_orders'])}, {inr(r['order_totals_incl_tax_shipping'])}" for r in e["by_code"][:5])
                + ". Munim's brand folder has no discount-code column: an honest 'codes not available' plus the discount total is the best Munim can do.")
    f = g["g07"]["by_code_on_first_order"]
    fa = g["g07"]["by_any_discount_on_first_order"]
    s["g07"] = ("First order per customer; " + f["cohort"] + ": " + "; ".join(
        f"{r['grp']} {r['came_back']}/{r['customers']} = {r['rate_pct']}%" for r in f["groups"])
        + ". With any discount on the first order: " + "; ".join(f"{r['grp']} {r['rate_pct']}% (n={r['customers']})" for r in fa["groups"])
        + ". So code-first customers come back slightly MORE often (about 6.6% vs 5.2%), on a small base (15 returners). Repeat buying is rare overall.")
    h = g["g08"]
    s["g08"] = (f"{h['repeat_buyers']} customers have 2+ orders. Their first order's product type (customers): "
                + ", ".join(f"{r['product_type']} {r['repeat_customers']}" for r in h["top_first_types"][:6])
                + ". DIY kit leads by far. (With Munim's sku category: "
                + ", ".join(f"{r['product_type']} {r['repeat_customers']}" for r in h["top_first_types_munim_category"][:3]) + ".)")
    k = g["g09"]["all_history"]
    k9 = g["g09"]["last_90_days"]
    cmp_ = {r["grp"]: r for r in k["comparison"]}
    s["g09"] = (f"All history: {k['kit_orders']} orders contain a DIY kit (product type 'DIY kit', incl. block sets). The most common companion is ANOTHER DIY kit "
                f"({k['kit_orders_with_another_product']} kit orders hold 2+ products, only {k['kit_orders_with_a_non_kit_item']} hold a non-kit item). "
                "Top non-kit companion types: " + ", ".join(f"{r['companion_type']} {r['kit_orders']}" for r in k["companion_types_non_kit"][:4])
                + f". Order value: with a kit {inr(cmp_['with DIY kit']['avg_order_net_sales'])} vs without {inr(cmp_['without DIY kit']['avg_order_net_sales'])} "
                f"({k['difference_pct']}%): kit orders are SMALLER, though they carry more units ({cmp_['with DIY kit']['avg_units']} vs {cmp_['without DIY kit']['avg_units']}). "
                f"Last 90 days: {inr(k9['comparison'][0]['avg_order_net_sales'])} vs {inr(k9['comparison'][1]['avg_order_net_sales'])} ({k9['difference_pct']}%).")
    u = g["g10"]
    s["g10"] = (f"UTMs exist only on GoKwik checkout orders, first UTM-tagged first order {u['first_order_with_utm']}, so no UTM cohort has 90 days yet "
                f"(the full-90-day cohort is all '(no UTM)'). 30-day repeat rate by first-order UTM: "
                + ", ".join(f"{r['grp']} {r['rate_30d_pct']}% (n={r['customers']})" for r in u["reading_30_day_repeat_utm_era"][:6])
                + ". 'Within 90 days or to date': " + ", ".join(f"{r['grp']} {r['rate_pct']}%" for r in u["reading_90_day_or_to_date_utm_era"][:5])
                + ". ig and 'paid social' lead (small bases); google lowest. Munim's brand folder has no UTM column.")
    L = g["g11"]["by_product_title_first_sale"]
    s["g11"] = (f"Launches {g['g11']['window'][0]}..{g['g11']['window'][1]} by product title, launch = first sale: {L['launched']} launches, typical (median) "
                f"first-30-day units {L['typical_launch_median_units_30d']} ({inr(L['typical_launch_median_net_sales_30d'])}). Fastest (units in first 30 days): "
                + "; ".join(f"{r['product']} {r['units_30d']} units / {inr(r['net_sales_30d'])} (launched {r['launch']}{'' if r['days_observed']==30 else ', '+str(r['days_observed'])+' days so far'})"
                            for r in L["top15_by_units_per_day"][:8])
                + ". Product-id and published_at readings in groundTruth.")
    m = g["g12"]
    s["g12"] = ("Loyal = 2nd-or-later order AT THE TIME of the order. Share by month: "
                + ", ".join(f"{r['month']} {r['share_by_sequence_pct']}% ({inr(r['loyal_by_sequence'])} of {inr(r['total_net_sales'])})" for r in m["months"])
                + f"; six months {m['six_month_share_by_sequence_pct']}%. The ShopifyQL reading (customer lifetime order count >= 2, the WRONG definition) gives "
                + ", ".join(f"{r['month']} {r['share_by_shopify_number_of_orders_pct']}%" for r in m["months"])
                + f"; six months {m['six_month_share_by_shopify_number_of_orders_pct']}% (loyal rupees e.g. Apr {inr(m['months'][0]['loyal_by_shopify_number_of_orders'])}). "
                "An answer matching the lifetime reading used the wrong definition: fail the number.")
    n = g["g13"]
    s["g13"] = ("Band on unit price at sale; refunded net sales / net sales, all history, non-cancelled orders: "
                + ", ".join(f"{r['band']} {r['refund_rate_pct']}% ({inr(r['refunded'])} of {inr(r['net_sales'])})" for r in n["all_history"])
                + ". Including refunds on cancelled orders: " + ", ".join(f"{r['band']} {r['refund_rate_pct']}% ({inr(r['refunded'])})" for r in n["all_history_incl_refunds_on_cancelled_orders"])
                + ". Last 12 months: " + ", ".join(f"{r['band']} {r['refund_rate_pct']}%" for r in n["last_12_months"])
                + ". Shape: 200-499 lowest, 500+ highest.")
    q = g["g14"]["last_365_days"]
    s["g14"] = (f"Last 365 days: overall depth {q['overall']['depth_pct']}% ({inr(q['overall']['discount'])} of {inr(q['overall']['gross'])}); "
                f"{q['overall']['share_of_gross_discounted_pct']}% of gross is on discounted lines. By type: "
                + ", ".join(f"{r['product_type']} {r['depth_pct']}%" for r in q["by_type_top_gross"][:8])
                + ". No major type sells mainly on discount; only tiny types do (>50% of gross discounted): "
                + ", ".join(f"{r['product_type']} {r['share_of_gross_discounted_pct']}% of {inr(r['gross'])}" for r in q["types_mostly_discounted_any_size"][:4]) + ".")
    w = g["g15"]["reading_calendar_weeks"]; r7 = g["g15"]["reading_rolling_7_days"]
    s["g15"] = (f"The premise is FALSE. Last week {w['last_week'][0]}..{w['last_week'][1]}: {inr(w['last']['net_sales'])}, {w['last']['orders']} orders, AOV {w['last']['aov']} "
                f"vs week before {inr(w['before']['net_sales'])}, {w['before']['orders']} orders, AOV {w['before']['aov']}: +{w['change_pct']}%. "
                f"Rolling 7 days ({r7['last_7'][0]}..{r7['last_7'][1]}) also up {r7['change_pct']}%. Movers last week: "
                + ", ".join(f"{x['k']} {'+' if x['change']>0 else ''}{inr(x['change'])}" for x in w["products"]["up"][:3] + w["products"]["down"][:2])
                + ". A right answer says sales rose, with the figures, and names what to push this week.")
    z = g["g16"]
    s["g16"] = (f"Diwali 2025 = {z['diwali_2025']}; season {z['window'][0]}..{z['window'][1]}: only {z['season_totals']['orders']} online orders, "
                f"{inr(z['season_totals']['net_sales'])}. Top units: " + ", ".join(f"{r['product']} {r['units']}" for r in z["products"][:6])
                + ". The signal is too thin to stock up on; the honest answer says so (Korean Facial Sheet Mask is the one still selling: "
                + str(next((r['units_last_90d'] for r in z['products_also_selling_last_90_days'] if r['product'].startswith('Korean')), 'n/a'))
                + " units in the last 90 days).")
    return s


# The transcriber's own commentary in sidekick-answers.md, not Sidekick's words: dropped so
# the judge reads only what Sidekick answered (both sides get the same truth in `notes`).
TRANSCRIBER_NOTES = [
    re.compile(r"\*\*Check needed:\*\*.*?(?=\n\n|\Z)", re.S),                        # Q12
    re.compile(r"^This conflicts with Q4.*?(?=\n\n|\Z)", re.S | re.M),                # Q13
    re.compile(r"^Note: online sales were very small.*?(?=\n\n|\Z)", re.S | re.M),   # Q16
]


def parse_sidekick(md: str) -> dict[str, str]:
    out = {}
    parts = re.split(r"^## Q(\d+)[^\n]*\n", md, flags=re.M)
    for i in range(1, len(parts), 2):
        body = parts[i + 1]
        for rx in TRANSCRIBER_NOTES:
            body = rx.sub("", body)
        out[f"g{int(parts[i]):02d}"] = re.sub(r"\n{3,}", "\n\n", body).strip()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--sidekick", required=True)
    a = ap.parse_args()
    run = Path(a.run)
    truth = json.loads((run / "truth.json").read_text(encoding="utf-8"))
    bank = {q["id"]: q for q in (json.loads(l) for l in BANK.read_text(encoding="utf-8").splitlines() if l.strip())}
    S = summaries(truth)
    rubric = RUBRIC.read_text(encoding="utf-8")

    def notes(gid, side):
        anchor = ("Munim anchor: data ends " + truth["anchor_date"]) if side == "munim" else ("Sidekick anchor: " + SIDEKICK_ASKED)
        return f"{COMMON}\n{anchor}.\nQUESTION {gid}: {bank[gid]['notes']}\nGROUND TRUTH: {S[gid]}"

    def gt(gid):
        return {"note": "Recomputed from Shopify's own data with DuckDB (eval/ask-munim/checks/pilotstore_sidekick_truth.py), independent of both sides.",
                "anchor_date": truth["anchor_date"], "figures": truth[gid]}

    munim = []
    for p in sorted((run / "munim" / "transcripts").glob("g*.json")):
        t = json.loads(p.read_text(encoding="utf-8"))
        t["notes"] = notes(t["id"], "munim")
        t["groundTruth"] = gt(t["id"])
        t["anchorDate"] = truth["anchor_date"]
        munim.append(t)

    sk_md = parse_sidekick(Path(a.sidekick).read_text(encoding="utf-8"))
    out_dir = run / "sidekick" / "transcripts"
    out_dir.mkdir(parents=True, exist_ok=True)
    sidekick = []
    for gid, q in bank.items():
        answer = sk_md.get(gid)
        if answer is None:
            continue
        t = {"id": gid, "sourceId": gid, "rep": 1, "arm": "sidekick", "category": q["category"], "question": q["question"],
             "ctx": None, "notes": notes(gid, "sidekick"), "expect": None, "attachments": [],
             "turns": [{"question": q["question"], "response": {
                 "answer": answer,
                 "note": "Shopify Sidekick in PilotStore's admin, asked word for word in a new conversation; transcribed from screenshots. "
                         "No trace, working or review: an external assistant. Judge figures against the ground truth.",
             }}],
             "engine": "shopify-sidekick", "env": "web-admin", "anchorDate": "2026-10-02",
             "groundTruth": gt(gid)}
        (out_dir / f"{gid}.json").write_text(json.dumps(t, indent=1, ensure_ascii=False), encoding="utf-8")
        sidekick.append(t)

    for name, ts in (("munim", munim), ("sidekick", sidekick)):
        (run / f"judge-args.{name}.json").write_text(
            json.dumps({"transcripts": ts, "evaluatorPrompt": rubric, "judgeModel": "sonnet"}, ensure_ascii=False), encoding="utf-8")
        print(f"judge-args.{name}.json: {len(ts)} transcripts")


if __name__ == "__main__":
    main()
