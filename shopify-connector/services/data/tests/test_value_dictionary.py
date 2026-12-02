"""Value dictionaries for a Munim brand folder (munim_context/value_dictionary.py).

The cluster cases are the same as Munim's tests/test_value_dictionary.py: the two
copies of the algorithm must agree on them. The refresh touches only the three
dictionary keys of semantic_overlay.json and keeps the brand's own words. No LLM."""
import json

import duckdb
import pytest

from munim_context import value_dictionary as vd


def test_spelling_clusters_case_plural_typo_word_order():
    counts = {"Journals": 5, "Journas": 1, "Frangrance": 3, "FrangranceFr": 1, "cosmetic pouch": 4,
              "cosemtic pouch": 1, "kids candy": 2, "candy kids": 1, "Lunch Box": 3, "lunch boxes": 1,
              "Keychain": 3, "Key chain": 1, "August100": 3, "AUGUST100": 1, "Socks": 2, "socks": 1}
    assert vd.clusters(counts) == {
        "August100": ["August100", "AUGUST100"],
        "Frangrance": ["Frangrance", "FrangranceFr"],
        "Journals": ["Journals", "Journas"],
        "Keychain": ["Keychain", "Key chain"],
        "Lunch Box": ["Lunch Box", "lunch boxes"],
        "Socks": ["Socks", "socks"],
        "cosmetic pouch": ["cosmetic pouch", "cosemtic pouch"],
        "kids candy": ["kids candy", "candy kids"],
    }


def test_no_false_clusters():
    counts = {"lunch bag": 2, "Lunch Box": 3, "GG100": 4, "GG200": 2, "plush-toy-(l)": 1, "plush-toy-(s)": 1,
              "6+": 1, "6": 1, "<300": 2, "300": 1, "slipper": 1, "fur slipper": 1, "days_cover_hi": 1, "days_cover_lo": 1}
    assert vd.clusters(counts) == {}


def test_names_cluster_by_case_and_punctuation_only():
    counts = {"DIY Pixel Character": 9, "DIY Pixel Characters": 5, "Glass Tumbler - Magician": 4,
              "Glass Tumbler - Musician": 3, "Bag Charm - Evil Eye": 2, "Bag charm - Evil Eye": 1}
    assert vd.column_groups("product_title", counts) == {"Bag Charm - Evil Eye": ["Bag Charm - Evil Eye", "Bag charm - Evil Eye"]}


def test_curated_synonyms_only_name_stored_values():
    src = {"direct": 10, "facebook": 8, "meta": 5, "ig": 4, "google": 3, "chatgpt.com": 1}
    g = vd.column_groups("first_order_utm_source", src)
    assert g["facebook"] == ["facebook", "meta"] and g["instagram"] == ["ig"] and g["chatgpt"] == ["chatgpt.com"]
    assert "google" not in g
    med = {"paid social": 9, "paid_social": 2, "product_sync": 7, "cpc": 3}
    assert vd.column_groups("utm_medium", med) == {"google shopping": ["product_sync"], "paid social": ["paid social", "paid_social"]}


@pytest.fixture()
def brand(tmp_path):
    b = tmp_path / "t_demo"
    v3 = b / "v3"
    (v3 / "sales_line").mkdir(parents=True)
    con = duckdb.connect()
    con.execute("CREATE TABLE fol (order_id VARCHAR, line_item_id VARCHAR, discount_code VARCHAR, utm_source VARCHAR, utm_medium VARCHAR)")
    con.executemany("INSERT INTO fol VALUES (?, ?, ?, ?, ?)", [
        ("o1", "l1", "August100", "ig", "paid social"), ("o1", "l2", "August100", "ig", "paid social"),
        ("o2", "l3", "AUGUST100", "meta", "paid_social"), ("o3", "l4", None, "facebook", "cpc")])
    con.execute(f"COPY fol TO '{(v3 / 'fact_order_line.parquet').as_posix()}' (FORMAT parquet)")
    con.execute("CREATE TABLE sku (sku_id VARCHAR, category VARCHAR, product_title VARCHAR)")
    con.executemany("INSERT INTO sku VALUES (?, ?, ?)", [("s1", "Journals", "Pen A"), ("s2", "Journas", "Pen B"), ("s3", "Socks", "Sock A")])
    con.execute(f"COPY sku TO '{(v3 / 'dim_sku.parquet').as_posix()}' (FORMAT parquet)")
    con.execute(f"COPY (SELECT 'l1' AS line_id, 'o1' AS txn_id) TO '{(v3 / 'sales_line' / 'sales_line_2026-09.parquet').as_posix()}' (FORMAT parquet)")
    return b


def test_build_reads_the_export_and_order_level_attributes(brand):
    d = vd.build(brand / "v3")
    assert d["values"]["fact_order_line.discount_code"] == [["August100", 2], ["AUGUST100", 1]]
    assert d["values"]["order_facts.discount_code"] == [["AUGUST100", 1], ["August100", 1]]      # one per ORDER
    assert d["groups"]["dim_sku.category"] == {"Journals": ["Journals", "Journas"]}
    assert d["groups"]["fact_order_line.utm_source"]["instagram"] == ["ig"]
    assert d["groups"]["fact_order_line.utm_source"]["facebook"] == ["facebook", "meta"]
    assert "fact_order_line.line_item_id" not in d["values"]                                        # an id


def test_refresh_moves_only_the_dictionary_keys_and_keeps_curated_words(brand):
    overlay = {"version": 1, "gotchas": ["g"], "sample_questions": ["q"], "metric_overrides": {},
               "column_values": {"dim_sku.category": ["stale"]},
               "value_aliases_curated": {"dim_sku.category": {"diaries": ["Journals"]}}}
    (brand / "semantic_overlay.json").write_text(json.dumps(overlay), encoding="utf-8")
    (brand / ".context").mkdir()
    (brand / ".context" / "overlay.last.json").write_text(json.dumps(overlay), encoding="utf-8")
    new = vd.refresh(brand)
    on_disk = json.loads((brand / "semantic_overlay.json").read_text(encoding="utf-8"))
    assert on_disk == new
    assert {k: on_disk[k] for k in ("version", "gotchas", "sample_questions", "metric_overrides", "value_aliases_curated")} == \
        {k: overlay[k] for k in ("version", "gotchas", "sample_questions", "metric_overrides", "value_aliases_curated")}
    assert on_disk["column_values"]["dim_sku.category"] == ["Journals", "Journas", "Socks"]
    assert on_disk["column_value_counts"]["dim_sku.category"] == {"Journals": 1, "Journas": 1, "Socks": 1}
    assert on_disk["value_aliases"]["dim_sku.category"] == {"Journals": ["Journals", "Journas"], "diaries": ["Journals"]}
    # the builder's "we wrote it" marker moved with it, so the builder still owns the file
    assert json.loads((brand / ".context" / "overlay.last.json").read_text(encoding="utf-8")) == new


def test_refresh_leaves_a_brand_without_an_overlay_alone(brand):
    assert vd.refresh(brand) is None
    assert not (brand / "semantic_overlay.json").exists()
