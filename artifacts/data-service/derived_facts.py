"""Customer, order and product facts — the join tables Ask needs to answer
"customers whose FIRST order …", "orders that contain X", "products in their
first 30 days" (2-Oct-2026, the PilotStore vs Shopify Sidekick head-to-head:
every join question failed because no table carried a customer's first order,
an order's sequence or a product's launch window).

Three publish steps, run by `scripts/build_derived.py` in this order (each
later statement reads what the earlier one wrote), and one SQL view:

    dim_sku         the PRODUCT grain on the SKU dimension: product_id,
                    product_title, product_image. A SKU is a variant of a
                    product. Brand mode: the d2c exporter writes Shopify's
                    product_id and product title; legacy (PilotStore POS): there
                    is no variant tier, so product_id = sku_id and
                    product_title = sku_name. Rewritten in place from itself,
                    like dim_customer — idempotent.
    order_facts     semantic/order_facts.sql     (sales_line + fact_order_line)
                    a DuckDB VIEW (v3.SQL_VIEWS), never a file: one row per
                    order is 2M rows in the legacy universe (18 MB of Parquet
                    in git for a table that rebuilds in ~2 s). Read through
                    `engine.relation`; the statements below splice it in.
    customer_facts  semantic/customer_facts.sql  (order_facts + sales_line + dim_sku)
    product_facts   semantic/product_facts.sql   (dim_sku + sales_line)

One definition, both modes: the SQL reads only Munim's own v3 tables. What a
mode lacks (legacy has no discount codes or UTM on orders) arrives as NULL
through `semantic_sql.statement(..., ensure=...)`, never as a guessed value.
"""
from __future__ import annotations

import pandas as pd

import semantic_sql

# name -> the tables it reads (build_derived.py lists these; layers.py pins them)
SOURCES: "dict[str, tuple[str, ...]]" = {
    "dim_sku": ("dim_sku",),
    "customer_facts": ("order_facts", "sales_line", "dim_sku"),
    "product_facts": ("dim_sku", "sales_line"),
}
TABLES = tuple(SOURCES)  # published by build_derived.py, in this order

# The SQL view (v3.SQL_VIEWS) and what it reads.
VIEW_SOURCES: "dict[str, tuple[str, ...]]" = {
    "order_facts": ("sales_line", "fact_order_line", "fact_order"),
}

# Order attributes only a brand's exporter writes (Shopify orders): absent in
# the legacy universe, so they read as NULL there.
_ORDER_ATTRS = {"discount_code": "VARCHAR", "utm_source": "VARCHAR", "utm_medium": "VARCHAR"}
_PRODUCT_COLS = {"product_id": "VARCHAR", "product_title": "VARCHAR", "product_image": "VARCHAR"}

_STRING_COLUMNS = {
    "order_facts": ("order_id", "customer_id", "store_id", "discount_code", "utm_source", "utm_medium", "sales_channel"),
    "customer_facts": ("customer_id", "first_order_id", "first_order_store_id", "first_order_discount_code",
                       "first_order_utm_source", "first_order_utm_medium", "first_order_category"),
    "product_facts": ("product_id", "product_title", "product_image", "category", "launch_outcome",
                      "price_band", "product_status"),
}
_DATE_COLUMNS = {
    "order_facts": ("order_date",),
    "customer_facts": ("first_purchase_date", "last_order_date"),
    "product_facts": ("product_launch_date",),
}
# The standard columns the d2c exporter writes on dim_sku (4-Oct-2026). Legacy
# and older exports lack them: build_dim_sku fills them, and the SQL reads
# coalesce(category_std, category) so an unbuilt file still answers.
_STANDARD_COLS = {"category_std": "VARCHAR", "sku_family": "VARCHAR"}
# Source TABLES only a brand's exporter writes: absent in the legacy universe,
# where they resolve to an empty relation (semantic_sql.statement `optional`),
# so their columns read as NULL. fact_order carries the order's Shopify sales
# channel (Online Store, GoKwik checkout, Draft Orders, …), already named.
_OPTIONAL = {
    "order_facts": {"fact_order": {"order_id": "VARCHAR", "sales_channel": "VARCHAR"}},
}
_ENSURE = {
    "order_facts": {"fact_order_line": _ORDER_ATTRS},
    "customer_facts": {"dim_sku": {"category_std": "VARCHAR"}},
    "product_facts": {"dim_sku": {**_PRODUCT_COLS, "category_std": "VARCHAR",
                                  "product_status": "VARCHAR", "list_price": "DOUBLE"}},
}


