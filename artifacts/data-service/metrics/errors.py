"""Shared failure signal for the v4 metric registry."""
from __future__ import annotations


class MetricUnsupported(Exception):
    """This metric cannot honour the requested slice.

    Raised, never swallowed. The executor turns it into NOT_COMPUTABLE so the
    caller is told the truth. The behaviour this replaces was to drop the
    filter or dimension and return the unfiltered number — which is how
    dead_stock_value reported the whole network's Rs 98.8L as one store's, and
    how "dead stock by campaign" returned an ungrouped total that read as an
    answer. A metric that cannot be sliced must SAY so; silence is the failure.
    """


class MetricNotComputable(MetricUnsupported):
    """This metric cannot be computed from THIS data at all — not a slice
    problem: the table it needs is not in the brand's folder (a Shopify brand
    has no door counter, no per-location stock-out counts). Carries the
    unblocker the answer should name. The executor turns it into
    NOT_COMPUTABLE exactly like MetricUnsupported, with this unblocker."""

    def __init__(self, message: str, unblocked_by: str):
        super().__init__(message)
        self.unblocked_by = unblocked_by


def guard_dims(dimension, supported: set[str], metric: str) -> list[str]:
    """Return the requested dimensions, or refuse if any is unsupported."""
    dims = list(dimension or [])
    missing = [d for d in dims if d not in supported]
    if missing:
        raise MetricUnsupported(
            f"{metric} cannot group by {', '.join(repr(d) for d in missing)} "
            f"(supported: {', '.join(sorted(supported)) or 'none'})"
        )
    return dims


def guard_filters(filters, supported: set[str], metric: str) -> None:
    """Refuse a filter this metric cannot apply."""
    for f in filters or []:
        col = f.get("column")
        if col not in supported:
            raise MetricUnsupported(
                f"{metric} cannot be filtered by {col!r} "
                f"(supported: {', '.join(sorted(supported)) or 'none'})"
            )
