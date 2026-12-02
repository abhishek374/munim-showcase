"""
The brand this data service is serving — one accessor, `current()`.

Contract: d2c-analytics-agent `.agents/specs/munim-brand-contract.md` §1-§2.
A brand folder (MUNIM_BRAND_DIR names one; MUNIM_BRANDS_ROOT holds many) is:

    <brand_id>/
      v3/                    the brand's v3 tables (replaces DATA_V3_DIR)
      brand.json             identity, timezone, stores
      capabilities.json      what the data can feed (read by the gating module)
      semantic_overlay.json  read by the API server, not here
      business_context.md    read by the API server, not here

The demo (the legacy data/v3 universe) is brand "demo": `current()` is None and
every caller keeps its old behaviour byte for byte — DATA_V3_DIR, config.py's
eleven stores, dim_store's physical stores, the fixed 16:00 board clock.

P2 (multi-brand): the brand is a per-request choice — see "Multi-brand" below.
Every read goes through `current()` / `current_id()`.
"""

from __future__ import annotations

import contextlib
import contextvars
import json
import os
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import date as Date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

# ── Multi-brand (P2) ──────────────────────────────────────────────────────────
# Modes (env), the same three as the API server's lib/brand-context.ts:
#
#   legacy  neither variable: only the demo (DATA_V3_DIR); current() is None.
#   single  MUNIM_BRAND_DIR=<one brand folder>: the P1 form, unchanged.
#   multi   MUNIM_BRANDS_ROOT=<root>: one process serves the demo AND every
#           <root>/<brand_id>/ folder whose brand.json names that brand_id.
#
# The brand is chosen PER REQUEST: the API server names it in the X-Munim-Brand
# header on every call (never a browser — this service has no public address,
# and with MUNIM_INTERNAL_TOKEN set the header is honoured only with the
# matching X-Munim-Internal-Token). main.py's BrandMiddleware validates it
# against known_brand_ids() — an unknown brand is a 400, never a fallback —
# and binds it to a ContextVar for the request, which FastAPI carries into the
# worker thread of a sync handler. Every read goes through current() /
# current_id().
#
# Per-brand state: every module cache holding anything read from a brand's data
# is a scoped(...) object — one instance per brand id — so a key can never be
# served from another brand's cache. reset_cache(brand_id) drops one brand's
# instances (POST /data/brand/reload); past MUNIM_BRAND_CACHE_MAX (default 8)
# brands in use, the least recently used one is dropped the same way.
DEMO_BRAND_ID = "demo"
BRAND_HEADER = "x-munim-brand"
INTERNAL_TOKEN_HEADER = "x-munim-internal-token"
_BRAND_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
# No brand folder may take these: the demo's id and the demo's client_id.
RESERVED_BRAND_IDS = frozenset({DEMO_BRAND_ID, "default"})


def is_valid_brand_id(value) -> bool:
    return isinstance(value, str) and bool(_BRAND_ID_RE.match(value))

# The legacy board clock. PilotStore's universe is synthetic: its latest day is
# a complete trading day played back as "today", cut at 16:00 so the hourly
# boards have hours that happened and hours still to come. The demo fixtures
# (api-server/demo-fixtures, keyed `nowHour=16`) and the materialization
# warm-list rely on it, so legacy mode keeps it.
LEGACY_NOW_HOUR = 16


@dataclass(frozen=True)
class Brand:
    dir: Path
    brand_id: str
    display_name: str
    short_name: str
    timezone: str
    stores: list[dict] = field(default_factory=list)
    raw: dict = field(default_factory=dict)

    @property
    def v3_dir(self) -> Path:
        return self.dir / "v3"

    @property
    def capabilities_path(self) -> Path:
        """For the capability-gating module (owned elsewhere); may not exist."""
        return self.dir / "capabilities.json"


_cache: dict[str, Brand] = {}


def mode() -> str:
    """"legacy" | "single" | "multi" (see the block at the top of this module)."""
    if (os.getenv("MUNIM_BRANDS_ROOT") or "").strip():
        return "multi"
    if (os.getenv("MUNIM_BRAND_DIR") or "").strip():
        return "single"
    return "legacy"