def _blank(s: pd.Series) -> pd.Series:
    return s.isna() | (s.astype("object").map(lambda v: str(v).strip() if v is not None else "") == "")


def _overlay_mappings(v3_file) -> dict:
    """The brand's `dimension_mappings` from <brand>/semantic_overlay.json —
    the folder above the v3 directory. {} in legacy (data/ has no overlay) and
    when the brand has none."""
    import json  # noqa: PLC0415
    from pathlib import Path  # noqa: PLC0415

    if v3_file is None:
        return {}
    overlay = Path(v3_file).resolve().parent.parent / "semantic_overlay.json"
    if not overlay.exists():
        return {}
    try:
        doc = json.loads(overlay.read_text(encoding="utf-8"))
    except Exception:  # a broken overlay never breaks the build; the API reports it
        return {}
    maps = doc.get("dimension_mappings") if isinstance(doc, dict) else None
    return maps if isinstance(maps, dict) else {}


def apply_dimension_mappings(df: pd.DataFrame, mappings: dict, table: str = "dim_sku") -> "list[str]":
    """The read side of a brand's override of a standard column (4-Oct-2026).

    `mappings` is semantic_overlay.json's `dimension_mappings`:
        {"dim_sku.category_std": {"by": "category", "map": {"Stationary": "Stationery"}}}
    For each entry on `table`, rows whose `by` column holds a mapped value get
    the mapped standard value; every other row keeps the rule's value. `by` is
    a SOURCE column (category, product_title), never the target itself, so a
    rebuild applies the same mapping to the same rows (idempotent). Returns
    one note per entry applied or skipped, for the build report."""
    notes: list[str] = []
    for key, spec in sorted(mappings.items()):
        t, _, col = str(key).partition(".")
        if t != table or not col:
            continue
        if not isinstance(spec, dict) or not isinstance(spec.get("map"), dict):
            notes.append(f"{key}: skipped (needs {{by, map}})")
            continue
        by = str(spec.get("by") or "")
        if col not in df.columns or by not in df.columns or by == col:
            notes.append(f"{key}: skipped (by={by!r} must be another column of {table})")
            continue
        m = {str(k): str(v) for k, v in spec["map"].items() if v is not None and str(v).strip()}
        src = df[by].astype("object").map(lambda v: None if v is None or (isinstance(v, float) and pd.isna(v)) else str(v))
        hit = src.map(lambda v: v in m)
        mapped = src.map(lambda v: m.get(v))
        df[col] = df[col].astype("object").where(~hit, mapped).astype("string")
        notes.append(f"{key}: {int(hit.sum())} rows mapped by {by} ({len(m)} values)")
    return notes


def title_key(title) -> "str | None":
    """The relisting key of a product title: casefolded, with punctuation and
    spacing collapsed, so only an exact relisting shares a key ("DIY - Cherry
    Blossom" / "DIY- Cherry Blossom", "Lunch bag" / "Lunch Bag"). Words are
    kept as written: a plural is NOT read as its singular, so "DIY Pixel
    Characters" and "DIY Pixel Character" are two products (founder decision,
    7-Oct-2026: the title merge only merges exact relistings)."""
    import re  # noqa: PLC0415

    if title is None or (isinstance(title, float) and pd.isna(title)):
        return None
    words = re.sub(r"[^0-9a-z]+", " ", str(title).casefold()).split()
    return " ".join(words) if words else None


