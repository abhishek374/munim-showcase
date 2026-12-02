"""Value dictionaries (value_dictionary.py): values with counts, spelling
clusters (case, plural, typo, word order), curated synonyms, and the overlay
refresh that keeps a brand's own words.

    python -m pytest tests/test_value_dictionary.py -q
"""
import duckdb

import value_dictionary as vd


def test_spelling_clusters_case_plural_typo_word_order():
    counts = {"Journals": 5, "Journas": 1, "Frangrance": 3, "FrangranceFr": 1, "cosmetic pouch": 4,
              "cosemtic pouch": 1, "kids candy": 2, "candy kids": 1, "Lunch Box": 3, "lunch boxes": 1,
              "Keychain": 3, "Key chain": 1, "August100": 3, "AUGUST100": 1, "Socks": 2, "socks": 1}
    got = vd.clusters(counts)
    assert got == {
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
    assert "google" not in g  # stored as the word people say: nothing to map
    med = {"paid social": 9, "paid_social": 2, "product_sync": 7, "cpc": 3}
    g = vd.column_groups("utm_medium", med)
    assert g == {"google shopping": ["product_sync"], "paid social": ["paid social", "paid_social"]}


def test_collect_values_with_counts_skips_ids_and_dates():
    con = duckdb.connect()
    con.execute("CREATE TABLE t (order_id VARCHAR, discount_code VARCHAR, created_date VARCHAR, note VARCHAR)")
    rows = [(f"o{i}", code, "2026-09-01", None) for i, code in enumerate(["GG100"] * 3 + ["gg100"] + ["DIY100"] * 2)]
    con.executemany("INSERT INTO t VALUES (?, ?, ?, ?)", rows)
    d = vd.collect(con, {"t": "t"})
    assert d["values"] == {"t.discount_code": [["GG100", 3], ["DIY100", 2], ["gg100", 1]]}
    assert d["groups"] == {"t.discount_code": {"GG100": ["GG100", "gg100"]}}


def test_overlay_update_keeps_curated_words_and_other_keys():
    overlay = {"version": 1, "gotchas": ["g"], "column_values": {"old.col": ["x"]},
               "value_aliases_curated": {"t.c": {"insta": ["ig"]}}, "value_aliases": {"stale.col": {"a": ["a", "A"]}}}
    d = {"values": {"t.c": [["ig", 4], ["IG", 1]]}, "groups": {"t.c": {"ig": ["ig", "IG"]}}}
    out = vd.overlay_update(overlay, d)
    assert out["gotchas"] == ["g"] and out["version"] == 1
    assert out["column_values"] == {"t.c": ["ig", "IG"]}
    assert out["column_value_counts"] == {"t.c": {"ig": 4, "IG": 1}}
    assert out["value_aliases"] == {"t.c": {"ig": ["ig", "IG"], "insta": ["ig"]}}
