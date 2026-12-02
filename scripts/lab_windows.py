"""
The row grammar, shared by every card that reads windows down the left.

One definition, four sections, used identically by the customer-segment card and
the sales-by-channel card — so a row called "Last 30 days" means the same thing
on both, and a reader who has learned one card has learned the other.

    Today                 the maturing number: partial, and labelled as partial
    Each day              the last ten, latest first
    Average per day       window sales divided by window days
    Total                 window added up

Averages and totals carry the SAME window list, so the two blocks are read as
one thing seen two ways rather than as two different sets of periods.

A window is (key, label, note, from, to, days, flags). `days` is the divisor for
the average block; the total block always divides by 1.
"""
from __future__ import annotations

import pandas as pd

DAY = lambda n: pd.Timedelta(days=n).to_pytimedelta()


def month_bounds(d):
    m0 = pd.Timestamp(d).replace(day=1).date()
    m1 = (pd.Timestamp(m0) - pd.Timedelta(days=1)).replace(day=1).date()
    m2 = (pd.Timestamp(m1) - pd.Timedelta(days=1)).replace(day=1).date()
    return (m0, (pd.Timestamp(m0) - pd.Timedelta(days=1)).date(),
            m1, (pd.Timestamp(m1) - pd.Timedelta(days=1)).date(), m2)


def ndays(a, b):
    return (pd.Timestamp(b) - pd.Timestamp(a)).days + 1


def build_sections(D, today=None):
    """D is the last day with data. `today` is the live, still-maturing day."""
    # month_bounds returns (start, end) pairs interleaved: m0, m1_end, m1,
    # m2_end, m2. Unpacking it as m0,_,m1,m1_end,m2 silently gave July the
    # window 1 Jul -> 30 Jun, which is empty, and made June-July equal June.
    M0, M1e, M1, M2e, M2 = month_bounds(D)
    L = lambda d: pd.Timestamp(d).strftime("%B")
    dt = lambda d: pd.Timestamp(d).strftime("%d %b")

    if today is None:
        today = D + DAY(1)

    rows, sections = {}, []

    def add(key, label, note, a, b, days, cls="", maturing=False):
        rows[key] = dict(key=key, label=label, note=note,
                         a=str(a), b=str(b), days=days, cls=cls, maturing=maturing)
        return key

    # ── today, still maturing ────────────────────────────────────────────────
    sec = [add("today", pd.Timestamp(today).strftime("%a %d %b"),
               "today so far", today, today, 1, "mat", True)]
    sections.append(("Today", sec, "Fills through the trading day. Never compare a "
                                   "part-day with a whole one."))

    # ── each of the last ten days ────────────────────────────────────────────
    sec = []
    for i in range(10):
        d = D - DAY(i)
        note = "yesterday" if i == 0 else ("same weekday, a week before" if i == 7 else "")
        sec.append(add(f"d{i}", pd.Timestamp(d).strftime("%a %d %b"), note, d, d, 1))
    sections.append(("Each day", sec, "The last ten, latest first — ten rather than "
                                      "seven so the previous Saturday, Friday and Thursday "
                                      "all sit next to yesterday's."))

    # ── the windows that appear as both an average and a total ───────────────
    WINS = [("w7", "Last 7 days", D - DAY(6), D),
            ("w30", "Last 30 days", D - DAY(29), D),
            ("m0", f"{L(M0)} so far", M0, D),
            ("m1", L(M1), M1, M1e),
            ("m2", L(M2), M2, M2e)]
    # No combined two-month window. A June-July row is a number nobody acts on:
    # as an average it hides which of the two moved, and as a total it is a
    # figure with no target, no forecast and no next step attached to it.

    for blk, suffix, div in (("Average per day", "_a", True), ("Total", "_t", False)):
        sec = []
        for k, lab, a, b in WINS:
            n = ndays(a, b)
            note = (f"{n} of {pd.Timestamp(M0).days_in_month} days" if k == "m0"
                    else ("full month" if k in ("m1", "m2") else f"{dt(a)} – {dt(b)}"))
            sec.append(add(k + suffix, lab, note, a, b, n if div else 1))
        sections.append((blk, sec,
                         "Window sales divided by the days in it." if div
                         else "Window added up. Same windows as the block above."))

    return rows, sections


def build_compact(D, today=None):
    """A short window set for cards whose ROWS are a dimension, not a date.

    With eight categories or twelve products down the left, dates cannot also be
    rows — so they become the columns, and the list has to be short enough that
    three metrics still fit inside each one. Seven windows, chosen so nothing is
    a near-duplicate of its neighbour:

        Today · Yesterday        the two live numbers
        Last 7 / Last 30         averages per day, the only two averages kept
        This month / prev / -2   totals, because a month is a thing you close

    No rolling-90, no month-so-far average, no week rows. Those all earn their
    place when the date IS the row; here they only cost columns.
    """
    M0, M1e, M1, M2e, M2 = month_bounds(D)
    L = lambda d: pd.Timestamp(d).strftime("%B")
    if today is None:
        today = D + DAY(1)
    n_gone = ndays(M0, D)
    n_jul = ndays(M1, M1e)
    return [
        dict(k="today", label="Today", note="so far", a=str(today), b=str(today),
             days=1, maturing=True, kind="day"),
        dict(k="yday", label="Yesterday", note=pd.Timestamp(D).strftime("%a %d %b"),
             a=str(D), b=str(D), days=1, maturing=False, kind="day"),
        dict(k="a7", label="Last 7 days", note="per day", a=str(D - DAY(6)), b=str(D),
             days=7, maturing=False, kind="avg"),
        dict(k="a30", label="Last 30 days", note="per day", a=str(D - DAY(29)), b=str(D),
             days=30, maturing=False, kind="avg"),
        # The running month as a RATE, next to a finished month as a rate. Without
        # these two the card could only compare a part-month total against a whole
        # one, which is not a comparison.
        dict(k="m0a", label=f"{L(M0)}", note=f"{n_gone} of {pd.Timestamp(M0).days_in_month} days",
             a=str(M0), b=str(D), days=n_gone, maturing=False, kind="avg"),
        dict(k="m1a", label=f"{L(M1)}", note="per day", a=str(M1), b=str(M1e),
             days=n_jul, maturing=False, kind="avg"),
        dict(k="m0", label=f"{L(M0)}", note=f"{n_gone} of {pd.Timestamp(M0).days_in_month} days",
             a=str(M0), b=str(D), days=1, maturing=False, kind="total"),
        dict(k="m1", label=f"{L(M1)}", note="full month", a=str(M1), b=str(M1e),
             days=1, maturing=False, kind="total"),
    ]
