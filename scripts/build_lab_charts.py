"""
Lab — the three cards that are better as pictures than as tables.

  1  Sales through the day       shops and website, ONE card, small multiples
  2  Which days of the week sell dumbbell, 90-day rate -> 30-day rate
  3  What is coming              28 days of expected sales, shops + web stacked,
                                 plus the forward table as columns not prose

Chart decisions, and why:

* Shops and web on one hourly plot would need two y-scales — shops run about
  seven times web — and a dual axis invents a correlation that is not in the
  data. Small multiples instead: two panels, ONE shared x-axis, each with its
  own y. That is the sanctioned answer to two measures of different size.
* Within each panel the story is "yesterday against a normal day at this hour",
  which is emphasis, not identity: yesterday in the series hue, the seven-day
  norm as a recessive line.
* Weekday is a before/after per item — the 90-day rate and the 30-day rate for
  the same weekday — which is a dumbbell, one hue in two shades.
* The forward view is part-to-whole per day, so stacked columns, two categorical
  slots, with a 2px surface gap between the segments.

Palette: slots 1 and 2 of the validated reference palette, checked with
scripts/validate_palette.js against both the light (#fffdf9) and dark (#211e1a)
Munim surfaces — all six checks pass in both modes.

Run: python build_lab_charts.py --out out --dest boards
"""
from __future__ import annotations

import argparse, json
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

from lab_shell import CSS as BASE_CSS, GLYPH, PICON, GRID_JS, page

VIZ_CSS = """
/* The series slots live at :root, not on .viz — the legend sits OUTSIDE the
   chart wrapper, so scoping them to .viz left every legend swatch transparent.
   Slots 1 and 2 of the validated palette, stepped for each surface. */
:root{--s1:#2a78d6;--s2:#eb6834}
[data-theme=dark]{--s1:#3987e5;--s2:#d95926}
@media (prefers-color-scheme: dark){:root:where(:not([data-theme=light])){--s1:#3987e5;--s2:#d95926}}
.viz{--ink1:var(--ink);--ink2:var(--mut);--ink3:var(--mut2);--gridc:var(--rule);--surf:var(--surface)}
.viz svg{display:block;width:100%;height:auto;overflow:visible}
.viz .gl{stroke:var(--gridc);stroke-width:1;shape-rendering:crispEdges}
.viz .ax{fill:var(--ink3);font-size:8px;font-family:'Spline Sans Mono',monospace}
.viz .axl{fill:var(--ink2);font-size:9px;font-weight:500;font-family:Outfit,sans-serif}
.viz .pt{fill:var(--ink1);font-size:11px;font-weight:600;font-family:Outfit,sans-serif}
.viz .dl{fill:var(--ink1);font-size:8.5px;font-weight:600;font-family:'Spline Sans Mono',monospace}
.viz .norm{stroke:var(--mut2);stroke-width:2;fill:none;stroke-linejoin:round;stroke-linecap:round}
.viz .hit{fill:transparent;cursor:pointer}
/* namespaced: a bare .bar collides with the control-bar layout class */
.viz .hit:hover~.cbar,.viz .cbar:hover{opacity:.82}
.legend2{display:flex;gap:14px;align-items:center;padding:2px 18px 0;font-size:10px;color:var(--mut)}
.legend2 i{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:6px;vertical-align:-1px}
.legend2 i.ring{background:var(--surface);box-shadow:inset 0 0 0 2px var(--s1);border-radius:50%}
.legend2 i.dot{border-radius:50%}
.legend2 .ln{display:inline-block;width:14px;height:2px;background:var(--mut2);margin-right:6px;vertical-align:3px}
.chartwrap{padding:4px 18px 10px}
.panes{display:grid;grid-template-columns:1fr 1fr;gap:18px}
@media(max-width:900px){.panes{grid-template-columns:1fr}}
.ptitle{font-size:11px;font-weight:600;margin:2px 0 2px 2px}
.psub{font-size:9.5px;color:var(--mut2);margin:0 0 4px 2px}
#tip{position:fixed;pointer-events:none;background:var(--surface);border:1px solid var(--rule2);
border-radius:9px;padding:7px 10px;font-size:11.5px;box-shadow:0 4px 14px rgba(0,0,0,.13);
opacity:0;transition:opacity .1s;z-index:99;white-space:nowrap;line-height:1.5}
#tip b{font-family:'Spline Sans Mono',monospace}
details.tv{padding:0 18px 12px}
details.tv summary{font-size:11px;color:var(--mut2);cursor:pointer;padding:6px 0}
details.tv table{width:100%;border-collapse:collapse}
details.tv td,details.tv th{font-size:11px;padding:3px 8px;border-top:1px solid var(--rule);text-align:right}
details.tv td:first-child,details.tv th:first-child{text-align:left;padding-left:0}
"""


