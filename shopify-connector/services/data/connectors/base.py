"""The adapter interface every source implements (docs/architecture/connectors.md §2).

A new source is a new folder under connectors/ that implements `Connector`; the
pipeline around it (landing, normalising, the manifest) lives in sync.py and is
never re-written per source.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Iterator, Literal, Mapping, Protocol

# incremental:  pull records changed since the cursor (minus `overlap_days`); canonical
#               keeps the latest version of every primary key ever landed.
# full_refresh: pull everything every run; canonical is exactly the latest run (a row
#               deleted at the source disappears).
# snapshot:     pull everything every run and keep every run as a dated snapshot; canonical
#               has one row per snapshot_date x key (a re-run the same day replaces it).
# window:       pre-aggregated figures the source restates for a while (ShopifyQL sessions,
#               later Meta insights): every pull re-reads whole days [cursor - overlap_days,
#               today]; canonical keeps, per (partition, day), exactly the rows of the latest
#               run that read that day. Each record's cursor value is its day and its payload
#               names its partition in `_window`; a run lands a `_marker` record for every
#               (partition, day) it read, so a day that came back empty still replaces the
#               older rows instead of letting them linger.
Mode = Literal["incremental", "full_refresh", "snapshot", "window"]


@dataclass(frozen=True)
class Creds:
    """Per-tenant credentials, decrypted by the API for the duration of one call.
    Never logged, never written to raw, never echoed back."""
    account_ref: str            # shopify: the myshopify domain
    secret: str                 # shopify: the Admin API access token

    def __repr__(self) -> str:  # keep the secret out of tracebacks and logs
        return f"Creds(account_ref={self.account_ref!r}, secret=***)"


@dataclass
class TestResult:
    ok: bool
    account_name: str | None = None
    account_ref: str | None = None
    timezone: str | None = None
    currency: str | None = None
    scopes: list[str] = field(default_factory=list)
    missing_scopes: list[str] = field(default_factory=list)
    error: str | None = None     # safe to show the merchant; never contains the secret
    history_days: int | None = None  # how far back the source will return records (None = no limit)


@dataclass(frozen=True)
class StreamSpec:
    name: str                   # "orders"
    primary_key: list[str]      # source ids: the dedupe key, with cursor_field
    cursor_field: str           # "updated_at" ("pulled_at" for full_refresh / snapshot)
    settling_days: int          # how long a record keeps changing: the "still settling" label only
    canonical: list[str]        # canonical tables this stream feeds
    mode: Mode = "incremental"
    # The date column of each canonical table (manifest minDate/maxDate, date windows).
    # A table missing here has no date axis (e.g. `locations`).
    date_columns: dict[str, str] = field(default_factory=dict)
    # Incremental only: how far behind the cursor each pull re-reads. A refund or an
    # edit bumps `updatedAt`, so a small overlap catches clock skew and late commits;
    # it is NOT the settling window (that would re-pull weeks of orders every day).
    overlap_days: int = 2
    # Incremental only: the first pull's window. None = full history (a bulk export).
    backfill_days: int | None = None
    # Bump when the pulled payload gains fields the normalise step needs: the next sync
    # re-backfills the stream instead of resuming from the cursor (old raw versions
    # lack the new fields and would otherwise win for every untouched record).
    version: int = 1
    # Scopes without which the stream is skipped (recorded in the manifest, not failed).
    scopes: tuple[str, ...] = ()
    # How often the scheduler pulls this stream (hours). The API scheduler reads it from
    # `/connectors/<source>/streams`; it never hardcodes a source's cadence. 24 = daily.
    every_hours: int = 24

    @property
    def date_column(self) -> str | None:
        """The stream's main date column (its first canonical table's)."""
        return self.date_columns.get(self.canonical[0]) if self.canonical else None


@dataclass
class RawBatch:
    """One page of source records, exactly as the API returned them."""
    records: list[dict[str, Any]]
    # (source_id, cursor_value ISO string) per record, same order as records
    keys: list[tuple[str, str]]
    # Anything the merchant should know about this pull that is not an error, e.g.
    # {"customer_id": "Shopify refused protected customer data: ..."}. Merged into the
    # stream's manifest entry.
    notes: dict[str, str] = field(default_factory=dict)


class Connector(Protocol):
    source: str
    auth_kind: Literal["oauth", "api_key"]

    def test(self, creds: Creds) -> TestResult: ...
    def discover(self, creds: Creds) -> list[StreamSpec]: ...
    # since=None: everything the source holds (a full-history backfill, or a
    # full_refresh / snapshot stream, which ignores the window).
    # windows_read (window mode, 7-Oct-2026): {partition (`_window`): the earliest day this
    # tenant's raw holds for it (ISO)}. A partition missing from it, or whose earliest day is
    # later than its own backfill depth, was added after the stream's first backfill: it reads
    # its full depth once instead of only the re-read days. None = not known (the first
    # backfill, a live pull): every partition follows `since`.
    def pull(self, creds: Creds, stream: str, since: datetime | None, until: datetime,
             windows_read: Mapping[str, str] | None = None) -> Iterator[RawBatch]: ...
    # SQL over the view `raw_<stream>` (columns: _run_id, _pulled_at, _cursor_value,
    # source_id, payload JSON) -> {canonical table: SELECT producing its rows}.
    def normalise(self, stream: str, *, tenant_id: str, timezone: str) -> dict[str, str]: ...


class ConnectorAuthError(Exception):
    """The source rejected the credentials (401/403). The connection needs re-auth."""


class ConnectorError(Exception):
    """Any other source failure. The message is safe to show the merchant."""


class ConnectorAccessDenied(ConnectorError):
    """The source refused specific fields or objects (e.g. Shopify protected customer
    data) while the credentials themselves are fine. `paths` are the refused fields."""

    def __init__(self, message: str, paths: list[list] | None = None):
        super().__init__(message)
        self.paths = paths or []


class ConnectorStreamUnavailable(ConnectorError):
    """The source will not serve this whole stream to this app/store (e.g. ShopifyQL without
    protected customer data level 2), while the credentials work for everything else. The
    pipeline records the stream as `skipped` with this message; it is not a failure."""


class ConnectorCostError(ConnectorError):
    """The query asked for more than the source allows in one request (Shopify
    MAX_COST_EXCEEDED, or a ShopifyQL query costing more than the whole budget). The
    caller retries with a smaller page or a shorter date window."""


class ConnectorThrottled(ConnectorError):
    """The source kept rate-limiting a request that fits its budget, after waiting as
    long as it said to. Transient: the next scheduled run tries again."""
