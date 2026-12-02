"""dim_sku.display_name: one short unique label per SKU, set once by the exporter."""
import duckdb

from models.munim import tables
from models.munim.display_names import display_names


def test_unique_names_untouched_shared_names_get_a_short_tail():
    got = display_names([
        ("44100000004380", "DIY Block Set Super Hero - Batman"),
        ("44100000009900", "DIY Block Set Super Hero - Batman"),
        ("44100000001111", "Socks"),
    ])
    assert got["44100000001111"] == "Socks"
    assert got["44100000004380"] == "DIY Block Set Super Hero - Batman #4380"
    assert got["44100000009900"] == "DIY Block Set Super Hero - Batman #9900"


def test_tail_grows_until_the_ids_differ_and_names_are_unique():
    got = display_names([("123454380", "Mug"), ("999994380", "Mug"), ("7", ""), ("8", None)])
    assert got["123454380"] == "Mug #54380" and got["999994380"] == "Mug #94380"
    assert got["7"] == "7" and got["8"] == "8"
    assert len(set(got.values())) == len(got)


def test_exporter_adds_display_name():
    con = duckdb.connect()
    con.execute("CREATE TABLE sku AS SELECT * FROM (VALUES ('1004380', 'Mug'), ('2009900', 'Mug'), ('3001111', 'Cup')) t(sku_id, sku_name)")
    tables.add_display_name(con, "sku")
    got = dict(con.execute("SELECT sku_id, display_name FROM sku").fetchall())
    assert got == {"1004380": "Mug #4380", "2009900": "Mug #9900", "3001111": "Cup"}
