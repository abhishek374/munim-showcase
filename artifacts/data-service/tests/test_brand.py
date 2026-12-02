"""brand.py — MUNIM_BRAND_DIR selects one brand folder; unset is legacy.

Legacy (no env) must be exactly the old behaviour: config's eleven stores,
dim_store's physical stores, the fixed 16:00 clock, DATA_V3_DIR. A Shopify
brand with only a `web` store has no physical store, its own v3 folder and a
wall-clock hour in its own timezone.
"""

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import brand  # noqa: E402
import config  # noqa: E402

SHOPIFY_BRAND = {
    "version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "short_name": "Acme",
    "description": "Online gifting brand", "logo_url": None, "currency": "INR", "timezone": "Asia/Kolkata",
    "source": "shopify", "shop_domain": "acme.myshopify.com",
    "stores": [{"id": "web", "name": "Online store", "type": "online"}],
}


@pytest.fixture
def brand_dir(tmp_path, monkeypatch):
    (tmp_path / "v3").mkdir()
    (tmp_path / "brand.json").write_text(json.dumps(SHOPIFY_BRAND), encoding="utf-8")
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(tmp_path))
    brand.reset_cache()
    yield tmp_path
    brand.reset_cache()


@pytest.fixture
def legacy(monkeypatch):
    monkeypatch.delenv("MUNIM_BRAND_DIR", raising=False)
    brand.reset_cache()
    yield
    brand.reset_cache()


def test_legacy_is_unchanged(legacy):
    assert brand.current() is None
    assert brand.now_hour() == 16
    assert brand.physical_store_ids() is None
    assert brand.v3_dir(Path("/x/data/v3")) == Path("/x/data/v3")
    assert config.stores() is config.STORES
    assert config.baseline_sales() is config.BASELINE_SALES
    assert [s["id"] for s in config.stores()] == [f"s{i}" for i in range(1, 12)]


def test_shopify_brand_reads_its_folder(brand_dir):
    b = brand.current()
    assert b is not None and b.brand_id == "t_acme" and b.short_name == "Acme"
    assert brand.v3_dir(Path("/x/data/v3")) == brand_dir / "v3"
    assert b.capabilities_path == brand_dir / "capabilities.json"
    assert brand.physical_store_ids() == set()
    assert config.stores() == [{"id": "web", "name": "Online store", "location": "", "zone": None, "sqft": None, "staff": None}]
    assert config.baseline_sales() == {}


def test_brand_now_hour_is_wall_clock_in_brand_timezone(brand_dir):
    # 08:30 UTC = 14:00 IST
    assert brand.now_hour(datetime(2026, 10, 2, 8, 30, tzinfo=timezone.utc)) == 14
    # The real hour — no retail 10-21 clamp (a web brand trades all night)
    assert brand.now_hour(datetime(2026, 10, 2, 17, 30, tzinfo=timezone.utc)) == 23
    assert brand.now_hour(datetime(2026, 10, 2, 0, 30, tzinfo=timezone.utc)) == 6


def test_physical_stores_from_brand_json(tmp_path, monkeypatch):
    b = dict(SHOPIFY_BRAND, stores=[{"id": "web", "name": "Web", "type": "online"},
                                    {"id": "s1", "name": "Mall", "type": "physical", "baseline_daily_sales": 50000},
                                    {"id": "loc-1", "name": "Warehouse", "type": "stocking"}])
    (tmp_path / "brand.json").write_text(json.dumps(b), encoding="utf-8")
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(tmp_path))
    brand.reset_cache()
    try:
        assert brand.physical_store_ids() == {"s1", "loc-1"}
        assert config.baseline_sales() == {"s1": 50000}
    finally:
        brand.reset_cache()


def test_missing_brand_json_fails_loud(tmp_path, monkeypatch):
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(tmp_path))
    brand.reset_cache()
    with pytest.raises(RuntimeError, match="brand.json"):
        brand.current()
    brand.reset_cache()


def _v3_dir_in_fresh_process(env_extra: dict) -> str:
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update(env_extra)
    out = subprocess.run(
        [sys.executable, "-c", "import v3, main; print(v3.V3_DIR); print(main._DATA_V3_DIR)"],
        cwd=str(_SERVICE), env=env, capture_output=True, text=True, timeout=120,
    )
    assert out.returncode == 0, out.stderr[-2000:]
    return out.stdout.strip().splitlines()


def test_v3_dir_follows_brand_dir(brand_dir):
    lines = _v3_dir_in_fresh_process({"MUNIM_BRAND_DIR": str(brand_dir), "DATA_V3_DIR": "/elsewhere/v3"})
    assert lines == [str(brand_dir / "v3"), str(brand_dir / "v3")]


def test_v3_dir_legacy_is_data_v3_dir(tmp_path):
    lines = _v3_dir_in_fresh_process({"DATA_V3_DIR": str(tmp_path)})
    assert lines == [str(tmp_path), str(tmp_path)]


def test_manifest_source_comes_from_brand_json(brand_dir, tmp_path_factory):
    import manifest
    assert manifest.default_source(brand_dir / "v3") == "shopify"
    legacy = tmp_path_factory.mktemp("legacy") / "v3"
    legacy.mkdir()
    assert manifest.default_source(legacy) == "synthetic"
    # the committed universe: data/v3 has no brand.json beside it
    assert manifest.default_source(_SERVICE.parent.parent / "data" / "v3") == "synthetic"


def test_attribute_facets_follow_the_brand(brand_dir, monkeypatch):
    import pandas as pd
    import product
    sa = pd.DataFrame({"sku_id": ["a", "b", "c"], "attribute_code": ["vendor", "product_type", "variant_option"],
                       "scope": ["sku"] * 3, "value_text": ["V", "P", "S"]})
    assert product._attr_dims(sa) == [("__category__", "Category"), ("__priceband__", "Price band"),
                                      ("product_type", "Product type"), ("variant_option", "Option"), ("vendor", "Vendor")]
    monkeypatch.delenv("MUNIM_BRAND_DIR")
    brand.reset_cache()
    assert product._attr_dims(sa) is product._ATTR_DIMS
