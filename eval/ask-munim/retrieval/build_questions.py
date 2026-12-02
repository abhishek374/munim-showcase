"""Writes questions.jsonl: the retrieval eval's question bank with gold labels.

Every known question (join bank J1-J20, the g01-g16 head-to-head, the
custom-joins probes), each with two PARAPHRASES written for this eval (marked
"paraphrase": true in the expanded set — they are not real user questions).
Gold labels: the registered metrics a planner should start from, the REAL
tables the answer reads, and the gotchas that must reach the prompt
({"t": <semantic table, or "brand" for the overlay>, "has": <substring>}).
A gold item the loaded mode does not have (a brand gotcha in legacy) is
dropped for that mode by the runner.

    python eval/ask-munim/retrieval/build_questions.py
"""
import json
from pathlib import Path


def G(t, h):
    return {"t": t, "has": h}


Q = [
    ("J1", "join-bank", "Of customers whose first order was under ₹300, what share placed a second order within 60 days, compared with first orders over ₹600?", ["customers"], ["customer_facts.repeat_rate_60d"], ["customer_facts"], [G("customer_facts", "right-censoring")],
     ["Do people whose first purchase was below ₹300 come back for a second order within 60 days less often than those who first spent above ₹600?", "60-day repeat rate for small first baskets (under 300 rupees) vs big first baskets (over 600)"]),
    ("J2", "join-bank", "How long does a typical customer take to place a second order, and how does that differ by the category of their first purchase?", ["customers", "product"], ["customer_facts.median_days_to_second_order"], ["customer_facts"], [G("customer_facts", "HIGHEST TOTAL")],
     ["On average how many days pass before a shopper orders again, split by what category they first bought?", "Gap between first and second purchase by first-order product type"]),
    ("J3", "join-bank", "Which first-order product turns customers into repeat buyers most often (repeat rate by first product, minimum 30 customers)?", ["customers", "product"], ["customer_facts.repeat_rate"], ["customer_facts", "dim_sku"], [G("customer_facts", "FIRST-ORDER PRODUCT")],
     ["Which products, when bought as someone's first order, lead to the most loyal customers? Only products with 30+ first-time buyers.", "Repeat purchase rate grouped by the product in the customer's first order"]),
    ("J4", "join-bank", "Do customers acquired in August come back more or less than those acquired in July, within their first 30 days?", ["customers"], ["customer_facts.repeat_rate_30d"], ["customer_facts"], [G("customer_facts", "right-censoring")],
     ["Compare the July and August customer cohorts: what share came back within their first 30 days?", "Did customers we acquired in August return within a month more than July's new customers?"]),
    ("J5", "join-bank", "Which discount code brings customers who spend the most in their first 60 days in total, not just on the first order?", ["finance", "customers"], ["customer_facts.customer_count"], ["customer_facts", "order_facts"], [G("customer_facts", "first_order_has_discount_code")],
     ["Which coupon code acquires the customers with the highest total spend over their first 60 days?", "For each first-order discount code, the average 60-day spend per customer it brought in"]),
    ("J6", "join-bank", "For customers from Instagram vs Google (first-order UTM), compare second-order rate and average spend per customer.", ["marketing", "customers"], ["customer_facts.repeat_rate"], ["customer_facts"], [G("customer_facts", "first_order_utm_source")],
     ["Are customers acquired from Instagram more loyal and higher spending than those from Google?", "Second-order rate and spend per customer by first-order traffic source, Instagram vs Google"]),
    ("J7", "join-bank", "Do customers who first bought with GG100 come back without a discount, or only with another code?", ["finance", "customers"], ["customer_facts.repeat_rate", "order_facts.discount_code_order_share"], ["customer_facts", "order_facts"], [G("customer_facts", "first_order_has_discount_code")],
     ["Customers whose first order used GG100 — do their later orders use a coupon again or pay full price?", "After a GG100 first purchase, how many repeat orders come without any discount code?"]),
    ("J8", "join-bank", "Which two products are most often bought together in one order?", ["product"], ["order_lines.category_co_occurrence"], ["sales_line", "dim_sku"], [G("products", "PRODUCT vs SKU")],
     ["What are the most common product pairs in the same basket?", "Top combinations of two items that customers purchase together in a single order"]),
    ("J9", "join-bank", "When a customer buys Socks, what is the most common other category in the same order, and how much more is that order worth?", ["product"], ["order_lines.category_co_occurrence", "order_lines.aov_with_category"], ["sales_line", "dim_sku"], [G("order_lines", "anchor category")],
     ["In orders with socks, which other product type shows up most, and what's the order value uplift?", "Socks basket analysis: most frequent companion category and how much bigger those orders are"]),
    ("J10", "join-bank", "What share of orders contain three or more different products, and what is their average order value compared with single-product orders?", ["sales", "product"], ["sales_line.lines_per_bill", "order_facts.avg_order_value"], ["sales_line", "order_facts"], [],
     ["How many orders have 3+ different products, and how does their AOV compare to orders with one product?", "Multi-product baskets (three or more distinct items) versus single-item orders: share and average value"]),
    ("J11", "join-bank", "Which products launched in the last 90 days reached 100 units fastest, and how many days did each take?", ["product"], ["product_facts.products_launched", "product_facts.launch_units_30d"], ["product_facts"], [G("product_facts", "FIRST SALE")],
     ["Of the products we launched in the past 90 days, which hit 100 units sold quickest and in how many days?", "Days to reach 100 units for each recent launch"]),
    ("J12", "join-bank", "Of products launched in July, which are still selling in September, and which have stopped?", ["product", "sales"], ["product_facts.products_launched", "sales_sku_day.sku_units"], ["product_facts", "sales_sku_day"], [G("product_facts", "FIRST SALE")],
     ["Which July launches are still selling in September and which have gone quiet?", "Products first sold in July: are they still moving units in September?"]),
    ("J13", "join-bank", "Which products sell mostly to first-time customers, and which mostly to repeat customers?", ["product", "customers"], [], ["order_facts", "sales_line", "dim_sku"], [G("order_facts", "anonymous orders")],
     ["Which items are bought mainly by new customers and which mainly by returning customers?", "Product mix of first-time buyers versus repeat buyers"]),
    ("J14", "join-bank", "How many customers bought 3 or more times but have not ordered in the last 30 days, and what did they spend in total?", ["customers"], ["customer_facts.customer_count"], ["customer_facts"], [G("customer_facts", "visit-days")],
     ["How many customers with at least three orders have gone quiet for 30+ days, and what is their lifetime spend?", "Lapsed loyal customers: 3 or more orders but nothing in the last month — count and total spend"]),
    ("J15", "join-bank", "Which customers' second order was bigger than their first, and what share of repeat customers is that?", ["customers"], ["order_facts.avg_order_value"], ["order_facts", "customer_facts"], [G("order_facts", "anonymous orders")],
     ["What share of repeat customers spent more on their second order than on their first?", "Customers whose second basket was larger than the first one"]),
    ("J16", "join-bank", "What share of last month's revenue came from customers who first bought in the last 30 days?", ["customers", "sales"], ["v4_customer_day.identified_sales"], ["fact_customer_visit", "customer_facts"], [G("v4_customer_day", "fresh / first-time")],
     ["How much of last month's revenue came from brand new customers acquired in the last 30 days?", "Share of last month's sales from customers whose first purchase was within the past 30 days"]),
    ("J17", "join-bank", "How did September sales compare with August? How much of the change came from new versus returning customers, and which products drove the returning part?", ["sales", "customers"], ["v4_trading_day.net_sales", "v4_customer_day.identified_sales"], ["fact_customer_visit", "order_facts"], [G("v4_customer_day", "fresh / first-time")],
     ["September vs August sales: split the change into new and returning customers, and name the products behind the returning customers' change", "What drove the change in sales from August to September — new or repeat buyers, and which products for repeat buyers?"]),
    ("J18", "join-bank", "Which product categories lose customers after the first order (the lowest repeat rate), and what should we do about them?", ["customers", "product"], ["customer_facts.repeat_rate"], ["customer_facts"], [G("customer_facts", "HIGHEST TOTAL")],
     ["Which first-purchase categories have the worst repeat rate, and what should we do?", "Product types where customers never come back after their first order"]),
    ("J19", "join-bank", "Average order value dropped this week; is it fewer items per order, cheaper items, or more first-time buyers?", ["sales"], ["order_facts.avg_order_value", "sales_line.units_per_bill"], ["order_facts", "sales_line"], [G("brand", "last week")],
     ["Why did our average order value fall this week — fewer items per basket, lower prices, or more first-time customers?", "AOV drop this week: decompose into units per order, price per unit and new-customer mix"]),
    ("J20", "join-bank", "Which discount code costs us the most in discount per repeat customer it creates?", ["finance", "customers"], ["customer_facts.repeat_rate", "customer_facts.customer_count"], ["customer_facts", "order_facts"], [G("customer_facts", "first_order_has_discount_code")],
     ["For each coupon, how much discount did we give per repeat customer it created? Which is the most expensive?", "Discount cost per returning customer by discount code"]),
    ("g01", "head-to-head", "What were our net sales in the last 30 days, and how does that compare with the 30 days before?", ["sales"], ["v4_trading_day.net_sales"], ["agg_trading_day"], [G("brand", "net sales = line sales")],
     ["Net sales for the past 30 days versus the previous 30 days", "How is revenue trending — last month's 30 days compared with the 30 before?"]),
    ("g02", "head-to-head", "What were our top 10 products by net sales last month?", ["product", "sales"], ["sales_sku_day.sku_net_sales"], ["sales_sku_day", "dim_sku"], [G("products", "PRODUCT vs SKU")],
     ["Best-selling 10 products by revenue in the previous month", "Top ten items by net sales for September"]),
    ("g03", "head-to-head", "Which product types grew the most this month compared with last month, in rupees?", ["product", "sales"], ["order_lines.category_sales"], ["sales_category_day"], [G("brand", "category = Shopify product_type")],
     ["Which categories grew most in rupees month over month?", "Product type sales growth this month vs last month"]),
    ("g04", "head-to-head", "How much did we refund last month, and which products were refunded the most?", ["finance", "product"], ["fact_returns.return_value_inr"], ["fact_returns"], [G("fact_returns", "return_date is the day")],
     ["Total refunds last month and the most refunded products", "How much money went back to customers as refunds in September, by product?"]),
    ("g05", "head-to-head", "How many customers placed more than one order last month?", ["customers"], ["order_facts.order_count"], ["order_facts"], [G("customer_facts", "visit-days")],
     ["Number of customers with two or more orders in the last month", "How many shoppers ordered more than once last month?"]),
    ("g06", "head-to-head", "Which discount codes brought the most sales in the last 90 days?", ["finance", "marketing"], ["order_facts.discount_code_order_share"], ["order_facts"], [G("order_facts", "order_has_discount_code")],
     ["Top coupon codes by sales over the past 90 days", "Which promo codes drove the most revenue in the last three months?"]),
    ("g07", "head-to-head", "Do customers whose first order used a discount code come back for a second order within 60 days more or less often than those who paid full price?", ["customers", "finance"], ["customer_facts.repeat_rate_60d"], ["customer_facts"], [G("customer_facts", "first_order_has_discount_code")],
     ["Do discounted first orders lead to more or fewer second orders within 60 days than full-price first orders?", "60-day repeat rate: first order with a coupon vs without"]),
    ("g08", "head-to-head", "Which product type is most often the FIRST purchase of customers who later became repeat buyers?", ["customers", "product"], ["customer_facts.customer_count", "customer_facts.repeat_rate"], ["customer_facts"], [G("customer_facts", "HIGHEST TOTAL")],
     ["What category do repeat buyers most often start with?", "First-purchase product type of customers who went on to order again"]),
    ("g09", "head-to-head", "When an order contains a DIY kit, what else is usually in the basket, and how much bigger is that order than one without a DIY kit?", ["product"], ["order_lines.category_co_occurrence", "order_lines.aov_with_category"], ["sales_line", "dim_sku"], [G("order_lines", "anchor category")],
     ["What do people buy alongside DIY kits, and are orders with a DIY kit larger?", "DIY kit basket companions and the order value difference vs orders without one"]),
    ("g10", "head-to-head", "Which traffic sources (UTM) bring customers with the highest repeat rate within 90 days?", ["marketing", "customers"], ["customer_facts.repeat_rate_90d"], ["customer_facts"], [G("customer_facts", "first_order_utm_source")],
     ["Which acquisition channels (UTM source) have the best 90-day repeat rate?", "90-day returning rate of customers by the traffic source of their first order"]),
    ("g11", "head-to-head", "For products launched in the last 6 months, which are selling faster in their first 30 days than our typical launch?", ["product"], ["product_facts.launch_units_30d", "product_facts.typical_launch_units_30d"], ["product_facts"], [G("product_facts", "right-censored")],
     ["Which new products from the past six months are outselling a typical launch in their first month?", "Recent launches' first 30 days of sales compared with our median launch"]),
    ("g12", "head-to-head", "Define \"loyal revenue\" as net sales from a customer's 2nd or later order. What share of our net sales was loyal revenue in each of the last 6 months?", ["customers", "sales"], [], ["order_facts"], [G("order_facts", "anonymous orders")],
     ["What percentage of monthly net sales came from repeat orders (a customer's second order onward), for each of the last six months?", "Monthly share of revenue from customers' 2nd+ orders over the past 6 months"]),
    ("g13", "head-to-head", "What is our refund rate by price band (refunded ₹ ÷ net sales), for items under ₹200, ₹200–₹499 and ₹500 and above?", ["finance", "product"], ["fact_returns.return_value_inr"], ["fact_returns", "dim_sku"], [G("fact_returns", "return_date is the day")],
     ["Refunds as a share of net sales by item price band: under 200, 200 to 499, 500+", "Do cheap or expensive items get refunded more, as refunded rupees over sales?"]),
    ("g14", "head-to-head", "What is our average discount depth (discount ₹ ÷ gross sales) by product type, and which types sell mainly on discount?", ["finance", "product"], ["sales_sku_day.sku_discount_rate_pct"], ["sales_sku_day", "dim_sku"], [G("brand", "category = Shopify product_type")],
     ["Discount as a percentage of gross sales by category — which categories depend on discounts?", "Average markdown depth per product type"]),
    ("g15", "head-to-head", "Why were sales lower last week than the week before, and what should we do about it this week?", ["sales"], ["v4_trading_day.net_sales", "v4_trading_day.bills", "v4_trading_day.avg_bill_value"], ["agg_trading_day"], [G("brand", "last week")],
     ["Sales dropped last week compared with the week before — why, and what should we do this week?", "What caused last week's lower revenue versus the prior week?"]),
    ("g16", "head-to-head", "Which products from last year's Diwali season should we stock up on now, and how many units did they sell then?", ["product", "inventory"], ["sales_sku_day.sku_units"], ["sales_sku_day", "dim_date"], [G("calendar", "occasion_phase")],
     ["Which products sold best during last year's Diwali season and how many units, so we can restock?", "Diwali 2025 top sellers by units to plan stock now"]),
    ("cm01", "custom-joins", "Define 'gift intensity' as units per order on orders over ₹500. What was it last month by category?", ["sales", "product"], ["sales_line.units_per_bill"], ["sales_line", "dim_sku"], [G("fact_order_line", "per-order conditions")],
     ["Units per order for orders above ₹500, by category, last month", "Items per basket on big orders (over 500 rupees) split by product category"]),
    ("cm02", "custom-joins", "What's our 'discount reliance' — net sales from lines that had a discount ÷ total net sales — by week for the last 8 weeks?", ["finance"], ["sales_sku_day.sku_discount", "sales_line.line_net_sales"], ["sales_line"], [],
     ["Weekly share of net sales from discounted lines over the past 8 weeks", "How dependent are we on discounts week by week — net sales of discounted items over total"]),
    ("cm03", "custom-joins", "'Weekend lift' = average weekend-day net sales ÷ average weekday net sales. What was it by month for the last 6 months?", ["sales"], ["v4_trading_day.net_sales"], ["agg_trading_day", "dim_date"], [],
     ["Average weekend daily sales divided by average weekday daily sales, per month for 6 months", "How much stronger are Saturdays and Sundays than weekdays each month?"]),
    ("cm04", "custom-joins", "Define 'basket depth' as the average number of distinct products per order. How has it moved month by month over the last 6 months?", ["sales", "product"], ["sales_line.lines_per_bill"], ["sales_line"], [],
     ["Average distinct products per order by month for the last six months", "Monthly trend of how many different items each order contains"]),
    ("jn01", "custom-joins", "For customers whose first order contained a Jigsaw Puzzle, what share bought a DIY kit in a later order?", ["customers", "product"], ["customer_facts.repeat_rate"], ["customer_facts", "sales_line", "dim_sku"], [G("customer_facts", "FIRST-ORDER PRODUCT")],
     ["Customers who started with a jigsaw puzzle — what share later bought a DIY kit?", "Cross-sell from a first-order jigsaw puzzle to a later DIY kit purchase"]),
    ("jn02", "custom-joins", "What is the average number of days between a customer's 1st and 2nd order, by the category of their first order?", ["customers", "product"], ["customer_facts.median_days_to_second_order"], ["customer_facts"], [G("customer_facts", "HIGHEST TOTAL")],
     ["Days from first to second order, averaged, per first-order category", "How long until a customer's next order, by the category they first bought?"]),
    ("jn03", "custom-joins", "What were our total net sales from orders that contained both a Bottle and a Key holder?", ["sales", "product"], ["order_lines.category_co_occurrence", "sales_line.line_net_sales"], ["sales_line", "dim_sku"], [G("order_lines", "anchor category")],
     ["Net sales of orders that had both a bottle and a key holder in them", "Revenue from baskets combining Bottle and Key holder categories"]),
    ("jn04", "custom-joins", "Over the last 90 days, how much bigger is the average order that contains a DIY kit than an order without one?", ["product", "sales"], ["order_lines.aov_with_category"], ["sales_line", "dim_sku"], [G("order_lines", "anchor category")],
     ["Last 90 days: average order value with a DIY kit vs without", "How much larger are orders containing a DIY kit than other orders over the past 3 months?"]),
    ("hd01", "custom-joins", "Which customers used to buy from us at least 3 times but have not ordered in the last 120 days, and how much did they spend with us in total?", ["customers"], ["customer_facts.customer_count"], ["customer_facts"], [G("customer_facts", "visit-days")],
     ["List customers with 3+ orders who have not bought in 120 days and their total spend", "Win-back list: frequent buyers silent for four months, with lifetime value"]),
]

out = Path(__file__).with_name("questions.jsonl")
with out.open("w", encoding="utf-8", newline="\n") as f:
    for (qid, src, q, fns, m, t, g, ps) in Q:
        f.write(json.dumps({"id": qid, "source": src, "question": q, "functions": fns, "gold": {"metrics": m, "tables": t, "gotchas": g}, "paraphrases": ps}, ensure_ascii=False) + "\n")
print(f"{len(Q)} questions, {sum(len(x[7]) for x in Q)} paraphrases -> {out}")
