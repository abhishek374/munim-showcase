"""The owner's uploaded sales targets -> Munim's `targets` table (contract §3b).

`owner_profile.json` -> `files.targets_file` is a path relative to the brand folder
(`uploads/targets_file.csv|xlsx`). Munim's `targets` table is one row per store x month:

    store_id VARCHAR   'web' for a Shopify brand (Munim's single online store)
    month    VARCHAR   'YYYY-MM'
    target_inr BIGINT  that month's net-sales target in rupees

(read by Munim's v3 `/targets`, metrics/sales.py `target_v4` / `vs_target` / `mtd_pace_v4`).

The accepted upload is the template `docs/architecture/targets-template.csv`:
`month, store_id (optional, default web), target_net_sales`, with tolerant headers and values
(`Sep 2026`, `2026-09-01`, `₹40,00,000`). Anything else fails with a message the profile
page can show; the file is then kept as context only.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import pandas as pd

STORE_ID = "web"
_HEADERS = {
    "month": {"month", "period", "month_year", "yyyy_mm", "target_month"},
    "store_id": {"store_id", "store", "channel", "storeid"},
    "target": {"target_net_sales", "target", "target_inr", "net_sales_target", "sales_target", "target_sales",
               "monthly_target", "amount", "target_amount", "target_rs", "target_rupees"},
}
_WEB = {"", "web", "online", "online_store", "website", "all", "network", "total", "shopify"}


class TargetsParseError(ValueError):
    """The targets upload could not be read as monthly targets."""


def _norm(h) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(h).strip().lower()).strip("_")


def _month(v) -> str:
    if isinstance(v, pd.Timestamp) or hasattr(v, "strftime"):
        return pd.Timestamp(v).strftime("%Y-%m")
    s = str(v).strip()
    if re.fullmatch(r"\d{4}-\d{1,2}", s):
        y, m = s.split("-")
        if 1 <= int(m) <= 12:
            return f"{y}-{int(m):02d}"
    m = re.fullmatch(r"(\d{1,2})[/-](\d{4})", s)
    if m and 1 <= int(m.group(1)) <= 12:
        return f"{m.group(2)}-{int(m.group(1)):02d}"
    for fmt in ("%Y-%m-%d", "%Y-%m-%d %H:%M:%S", "%b %Y", "%B %Y", "%b-%Y", "%B-%Y", "%b-%y", "%b %y", "%d/%m/%Y"):
        try:
            return pd.to_datetime(s, format=fmt).strftime("%Y-%m")
        except (ValueError, TypeError):
            continue
    raise TargetsParseError(f"month {s!r} is not a month (use YYYY-MM, e.g. 2026-10)")


def _amount(v) -> int:
    s = re.sub(r"[₹,\s]|rs\.?|inr", "", str(v).strip().lower())
    try:
        x = float(s)
    except ValueError:
        raise TargetsParseError(f"target {v!r} is not a number") from None
    if not x >= 0 or x == float("inf"):
        raise TargetsParseError(f"target {v!r} must be zero or more")
    return int(round(x))


def read_frame(path: Path) -> pd.DataFrame:
    suffix = path.suffix.lower()
    try:
        if suffix == ".csv":
            return pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
        if suffix in (".xlsx", ".xlsm"):
            return pd.read_excel(path, dtype=object, engine="openpyxl")
    except Exception as e:  # noqa: BLE001 - any reader failure is "could not read this file"
        raise TargetsParseError(f"could not read {path.name}: {type(e).__name__}") from None
    raise TargetsParseError(f"{path.name}: upload a .csv or .xlsx file")


def parse(path: Path) -> list[tuple[str, str, int]]:
    """[(store_id, month, target_inr)], sorted. Raises TargetsParseError."""
    df = read_frame(path)
    cols = {}
    for c in df.columns:
        n = _norm(c)
        for key, names in _HEADERS.items():
            if n in names and key not in cols:
                cols[key] = c
    missing = [k for k in ("month", "target") if k not in cols]
    if missing:
        raise TargetsParseError("needs columns month and target_net_sales "
                                f"(found: {', '.join(str(c) for c in df.columns) or 'none'})")
    rows: dict[tuple[str, str], int] = {}
    for i, r in df.iterrows():
        mv, tv = r[cols["month"]], r[cols["target"]]
        if (pd.isna(mv) or str(mv).strip() == "") and (pd.isna(tv) or str(tv).strip() == ""):
            continue                                            # blank row
        line = int(i) + 2
        try:
            month = _month(mv)
            target = _amount(tv)
        except TargetsParseError as e:
            raise TargetsParseError(f"row {line}: {e}") from None
        sv = r[cols["store_id"]] if "store_id" in cols else ""
        store = "" if pd.isna(sv) else _norm(sv)
        if store not in _WEB:
            raise TargetsParseError(f"row {line}: store {sv!r} is not this brand's online store (use web)")
        key = (STORE_ID, month)
        if key in rows:
            raise TargetsParseError(f"row {line}: {month} appears twice")
        rows[key] = target
    if not rows:
        raise TargetsParseError("no target rows")
    return sorted((s, m, t) for (s, m), t in rows.items())


def from_brand(brand_dir: Path) -> tuple[list[tuple[str, str, int]], str | None, str | None]:
    """(rows, targets_file, error) from `owner_profile.json` -> `files.targets_file`.
    No profile or no file: ([], None, None). A file that fails to parse: ([], file, error)."""
    prof = brand_dir / "owner_profile.json"
    if not prof.is_file():
        return [], None, None
    try:
        rel = ((json.loads(prof.read_text(encoding="utf-8")).get("files") or {}).get("targets_file"))
    except (OSError, ValueError, AttributeError):
        return [], None, "owner_profile.json could not be read"
    if not rel:
        return [], None, None
    path = (brand_dir / rel).resolve()
    if not path.is_relative_to(brand_dir.resolve()):
        return [], rel, "targets_file must be inside the brand folder"
    if not path.is_file():
        return [], rel, f"{rel} not found"
    try:
        return parse(path), rel, None
    except TargetsParseError as e:
        return [], rel, str(e)
