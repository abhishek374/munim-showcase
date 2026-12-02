"""Driver profile for one brand folder — what moves this brand's sales, measured
from its own history, with no LLM call (.agents/specs/rca-augmented-analytics.md §14).

    python driver_profile.py <brand_dir> [--out <path>] [--print]

Reads the folder's v3 tables (agg_trading_day, fact_order, fact_order_line,
dim_sku) and writes driver_profile.json:

  headline    per headline metric: level shifts, the regime it is in now, the
              trend inside it, how much the weekday explains
  dimensions  per dimension: values, the top value's share (is one value nearly
              everything?), the day the column starts having values, and how
              much of a typical week-on-week change one of its values explains
              beyond the rest — the same "unexpected difference" RCA ranks by
  hierarchy   whether product sits inside one category (a coarse → fine drill)
  weeks       the biggest weekly falls and rises inside the current regime,
              with the category and product that moved most against the rest —
              ready-made known-answer questions for testing Ask on this brand

Everything is recomputed on each run: run it at onboarding and on each refresh
and the profile follows the brand. Nothing here is specific to a brand.
"""
from __future__ import annotations

import json
import math
import sys
from datetime import date as Date, timedelta
from pathlib import Path
from typing import Any

import duckdb
import numpy as np

import anomaly_stats as S
import change_points

SUPPORT_FLOOR = 0.02       # a value under this share of both weeks is too small to report
DOMINANT = 0.90            # a top value at or over this share makes the dimension uninformative
MATERIAL = 0.10            # an unexpected move under this share of the change is "in line"
MAX_WEEKS = 12             # week pairs scored per dimension


def _q(con, sql: str) -> list[tuple]:
    return con.execute(sql).fetchall()


from dimension_profile import unexpected as _unexpected  # noqa: E402  (one implementation)


def _headline(dates: list[str], vals: list[float]) -> dict[str, Any]:
    lo = max(0, len(dates) - 180)
    cp = change_points.detect(dates[lo:], vals[lo:])
    shifts = cp.get("shifts", [])
    start = shifts[-1]["end"] if shifts else dates[lo]
    i0 = dates.index(start)
    y = np.asarray(vals[i0:], dtype=float)
    out: dict[str, Any] = {
        "shifts": [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in s.items()} for s in shifts],
        "regime": {"start": start, "days": len(y), "meanPerDay": round(float(y.mean()), 2)},
    }
    if len(y) >= 21 and (y > 0).any():
        z = np.log(y + float(np.median(y[y > 0])) * 0.05)
        x = np.arange(len(y), dtype=float)
        xc = x - x.mean()
        slope = float(xc @ (z - z.mean())) / float(xc @ xc)
        resid = z - z.mean() - slope * xc
        se = math.sqrt(float(resid @ resid) / max(len(y) - 2, 1) / float(xc @ xc))
        out["regime"]["trendPctPerWeek"] = round((math.exp(slope * 7) - 1) * 100, 1)
        out["regime"]["trendIsClear"] = bool(se > 0 and abs(slope / se) >= 3.0)
    ws = S.weekday_strength({d: v for d, v in zip(dates[i0:], vals[i0:])})
    out["regime"]["weekdayStrength"] = None if ws is None else round(float(ws), 3)
    return out


def _day(d: Date) -> str:
    return f"{d.day} {d.strftime('%b')}"