def inr(n):
    n = float(n)
    if abs(n) >= 1e7: return f"₹{n/1e7:.2f}Cr"
    if abs(n) >= 1e5: return f"₹{n/1e5:.1f}L"
    if abs(n) >= 1e3: return f"₹{n/1e3:.1f}k"
    return f"₹{n:.0f}"


def nice(v):
    """A clean axis top: 1/2/2.5/5 x a power of ten."""
    if v <= 0: return 1
    e = 10 ** np.floor(np.log10(v))
    # a fine ladder: the coarse 1/2/2.5/5 one sent an axis holding Rs1.1Cr of
    # data up to Rs2Cr, which squashed every mark into the left half
    for m in (1, 1.2, 1.5, 1.8, 2, 2.5, 3, 4, 5, 6, 8, 10):
        if v <= m * e: return m * e
    return 10 * e


def tile(title, sub, body, action, legend="", pulse=None):
    btn = (f'<button class="chip">{PICON}<span>{pulse}</span></button>' if pulse
           else f'<button class="abtn" title="Add to a pulse">{PICON}</button>')
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    return (f'<div class="tile"><div class="thw"><div class="th"><div class="tt">{title}</div>'
            f'<div class="ts">{sub}</div></div><div class="acts">'
            f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>{btn}</div></div>'
            f'{body}{lg}<div class="act">→ {action}</div></div>')


def table_view(headers, rows):
    h = "".join(f"<th>{x}</th>" for x in headers)
    b = "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows)
    return (f'<details class="tv"><summary>Table view — every value in this chart</summary>'
            f'<table><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table></details>')


# ── chart 1: expected vs actual, per hour, grouped columns ──────────────────
def hours_panel(pid, title, sub, hrs, exp, act, W=600, H=132,
                L=40, R=6, T=10, B=17, every=3):
    """Two bars per hour: what we expected, and what happened.

    The first version drew actual as columns and the seven-day norm as a grey
    line, and the line was the single thing nobody could read — a line across a
    bar chart looks like a trend when it is really a second series. Two bars,
    same encoding, same axis, no interpretation required.
    """
    top = nice(max(list(exp) + list(act) + [1]) * 1.12)
    n = len(hrs)
    slot = (W - L - R) / n
    bw = min(9.0, slot * 0.36)          # two bars plus a 2px surface gap
    x = lambda i: L + slot * (i + 0.5)
    y = lambda v: H - B - (H - B - T) * (v / top)
    g = ""
    for k in range(5):
        v = top * k / 4
        g += (f'<line class="gl" x1="{L}" x2="{W-R}" y1="{y(v):.1f}" y2="{y(v):.1f}"/>'
              f'<text class="ax" x="{L-5}" y="{y(v)+3:.1f}" text-anchor="end">'
              f'{"0" if k==0 else inr(v)}</text>')
    bars = ""
    for i, (h, e, c) in enumerate(zip(hrs, exp, act)):
        if e <= 0 and c <= 0:
            continue
        for v, fill, off in ((e, "var(--mut2)", -bw - 1), (c, "var(--s1)", 1)):
            hh = max(H - B - y(v), 0)
            if hh <= 0:
                continue
            bars += (f'<rect class="cbar" x="{x(i)+off:.1f}" y="{y(v):.1f}" width="{bw:.1f}" '
                     f'height="{hh:.1f}" rx="{min(4, bw/2):.1f}" fill="{fill}"/>')
        gap = ((c / e - 1) * 100) if e > 0 else None
        bars += (f'<rect class="hit" x="{x(i)-slot/2:.1f}" y="{T}" width="{slot:.1f}" '
                 f'height="{H-B-T}" data-t="{h:02d}:00" data-a="Actual {inr(c)}" '
                 f'data-b="Expected {inr(e)}'
                 + (f" · {gap:+.0f}%" if gap is not None else "") + '"/>')
    ticks = "".join(f'<text class="ax" x="{x(i):.1f}" y="{H-B+11}" text-anchor="middle">{h}</text>'
                    for i, h in enumerate(hrs) if h % every == 0)
    return (f'<div><div class="ptitle">{title}</div><div class="psub">{sub}</div>'
            f'<svg viewBox="0 0 {W} {H}" role="img">{g}{bars}{ticks}</svg></div>')


