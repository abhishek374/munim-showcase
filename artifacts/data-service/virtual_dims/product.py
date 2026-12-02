"""Product-domain classification rules — pure, no data loading.

ABC grade (4-Oct-2026), Shopify's "ABC analysis" report: rank the variants by
net sales over the window (Shopify: the last 28 days), largest first; the ones
that make up the first 80% of the window's net sales are A, the next 15% B,
the last 5% C. Shopify grades product VARIANTS (`product_variant_abc_grade`);
Munim's SKU is a variant, so the SKU grade is Shopify's grade.

The boundary rule, stated once: an item's grade is decided by the cumulative
share of net sales BEFORE it — an item that starts below 80% is A even if it
carries the total past 80% (so the top seller is always A, and a store whose
one SKU is 90% of sales has exactly one A). Ties rank by key, so the grade is
deterministic. Items with no positive net sales in the window are not graded.

Used by metrics/shopify_sales.py (products.abc_net_sales / abc_sku_count). Not
bound in main.py `_VIRTUAL_DIMS` yet: the grade depends on a WINDOW, which a
row-wise virtual dimension does not have. Binding it as a generic dimension is
a follow-up.
"""
from __future__ import annotations

# (grade, upper bound of the cumulative share BEFORE the item, in %)
ABC_BANDS: "tuple[tuple[str, float], ...]" = (("A", 80.0), ("B", 95.0), ("C", 100.0))
ABC_GRADES = tuple(g for g, _ in ABC_BANDS)


def abc_grade(share_before_pct: float) -> str:
    """The grade of an item whose predecessors hold `share_before_pct` % of sales."""
    for grade, upper in ABC_BANDS:
        if share_before_pct < upper:
            return grade
    return ABC_BANDS[-1][0]


def abc_grades(items: "list[tuple[str, float]]") -> "list[dict]":
    """[(key, net_sales)] -> one dict per graded item, ranked: key, net_sales,
    share_pct, cumulative_pct (including the item), abc_grade. Items with
    net_sales <= 0 are dropped."""
    ranked = sorted(((k, float(v)) for k, v in items if v is not None and float(v) > 0),
                    key=lambda kv: (-kv[1], str(kv[0])))
    total = sum(v for _, v in ranked)
    out, cum = [], 0.0
    for rank, (key, value) in enumerate(ranked, start=1):
        before = 100.0 * cum / total     # from the running rupee sum, not summed percentages
        cum += value
        out.append({"key": key, "rank": rank, "net_sales": value, "share_pct": 100.0 * value / total,
                    "cumulative_pct": 100.0 * cum / total, "abc_grade": abc_grade(before)})
    return out