def build(brand_dir: str) -> dict[str, Any]:
    v3 = Path(brand_dir) / "v3"
    f = lambda name: (v3 / f"{name}.parquet").as_posix()  # noqa: E731
    con = duckdb.connect()
    profile: dict[str, Any] = {"version": 1, "brandDir": Path(brand_dir).as_posix(), "headline": {}, "dimensions": [], "hierarchy": [], "weeks": []}

    # ── headline series (network grain; a day with no row sold nothing) ───────
    rows = _q(con, f"select cast(date as varchar), sum(bills), sum(net_sales_inr) from '{f('agg_trading_day')}' where grain_level='network' group by 1 order by 1")
    if not rows:
        raise SystemExit("agg_trading_day has no network rows")
    by = {r[0]: (float(r[1] or 0), float(r[2] or 0)) for r in rows}
    d0, d1 = Date.fromisoformat(rows[0][0]), Date.fromisoformat(rows[-1][0])
    dates = [(d0 + timedelta(days=i)).isoformat() for i in range((d1 - d0).days + 1)]
    profile["dataTo"] = dates[-1]
    profile["headline"]["orders"] = _headline(dates, [by.get(d, (0.0, 0.0))[0] for d in dates])
    profile["headline"]["net_sales"] = _headline(dates, [by.get(d, (0.0, 0.0))[1] for d in dates])
    regime_start = max(profile["headline"]["orders"]["regime"]["start"], (d1 - timedelta(days=7 * MAX_WEEKS + 6)).isoformat())
    profile["scoredFrom"] = regime_start

    # ── dimensions ────────────────────────────────────────────────────────────
    has = lambda name: (v3 / f"{name}.parquet").exists()  # noqa: E731
    cols = lambda name: {r[0] for r in _q(con, f"describe select * from '{f(name)}'")} if has(name) else set()  # noqa: E731
    fo, fol, sku = cols("fact_order"), cols("fact_order_line"), cols("dim_sku")
    order_src = f"(select o.*, case when o.order_created_at = min(o.order_created_at) over (partition by o.customer_id) then 'new' else 'repeat' end as customer_type from '{f('fact_order')}' o)"
    sku_cols = [c for c in ("category", "product_title", "price_band") if c in sku]
    line_src = (
        f"(select l.*{''.join(f', s.{c}' for c in sku_cols)} from '{f('fact_order_line')}' l"
        f" left join (select * from '{f('dim_sku')}'{' where is_current' if 'is_current' in sku else ''}) s using (sku_id))"
    )
    dims: list[tuple[str, str, str, str]] = []          # (name, source, measure sql, what is counted)
    for c in ("sales_channel", "source_name", "payment_method", "payment_gateway", "is_free_shipping", "discount_code"):
        if c in fo:
            dims.append((c, order_src, "count(distinct order_id)", "orders"))
    if "customer_id" in fo:
        dims.append(("customer_type", order_src, "count(distinct order_id)", "orders"))
    for c in ("utm_source", "utm_medium"):
        if c in fol:
            dims.append((c, f"'{f('fact_order_line')}'", "count(distinct order_id)", "orders"))
    for c in ("category", "price_band", "product_title"):
        if c in sku:
            dims.append((c, line_src, "sum(ordered_quantity)", "units"))

    week_ends = [d1 - timedelta(days=7 * k) for k in range(MAX_WEEKS + 1)]
    week_ends = [w for w in week_ends if (w - timedelta(days=13)).isoformat() >= regime_start]
    for name, src, measure, counted in dims:
        key = f"cast({name} as varchar)"
        recent = max(regime_start, (d1 - timedelta(days=27)).isoformat())        # shares describe NOW: the last 28 days
        tot = _q(con, f"select {key} k, {measure} v from {src} where order_date >= '{recent}' group by 1")
        named = [(k, float(v or 0)) for k, v in tot if k is not None and k != ""]
        total = sum(float(v or 0) for _, v in tot)
        named.sort(key=lambda r: -r[1])
        first = _q(con, f"select cast(min(order_date) as varchar) from {src} where {name} is not null and {key} <> ''")[0][0]
        top_first = None
        if named:
            esc_top = named[0][0].replace("'", "''")
            top_first = _q(con, f"select cast(min(order_date) as varchar) from {src} where {key} = '{esc_top}'")[0][0]
        entry: dict[str, Any] = {
            "dimension": name,
            "counted": counted,
            "values": len(named),
            "topValue": named[0][0] if named else None,
            "topShare": round(named[0][1] / total, 3) if named and total else None,
            "populatedShare": round(sum(v for _, v in named) / total, 3) if total else None,
            "populatedFrom": first,
            "topValueFrom": top_first,
        }
        # how much of a week-on-week change one value explains beyond the rest
        ratios = []
        if len(named) >= 2:
            wk = _q(con, f"""select cast(floor(date_diff('day', order_date, date '{d1.isoformat()}') / 7) as int) w, {key} k, {measure} v
                              from {src} where order_date > date '{d1.isoformat()}' - interval {7 * (len(week_ends) + 1)} day group by 1, 2""")
            weeks: dict[int, dict[str, float]] = {}
            for w, k, v in wk:
                weeks.setdefault(int(w), {})[k if k not in (None, "") else "(none)"] = float(v or 0)
            for w in range(len(week_ends) - 1):
                cur, ref = weeks.get(w), weeks.get(w + 1)
                if not cur or not ref:
                    continue
                delta = sum(cur.values()) - sum(ref.values())
                movers = _unexpected(cur, ref)
                if movers:
                    ratios.append(abs(movers[0][3]) / max(abs(delta), 0.05 * sum(ref.values())))
        entry["weeksScored"] = len(ratios)
        entry["typicalUnexpectedShare"] = round(float(np.median(ratios)), 2) if ratios else None
        entry["verdict"] = (
            "starts inside the scored period — do not compare across " + str(first)
            if first and first > regime_start
            else f"its main value begins on {top_first} — a switch, not a driver; compare only after it"
            if top_first and top_first > regime_start and (entry["topShare"] or 0) >= 0.5
            else "one value is nearly everything — not informative"
            if entry["topShare"] is not None and entry["topShare"] >= DOMINANT
            else "informative"
            if entry["typicalUnexpectedShare"] is not None and entry["typicalUnexpectedShare"] >= MATERIAL * 3
            else "weak"
        )
        profile["dimensions"].append(entry)
    order = {"informative": 0, "weak": 1}
    profile["dimensions"].sort(key=lambda e: (order.get(e["verdict"], 2), -(e["typicalUnexpectedShare"] or 0)))

    # ── hierarchy: does each product sit in one category? ─────────────────────
    if {"category", "product_title", "is_current"} <= sku:
        n, single = _q(con, f"""select count(*), sum(case when c = 1 then 1 else 0 end) from
            (select product_title, count(distinct category) c from '{f('dim_sku')}' where is_current and product_title is not null group by 1)""")[0]
        profile["hierarchy"].append({"coarse": "category", "fine": "product_title", "fineValues": int(n or 0), "insideOneCoarse": round((single or 0) / n, 3) if n else None})

    # ── the weeks worth asking about ──────────────────────────────────────────
    if has("fact_order_line") and {"category", "product_title"} <= sku and "ordered_quantity" in fol:
        wk_tot = _q(con, f"""select cast(floor(date_diff('day', date, date '{d1.isoformat()}') / 7) as int) w, sum(bills)
                             from '{f('agg_trading_day')}' where grain_level='network' and date > date '{d1.isoformat()}' - interval {7 * (len(week_ends) + 1)} day group by 1""")
        tot = {int(w): float(v or 0) for w, v in wk_tot}
        moves = []
        for w in range(len(week_ends) - 1):
            if tot.get(w) and tot.get(w + 1):
                moves.append((w, (tot[w] - tot[w + 1]) / tot[w + 1]))
        picks = sorted(moves, key=lambda m: m[1])[:2] + sorted(moves, key=lambda m: -m[1])[:1]
        for w, pct in picks:
            end = d1 - timedelta(days=7 * w)
            cur_r, ref_r = (end - timedelta(days=6), end), (end - timedelta(days=13), end - timedelta(days=7))

            def by_dim(col: str, rng, where: str = "") -> dict[str, float]:
                return {k: float(v or 0) for k, v in _q(con, f"select {col}, sum(ordered_quantity) from {line_src} where order_date between '{rng[0]}' and '{rng[1]}' {where} group by 1") if k}

            cat = _unexpected(by_dim("category", cur_r), by_dim("category", ref_r))
            lead = next((r for r in cat if r[3] * pct > 0), None)
            item: dict[str, Any] = {
                "week": f"{cur_r[0]} to {cur_r[1]}",
                "against": f"{ref_r[0]} to {ref_r[1]}",
                "orders": [tot[w + 1], tot[w]],
                "changePct": round(pct * 100, 1),
                "question": f"Why did orders {'drop' if pct < 0 else 'rise'} between {_day(cur_r[0])} and {_day(cur_r[1])}?",
            }
            if lead:
                esc = lead[0].replace("'", "''")
                where = f"and category = '{esc}'"
                cur_p, ref_p = by_dim("product_title", cur_r, where), by_dim("product_title", ref_r, where)
                prods = sorted(set(cur_p) | set(ref_p), key=lambda k: -abs(cur_p.get(k, 0) - ref_p.get(k, 0)))[:3]
                item["category"] = {"name": lead[0], "units": [lead[1], lead[2]], "unexpectedUnits": round(lead[3], 1)}
                item["products"] = [{"name": k, "units": [ref_p.get(k, 0.0), cur_p.get(k, 0.0)]} for k in prods]
            profile["weeks"].append(item)
    return profile