def merge_title_variants(df: pd.DataFrame) -> "list[str]":
    """One spelling per product title (fix 2, 6-Oct-2026, PilotStore Ask j8/r1/s1).

    Shopify titles are free text: the same product is relisted as "DIY -
    Cherry Blossom" and "DIY- Cherry Blossom", "Lunch bag" and "Lunch Bag" —
    and Ask counted each spelling as its own product (j8, s1's breakdown).
    Only exact relistings merge (founder decision, 7-Oct-2026): titles that
    differ by case, spacing or punctuation alone. "DIY Pixel Characters" and
    "DIY Pixel Character" are two products with their own launches.
    Two rules, in place on `product_title`:
      1. a product id keeps ONE title — the one its current rows carry (a
         renamed product's history rows take its current name);
      2. titles with the same title_key take the commonest spelling (most SKU
         rows, then the alphabetically first), the same rule the exporter uses
         for category spellings.
    Idempotent: a merged group has one spelling, so a rebuild changes nothing.
    sku_name is untouched. Returns one note per merged group."""
    if "product_title" not in df.columns or df.empty:
        return []
    titles = df["product_title"].astype("object")
    blank = _blank(titles)
    current = df["is_current"].astype(bool) if "is_current" in df.columns else pd.Series(True, index=df.index)
    if "product_id" in df.columns:
        cur = pd.DataFrame({"pid": df["product_id"].astype("object"), "t": titles})[current & ~blank]
        if not cur.empty:
            by_pid = (cur.groupby(["pid", "t"]).size().reset_index(name="n")
                      .sort_values(["pid", "n", "t"], ascending=[True, False, True])
                      .drop_duplicates("pid").set_index("pid")["t"])
            mapped = df["product_id"].astype("object").map(by_pid)
            titles = titles.where(mapped.isna() | blank, mapped)
    keys = titles.map(title_key)
    frame = pd.DataFrame({"k": keys, "t": titles})[keys.notna()]
    notes: list[str] = []
    if not frame.empty:
        counts = frame.groupby(["k", "t"]).size().reset_index(name="n")
        multi = counts.groupby("k")["t"].transform("count") > 1
        canon = (counts.sort_values(["k", "n", "t"], ascending=[True, False, True])
                 .drop_duplicates("k").set_index("k")["t"])
        for k in sorted(counts.loc[multi, "k"].unique()):
            spellings = sorted(counts.loc[counts["k"] == k, "t"])
            notes.append(f"{canon[k]!r} <- {spellings}")
        titles = titles.where(keys.isna(), keys.map(canon))
    df["product_title"] = titles.astype("string")
    return notes


def build_dim_sku() -> pd.DataFrame:
    """dim_sku with product_id / product_title / product_image filled where the
    source left them empty: product_id := sku_id, product_title := sku_name,
    product_image := image_path. Done in pandas, not SQL, so every existing
    column keeps the exact dtype its readers expect; only these columns are
    added or completed.

    The standard columns (4-Oct-2026, decision 5): `category_std` and
    `sku_family` are written by the d2c exporter (merged spellings; a
    best-effort family). Where a file lacks them — legacy, an older export —
    category_std := category and sku_family := product_title, so nothing
    changes. Then the brand's own overrides (semantic_overlay.json
    dimension_mappings) are applied: the read side of the request flow."""
    import v3  # noqa: PLC0415 — same import-order rule as derived_sales

    path = v3.table_path("dim_sku")
    df = pd.read_parquet(path)
    for col in _PRODUCT_COLS:
        if col not in df.columns:
            df[col] = None
    fill = {"product_id": "sku_id", "product_title": "sku_name", "product_image": "image_path"}
    for col, src in fill.items():
        cur = df[col].astype("object")
        empty = _blank(cur)
        base = df[src].astype("object") if src in df.columns else pd.Series([None] * len(df), dtype="object")
        cur = cur.where(~empty, base)
        cur = cur.where(~_blank(cur), None)  # '' image_path stays "no image" (NULL)
        df[col] = cur.astype("string")
    merge_title_variants(df)
    for col, src in (("category_std", "category"), ("sku_family", "product_title")):
        cur = df[col].astype("object") if col in df.columns else pd.Series([None] * len(df), dtype="object")
        base = df[src].astype("object") if src in df.columns else pd.Series([None] * len(df), dtype="object")
        df[col] = cur.where(~_blank(cur), base).astype("string")
    apply_dimension_mappings(df, _overlay_mappings(path))
    return df


def statement(table: str) -> str:
    """The resolved SQL for one fact table (used by v3.SQL_VIEWS for order_facts)."""
    return semantic_sql.statement(table, ensure=_ENSURE.get(table), optional=_OPTIONAL.get(table))


def build(table: str) -> pd.DataFrame:
    """One fact table as a pandas frame, in its published column order."""
    if table == "dim_sku":
        return build_dim_sku()
    import engine  # noqa: PLC0415 — same import-order rule as derived_sales

    df = engine.run_sql(statement(table))
    for col in _DATE_COLUMNS.get(table, ()):
        if col in df.columns:
            df[col] = pd.to_datetime(df[col]).dt.date
    for col in _STRING_COLUMNS.get(table, ()):
        if col in df.columns:
            df[col] = df[col].astype("string")  # nullable string: an all-NULL column stays string-typed
    return df
