"""ABC grade rule (virtual_dims/product.py): Shopify's A 80% / B 15% / C 5% of net sales."""
from virtual_dims.product import abc_grade, abc_grades


def test_grade_by_the_share_before_the_item():
    assert abc_grade(0.0) == "A" and abc_grade(79.99) == "A"
    assert abc_grade(80.0) == "B" and abc_grade(94.99) == "B"
    assert abc_grade(95.0) == "C" and abc_grade(100.0) == "C"


def test_ranked_grades_ties_by_key_and_no_sales_dropped():
    rows = abc_grades([("b", 50.0), ("a", 50.0), ("c", 0.0), ("d", None)])
    assert [(r["key"], r["abc_grade"], r["rank"]) for r in rows] == [("a", "A", 1), ("b", "A", 2)]  # b starts at 50%
    assert rows[-1]["cumulative_pct"] == 100.0


def test_one_dominant_item_is_the_only_a():
    rows = abc_grades([("big", 90.0), ("x", 6.0), ("y", 4.0)])
    assert [r["abc_grade"] for r in rows] == ["A", "B", "C"]