def summary(p: dict[str, Any]) -> str:
    lines = [f"DRIVER PROFILE · data to {p['dataTo']} · dimensions scored from {p['scoredFrom']}"]
    for name, h in p["headline"].items():
        r = h["regime"]
        sh = "; ".join(f"{s['start']}→{s['end']} x{s['ratio']}" for s in h["shifts"]) or "none"
        lines.append(f"  {name}: level shifts [{sh}] · now {r['meanPerDay']}/day since {r['start']} ({r['days']} d)"
                     f" · trend {r.get('trendPctPerWeek', '—')}%/wk{' (clear)' if r.get('trendIsClear') else ''} · weekday strength {r.get('weekdayStrength')}")
    lines.append("  dimension            values  top value (share)              from        typical unexpected  verdict")
    for e in p["dimensions"]:
        top = f"{str(e['topValue'])[:22]} ({e['topShare']})"
        lines.append(f"  {e['dimension']:<20} {e['values']:>6}  {top:<30} {str(e['populatedFrom']):<11} {str(e['typicalUnexpectedShare']):<19} {e['verdict']}")
    for h in p["hierarchy"]:
        lines.append(f"  hierarchy: {h['fine']} inside {h['coarse']}: {h['insideOneCoarse']} of {h['fineValues']} sit in exactly one")
    for w in p["weeks"]:
        cat = w.get("category")
        prods = "; ".join(f"{x['name']} {x['units'][0]:.0f}→{x['units'][1]:.0f}" for x in w.get("products", []))
        lines.append(f"  week {w['week']}: orders {w['orders'][0]:.0f}→{w['orders'][1]:.0f} ({w['changePct']}%)"
                     + (f" · {cat['name']} {cat['units'][0]:.0f}→{cat['units'][1]:.0f} units · {prods}" if cat else ""))
    return "\n".join(lines)


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        raise SystemExit(__doc__)
    prof = build(args[0])
    out = Path(args[args.index("--out") + 1]) if "--out" in args else Path(args[0]) / "driver_profile.json"
    if "--print" not in args:
        out.write_text(json.dumps(prof, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
        print(f"wrote {out.as_posix()}")
    print(summary(prof))
