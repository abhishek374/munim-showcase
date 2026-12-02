"""What did a dated event do to a metric? (.agents/specs/rca-augmented-analytics.md §4.)

The idea is BigQuery's AI.CAUSAL_EFFECT — actual against "what the days around
it predict" — with the reference days' own level in place of ARIMA, and three
guards that function does not have: reference days never cross a level shift,
days inside another occasion are left out, and whatever else happened near the
event is listed. It is one series with no control group: the verdict is "above /
below / inside what was expected", never "caused".

Three kinds of event:

  onset     something that starts and does not end (a checkout launch, a
            restock, a new traffic source). Event days: the `post_len` days
            from the date. Reference: the 28 days before it.
  window    a period with a start and an end. Reference: the 14 days before it
            and the 14 after.
  occasion  a festival with a peak date. Nobody knows up front how long before
            it people shop, so the calendar's pre/post days are only the range
            to SEARCH: each day in it is tested, and the effect is measured on
            the run of days that stood out. The total over the whole range is
            always reported beside it.

`measure` is pure. `run` serves POST /data/event-effect.
`python event_effect.py <brand_dir> …` runs it on a brand folder (no LLM).
"""
from __future__ import annotations

import math
import sys
from datetime import date as Date, timedelta
from typing import Any

import numpy as np

import anomaly_stats as S
import change_points

ONSET_REFERENCE_DAYS = 28
WINDOW_REFERENCE_DAYS = 14     # each side
MIN_REFERENCE = 7              # fewer usable reference days: cannot tell
FIRM_REFERENCE = 14            # fewer than this: the verdict is only indicative
MIN_ONSET_DAYS = 3
CONFOUNDER_DAYS = 14
OWN_STEP_AFTER = 3             # a level shift starting within this many days after an onset is the event's own step
OWN_STEP_BEFORE = 1            # … or this many before it (the detector's date can run a day early)
WEEKDAY_MIN_PER_DAY = 3        # a weekday baseline needs this many of each weekday
SPARSE_ZERO_SHARE = 0.2        # this share of reference days at zero: too sparse to test single days
THIN_DAILY_COUNT = 5.0         # a count metric below this per day reads as indicative
SIDES_DIFFER = 0.2             # before and after a window differ by this much: said out loud
SHIFT_LOOKBACK = 200
BLIND_BAND_PCT = 50.0          # "nothing measurable" inside a band this wide says nothing: cannot tell
ALPHA = 0.05


def _iso(d: Date) -> str:
    return d.isoformat()


def _is_day(s: str) -> bool:
    try:
        Date.fromisoformat(s)
        return len(s) == 10
    except ValueError:
        return False


def _plus(d: str, n: int) -> str:
    return _iso(Date.fromisoformat(d) + timedelta(days=n))


def _gap(a: str, b: str) -> int:
    return (Date.fromisoformat(b) - Date.fromisoformat(a)).days


def _span(a: str, b: str) -> list[str]:
    return [_plus(a, i) for i in range(_gap(a, b) + 1)] if b >= a else []


def _t_crit(df: int, alpha: float = ALPHA) -> float:
    """Two-sided critical value: the normal one widened for a small sample (first Cornish-Fisher term)."""
    z = S.z_crit(alpha)
    return z + (z ** 3 + z) / (4.0 * max(df, 1))


