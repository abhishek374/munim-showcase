"""The window a registry metric actually computed over, reported back to the
executor so /data/metric can echo it in `meta.window`.

A simple or ratio spec's window is resolved by main.py from the spec's own
table (`_window_meta`). A registry function owns its computation, so main.py
has no table to anchor on and echoes no window at all. That is fine for a
function whose window is exactly the one asked for, and wrong for one that has
to CLAMP it: Shopify's hourly sessions (metrics/shopify_sessions.py) are kept
for about 35 days, so "the last 60 days" of conversion can only ever be the
days the sessions cover. Such a function calls `report()` with the window it
really used (plus `clampedToCoverage` and the coverage bounds), and the
executor echoes that instead — so the answer says "sessions only cover
08-28 to 09-20" rather than narrating 60 days.

Nothing calls `report()` in legacy mode, so `take()` returns None there and
the executor's echo is unchanged.
"""
from __future__ import annotations

from contextvars import ContextVar

_window: ContextVar["dict | None"] = ContextVar("metric_window", default=None)


def reset() -> None:
    _window.set(None)


def report(meta: dict) -> None:
    """The window this call computed over, in date_window.window_meta's shape."""
    _window.set(dict(meta))


def take() -> "dict | None":
    """The reported window, once; None when the metric reported none."""
    v = _window.get()
    _window.set(None)
    return v
