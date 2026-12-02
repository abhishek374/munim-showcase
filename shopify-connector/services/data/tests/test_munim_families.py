"""Munim's standard dim_sku columns (founder decision, 4 Oct 2026): sku_family groups variants
and near-duplicate products into one series by a deterministic rule (models/munim/families.py),
and the exporter writes category_std and sku_family on every dim_sku row."""
import duckdb

from models.munim import tables
from models.munim.families import families, title_keys


def _fam(rows):
    return families(rows)


def test_near_duplicates_are_one_family():
    keys = title_keys(["Bottle - Urban Sip", "Bottle - Urban Sip (700ml)", "DIY Pixel Character",
                       "DIY Pixel Characters", "DIY - Cherry Blossom", "DIY- Cherry Blossom",
                       "Paper Quilling Set", "Paper Quilling set", "Socks", "Glass"])
    assert keys["Bottle - Urban Sip"] == keys["Bottle - Urban Sip (700ml)"]
    assert keys["DIY Pixel Character"] == keys["DIY Pixel Characters"]          # plural into an existing singular
    assert keys["DIY - Cherry Blossom"] == keys["DIY- Cherry Blossom"]          # separators
    assert keys["Paper Quilling Set"] == keys["Paper Quilling set"]             # case
    assert keys["Socks"] == "socks" and keys["Glass"] == "glass"                # a lone plural / "ss" untouched


def test_a_series_is_the_shared_leading_words_never_the_category():
    rows = [
        ("DIY Block Set Super Hero", "DIY kit", 25), ("DIY Block Set TV", "DIY kit", 9),
        ("DIY Block Set TV - London Streets", "DIY kit", 1), ("DIY Block set Anime", "DIY kit", 20),
        ("DIY Kit - Marine Life", "DIY kit", 90), ("DIY Kit - Ship", "DIY kit", 1),
        ("Socks Travel Tales", "Socks", 9), ("Socks Travel Tales Paris", "Socks", 9),
        ("Socks Travel Tales Egypt", "Socks", 9), ("Socks - Foodie", "Socks", 11), ("Socks - Fur", "Socks", 9),
        ("Glass Tumbler - Bee", "Bottle", 1), ("Glass Tumbler - Paws", "Bottle", 1),
    ]
    f = _fam(rows)
    assert {f[(t, "DIY kit")] for t in ("DIY Block Set Super Hero", "DIY Block Set TV",
                                         "DIY Block Set TV - London Streets", "DIY Block set Anime")} == {"DIY Block Set"}
    # "DIY Kit" is the category's own name: the kits stay their own families
    assert f[("DIY Kit - Marine Life", "DIY kit")] == "DIY Kit Marine Life"
    assert f[("DIY Kit - Ship", "DIY kit")] == "DIY Kit Ship"
    # widened to everything the series shares: "Socks Travel" -> "Socks Travel Tales"
    assert {f[(t, "Socks")] for t in ("Socks Travel Tales", "Socks Travel Tales Paris", "Socks Travel Tales Egypt")} == {"Socks Travel Tales"}
    assert f[("Socks - Foodie", "Socks")] == "Socks Foodie"    # one word in common is not a series
    assert f[("Glass Tumbler - Bee", "Bottle")] == f[("Glass Tumbler - Paws", "Bottle")] == "Glass Tumbler"


def test_families_never_cross_a_category_and_are_deterministic():
    rows = [("Fur Bag - Unicorn", "Soft Toy", 1), ("Fur Bag - Panda", "Bag", 1), ("Fur Bag - Cat", "Bag", 2), (None, "Bag", 3)]
    f1, f2 = _fam(rows), _fam(list(reversed(rows)))
    assert f1 == f2
    assert f1[("Fur Bag - Unicorn", "Soft Toy")] == "Fur Bag Unicorn"     # alone in its category
    assert f1[("Fur Bag - Panda", "Bag")] == f1[("Fur Bag - Cat", "Bag")] == "Fur Bag"
    assert (None, "Bag") not in f1


def test_exporter_writes_category_std_and_sku_family():
    con = duckdb.connect()
    con.execute("CREATE TEMP TABLE sku (sku_id VARCHAR, category VARCHAR, product_title VARCHAR)")
    con.executemany("INSERT INTO sku VALUES (?, ?, ?)", [
        ("1", "Soft Toys", "Mini Soft Toy - Bear"), ("2", "Soft Toy", "Mini Soft Toy - Cat"),
        ("3", "soft toy", "Cloudy Bear"), ("4", "Bottle", "Bottle - Urban Sip"), ("5", "bottle", "Bottle - Urban Sip (700ml)"),
        ("6", None, None),
    ])
    tables.normalise_labels(con, "sku", "category", merge_plurals=True)
    con.execute("ALTER TABLE sku ADD COLUMN category_std VARCHAR")
    con.execute("UPDATE sku SET category_std = category")
    tables.normalise_labels(con, "sku", "category_std", merge_plurals=True)
    tables.add_sku_family(con, "sku")
    got = {r[0]: r[1:] for r in con.execute("SELECT sku_id, category_std, sku_family FROM sku").fetchall()}
    assert {got[k][0] for k in ("1", "2", "3")} == {"Soft Toy"}       # merged: case and plural
    assert got["1"][1] == got["2"][1] == "Mini Soft Toy"              # a series
    assert got["3"][1] == "Cloudy Bear"                               # a family of one
    assert got["4"][1] == got["5"][1] == "Bottle Urban Sip"           # a near-duplicate listing
    assert got["6"] == (None, None)


def test_a_dictionary_refresh_keeps_the_brands_dimension_mappings():
    from munim_context import value_dictionary

    mappings = {"dim_sku.category_std": {"by": "category", "map": {"Stationary": "Stationery"}}}
    out = value_dictionary.overlay_update({"version": 1, "dimension_mappings": mappings}, {"values": {}, "groups": {}})
    assert out["dimension_mappings"] == mappings