def measure(
    series: dict[str, float],
    *,
    kind: str,
    date: str | None = None,
    start: str | None = None,
    end: str | None = None,
    peak: str | None = None,
    pre_days: int = 0,
    post_days: int = 0,
    post_len: int = 28,
    additive: bool = True,
    count: bool = False,
    denominator: "dict[str, float] | None" = None,
    excluded: "set[str] | None" = None,
    others: "list[dict[str, str]] | None" = None,
    shifts: "list[dict[str, Any]] | None" = None,
    floor_pct: float = 4.0,
) -> dict[str, Any]:
    """`series` maps ISO day → value. For an additive metric a day with no row is
    zero; for a ratio it is skipped. `count` = the metric counts things (orders,
    units): single days are then tested as counts. With `denominator`, `series`
    is a ratio's numerator: the figures are pooled (sum ÷ sum, the number a
    page shows), the spread comes from the daily ratio, and level shifts are
    read on the denominator. `excluded` are days a baseline must not use (other
    occasions' days). `others` are other known events ({name, date}) to list
    when they fall near this one. `shifts` overrides the level shifts."""
    excluded = set(excluded or ())
    num = series
    if denominator is not None:
        additive, count = False, False
        series = {d: float(num[d]) / float(denominator[d]) for d in num if denominator.get(d)}
    if not series:
        return {"status": "no-data", "verdict": "cannot-tell", "reason": "the series is empty"}
    first, latest = min(series), max(series)
    val = (lambda d: float(series.get(d, 0.0))) if additive else (lambda d: series.get(d))

    # ── the event's days, and the days a reference may come from ──────────────
    if kind == "onset":
        if not date:
            raise ValueError("an onset needs a date")
        ev_start, ev_end = date, _plus(date, post_len - 1)
        ref_before, ref_after = _span(_plus(date, -ONSET_REFERENCE_DAYS), _plus(date, -1)), []
    elif kind in ("window", "occasion"):
        if kind == "occasion":
            if not peak:
                raise ValueError("an occasion needs its peak date")
            ev_start, ev_end = _plus(peak, -pre_days), _plus(peak, post_days)
        else:
            if not start or not end:
                raise ValueError("a window needs a start and an end")
            ev_start, ev_end = start, end
        ref_before = _span(_plus(ev_start, -WINDOW_REFERENCE_DAYS), _plus(ev_start, -1))
        ref_after = _span(_plus(ev_end, 1), min(_plus(ev_end, WINDOW_REFERENCE_DAYS), latest))
    else:
        raise ValueError(f"unknown event kind {kind!r}")
    if ev_start > latest:
        return {"status": "ok", "kind": kind, "verdict": "cannot-tell", "reason": f"it starts on {ev_start}, after the last day on record ({latest})"}
    ev_end = min(ev_end, latest)
    ev_days = [d for d in _span(ev_start, ev_end) if d >= first]

    # ── level shifts: a reference never crosses one ───────────────────────────
    if shifts is None:
        shifts = []
        basis = series if additive else denominator
        if basis:
            hist = [d for d in _span(max(first, _plus(ev_start, -SHIFT_LOOKBACK)), latest) if d not in excluded]
            shifts = change_points.detect(hist, [float(basis.get(d, 0.0)) for d in hist]).get("shifts", [])
    own = [s for s in shifts if kind == "onset" and -OWN_STEP_BEFORE <= _gap(ev_start, s["start"]) <= OWN_STEP_AFTER]
    foreign = [s for s in shifts if s not in own]

    def regime(d: str) -> int:
        return sum(1 for s in foreign if s["end"] <= d)

    def in_transition(d: str) -> bool:
        return any(s["start"] <= d < s["end"] for s in foreign)

    # An onset is held against the level just before it (the event may be the
    # shift). A period is held against the level it sits in: its first day
    # that is not inside a transition.
    settled = next((d for d in ev_days if not in_transition(d)), ev_end)
    anchor = regime(_plus(ev_start, -1)) if kind == "onset" else regime(settled)

    def clean(days: list[str]) -> list[str]:
        return [d for d in days if first <= d <= latest and d not in excluded and not in_transition(d) and regime(d) == anchor and (additive or val(d) is not None)]

    before, after = clean(ref_before), clean(ref_after)
    usable = before + after
    base: dict[str, Any] = {
        "status": "ok",
        "kind": kind,
        "event": {"start": ev_start, "end": ev_end, **({"peak": peak} if peak else {})},
        "reference": {"days": len(usable), "from": min(usable) if usable else None, "to": max(usable) if usable else None},
    }

    # ── what else happened near it ────────────────────────────────────────────
    def near(d: str) -> bool:
        return _gap(ev_start, d) >= -CONFOUNDER_DAYS and _gap(ev_end if kind != "onset" else ev_start, d) <= CONFOUNDER_DAYS

    # a shift is named when it is near the event, or when it took reference days away
    ref_lo = min(ref_before + ref_after, default=ev_start)
    ref_hi = max(ref_before + ref_after, default=ev_end)
    confounders = [f"level shift {s['start']}" + (f" to {s['end']}" if s["end"] != s["start"] else "") for s in foreign if near(s["start"]) or near(s["end"]) or ref_lo <= s["end"] <= ref_hi]
    confounders += [f"{o.get('name') or 'another event'} on {o['date']}" for o in (others or []) if o.get("date") and near(o["date"]) and o["date"] != (peak or date or ev_start)]
    base["confounders"] = confounders
    if own:
        base["ownStep"] = {"start": own[0]["start"], "end": own[0]["end"], "ratio": own[0].get("ratio")}

    if len(usable) < MIN_REFERENCE:
        return {**base, "verdict": "cannot-tell", "reason": f"only {len(usable)} clean reference days (a level shift or another occasion takes the rest); {MIN_REFERENCE} are needed"}
    if kind == "onset" and len(ev_days) < MIN_ONSET_DAYS:
        return {**base, "verdict": "cannot-tell", "reason": f"only {len(ev_days)} day(s) since it began"}

    # ── expected per day ─────────────────────────────────────────────────────
    # Two ways to say what a day should have been: the same weekday's median
    # among the reference days, or their plain level. Whichever predicts the
    # reference days themselves better (each one left out in turn) is used —
    # a weekday pattern is taken only where the data shows one.
    ref_vals = {d: float(val(d)) for d in usable}
    ref_mean = float(np.mean(list(ref_vals.values())))

    def expect_with(how: str, d: str, leave: str | None = None) -> float:
        if how == "weekday":
            wd = Date.fromisoformat(d).weekday()
            pool = [v for x, v in ref_vals.items() if x != leave and Date.fromisoformat(x).weekday() == wd]
            if pool:
                return float(np.median(pool))
        rest = [v for x, v in ref_vals.items() if x != leave]
        return float(np.mean(rest)) if rest else ref_mean

    def residuals(how: str) -> dict[str, float]:
        out_: dict[str, float] = {}
        for d in usable:
            e = expect_with(how, d, leave=d)
            if e > 0:
                out_[d] = (ref_vals[d] - e) / e
        return out_

    def spread(res_: dict[str, float]) -> float:
        a = np.asarray(list(res_.values()))
        return max(1.4826 * float(np.median(np.abs(a - np.median(a)))), float(np.mean(np.abs(a))) * 0.5)

    by_how = {h: residuals(h) for h in ("weekday", "level")}
    if min(len(r) for r in by_how.values()) < 3:
        return {**base, "verdict": "cannot-tell", "reason": "too few reference days with sales to say what is normal"}
    whole_weeks = all(sum(1 for d in usable if Date.fromisoformat(d).weekday() == wd) >= WEEKDAY_MIN_PER_DAY for wd in range(7))
    how = "weekday" if denominator is None and whole_weeks and spread(by_how["weekday"]) < spread(by_how["level"]) else "level"
    pooled = sum(float(num[d]) for d in usable) / sum(float(denominator[d]) for d in usable) if denominator is not None else None
    res = by_how[how]
    sd = max(spread(res), floor_pct / 100.0 / 2.0)
    # Neighbouring days move together, so n days carry less than n days of
    # information. Lag-1 correlation over reference days that are consecutive.
    pairs = [(res[d], res[_plus(d, 1)]) for d in res if _plus(d, 1) in res]
    rho = 0.0
    if len(pairs) >= 6:
        a, b = np.asarray([p[0] for p in pairs]), np.asarray([p[1] for p in pairs])
        if float(np.std(a)) > 0 and float(np.std(b)) > 0:
            rho = float(np.clip(np.corrcoef(a, b)[0, 1], 0.0, 0.7))
    shrink = (1.0 - rho) / (1.0 + rho)
    tcrit = _t_crit(len(res) - 1)
    phi = S.dispersion([ref_vals[d] for d in usable], [expect_with(how, d, leave=d) for d in usable]) if count else None
    sparse = (not count) and additive and sum(1 for v in ref_vals.values() if v <= 0) / len(ref_vals) >= SPARSE_ZERO_SHARE

    def band_pct(n: int, expected_total: float) -> float:
        # the event days' own noise, and the noise in the reference they are held against
        se = sd * math.sqrt(1.0 / max(n * shrink, 1.0) + 1.0 / max(len(res) * shrink, 1.0))
        band = max(tcrit * se * 100.0, floor_pct)
        if count and expected_total > 0:
            # a small count is noisy however steady its level: never tighter than the count's own band
            up, down = S.count_decision_band(expected_total, phi, ALPHA)
            band = max(band, *(float(x) for x in (up, down) if x is not None))
        return band

    rows = []
    for d in ev_days:
        v = val(d)
        if v is not None:
            rows.append({"date": d, "actual": float(v), "expected": round(pooled if pooled is not None else expect_with(how, d), 2)})

    def effect(rs: list[dict]) -> dict[str, Any]:
        a, e = sum(r["actual"] for r in rs), sum(r["expected"] for r in rs)
        band = band_pct(len(rs), e) if rs else None
        if denominator is not None and rs:
            a, e = sum(float(num[r["date"]]) for r in rs) / sum(float(denominator[r["date"]]) for r in rs), float(pooled)
        elif not additive and rs:
            a, e = a / len(rs), e / len(rs)
        relp = (a - e) / e * 100.0 if e > 0 else None
        verdict = "cannot-tell" if relp is None or band is None else ("lift" if relp > band else "drop" if relp < -band else "no-measurable-effect")
        if verdict == "no-measurable-effect" and band is not None and band > BLIND_BAND_PCT:
            verdict = "cannot-tell"          # the days around it vary too much to see an effect of ordinary size
        return {"days": len(rs), "actual": round(a, 2), "expected": round(e, 2), "absoluteEffect": round(a - e, 2), "relativeEffectPct": None if relp is None else round(relp, 1), "bandPct": None if band is None else round(band, 1), "verdict": verdict}

    thin = count and ref_mean < THIN_DAILY_COUNT
    out = {
        **base,
        "baseline": "same weekday" if how == "weekday" else "level",
        "referencePerDay": round(pooled if pooled is not None else ref_mean, 2),
        "dailySpreadPct": round(sd * 100.0, 1),
        "dayToDayCorrelation": round(rho, 2),
        "confidence": "firm" if len(usable) >= FIRM_REFERENCE and not thin and not sparse else "indicative",
    }
    if kind != "onset" and before and after:
        b, a_ = float(np.mean([ref_vals[d] for d in before])), float(np.mean([ref_vals[d] for d in after]))
        out["sides"] = {"beforePerDay": round(b, 2), "afterPerDay": round(a_, 2)}
        if b > 0 and abs(a_ - b) / b >= SIDES_DIFFER:
            out["confounders"] = confounders + [f"the level after it ({a_:.0f} a day) is not the level before it ({b:.0f} a day)"]
    if kind != "occasion":
        return {**out, **effect(rows), "rows": rows}

    # ── an occasion: which days of the range stood out ────────────────────────
    whole = effect(rows)
    post = [r for r in rows if peak and r["date"] > peak]
    out.update({"searchRange": {"start": ev_start, "end": ev_end}, "rangeEffect": whole, "postEffect": effect(post) if post else None, "rows": rows})
    if sparse:
        # most days sell nothing: one sale reads as a spike. The range total is all that can be said.
        return {**out, **{k: whole[k] for k in ("actual", "expected", "absoluteEffect", "relativeEffectPct", "bandPct", "verdict")}, "effectiveWindow": None, "otherStandouts": [], "reason": "too many days with no sales to test single days; the range total only"}
    ps: list[float | None] = []
    for r in rows:
        if r["expected"] <= 0:
            ps.append(None)
            continue
        # against the reference days' own spread (which carries the level's wander) …
        z = ((r["actual"] - r["expected"]) / r["expected"]) / sd
        p = S.two_sided_normal_p(z * S.z_crit(ALPHA) / tcrit)
        # … and, for a count, as a count too: 2 orders against 0.5 is not a spike
        ps.append(max(p, S.count_test(r["actual"], r["expected"], phi)[1]) if count else p)
    for r, p in zip(rows, S.bh_adjust(ps)):
        r["flagged"] = bool(p is not None and p < ALPHA)

    def runs(sign: int) -> list[tuple[int, int]]:
        idx = [i for i, r in enumerate(rows) if r["flagged"] and (r["actual"] - r["expected"]) * sign > 0]
        groups: list[list[int]] = []
        for i in idx:
            if groups and i - groups[-1][-1] <= 2:      # one quiet day inside a run does not end it
                groups[-1].append(i)
            else:
                groups.append([i])
        return [(g[0], g[-1]) for g in groups]

    peak_i = next((i for i, r in enumerate(rows) if r["date"] >= (peak or "")), len(rows) - 1)
    ups, downs = runs(1), runs(-1)
    # People buy AHEAD of an occasion, so a lift counts anywhere in the range.
    # A dip counts as the occasion's only on the day itself or after it (a
    # holiday closure); a dip days before the peak is something else.
    # Either way the run decides the verdict only when the range's net effect
    # points the same way: one high day in a range that ran below expected is
    # a day that stood out, not an occasion that lifted sales.
    net = whole["absoluteEffect"]
    best_up = max(ups, key=lambda g: sum(r["actual"] - r["expected"] for r in rows[g[0]:g[1] + 1]), default=None) if net > 0 else None
    at_peak_down = next((g for g in downs if g[1] >= peak_i - 1), None) if net < 0 else None
    chosen, verdict = (best_up, "lift") if best_up else (at_peak_down, "drop") if at_peak_down else (None, whole["verdict"])
    away = []
    for sign, groups in ((1, ups), (-1, downs)):
        for g in groups:
            if g == chosen:
                continue
            e = effect(rows[g[0]:g[1] + 1])
            away.append({"start": rows[g[0]]["date"], "end": rows[g[1]]["date"], "direction": "above" if sign > 0 else "below", "relativeEffectPct": e["relativeEffectPct"], "daysBeforePeak": _gap(rows[g[1]]["date"], peak) if peak else None})
    if not chosen:
        return {**out, **{k: whole[k] for k in ("actual", "expected", "absoluteEffect", "relativeEffectPct", "bandPct")}, "verdict": verdict, "effectiveWindow": None, "otherStandouts": away}
    eff = effect(rows[chosen[0]:chosen[1] + 1])
    return {
        **out,
        **{k: eff[k] for k in ("actual", "expected", "absoluteEffect", "relativeEffectPct", "bandPct")},
        "verdict": verdict,
        "effectiveWindow": {"start": rows[chosen[0]]["date"], "end": rows[chosen[1]]["date"], "days": chosen[1] - chosen[0] + 1, "leadDays": _gap(rows[chosen[0]]["date"], peak) if peak else None},
        "otherStandouts": away,
    }