def build_cards(out: Path):
    """Returns (html, js, css) for the three chart cards, so the board and the
    lab render the identical thing from one definition."""

    atd = pd.read_parquet(out / "agg_trading_day.parquet")
    ath = pd.read_parquet(out / "agg_trading_hour.parquet")
    fsd = pd.read_parquet(out / "forecast_store_day.parquet")
    ddm = pd.read_parquet(out / "dim_date.parquet")
    sto = read_table(out, "dim_store")
    D = atd.date.max()
    day = lambda k: pd.Timedelta(days=k).to_pytimedelta()
    names = dict(zip(sto.store_id, sto.store_name))
    stype = dict(zip(sto.store_id, sto.store_type))

    # ── 1 hours: expected vs actual ─────────────────────────────────────────
    # There is no hourly forecast — the model runs at store x SKU x DAY. So the
    # hourly expectation is the day's forecast distributed by the shape of that
    # weekday: the mean share each hour took over the last eight of them. That
    # is a real intraday expectation rather than "last week's average", and it
    # is the first step toward the forecast vintages the live board will need.
    hs = ath[ath.grain_level == "store"].copy()
    hs["kind"] = hs.store_id.map(stype)
    hs["_d"] = pd.to_datetime(hs.date)
    HRS = list(range(9, 24))
    same_wd = [D - day(7 * k) for k in range(1, 9)]
    fday = fsd.copy(); fday["kind"] = fday.store_id.map(stype)
    fc_day = fday[fday.date == D].groupby("kind").forecast_net_sales_inr.sum()

    panels, panels_n, tv_rows = "", "", []
    for kind, ttl in (("physical", "Retail stores"), ("online", "Website")):
        k = hs[hs.kind == kind]
        act = k[k.date == D].groupby("hour").net_sales_inr.sum().reindex(HRS, fill_value=0)
        prof = k[k._d.isin(pd.to_datetime(same_wd))].groupby(["date", "hour"]).net_sales_inr.sum()
        share = (prof / prof.groupby(level=0).sum()).groupby(level=1).mean().reindex(HRS, fill_value=0)
        share = share / share.sum() if share.sum() else share
        exp = share * float(fc_day.get(kind, 0.0))
        hrs_open = [h for h in HRS if act[h] > 0 or exp[h] > 0]
        lo, hi = (min(hrs_open), max(hrs_open)) if hrs_open else (9, 23)
        sub = f'Trading {lo:02d}:00 – {hi:02d}:00'
        panels += hours_panel(kind, ttl, sub, HRS, exp.to_numpy(), act.to_numpy())
        # A chart that scrolls sideways on a phone is a chart nobody scrolls.
        # Drawn a second time at phone proportions instead, so it fits at a
        # scale of about 1:1 and the axis type lands where the CSS says it does.
        panels_n += hours_panel(kind, ttl, sub, HRS, exp.to_numpy(), act.to_numpy(),
                                W=384, H=150, L=42, R=6, T=10, B=18, every=3)
        for h in HRS:
            if act[h] or exp[h]:
                tv_rows.append([f"{h:02d}:00", ttl, inr(exp[h]), inr(act[h])])
    t_hours = tile(
        "Sales through the day",
        "Yesterday hour by hour, against what the day's forecast expected each hour to bring. "
        "Two panels rather than two lines: the retail stores run about seven times the website, "
        "and forcing both onto one scale would either flatten the website to nothing or need a "
        "second y-axis.",
        f'<div class="chartwrap viz"><div class="cvW"><div class="panes">{panels}</div></div>'
        f'<div class="cvN"><div class="panes">{panels_n}</div></div></div>'
        '<div class="legend2"><span><i style="background:var(--mut2)"></i>Expected</span>'
        '<span><i style="background:var(--s1)"></i>Actual</span></div>'
        + table_view(["Hour", "Where", "Expected", "Actual"], tv_rows),
        "Two weak hours in the same slot repeated across days is a rota gap in the stores and a "
        "traffic gap on the web — the fixes are not the same.",
        legend='<span>Each panel has its own vertical scale and both share the same hours along '
               'the bottom, so the shapes are comparable even though the levels are not.</span>'
               '<span><b>Expected</b> is the day\'s store-level forecast split across the hours '
               'by the shape of the last eight of the same weekday — the model itself forecasts '
               'at day grain, so the intraday split is an allocation, not a separate fit.</span>')

    # ── 2 weekday: grouped columns ──────────────────────────────────────────
    net = atd[atd.grain_level == "network"].copy()
    net["wd"] = pd.to_datetime(net.date).dt.day_name()
    d30 = net[net.date > D - day(30)].groupby("wd").net_sales_inr.mean()
    d90 = net[net.date > D - day(90)].groupby("wd").net_sales_inr.mean()
    ORD = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    top = nice(max(d30.max(), d90.max()) * 1.14)

    def dow_svg(W, H, L, R, T, B, bwmax, dlab=True):
        """The same chart at two proportions. A phone gets its own drawing
        rather than a sideways scroll of the desktop one: at 1240 units wide in
        a 366px box the browser scales everything by 0.3, which is what made
        the axis labels unreadable and the card an awkward scroll."""
        slot = (W - L - R) / 7
        bw = min(bwmax, slot * 0.30)
        xc = lambda i: L + slot * (i + 0.5)
        yv = lambda v: H - B - (H - B - T) * (v / top)
        g = "".join(f'<line class="gl" x1="{L}" x2="{W-R}" y1="{yv(top*k/4):.1f}" '
                    f'y2="{yv(top*k/4):.1f}"/><text class="ax" x="{L-5}" y="{yv(top*k/4)+3:.1f}" '
                    f'text-anchor="end">{"0" if k==0 else inr(top*k/4)}</text>' for k in range(5))
        marks = ""
        for i, w in enumerate(ORD):
            a90, a30 = float(d90.get(w, 0)), float(d30.get(w, 0))
            for v, fill, off in ((a90, "var(--mut2)", -bw - 1), (a30, "var(--s1)", 1)):
                marks += (f'<rect class="cbar" x="{xc(i)+off:.1f}" y="{yv(v):.1f}" width="{bw:.1f}" '
                          f'height="{max(H-B-yv(v),0):.1f}" rx="4" fill="{fill}"/>')
            d = (a30 / a90 - 1) * 100 if a90 else 0
            if dlab:
                marks += (f'<text class="dl" x="{xc(i):.1f}" y="{yv(max(a30,a90))-6:.1f}" '
                          f'text-anchor="middle">{d:+.0f}%</text>')
            marks += (f'<text class="axl" x="{xc(i):.1f}" y="{H-B+12}" text-anchor="middle">{w[:3]}</text>'
                      f'<rect class="hit" x="{xc(i)-slot/2:.1f}" y="{T}" width="{slot:.1f}" '
                      f'height="{H-B-T}" data-t="{w}" data-a="Last 30 days {inr(a30)}" '
                      f'data-b="Last 90 days {inr(a90)}"/>')
        return f'<svg viewBox="0 0 {W} {H}" role="img">{g}{marks}</svg>'

    dow_w = dow_svg(1240, 176, 56, 12, 14, 26, 24)
    dow_n = dow_svg(384, 186, 46, 6, 18, 24, 16)
    t_dow = tile(
        "Which days of the week sell",
        "Each weekday's average day, over the last 90 days and the last 30. The percentage is "
        "the move between them — where the business is shifting, not where it already is.",
        f'<div class="chartwrap viz"><div class="cvW">{dow_w}</div><div class="cvN">{dow_n}</div></div>'
        '<div class="legend2"><span><i style="background:var(--mut2)"></i>Last 90 days</span>'
        '<span><i style="background:var(--s1)"></i>Last 30 days</span></div>'
        + table_view(["Day", "Last 90 days, per day", "Last 30 days, per day", "Shift"],
                     [[w, inr(d90.get(w, 0)), inr(d30.get(w, 0)),
                       f"{(d30.get(w,0)/d90.get(w,1)-1)*100:+.1f}%"] for w in ORD]),
        "Set the rota by the shift, not the level — a weekday that is growing deserves cover "
        "before a Saturday that is already peaking.",
        legend='<span>Both are averages per day, so a month with more Saturdays cannot flatter '
               'the comparison.</span>')

    # ── 3 what is coming ─────────────────────────────────────────────────────
    fw = fsd[fsd.horizon == "forward"].copy()
    fw["kind"] = fw.store_id.map(stype)
    days_f = sorted(fw.date.unique())[:28]
    fw = fw[fw.date.isin(days_f)]
    byday = fw.pivot_table(index="date", columns="kind", values="forecast_net_sales_inr",
                           aggfunc="sum").reindex(days_f).fillna(0)
    occ = ddm.set_index("date")
    tot_max = nice((byday.sum(axis=1)).max() * 1.14)
    n = len(days_f)
    tvf = []

    def fwd_svg(W2, H2, L2, R2, T2, B2, bwmax, every, occ_label=True, collect=False):
        """Twenty-eight days at two proportions. On a phone the same drawing
        scaled to a third is unreadable, so it is redrawn: thinner bars, a tick
        every week instead of every four days, and the occasion name dropped —
        the dashed line still marks Rakhi and the card's own text names it."""
        bw = min(bwmax, (W2 - L2 - R2) / n * 0.68)
        xb = lambda i: L2 + (W2 - L2 - R2) * (i + 0.5) / n
        yv = lambda v: H2 - B2 - (H2 - B2 - T2) * (v / tot_max)
        g2 = "".join(f'<line class="gl" x1="{L2}" x2="{W2-R2}" y1="{yv(tot_max*k/4):.1f}" '
                     f'y2="{yv(tot_max*k/4):.1f}"/><text class="ax" x="{L2-6}" '
                     f'y="{yv(tot_max*k/4)+3.4:.1f}" text-anchor="end">'
                     f'{"0" if k==0 else inr(tot_max*k/4)}</text>' for k in range(5))
        bars2, ticks2 = "", ""
        for i, d in enumerate(days_f):
            ph = float(byday.get("physical", pd.Series(0, index=days_f)).iloc[i])
            wb = float(byday.get("online", pd.Series(0, index=days_f)).iloc[i])
            y_ph = yv(ph); y_top = yv(ph + wb)
            h_ph = max(H2 - B2 - y_ph, 0)
            h_wb = max(y_ph - y_top - 2, 0)      # 2px surface gap between segments
            bars2 += (f'<rect class="cbar" x="{xb(i)-bw/2:.1f}" y="{y_ph:.1f}" width="{bw:.1f}" '
                      f'height="{h_ph:.1f}" fill="var(--s1)"/>'
                      f'<rect class="cbar" x="{xb(i)-bw/2:.1f}" y="{y_top:.1f}" width="{bw:.1f}" '
                      f'height="{h_wb:.1f}" rx="4" fill="var(--s2)"/>')
            oc = occ.loc[d] if d in occ.index else None
            isocc = oc is not None and pd.notna(oc.days_to_occasion) and int(oc.days_to_occasion) == 0
            if isocc:
                bars2 += (f'<line x1="{xb(i):.1f}" x2="{xb(i):.1f}" y1="{T2-4}" y2="{H2-B2}" '
                          f'stroke="var(--acc)" stroke-width="1" stroke-dasharray="2 3"/>')
                if occ_label:
                    bars2 += (f'<text class="dl" x="{xb(i):.1f}" y="{T2-8}" text-anchor="middle" '
                              f'fill="var(--acc)">{str(oc.occasion_code).replace("_"," ").title()}</text>')
            bars2 += (f'<rect class="hit" x="{xb(i)-(W2-L2-R2)/n/2:.1f}" y="{T2}" '
                      f'width="{(W2-L2-R2)/n:.1f}" height="{H2-B2-T2}" '
                      f'data-t="{pd.Timestamp(d).strftime("%a %d %b")}" data-a="{inr(ph)}" '
                      f'data-b="{inr(wb)}" data-c="{inr(ph+wb)}"/>')
            if i % every == 0 or i == n - 1:
                ticks2 += (f'<text class="ax" x="{xb(i):.1f}" y="{H2-B2+12}" text-anchor="middle">'
                           f'{pd.Timestamp(d).strftime("%d %b")}</text>')
            if collect:
                tvf.append([pd.Timestamp(d).strftime("%a %d %b"), inr(ph), inr(wb), inr(ph + wb)])
        return f'<svg viewBox="0 0 {W2} {H2}" role="img">{g2}{bars2}{ticks2}</svg>'

    fwd_w = fwd_svg(1240, 186, 58, 14, 20, 26, 24, 4, collect=True)
    fwd_n = fwd_svg(384, 196, 48, 8, 20, 24, 9, 7, occ_label=False)

    # forward table: horizons as columns, stores as rows, in two sections
    m_end = (pd.Timestamp(D) + pd.offsets.MonthEnd(0)).date()
    rest_of_month = [d for d in days_f if d <= m_end]

    def horizon(sid, k, members=None):
        f_ = fw[fw.date.isin(days_f[:k] if k else rest_of_month)]
        n = k or max(len(rest_of_month), 1)
        past = atd[(atd.grain_level == "store") & (atd.date > D - day(n)) & (atd.date <= D)]
        if sid == "ALL":
            pass
        elif members is not None:                 # a subtotal over a named set
            f_ = f_[f_.store_id.isin(members)]
            past = past[past.store_id.isin(members)]
        else:
            f_ = f_[f_.store_id == sid]
            past = past[past.store_id == sid]
        e, p = float(f_.forecast_net_sales_inr.sum()), float(past.net_sales_inr.sum())
        return {"exp": e, "chg": ((e / p - 1) * 100) if p else None, "pd": e / n, "n": n}

    shops = [s for s in sto[sto.is_current].store_id if stype.get(s) == "physical"
             and s in set(fw.store_id)]
    shops = sorted(shops, key=lambda s: -horizon(s, 28)["exp"])
    FROWS, FDATA = {}, {}
    # A collapsed section that shows nothing is a section you have to open to
    # learn whether it was worth opening. So the retail block carries its own
    # subtotal as the pinned row: closed, you get the stores' total; open, you
    # get the total and then the stores.
    members = [("web", "Website", "one store, its own forecast", "")] + \
              [("STORES", "All retail stores", f"{len(shops)} stores", "sub")] + \
              [(s, names.get(s, s), "", "") for s in shops] + \
              [("ALL", "Everything", "website and stores", "tot")]
    for mk, lab, note, cls in members:
        FROWS[mk] = dict(label=lab, note=note, cls=cls, days=1)
    for k, lab in ((1, "h1"), (7, "h7"), (28, "h28"), (0, "hm")):
        FDATA[lab] = {mk: horizon(mk, k, shops if mk == "STORES" else None)
                      for mk, *_ in members}
    # The trailing comparison window is named on the card. "Next 7 days -31%"
    # reads like a collapse until you can see that the seven days it is measured
    # against contain Friendship Day.
    winlab = {"h1": "",
              "hm": f'<div class="sub2">{len(rest_of_month)} days to month end</div>'}
    for k, lab in ((7, "h7"), (28, "h28")):
        winlab[lab] = (f'<div class="sub2">vs {pd.Timestamp(D - day(k-1)).strftime("%d %b")}'
                       f'–{pd.Timestamp(D).strftime("%d %b")}</div>')
    PAY_FWD = {"rows": FROWS, "win": winlab,
               "sections": [["", ["web"], ""],
                            ["Retail stores", ["STORES"] + [s for s in shops], "",
                             ["STORES"]],
                            ["", ["ALL"], ""]],
               "data": FDATA}

    t_fwd = tile(
        "What is coming",
        f"The next 28 days of expected sales, day by day, retail stores and website stacked. Raksha "
        f"Bandhan falls on 28 August, so the build-up starts mid-month — that is the ramp on "
        f"the right, not a model artefact.",
        f'<div class="chartwrap viz"><div class="cvW">{fwd_w}</div><div class="cvN">{fwd_n}</div></div>'
        '<div class="legend2"><span><i style="background:var(--s1)"></i>Retail stores</span>'
        '<span><i style="background:var(--s2)"></i>Website</span></div>'
        '<div class="sc" id="gFwd"></div>'
        + table_view(["Day", "Retail stores", "Website", "Total"], tvf),
        "Any store expected to grow less than the network into Rakhi is either under-allocated "
        "on the range, or was under-allocated last year and the model has learned it. Check "
        "which — one is fixable this week.",
        legend='<span>The forecast is produced once at store × SKU × day; every level here is '
               'a sum of that grain, so the stores add to the total by construction.</span>'
               '<span><b>vs past</b> under each number compares that horizon with the same '
               'number of days just gone — the next 7 against the last 7, the next 28 against '
               'the last 28, tomorrow against yesterday. The window is named once here rather '
               'than repeated in every cell; the exact dates are in the column heading.</span>',
        pulse="Weekly review")

    JS = GRID_JS + """
var PAY_FWD=__FWD__;
/* One column per horizon. The change against the same span just gone is stacked
   UNDER the number — the house cell shape — instead of doubling the table's
   width with a percentage column of its own. */
var HZ=[{k:'h1',label:'Tomorrow'},{k:'h7',label:'Next 7 days'},
        {k:'h28',label:'Next 28 days'},{k:'hm',label:'Rest of August'}];
HZ.forEach(function(h){h.label=h.label+(PAY_FWD.win[h.k]||'');});
function fcell(rk,h,m){
 var o=PAY_FWD.data[h][rk]; if(!o) return {};
 var has=!(o.chg===null||o.chg===undefined);
 return {v:inr(o.exp), s:(has?pc(o.chg)+' vs past':''),
         c:has?dcls(o.chg):''};
}
grid(document.getElementById('gFwd'), PAY_FWD, HZ,
     [{k:'exp',label:'Expected'}], fcell, {firstCol:'Store'});

var tip=document.createElement('div'); tip.id='tip'; document.body.appendChild(tip);
document.addEventListener('mouseover',function(e){
 var h=e.target.closest('.hit'); if(!h){tip.style.opacity=0;return;}
 var d=h.dataset, s='<b>'+d.t+'</b>';
 if(d.c!==undefined) s+='<br>Retail stores '+d.a+'<br>Website '+d.b+'<br>Total <b>'+d.c+'</b>';
 else s+='<br>'+d.a+'<br><span style="color:var(--mut2)">'+d.b+'</span>';
 tip.innerHTML=s; tip.style.opacity=1;});
document.addEventListener('mousemove',function(e){
 tip.style.left=Math.min(e.clientX+14,innerWidth-190)+'px';
 tip.style.top=(e.clientY-10)+'px';});
""".replace("__FWD__", json.dumps(PAY_FWD, default=str))

    return (t_hours + t_dow + t_fwd, JS, VIZ_CSS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out"); ap.add_argument("--dest", default="boards")
    a = ap.parse_args(); out, dest = Path(a.out), Path(a.dest); dest.mkdir(exist_ok=True)
    body, JS, _ = build_cards(out)
    html = page("Charts — lab",
                "The three cards that read better as pictures. No dual axes: where two series "
                "differ in size by an order of magnitude they get two panels, not two scales. "
                "Every chart has a table view underneath.",
                "", body, JS, "Sunday 9 August 2026.")
    html = html.replace("<style>", "<style>" + VIZ_CSS, 1)
    p = dest / "lab_charts.html"
    p.write_text(html)
    print(f"wrote {p} ({len(html):,} bytes)")


if __name__ == "__main__":
    main()