def _id_of_folder(path: Path) -> "str | None":
    try:
        raw = json.loads((path / "brand.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    bid = raw.get("brand_id") if isinstance(raw, dict) else None
    return bid if is_valid_brand_id(bid) else None


_single_id: dict = {"dir": None, "id": None}


def _single_dir() -> "Path | None":
    d = (os.getenv("MUNIM_BRAND_DIR") or "").strip()
    return Path(d) if d else None


def _single_brand_id() -> "str | None":
    d = _single_dir()
    if d is None:
        return None
    if _single_id["dir"] != str(d):
        _single_id["dir"], _single_id["id"] = str(d), _id_of_folder(d)
    return _single_id["id"]


_listing: dict = {"root": None, "at": 0.0, "ids": {}}
_LISTING_TTL_S = 30.0


def _root_folders(root: Path) -> "dict[str, Path]":
    out: "dict[str, Path]" = {}
    try:
        entries = sorted(root.iterdir())
    except OSError:
        return out
    for d in entries:
        name = d.name
        if name in RESERVED_BRAND_IDS or not is_valid_brand_id(name):
            continue
        if not d.is_dir() or not (d / "brand.json").exists():
            continue
        # A folder is brand <name> only when its own brand.json says so: a
        # copied folder left under a new name must not serve another identity.
        if _id_of_folder(d) != name:
            continue
        out[name] = d
    return out


def _multi_folders(refresh: bool = False) -> "dict[str, Path]":
    root = (os.getenv("MUNIM_BRANDS_ROOT") or "").strip()
    if not root:
        return {}
    now = time.monotonic()
    if refresh or _listing["root"] != root or now - _listing["at"] > _LISTING_TTL_S:
        _listing.update(root=root, at=now, ids=_root_folders(Path(root)))
    return _listing["ids"]


def known_brand_ids() -> "list[str]":
    """Every brand this process can serve — the X-Munim-Brand allow-list."""
    m = mode()
    if m == "legacy":
        return [DEMO_BRAND_ID]
    single = _single_brand_id()
    if m == "single":
        return [single] if single else []
    ids = [DEMO_BRAND_ID, *_multi_folders().keys()]
    if single and single not in ids:
        ids.append(single)
    return ids


def is_known(brand_id: str) -> bool:
    if brand_id in known_brand_ids():
        return True
    # A brand delivered since the last listing: look once more, now.
    if mode() == "multi" and is_valid_brand_id(brand_id):
        return brand_id in _multi_folders(refresh=True)
    return False


def brand_dir_for(brand_id: str) -> "Path | None":
    """The folder of a brand; None for the demo or an unknown id."""
    if brand_id == DEMO_BRAND_ID or not is_valid_brand_id(brand_id):
        return None
    if _single_brand_id() == brand_id:
        return _single_dir()
    if mode() != "multi":
        return None
    return _multi_folders().get(brand_id) or _multi_folders(refresh=True).get(brand_id)


def default_brand_id() -> str:
    """The brand a call with no X-Munim-Brand header runs as (startup warmers, a
    health check): the single brand, else the demo — never another brand. A
    request with no header is the demo's (BrandMiddleware)."""
    if mode() == "single":
        return _single_brand_id() or DEMO_BRAND_ID
    return DEMO_BRAND_ID


_ctx: "contextvars.ContextVar[str | None]" = contextvars.ContextVar("munim_brand", default=None)


def current_id() -> str:
    """The brand of the running request (its X-Munim-Brand), else the default."""
    return _ctx.get() or default_brand_id()


def bind(brand_id: str):
    """Bind the request's brand (BrandMiddleware); returns the token for unbind()."""
    if not is_valid_brand_id(brand_id):
        raise ValueError(f"invalid brand id {brand_id!r}")
    _touch(brand_id)
    return _ctx.set(brand_id)


def unbind(token) -> None:
    _ctx.reset(token)


@contextlib.contextmanager
def use(brand_id: str):
    """Run a block as brand `brand_id` (tests, scripts, a job that names its brand)."""
    token = bind(brand_id)
    try:
        yield
    finally:
        unbind(token)


def _load(path: Path) -> Brand:
    bj = path / "brand.json"
    try:
        raw = json.loads(bj.read_text(encoding="utf-8"))
    except FileNotFoundError as e:
        raise RuntimeError(f"brand folder {path} has no brand.json") from e
    except json.JSONDecodeError as e:
        raise RuntimeError(f"{bj} is not valid JSON: {e}") from e
    if not isinstance(raw, dict) or not raw.get("brand_id") or not raw.get("display_name"):
        raise RuntimeError(f"{bj} must carry brand_id and display_name")
    stores = raw.get("stores") or []
    if not isinstance(stores, list) or not all(isinstance(s, dict) and s.get("id") for s in stores):
        raise RuntimeError(f"{bj}: stores must be a list of objects with an id")
    tz = raw.get("timezone") or "Asia/Kolkata"
    ZoneInfo(tz)  # fail at load, not on the first hourly request
    return Brand(
        dir=path,
        brand_id=str(raw["brand_id"]),
        display_name=str(raw["display_name"]),
        short_name=str(raw.get("short_name") or raw["display_name"]),
        timezone=tz,
        stores=[dict(s) for s in stores],
        raw=raw,
    )


def current() -> Brand | None:
    """The current request's brand folder, or None for the demo (legacy)."""
    if mode() == "single" and _single_brand_id() is None:
        # A misconfigured MUNIM_BRAND_DIR fails loud (P1 behaviour) — never the demo.
        return _load(_single_dir())
    bid = current_id()
    if bid == DEMO_BRAND_ID:
        return None
    d = brand_dir_for(bid)
    if d is None:
        raise RuntimeError(f"unknown brand {bid!r}: no folder for it on this deployment")
    key = str(d)
    b = _cache.get(key)
    if b is None:
        b = _load(d)
        if b.brand_id != bid:
            raise RuntimeError(f"{d}/brand.json names {b.brand_id}, not {bid}")
        _cache[key] = b
    return b


# ── Per-brand state ───────────────────────────────────────────────────────────
_scoped_lock = threading.RLock()
_scoped_all: "list[_Scoped]" = []
_reset_hooks: list = []
_last_used: "dict[str, float]" = {}


def _cache_max() -> int:
    try:
        n = int(os.getenv("MUNIM_BRAND_CACHE_MAX") or "8")
    except ValueError:
        n = 8
    return max(1, n)


def _touch(brand_id: str) -> None:
    """Mark a brand used; past the cap, drop the least recently used brand's state."""
    with _scoped_lock:
        _last_used.pop(brand_id, None)
        _last_used[brand_id] = time.monotonic()
        keep = {default_brand_id(), DEMO_BRAND_ID, brand_id}
        evictable = [b for b in _last_used if b not in keep]
        victims = evictable[:max(0, len(evictable) - _cache_max())]
        for v in victims:
            _last_used.pop(v, None)
    for v in victims:
        reset_cache(v)


class _Scoped:
    """One instance of `factory()` per brand, chosen by current_id() on every
    access. Stands in for a module-level cache object (a dict, a frame cache):
    attribute access, item access, `in`, `len` and iteration all forward to the
    current brand's own instance."""

    __slots__ = ("_factory", "_by")

    def __init__(self, factory):
        object.__setattr__(self, "_factory", factory)
        object.__setattr__(self, "_by", {})

    def instance(self, brand_id: "str | None" = None):
        bid = brand_id or current_id()
        by = object.__getattribute__(self, "_by")
        v = by.get(bid)
        if v is None:
            with _scoped_lock:
                v = by.get(bid)
                if v is None:
                    v = by[bid] = object.__getattribute__(self, "_factory")()
        return v

    def drop(self, brand_id: "str | None" = None) -> None:
        by = object.__getattribute__(self, "_by")
        if brand_id is None:
            by.clear()
        else:
            by.pop(brand_id, None)

    def brands(self) -> "list[str]":
        return sorted(object.__getattribute__(self, "_by"))

    def __getattr__(self, name):
        return getattr(self.instance(), name)

    def __setattr__(self, name, value):
        setattr(self.instance(), name, value)

    def __getitem__(self, k):
        return self.instance()[k]

    def __setitem__(self, k, v):
        self.instance()[k] = v

    def __delitem__(self, k):
        del self.instance()[k]

    def __contains__(self, k):
        return k in self.instance()

    def __iter__(self):
        return iter(self.instance())

    def __len__(self):
        return len(self.instance())

    def __bool__(self):
        return bool(self.instance())

    def __repr__(self):
        return f"<brand-scoped {self.instance()!r}>"


def scoped(factory):
    """A per-brand stand-in for a module cache: `_cache = brand.scoped(dict)`."""
    s = _Scoped(factory)
    _scoped_all.append(s)
    return s


def on_reset(hook) -> None:
    """`hook(brand_id)` runs when a brand's state is dropped (None = every brand)."""
    _reset_hooks.append(hook)


def loaded_brand_ids() -> "list[str]":
    """Brands holding cached state in this process now (GET /data/brands)."""
    ids: "set[str]" = set()
    for s in _scoped_all:
        ids.update(s.brands())
    return sorted(ids)


def reset_cache(brand_id: "str | None" = None) -> None:
    """Forget loaded brand folders, their freshness and every scoped cache — for
    one brand (POST /data/brand/reload after a d2c refresh, LRU eviction), or
    for every brand (tests, a changed env var)."""
    if brand_id is None:
        _cache.clear()
        _fresh_cache.clear()
        _single_id.update(dir=None, id=None)
        _listing.update(root=None, at=0.0, ids={})
    else:
        d = brand_dir_for(brand_id)
        if d is not None:
            _cache.pop(str(d), None)
            _fresh_cache.pop(str(d / "capabilities.json"), None)
    for s in _scoped_all:
        s.drop(brand_id)
    for hook in _reset_hooks:
        try:
            hook(brand_id)
        except Exception:  # a hook must not stop the others
            pass


# ── Freshness: how far the brand's data reaches (contract §1 "freshness") ──────
# d2c writes `freshness` into capabilities.json on every refresh: per source
# lastPullAt / dataThrough, and `data_through`, the instant up to which the
# sales are complete. An hour or day after it is "not synced yet" — never ₹0.
# No capabilities.json, or one without `freshness` (an older exporter), means
# today's behaviour exactly. Re-read whenever the file changes, so a refresh
# that replaces it is picked up without a restart.
#
# Live (d2c munim-export.md "Live", 4-Oct-2026): `freshness.live` says the
# brand also has TODAY's part day, hourly, beside the settled export:
# v3/live_sales_hourly.parquet (+ live_session_funnel_hourly) cover the hours
# from `data_through` up to (not including) `live.through`, a whole hour. Only
# the live surfaces read them (hourly/today, the Web Flow stat band); every
# settled table, window and forecast still ends at `data_through`. A block
# whose `through` is not after `data_through` is ignored.

_fresh_cache: dict[str, tuple[tuple[int, int], "Freshness | None"]] = {}


@dataclass(frozen=True)
class Freshness:
    data_through: datetime          # sales complete up to (not including) this instant
    last_day: "str | None"          # the last complete brand-local day
    last_sync_at: "str | None"      # the pull the data came from (ISO, UTC)
    timezone: str
    raw: dict = field(default_factory=dict)
    live_through: "datetime | None" = None   # the live slice is complete up to (not incl.) this
    live_day: "str | None" = None            # the brand-local day the live slice reaches

    @property
    def synced_through(self) -> datetime:
        """The edge of everything synced: the live slice's when there is one."""
        return self.live_through or self.data_through

    def as_of(self) -> dict:
        """The block every freshness-aware response carries (`asOf`); with a live slice
        also `liveThrough` / `liveDay` (absent without one: the shape is unchanged)."""
        out = {"dataThrough": self.data_through.isoformat(), "lastDay": self.last_day,
               "lastSyncAt": self.last_sync_at, "timezone": self.timezone}
        if self.live_through is not None:
            out.update(liveThrough=self.live_through.isoformat(), liveDay=self.live_day)
        return out

    def _local_day(self, day) -> Date:
        return Date.fromisoformat(str(day)[:10])

    def synced_hours(self, day) -> int:
        """Whole hours of `day` (brand-local) the data covers: 24 before data_through's
        day, 0 after it, data_through's hour on its own day."""
        local = self.data_through.astimezone(ZoneInfo(self.timezone))
        d = self._local_day(day)
        if d < local.date():
            return 24
        if d > local.date():
            return 0
        return local.hour

    def live_hours(self, day) -> int:
        """Whole hours of `day` the settled data plus the live slice cover (synced_hours
        with the live edge); synced_hours when there is no live slice."""
        local = self.synced_through.astimezone(ZoneInfo(self.timezone))
        d = self._local_day(day)
        if d < local.date():
            return 24
        if d > local.date():
            return 0
        return local.hour

    def happened_hours(self, day, now: "datetime | None" = None) -> int:
        """Whole hours of `day` that have already happened by the wall clock."""
        tz = ZoneInfo(self.timezone)
        now_l = now.astimezone(tz) if now else datetime.now(tz)
        d = self._local_day(day)
        if d < now_l.date():
            return 24
        if d > now_l.date():
            return 0
        return now_l.hour

    def unsynced_from(self, now: "datetime | None" = None) -> "str | None":
        """The synced edge (the live slice's, else data_through) when wall-clock time has
        passed it (there IS unsynced time), else None."""
        now = now or datetime.now(ZoneInfo(self.timezone))
        edge = self.synced_through
        return edge.isoformat() if now > edge else None


def freshness() -> "Freshness | None":
    """The loaded brand's freshness, or None (legacy, no capabilities.json, or a
    file without `freshness`): callers then keep today's behaviour."""
    b = current()
    if b is None:
        return None
    path = b.capabilities_path
    try:
        st = path.stat()
    except OSError:
        return None
    key = str(path)
    sig = (st.st_size, st.st_mtime_ns)
    hit = _fresh_cache.get(key)
    if hit and hit[0] == sig:
        return hit[1]
    value = None
    try:
        doc = json.loads(path.read_text(encoding="utf-8")).get("freshness")
        if isinstance(doc, dict) and doc.get("data_through"):
            tz = str(doc.get("timezone") or b.timezone)
            ZoneInfo(tz)
            dt = datetime.fromisoformat(str(doc["data_through"]).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=ZoneInfo(tz))
            live_through, live_day = _live(doc.get("live"), dt, tz)
            value = Freshness(data_through=dt, last_day=doc.get("last_day"),
                              last_sync_at=doc.get("last_sync_at"), timezone=tz, raw=doc,
                              live_through=live_through, live_day=live_day)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        value = None   # an unreadable block is today's behaviour, never a crash
    _fresh_cache[key] = (sig, value)
    return value


def _live(block, data_through: datetime, tz: str) -> "tuple[datetime | None, str | None]":
    """(through, day) of a usable `freshness.live` block, else (None, None)."""
    if not isinstance(block, dict) or not block.get("through"):
        return None, None
    try:
        through = datetime.fromisoformat(str(block["through"]).replace("Z", "+00:00"))
    except ValueError:
        return None, None
    if through.tzinfo is None:
        through = through.replace(tzinfo=ZoneInfo(tz))
    if through <= data_through:
        return None, None
    last_hour = through.astimezone(ZoneInfo(tz)) - timedelta(hours=1)
    return through, last_hour.date().isoformat()


def live_table(name: str) -> "Path | None":
    """A live-slice file (`live_sales_hourly`, `live_session_funnel_hourly`) of the loaded
    brand, when the brand has a live slice and the file exists; else None."""
    b = current()
    f = freshness()
    if b is None or f is None or f.live_through is None:
        return None
    path = b.v3_dir / f"{name}.parquet"
    return path if path.exists() else None


def v3_dir(default: Path) -> Path:
    """`<brand>/v3` when a brand is loaded, else `default` (DATA_V3_DIR)."""
    b = current()
    return b.v3_dir if b else default


# Store types that hold stock. Legacy dim_store has only "physical" (the
# eleven shops); a Shopify brand's exporter writes its inventory locations
# (warehouse, a shop that ships) as "stocking".
STOCKING_TYPES = ("physical", "stocking")


def physical_store_ids() -> set[str] | None:
    """Ids of brand.json stores whose type holds stock ("physical" or
    "stocking") — None in legacy mode, where dim_store decides alone. The
    data service adds dim_store's own stocking rows (v3._phys_store_ids)."""
    b = current()
    if b is None:
        return None
    return {str(s["id"]) for s in b.stores if s.get("type") in STOCKING_TYPES}


def now_hour(now: datetime | None = None) -> int:
    """The hourly boards' "as of" hour. Legacy: the fixed 16. A brand: its
    REAL wall-clock hour (0-23) in its timezone — no retail 10-21 clamp, which
    left a round-the-clock web brand reading "by 21:00" all night. The API's
    boardNowHour makes the same call."""
    b = current()
    if b is None:
        return LEGACY_NOW_HOUR
    tz = ZoneInfo(b.timezone)
    return (now.astimezone(tz) if now else datetime.now(tz)).hour