# ── POST /data/event-effect ───────────────────────────────────────────────────

def pick_occasion(occasions: "list[dict]", name: str, latest: str, year: "int | None" = None) -> "dict | None":
    """The instance of a named occasion a question means: the given year's, else
    the most recent one whose run-up has begun on the record."""
    key = "".join(ch for ch in str(name).lower() if ch.isalnum())
    same = [o for o in occasions if key and key in ("".join(ch for ch in str(o.get("name", "")).lower() if ch.isalnum()), "".join(ch for ch in str(o.get("code", "")).lower() if ch.isalnum()))]
    if year:
        same = [o for o in same if str(o["peak"])[:4] == str(year)]
        return same[0] if same else None
    begun = [o for o in same if _plus(o["peak"], -int(o.get("preDays") or 0)) <= latest]
    return max(begun, key=lambda o: o["peak"]) if begun else None


def run(
    payload: dict,
    *,
    run_simple,
    latest_day,
    date_col_for,
    calendar: "dict[str, dict] | None" = None,
    occasions: "list[dict] | None" = None,
) -> dict[str, Any]:
    """`payload`: the gate's request shape (spec, filters, join, profile) plus
    `event`: {kind: onset|window|occasion, name?, year?, date? | start?, end? |
    peak?, preDays?, postDays?} and `postLen` for an onset. An occasion is
    given by its peak and pre/post days, or by `name` (and `year`) and looked
    up in `occasions` — the brand's occasion master, [{name, code, peak,
    preDays, postDays}]. Other occasions' peak and post days are kept out of
    the reference; without a master the declared `calendar` lookup
    ({ISO day: {phase, label}}) is used for that instead.

    A metric this service cannot read day by day (a registry spec) may come
    with its daily figures already computed: `series` {ISO day: value}, an
    amount or a count summed over rows, running to the last day on record."""
    spec = payload.get("spec") or {}
    kind = (payload.get("profile") or {}).get("kind")
    given = payload.get("series") if isinstance(payload.get("series"), dict) and kind in ("amount", "count") else None
    ratio = not given and spec.get("kind") == "ratio" and isinstance(spec.get("numerator"), dict) and isinstance(spec.get("denominator"), dict)
    if kind == "level" or not (given or ratio or (spec.get("kind") == "simple" and kind in ("amount", "count"))):
        return {"status": "not-tested", "verdict": "cannot-tell", "reason": "an event's effect is measured on amount, count and ratio metrics only"}
    ev = payload.get("event") or {}
    if ev.get("kind") not in ("onset", "window", "occasion"):
        return {"status": "not-tested", "verdict": "cannot-tell", "reason": "event.kind must be onset, window or occasion"}
    if given:
        given = {str(d)[:10]: float(v) for d, v in given.items() if v is not None and _is_day(str(d)[:10])}
        if not given:
            return {"status": "no-data", "verdict": "cannot-tell", "reason": "no rows for this metric"}
        date_col, latest = None, max(given)
    else:
        table = (spec["numerator"] if ratio else spec).get("table")
        date_col = date_col_for(table)
        latest = latest_day(table, None) if date_col else None
        if not date_col or latest is None:
            return {"status": "not-tested", "verdict": "cannot-tell", "reason": f"table {table!r} has no dated rows"}
    occasions = occasions or []
    if ev["kind"] == "onset" and not ev.get("date") and ev.get("month") and ev.get("day"):
        # a date given without its year: the latest such date on or before the last day on record
        md = f"{int(ev['month']):02d}-{int(ev['day']):02d}"
        year = int(ev["year"]) if ev.get("year") else (int(latest[:4]) if f"{latest[:4]}-{md}" <= latest else int(latest[:4]) - 1)
        ev = {**ev, "date": f"{year}-{md}"}
    if ev["kind"] == "occasion" and not ev.get("peak"):
        if ev.get("lastYear") and not ev.get("year"):
            ev = {**ev, "year": int(latest[:4]) - 1}
        hit = pick_occasion(occasions, ev.get("name") or "", latest, int(ev["year"]) if ev.get("year") else None)
        if not hit:
            return {"status": "not-tested", "verdict": "cannot-tell", "reason": f"no occasion named {ev.get('name')!r} on the calendar" + (f" in {ev['year']}" if ev.get("year") else " that has begun")}
        ev = {**ev, "name": hit["name"], "peak": hit["peak"], "preDays": hit.get("preDays") or 0, "postDays": hit.get("postDays") or 0}
    anchor = ev.get("date") or ev.get("start") or ev.get("peak")
    if not anchor:
        return {"status": "not-tested", "verdict": "cannot-tell", "reason": "the event has no date"}
    lo = _plus(str(anchor)[:10], -(SHIFT_LOOKBACK + int(ev.get("preDays") or 0)))
    def daily(s: dict) -> dict[str, float]:
        clean = {k: v for k, v in s.items() if k not in ("baselineWindow", "sameWeekdayWindowDays", "includeOccasionDays")}
        got = run_simple(clean, [date_col], payload.get("filters") or [], {"start": lo, "end": latest})
        return {str(r.get(date_col))[:10]: float(r["value"]) for r in got or [] if r.get("value") is not None}

    series = given or daily(spec["numerator"] if ratio else spec)
    den = daily(spec["denominator"]) if ratio else None
    if not series or (ratio and not den):
        return {"status": "no-data", "verdict": "cannot-tell", "reason": "no rows for this metric"}
    if not ratio:
        series.setdefault(latest, 0.0)                   # the record runs to the latest day even if it sold nothing
    peak = str(ev["peak"])[:10] if ev.get("peak") else None
    others: list[dict[str, str]] = []
    if occasions:
        # every OTHER occasion's peak and post days stay out of the reference
        rest = [o for o in occasions if not (ev["kind"] == "occasion" and str(o["peak"])[:10] == peak)]
        excluded = {d for o in rest for d in _span(str(o["peak"])[:10], _plus(str(o["peak"])[:10], int(o.get("postDays") or 0)))}
        others = [{"name": str(o.get("name") or o.get("code") or "occasion"), "date": str(o["peak"])[:10]} for o in rest]
    else:
        calendar = calendar or {}
        excluded = set(calendar)
        for d in sorted(calendar):
            label = (calendar[d] or {}).get("label")
            if label and not (others and others[-1]["name"] == label and _gap(others[-1]["last"], d) <= 1):
                others.append({"name": label, "date": d, "last": d})
            elif label and others:
                others[-1]["last"] = d
    try:
        out = measure(
            series,
            kind=ev["kind"],
            date=str(ev["date"])[:10] if ev.get("date") else None,
            start=str(ev["start"])[:10] if ev.get("start") else None,
            end=str(ev["end"])[:10] if ev.get("end") else None,
            peak=peak,
            pre_days=int(ev.get("preDays") or 0),
            post_days=int(ev.get("postDays") or 0),
            post_len=max(MIN_ONSET_DAYS, min(int(payload.get("postLen") or 28), 90)),
            count=kind == "count",
            denominator=den,
            excluded=excluded,
            others=[{"name": o["name"], "date": o["date"]} for o in others],
            floor_pct=float((payload.get("profile") or {}).get("floorPct") or 4.0),
        )
    except ValueError as e:
        return {"status": "not-tested", "verdict": "cannot-tell", "reason": str(e)}
    if ev.get("name"):
        out["name"] = ev["name"]
    return out


