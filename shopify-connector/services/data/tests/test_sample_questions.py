"""The overlay's sample questions name only data the brand has (founder, 5-Oct-2026:
PilotStore, online-only with no stock, sessions or costs, was offered retail-chain
questions). Pure functions: no data directory, no LLM."""
from munim_context import builder

# PilotStore's capabilities as capabilities_summary() reads them: online only, no
# reliable stock, no sessions, no costs; customers identified.
PILOTSTORE = {
    "from": "capabilities.json",
    "flags": {"stock_reliable": False, "has_physical_stores": False, "has_sessions": False,
              "has_customer_ids": True, "has_forecast": True, "has_targets": False},
    "metrics": ["v4_trading_day.net_sales", "order_lines.category_sales", "sales_sku_day.sku_net_sales",
                "sales_sku_day.sku_units", "order_facts.avg_order_value", "fact_order.order_share",
                "fact_order_discount.discount_value", "customer_facts.repeat_rate", "fact_returns.return_value_inr"],
    "cost_coverage": 0.0,
}


def test_fallback_keeps_only_questions_with_data():
    qs = builder.base_sample_questions(PILOTSTORE)
    assert len(qs) == 9
    assert not any("conversion" in q for q in qs)  # no sessions


def test_fallback_drops_a_question_whose_metrics_have_no_data():
    caps = {**PILOTSTORE, "metrics": [m for m in PILOTSTORE["metrics"] if m != "fact_order_discount.discount_value"]}
    assert not any("discount" in q for q in builder.base_sample_questions(caps))


def test_fallback_without_customer_ids_drops_repeat():
    caps = {**PILOTSTORE, "flags": {**PILOTSTORE["flags"], "has_customer_ids": False}}
    assert not any("repeat" in q for q in builder.base_sample_questions(caps))


def test_assumed_shopify_caps_gate_on_flags_only():
    assumed = {"from": "assumed: Shopify only (no capabilities.json)",
               "flags": {"has_sessions": True, "has_customer_ids": True}, "metrics": ["net sales by day / week / month"]}
    qs = builder.base_sample_questions(assumed)
    assert len(qs) == 10 and any("conversion" in q for q in qs)


def test_llm_questions_naming_missing_data_are_dropped_and_topped_up():
    llm = [
        "Which stores have the most cash frozen in ageing stock?",
        "How did the network trade on the latest day?",
        "What was the gross margin last month?",
        "What was the website conversion rate last week?",
        "Which of our top products drove the most net sales in September?",
        "What is the average order value for orders placed on the online store?",
    ]
    qs = builder.sample_questions(llm, PILOTSTORE)
    assert qs[:2] == llm[4:]
    assert 8 <= len(qs) <= 10
    for q in qs:
        assert builder.sample_question_problem(q, PILOTSTORE) is None, q


def test_a_brand_with_stores_and_stock_keeps_those_questions():
    caps = {**PILOTSTORE, "flags": {**PILOTSTORE["flags"], "has_physical_stores": True, "stock_reliable": True}}
    q = "Which stores have the most stock older than 90 days?"
    assert builder.sample_question_problem(q, caps) is None
    assert builder.sample_question_problem(q, PILOTSTORE) is not None