def summary(name: str, r: dict[str, Any]) -> str:
    """One line for a person reading a check's output."""
    also = f" · also near it: {'; '.join(r['confounders'])}" if r.get("confounders") else ""
    if "actual" not in r:
        return f"{name}: CANNOT TELL — {r.get('reason')}{also}"
    ref = r["reference"]
    line = f"{name}: {r['verdict'].upper()}"
    fig = lambda e: f"{e['actual']:.0f} vs {e['expected']:.0f} expected ({e['relativeEffectPct']:+.1f}%, band ±{e['bandPct']}%)"  # noqa: E731
    if r.get("kind") == "occasion":
        ew = r.get("effectiveWindow")
        if ew:
            lead = ew["leadDays"]
            when = "on the day" if lead == 0 else f"from {lead} day(s) before the peak" if lead and lead > 0 else f"{-lead} day(s) after the peak"
            line += f" on {ew['start']}" + (f" to {ew['end']}" if ew["end"] != ew["start"] else "") + f" ({when}): {fig(r)}"
        else:
            line += " across the range, no single day standing out" if r["verdict"] in ("lift", "drop") else " — no day near the occasion stood out"
        line += f" · whole range {r['searchRange']['start']} to {r['searchRange']['end']}: {fig(r['rangeEffect'])}"
        for a in r.get("otherStandouts") or []:
            off = a["daysBeforePeak"]
            where = "on the peak" if off == 0 else f"{off} day(s) before the peak" if off and off > 0 else f"{-off} day(s) after the peak"
            line += f" · also {a['direction']} expected {a['start']}" + (f" to {a['end']}" if a["end"] != a["start"] else "") + f" ({a['relativeEffectPct']:+.1f}%), {where}"
    else:
        line += f": {fig(r)} over {r['days']} days"
    line += f" · reference {ref['days']} clean days ({ref['from']} to {ref['to']}), {r.get('baseline')} baseline, {r.get('referencePerDay')} a day, day spread {r.get('dailySpreadPct')}%, {r.get('confidence')}"
    if r.get("ownStep"):
        line += f" · its own step: {r['ownStep']['start']}"
    return line + also


if __name__ == "__main__":
    import duckdb

    args = sys.argv[1:]
    if not args:
        raise SystemExit(__doc__)
    opt = lambda k, d=None: (args[args.index(k) + 1] if k in args else d)  # noqa: E731
    v3 = f"{args[0].rstrip('/')}/v3"
    metric = opt("--metric", "orders")
    con = duckdb.connect()
    daily = con.execute(f"select cast(date as varchar), sum(bills), sum(net_sales_inr) from '{v3}/agg_trading_day.parquet' where grain_level='network' group by 1").fetchall()
    orders = {d: float(b or 0) for d, b, _ in daily}
    net = {d: float(n or 0) for d, _, n in daily}
    series = orders if metric == "orders" else net
    cal = con.execute(f"select cast(date as varchar), occasion_code from '{v3}/dim_date.parquet' where occasion_phase in ('peak','post')").fetchall()
    occ = con.execute(f"select occasion_code, occasion_name, cast(occasion_date as varchar), pre_days, post_days from '{v3}/dim_occasion.parquet'").fetchall()
    common: dict[str, Any] = {"count": metric == "orders", "denominator": orders if metric == "aov" else None, "others": [{"name": n, "date": d} for _, n, d, _, _ in occ]}
    every = {d for d, _ in cal}
    if "--occasion" in args:
        code, year = opt("--occasion"), opt("--year", max(series)[:4])
        hit = [o for o in occ if o[0] == code and o[2][:4] == year]
        if not hit:
            raise SystemExit(f"no occasion {code} in {year}")
        _, name, peak, pre, post = hit[0]
        own_days = {d for d, c in cal if c == code and abs(_gap(d, peak)) <= 30}
        result = measure(series, kind="occasion", peak=peak, pre_days=int(pre), post_days=int(post), excluded=every - own_days, **common)
        print(summary(f"{name} {year} · {metric}", result))
    elif "--date" in args:
        result = measure(series, kind="onset", date=opt("--date"), post_len=int(opt("--days", "28")), excluded=every, **common)
        print(summary(f"from {opt('--date')} · {metric}", result))
    else:
        result = measure(series, kind="window", start=opt("--start"), end=opt("--end"), excluded=every, **common)
        print(summary(f"{opt('--start')} to {opt('--end')} · {metric}", result))
    if "--rows" in args:
        for row in result.get("rows", []):
            print("   ", row)
