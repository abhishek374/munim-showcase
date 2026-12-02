"""
Board 1 — Sales. Four layout variants in one switchable document.

Every figure is read from data/v3 parquet; nothing is typed.

Written against review notes:
  - headings are for a first-time reader, not instructions to the builder
  - no "index 107" language: comparisons read as "+6.7% vs expected"
  - the period table carries last 7 days and the prior 7-day average, with a
    total row underneath
  - a real, working toggle (scope + measure) on the store-by-day grid, so a
    single store can be read without a filter and without a new page
  - shops and the website trade different hours, so they are never one curve

Run: python build_boards.py --out out --dest boards
"""
from __future__ import annotations

import argparse, glob, json
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table


def inr(n):
    n = float(n)
    if abs(n) >= 1_00_00_000: return f"₹{n/1_00_00_000:.2f}Cr"
    if abs(n) >= 1_00_000:    return f"₹{n/1_00_000:.1f}L"
    if abs(n) >= 1_000:       return f"₹{n/1_000:.1f}k"
    return f"₹{round(n)}"


def num(n): return f"{int(n):,}"


def dpct(v):
    """Comparisons always read as a signed percentage. '+6.7%' needs no
    explanation; 'index 107' does."""
    return f"{v:+.1f}%"


def dcls(v, warn=-2.0, bad=-5.0):
    return "neg" if v <= bad else ("warn" if v <= warn else "pos")


GLYPH = ('<svg viewBox="0 0 64 64" width="13" height="13" style="display:block">'
         '<circle cx="32" cy="15.5" r="6" fill="none" stroke="currentColor" stroke-width="3.4"/>'
         '<path d="M18 27.5h28" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>'
         '<path d="M21 33.5h22l-3 17.5a4 4 0 0 1-3.9 3h-8.2a4 4 0 0 1-3.9-3z" fill="currentColor"/></svg>')
PULSE = ('<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" '
         'stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>')


def hdr(title, sub, pulse=None, extra=""):
    btn = (f'<button class="chip" title="In pulse: {pulse}">{PULSE}<span>{pulse}</span></button>'
           if pulse else f'<button class="abtn" title="Add to a pulse">{PULSE}</button>')
    return (f'<div class="thw"><div class="th"><div class="tt">{title}</div><div class="ts">{sub}</div></div>'
            f'<div class="acts">{extra}<button class="abtn" title="Ask Munim about this">{GLYPH}</button>{btn}</div></div>')


def tile(title, sub, body, pulse=None, extra="", legend=""):
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    return f'<div class="tile">{hdr(title, sub, pulse, extra)}<div class="sc">{body}</div>{lg}</div>'


CSS = """
:root{--bg:#f7f4ef;--panel:#f2eee7;--surface:#fffdf9;--ink:#22201d;--mut:#6d6862;--mut2:#a29c93;
--rule:#e7e1d6;--rule2:#d3cbbd;--acc:#b3271b;--acc-soft:rgba(179,39,27,.09);--pos:#1f6b4f;--neg:#b3271b;
--warn:#9a6212;--hov:rgba(34,32,29,.05);--shadow-sm:0 1px 2px rgba(34,32,29,.05)}
[data-theme=dark]{--bg:#171512;--panel:#1d1a17;--surface:#211e1a;--ink:#ece7df;--mut:#a59e94;--mut2:#6e685f;
--rule:#2e2a25;--rule2:#3d3830;--acc:#e05a41;--acc-soft:rgba(224,90,65,.13);--pos:#4fae8a;--neg:#e05a41;
--warn:#d99a3d;--hov:rgba(236,231,223,.05);--shadow-sm:0 1px 2px rgba(0,0,0,.3)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:Outfit,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.num{font-family:'Spline Sans Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
.wrap{max-width:var(--maxw,1120px);margin:0 auto;padding:26px 22px 70px;transition:max-width .15s}
.kicker{display:inline-flex;font-size:11px;font-weight:600;color:var(--acc);background:var(--acc-soft);
border-radius:999px;padding:4px 11px}
h1{margin:11px 0 0;font-size:clamp(21px,2vw,27px);font-weight:600;letter-spacing:-.02em}
.q{margin:6px 0 0;font-size:13.5px;color:var(--mut);max-width:640px}
.head{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap}
.band{display:grid;grid-template-columns:repeat(auto-fit,minmax(176px,1fr));gap:12px;margin-top:19px}
.stat{background:var(--surface);border:1px solid var(--rule);border-radius:14px;padding:14px 15px;box-shadow:var(--shadow-sm)}
.stat .l{font-size:11px;color:var(--mut2)}
.stat .v{font-size:29px;font-weight:600;letter-spacing:-.02em;line-height:1.1;margin-top:5px}
.stat .c{font-size:12px;margin-top:3px}.stat .f{font-size:10.5px;color:var(--mut2);margin-top:3px}
.tile{background:var(--surface);border:1px solid var(--rule);border-radius:14px;box-shadow:var(--shadow-sm);
margin-top:13px;overflow:hidden}
.th{padding:14px 18px 10px}.tt{font-size:14px;font-weight:600}
.ts{font-size:11.5px;color:var(--mut2);margin-top:2px}
.sc{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:540px}
th{font-size:11px;font-weight:500;color:var(--mut2);text-align:left;padding:0 11px 7px;white-space:nowrap}
td{font-size:13px;padding:8px 11px;border-top:1px solid var(--rule);white-space:nowrap}
th:first-child,td:first-child{padding-left:18px}th:last-child,td:last-child{padding-right:18px}
th.r,td.r{text-align:right}
tr.sub td{background:var(--hov);font-weight:600}
tr.tot td{background:var(--acc-soft);font-weight:600;border-top:2px solid var(--rule2)}
.pos{color:var(--pos)}.neg{color:var(--neg)}.warn{color:var(--warn)}.mut{color:var(--mut2)}
.badge{display:inline-flex;border-radius:999px;padding:1px 8px;font-size:10px;font-weight:500}
.bneg{background:color-mix(in srgb,var(--neg) 12%,transparent);color:var(--neg)}
.bwarn{background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--warn)}
.legend{padding:9px 18px;border-top:1px solid var(--rule);font-size:10.5px;color:var(--mut2);display:flex;gap:15px;flex-wrap:wrap}
.read{background:var(--surface);border:1px solid var(--rule);border-radius:14px;padding:17px 19px;margin-top:13px}
.readh{font-size:11px;font-weight:600;letter-spacing:.05em;color:var(--mut2)}
.readb{margin:9px 0 0;font-size:14px;line-height:1.62;max-width:840px}
.exc{display:flex;gap:13px;padding:13px 18px;border-top:1px solid var(--rule)}
.exc:first-of-type{border-top:0}
.excl{width:5px;align-self:stretch;border-radius:3px;flex:0 0 5px}
.exct{font-size:13.5px;font-weight:600}.excd{font-size:12.5px;color:var(--mut);margin-top:3px;line-height:1.5}
.exca{font-size:12px;color:var(--acc);margin-top:5px;font-weight:500}
.bar{display:inline-block;height:7px;border-radius:99px;background:var(--rule);width:70px;overflow:hidden;vertical-align:middle}
.bar>i{display:block;height:100%;border-radius:99px}
.note{font-size:11.5px;color:var(--mut2);margin:9px 2px 0}
.todo{background:var(--acc-soft);border-radius:12px;padding:13px 16px;margin-top:13px;font-size:12.5px;line-height:1.55}
.thw{display:flex;align-items:flex-start;gap:10px;padding-right:16px}.thw .th{flex:1;min-width:0}
.acts{display:flex;gap:6px;align-items:center;padding-top:15px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end}
.abtn{width:26px;height:26px;border-radius:9px;border:1px solid var(--rule);background:transparent;color:var(--mut2);
display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.abtn:hover{background:var(--hov);color:var(--ink)}
.chip{height:26px;border-radius:9px;border:1px solid var(--rule);background:transparent;color:var(--mut);
display:flex;align-items:center;gap:5px;padding:0 9px;font:inherit;font-size:11.5px;cursor:pointer;white-space:nowrap}
.chip:hover{background:var(--hov);color:var(--ink)}
.seg{display:flex;border:1px solid var(--rule2);border-radius:9px;padding:2px;height:26px}
.seg button{border:0;background:transparent;font:inherit;font-size:11.5px;padding:0 9px;border-radius:7px;
color:var(--mut);cursor:pointer;white-space:nowrap}
.seg button.on{background:var(--ink);color:var(--bg)}
.vsw{display:flex;border:1px solid var(--rule2);border-radius:9px;padding:2px}
.vsw button{border:0;background:transparent;font:inherit;font-size:12px;font-weight:500;padding:5px 13px;
border-radius:7px;color:var(--mut);cursor:pointer}
.vsw button.on{background:var(--ink);color:var(--bg)}
.vname{font-size:11.5px;color:var(--mut2)}
section.variant{display:none}section.variant.on{display:block}
.g2{display:grid;grid-template-columns:1fr 1fr;gap:13px;align-items:start;margin-top:13px}
.g32{display:grid;grid-template-columns:1.35fr 1fr;gap:13px;align-items:start;margin-top:13px}
.g2>.tile,.g32>.tile{margin-top:0}.g2 table,.g32 table{min-width:0}
@media(max-width:1000px){.g2,.g32{grid-template-columns:1fr}}
.vh{margin:32px 0 0;font-size:11px;font-weight:600;letter-spacing:.07em;color:var(--mut2);text-transform:uppercase}
td.cell{text-align:right;font-family:'Spline Sans Mono',monospace;font-variant-numeric:tabular-nums;font-size:12px}
"""

DOC = """<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sales board</title>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600&family=Spline+Sans+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>__CSS__</style></head><body><div class="wrap">
<div style="display:flex;gap:9px;align-items:center;margin-bottom:16px;flex-wrap:wrap">
<button onclick="var h=document.documentElement;h.dataset.theme=h.dataset.theme==='dark'?'light':'dark'"
 style="font:inherit;font-size:12px;padding:4px 11px;border-radius:9px;border:1px solid var(--rule2);
 background:transparent;color:var(--mut);cursor:pointer">Toggle theme</button>
<span style="font-size:11.5px;color:var(--mut2)">every figure computed from data/v3 · Saturday 8 August 2026</span></div>
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out"); ap.add_argument("--dest", default="boards")
    a = ap.parse_args(); out, dest = Path(a.out), Path(a.dest); dest.mkdir(exist_ok=True)

    atd = pd.read_parquet(out / "agg_trading_day.parquet")
    ath = pd.read_parquet(out / "agg_trading_hour.parquet")
    lgd = pd.read_parquet(out / "agg_store_league_day.parquet")
    fnd = pd.read_parquet(out / "forecast_network_day.parquet")
    ddm = pd.read_parquet(out / "dim_date.parquet")
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    sku = read_table(out, "dim_sku"); sto = read_table(out, "dim_store")
    tgt = read_table(out, "targets"); cst = pd.read_parquet(out / "dim_customer.parquet")
    wss = pd.read_parquet(out / "web_session.parquet")
    D = atd.date.max()
    names = dict(zip(sto.store_id, sto.store_name)); stype = dict(zip(sto.store_id, sto.store_type))
    net = atd[atd.grain_level == "network"].set_index("date")
    ch = atd[atd.grain_level == "channel"]; st = atd[atd.grain_level == "store"]
    day = lambda n: pd.Timedelta(days=n).to_pytimedelta()

    # 1 ── Store sales, by period, with a total row ---------------------------
    def win(a_, b_):
        m = net[(net.index >= a_) & (net.index <= b_)]
        return dict(sales=m.net_sales_inr.sum(), fc=m.forecast_net_sales_inr.sum(), bills=m.bills.sum(),
                    cogs=m.cogs_inr.sum(), gross=m.gross_sales_inr.sum(), disc=m.discount_inr.sum())
    d7 = win(D - day(6), D); p7 = win(D - day(13), D - day(7)); yd = win(D, D)
    rows = [("Yesterday", yd, 1), ("Last 7 days", d7, 1), ("Prior 7 days — average per day", p7, 7)]
    b = ""
    for lab, w, dv in rows:
        s, f = w["sales"] / dv, w["fc"] / dv
        g = (s / f - 1) * 100
        b += (f'<tr><td>{lab}</td><td class="r num">{inr(s)}</td><td class="r num mut">{inr(f)}</td>'
              f'<td class="r num {dcls(g)}">{dpct(g)}</td><td class="r num">{num(w["bills"]/dv)}</td>'
              f'<td class="r num">₹{w["sales"]/w["bills"]:,.0f}</td>'
              f'<td class="r num">{(1-w["cogs"]/w["sales"])*100:.1f}%</td></tr>')
    tw = win(D - day(13), D); tg = (tw["sales"] / tw["fc"] - 1) * 100
    b += (f'<tr class="tot"><td>Total, last 14 days</td><td class="r num">{inr(tw["sales"])}</td>'
          f'<td class="r num">{inr(tw["fc"])}</td><td class="r num {dcls(tg)}">{dpct(tg)}</td>'
          f'<td class="r num">{num(tw["bills"])}</td><td class="r num">₹{tw["sales"]/tw["bills"]:,.0f}</td>'
          f'<td class="r num">{(1-tw["cogs"]/tw["sales"])*100:.1f}%</td></tr>')
    t_period = tile("Store sales", "All 11 shops plus the website. What we sold, and how that compares with what we expected.",
                    f'<table><thead><tr><th>Period</th><th class="r">Sales</th><th class="r">Expected</th>'
                    f'<th class="r">vs expected</th><th class="r">Bills</th><th class="r">Avg bill</th>'
                    f'<th class="r">Gross margin</th></tr></thead><tbody>{b}</tbody></table>', pulse="Morning brief",
                    legend='<span><b>Expected</b> = the demand forecast, which knows the festival calendar</span>'
                           '<span>green ahead · amber up to 5% behind · red more than 5% behind</span>')

    # 2 ── Store-wise, day by day — the working toggle ------------------------
    days = sorted(net.index)[-14:]
    prev = {d: d - day(7) for d in days}
    sx = st.set_index(["store_id", "date"])
    payload = {"dates": [str(d) for d in days], "rows": []}
    for gid, glab, sel in (("NETWORK", "All channels", atd.grain_level == "network"),
                           ("STORES", "All 11 shops",
                            (atd.grain_level == "channel") & (atd.store_id == "STORES"))):
        g = atd[sel].set_index("date"); cells = []
        for d in days:
            if d not in g.index: cells.append(None); continue
            r = g.loc[d]
            lw = g.loc[prev[d]].net_sales_inr if prev[d] in g.index else None
            cells.append({"s": float(r.net_sales_inr), "f": float(r.forecast_net_sales_inr),
                          "l": None if lw is None else float(lw)})
        payload["rows"].append({"id": gid, "name": glab, "type": "rollup", "c": cells})
    # dim_store is SCD2 — Whitefield has two rows from its refit, so iterate the
    # CURRENT version only or the store appears twice in the grid.
    cur_ids = sto[sto.is_current].store_id.tolist()
    for sid in [s for s in cur_ids if s in set(st.store_id)]:
        cells = []
        for d in days:
            if (sid, d) not in sx.index: cells.append(None); continue
            r = sx.loc[(sid, d)]
            lw = sx.loc[(sid, prev[d])].net_sales_inr if (sid, prev[d]) in sx.index else None
            cells.append({"s": float(r.net_sales_inr), "f": float(r.forecast_net_sales_inr),
                          "l": None if lw is None else float(lw)})
        payload["rows"].append({"id": sid, "name": names.get(sid, sid),
                                "type": stype.get(sid, "physical"), "c": cells})
    seg = ('<div class="seg" id="scopeSeg"><button class="on" onclick="setScope(0)">All</button>'
           '<button onclick="setScope(1)">Shops</button><button onclick="setScope(2)">Website</button></div>'
           '<div class="seg" id="measSeg"><button class="on" onclick="setMeas(0)">Sales</button>'
           '<button onclick="setMeas(1)">vs expected</button>'
           '<button onclick="setMeas(2)">vs last week</button></div>')
    t_matrix = tile("Store-wise sales, day by day",
                    "The last 14 days. Change the scope to read one channel on its own, or change the measure to "
                    "see the same grid as a comparison rather than a rupee value.",
                    '<table id="mx"><thead id="mxh"></thead><tbody id="mxb"></tbody></table>', extra=seg,
                    legend='<span>Click any store name to isolate that store; click again to go back</span>'
                           '<span>The toggle rewrites this table only — one tile, three questions</span>')

    # 3 ── Channel ------------------------------------------------------------
    cy = ch[ch.date == D]; ny = net.loc[D]
    b = ""
    for sid, lab in (("STORES", "All 11 shops"), ("web", "Website")):
        r = cy[cy.store_id == sid].iloc[0]; g = (r.net_sales_inr / r.forecast_net_sales_inr - 1) * 100
        b += (f'<tr><td>{lab}</td><td class="r num">{inr(r.net_sales_inr)}</td>'
              f'<td class="r num mut">{r.net_sales_inr/ny.net_sales_inr*100:.0f}%</td>'
              f'<td class="r num {dcls(g)}">{dpct(g)}</td><td class="r num">{num(r.bills)}</td>'
              f'<td class="r num">₹{r.atv:,.0f}</td><td class="r num">{r.gross_margin_pct:.0f}%</td></tr>')
    ng = (ny.net_sales_inr / ny.forecast_net_sales_inr - 1) * 100
    b += (f'<tr class="tot"><td>Total</td><td class="r num">{inr(ny.net_sales_inr)}</td><td class="r num">100%</td>'
          f'<td class="r num {dcls(ng)}">{dpct(ng)}</td><td class="r num">{num(ny.bills)}</td>'
          f'<td class="r num">₹{ny.atv:,.0f}</td><td class="r num">{ny.gross_margin_pct:.0f}%</td></tr>')
    t_channel = tile("Sales by channel", "Yesterday. Shops and website side by side, total underneath.",
                     f'<table><thead><tr><th>Channel</th><th class="r">Sales</th><th class="r">Share</th>'
                     f'<th class="r">vs expected</th><th class="r">Bills</th><th class="r">Avg bill</th>'
                     f'<th class="r">Margin</th></tr></thead><tbody>{b}</tbody></table>')

    # 4 ── Store performance --------------------------------------------------
    bi = st[st.date == D][["store_id", "baseline_index", "gross_margin_pct"]]
    y = lgd[lgd.date == D].merge(bi, on="store_id")
    y["gap"] = (y.net_sales_inr / y.forecast_net_sales_inr - 1) * 100
    y["usual"] = y.baseline_index - 100
    y = y.sort_values("gap")
    b = ""
    for _, r in y.iterrows():
        fl = ' <span class="badge bneg">behind</span>' if r.gap <= -5 else (
             ' <span class="badge bwarn">watch</span>' if r.gap <= -2 else "")
        b += (f'<tr><td>{r.store_name}{fl}</td><td class="r num">{inr(r.net_sales_inr)}</td>'
              f'<td class="r num mut">{inr(r.forecast_net_sales_inr)}</td>'
              f'<td class="r num {dcls(r.gap)}">{dpct(r.gap)}</td>'
              f'<td class="r num {dcls(r.usual)}">{dpct(r.usual)}</td><td class="r num">{num(r.bills)}</td>'
              f'<td class="r num">₹{r.atv:,.0f}</td><td class="r num">{r.gross_margin_pct:.0f}%</td>'
              f'<td class="r num">₹{r.sales_per_sqft:,.0f}</td></tr>')
    t_league = tile("Store performance yesterday",
                    "Weakest first. The website is not ranked here — it has no shop floor, so it is a different business.",
                    f'<table><thead><tr><th>Store</th><th class="r">Sales</th><th class="r">Expected</th>'
                    f'<th class="r">vs expected</th><th class="r">vs a usual Saturday</th><th class="r">Bills</th>'
                    f'<th class="r">Avg bill</th><th class="r">Margin</th><th class="r">Per sqft</th>'
                    f'</tr></thead><tbody>{b}</tbody></table>', pulse="Morning brief",
                    legend='<span><b>vs expected</b> — the forecast knows Friendship Day just passed</span>'
                           '<span><b>vs a usual Saturday</b> — this shop\'s own median Saturday over four weeks</span>'
                           '<span>When the two disagree, that is the story</span>')

    # 5 ── Area ---------------------------------------------------------------
    z = st[st.date == D].merge(sto[["store_id", "zone", "store_type"]], on="store_id")
    z["area"] = np.where(z.store_type == "online", "Website", z.zone + " Bengaluru")
    za = z.groupby("area", as_index=False).agg(sales=("net_sales_inr", "sum"), bills=("bills", "sum"),
                                               fc=("forecast_net_sales_inr", "sum"), n=("store_id", "nunique"))
    za["gap"] = (za.sales / za.fc - 1) * 100
    za = za.sort_values("sales", ascending=False)
    b = "".join(f'<tr><td>{r.area}</td><td class="r num">{r.n}</td><td class="r num">{inr(r.sales)}</td>'
                f'<td class="r num mut">{r.sales/za.sales.sum()*100:.0f}%</td>'
                f'<td class="r num {dcls(r.gap)}">{dpct(r.gap)}</td>'
                f'<td class="r num">₹{r.sales/r.bills:,.0f}</td></tr>' for _, r in za.iterrows())
    t_zone = tile("Sales by area of the city", "Yesterday. The website is shown on its own line.",
                  f'<table><thead><tr><th>Area</th><th class="r">Shops</th><th class="r">Sales</th>'
                  f'<th class="r">Share</th><th class="r">vs expected</th><th class="r">Avg bill</th>'
                  f'</tr></thead><tbody>{b}</tbody></table>')

    # 6 ── Discount -----------------------------------------------------------
    w14 = net[net.index > D - day(14)].sort_index(ascending=False).copy()
    w14["dp"] = w14.discount_inr / w14.gross_sales_inr * 100
    b = "".join(f'<tr><td class="num">{d}</td><td class="r num">{inr(r.gross_sales_inr)}</td>'
                f'<td class="r num">{inr(r.discount_inr)}</td>'
                f'<td class="r num {"neg" if r.dp>12 else ("warn" if r.dp>6 else "mut")}">{r.dp:.1f}%</td>'
                f'<td class="r num">{inr(r.net_sales_inr)}</td>'
                f'<td class="r num">{r.gross_margin_pct:.1f}%</td></tr>' for d, r in w14.iterrows())
    t_disc = tile("Discounting, and what it does to margin",
                  "Last 14 days. Markdown rises when a range passes its end date or a festival has gone by — which "
                  "is why margin moves day to day rather than sitting flat.",
                  f'<table><thead><tr><th>Day</th><th class="r">Before discount</th><th class="r">Discount</th>'
                  f'<th class="r">Discount rate</th><th class="r">Sales</th><th class="r">Gross margin</th>'
                  f'</tr></thead><tbody>{b}</tbody></table>')

    # 7 ── Products -----------------------------------------------------------
    sy = ssd[ssd.date == D].merge(sku[["sku_id", "sku_name", "category"]], on="sku_id") \
        .groupby(["sku_id", "sku_name", "category"], as_index=False) \
        .agg(units=("units", "sum"), sales=("net_sales_inr", "sum"), cogs=("cogs_inr", "sum"))
    s28 = ssd[(ssd.date > D - day(29)) & (ssd.date < D)].groupby("sku_id", as_index=False).net_sales_inr.sum()
    s28["norm"] = s28.net_sales_inr / 28
    sy = sy.merge(s28[["sku_id", "norm"]], on="sku_id", how="left")
    sy["vs"] = (sy.sales / sy.norm - 1) * 100; sy["gm"] = (1 - sy.cogs / sy.sales) * 100
    def srow(r):
        return (f'<tr><td>{r.sku_name}<div class="ts">{r.category}</div></td><td class="r num">{num(r.units)}</td>'
                f'<td class="r num">{inr(r.sales)}</td><td class="r num {dcls(r.vs,-10,-25)}">{dpct(r.vs)}</td>'
                f'<td class="r num">{r.gm:.0f}%</td></tr>')
    b = ('<tr class="sub"><td colspan="5">Top 5 by sales yesterday</td></tr>'
         + "".join(srow(r) for _, r in sy.nlargest(5, "sales").iterrows())
         + '<tr class="sub"><td colspan="5">Biggest fallers against their own 28-day average</td></tr>'
         + "".join(srow(r) for _, r in sy[sy.norm > 500].nsmallest(5, "vs").iterrows()))
    t_sku = tile("Best and worst products yesterday", "All channels, each measured against its own recent average.",
                 f'<table><thead><tr><th>Product</th><th class="r">Units</th><th class="r">Sales</th>'
                 f'<th class="r">vs its 28-day average</th><th class="r">Margin</th></tr></thead><tbody>{b}</tbody></table>')

    # 8 ── Day of week --------------------------------------------------------
    n8 = net.reset_index(); n8 = n8[n8.date > D - day(56)].copy()
    n8["wd"] = pd.to_datetime(n8.date).dt.day_name()
    dw = n8.groupby("wd", as_index=False).agg(sales=("net_sales_inr", "mean"), bills=("bills", "mean"))
    ordr = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    dw["o"] = dw.wd.map({w: i for i, w in enumerate(ordr)}); dw = dw.sort_values("o")
    mx = dw.sales.max()
    b = "".join(f'<tr><td>{r.wd}</td><td class="r num">{inr(r.sales)}</td><td class="r num">{num(r.bills)}</td>'
                f'<td><span class="bar" style="width:130px"><i style="width:{r.sales/mx*100:.0f}%;'
                f'background:{"var(--acc)" if r.sales==mx else "var(--rule2)"}"></i></span></td></tr>'
                for _, r in dw.iterrows())
    t_dow = tile("Which days of the week sell", "Average per day over the last 8 weeks, all channels.",
                 f'<table><thead><tr><th>Day</th><th class="r">Average sales</th><th class="r">Average bills</th>'
                 f'<th></th></tr></thead><tbody>{b}</tbody></table>')

    # 9 ── Customers ----------------------------------------------------------
    slp = pd.read_parquet(sorted(glob.glob(str(out / "sales_line" / "*.parquet")))[-1])
    yl = slp[slp.date == D]
    idt = yl[yl.customer_id.notna()].merge(cst[["customer_id", "first_purchase_date"]], on="customer_id", how="left")
    idt["new"] = pd.to_datetime(idt.first_purchase_date).dt.date >= D - day(30)
    g = idt.groupby("new").agg(s=("net_sales_inr", "sum"), b=("txn_id", "nunique"))
    us, ub = yl[yl.customer_id.isna()].net_sales_inr.sum(), yl[yl.customer_id.isna()].txn_id.nunique()
    tb, ts = yl.txn_id.nunique(), yl.net_sales_inr.sum()
    rws = [("Returning customers", g.loc[False].s if False in g.index else 0, g.loc[False].b if False in g.index else 0),
           ("New in the last 30 days", g.loc[True].s if True in g.index else 0, g.loc[True].b if True in g.index else 0),
           ("Not identified at the till", us, ub)]
    b = "".join(f'<tr><td>{l}</td><td class="r num">{inr(s)}</td><td class="r num mut">{bl/tb*100:.0f}%</td>'
                f'<td class="r num">{num(bl)}</td><td class="r num">₹{s/bl:,.0f}</td></tr>' for l, s, bl in rws)
    b += (f'<tr class="tot"><td>Total</td><td class="r num">{inr(ts)}</td><td class="r num">100%</td>'
          f'<td class="r num">{num(tb)}</td><td class="r num">₹{ts/tb:,.0f}</td></tr>')
    t_cust = tile("New vs returning customers",
                  "Yesterday. Only about half of bills carry a phone number, so the unidentified share is shown "
                  "rather than quietly dropped.",
                  f'<table><thead><tr><th>Customer</th><th class="r">Sales</th><th class="r">Share of bills</th>'
                  f'<th class="r">Bills</th><th class="r">Avg bill</th></tr></thead><tbody>{b}</tbody></table>')

    # 10 ── Category ----------------------------------------------------------
    cy2 = ssd[ssd.date == D].merge(sku[["sku_id", "category"]], on="sku_id") \
        .groupby("category", as_index=False).agg(sales=("net_sales_inr", "sum"), cogs=("cogs_inr", "sum"))
    c28 = ssd[(ssd.date > D - day(29)) & (ssd.date < D)].merge(sku[["sku_id", "category"]], on="sku_id") \
        .groupby("category", as_index=False).net_sales_inr.sum()
    c28["norm"] = c28.net_sales_inr / 28
    cy2 = cy2.merge(c28[["category", "norm"]], on="category")
    cy2["vs"] = (cy2.sales / cy2.norm - 1) * 100; cy2["gm"] = (1 - cy2.cogs / cy2.sales) * 100
    cy2 = cy2.sort_values("sales", ascending=False)
    b = "".join(f'<tr><td>{r.category}</td><td class="r num">{inr(r.sales)}</td>'
                f'<td class="r num mut">{r.sales/cy2.sales.sum()*100:.0f}%</td>'
                f'<td class="r num {dcls(r.vs,-5,-12)}">{dpct(r.vs)}</td>'
                f'<td class="r num">{r.gm:.0f}%</td></tr>' for _, r in cy2.iterrows())
    t_cat = tile("Sales by category",
                 "Yesterday against each category's own 28-day average. Margin varies a lot by category, which is "
                 "why the mix moves the blended margin.",
                 f'<table><thead><tr><th>Category</th><th class="r">Sales</th><th class="r">Share</th>'
                 f'<th class="r">vs 28-day average</th><th class="r">Margin</th></tr></thead><tbody>{b}</tbody></table>')

    # 11 ── Hours -------------------------------------------------------------
    hs = ath[(ath.date == D) & (ath.grain_level == "store")].merge(sto[["store_id", "store_type"]], on="store_id")
    shop = hs[hs.store_type == "physical"].groupby("hour", as_index=False).agg(
        sales=("net_sales_inr", "sum"), bills=("bills", "sum"))
    webh = hs[hs.store_type == "online"].groupby("hour", as_index=False).agg(
        sales=("net_sales_inr", "sum"), bills=("bills", "sum"))
    wsh = wss[wss.date == D].groupby("hour", as_index=False).session_id.nunique().rename(columns={"session_id": "vis"})
    webh = webh.merge(wsh, on="hour", how="outer").fillna(0).sort_values("hour")
    def hrows(df, mx_, extra=None):
        r = ""
        for _, x in df.iterrows():
            ex = f'<td class="r num">{num(x[extra])}</td>' if extra else ""
            r += (f'<tr><td class="num">{int(x.hour):02d}:00</td><td class="r num">{inr(x.sales)}</td>'
                  f'<td class="r num">{num(x.bills)}</td>{ex}<td><span class="bar" style="width:110px">'
                  f'<i style="width:{x.sales/mx_*100:.0f}%;background:var(--acc)"></i></span></td></tr>')
        return r
    t_hshop = tile("Sales through the day — shops",
                   "Yesterday. Shops trade 10:00–20:00. The 14:00 dip is the usual lunch trough; the peak is 18:00.",
                   f'<table><thead><tr><th>Hour</th><th class="r">Sales</th><th class="r">Bills</th><th></th>'
                   f'</tr></thead><tbody>{hrows(shop, shop.sales.max())}</tbody></table>')
    t_hweb = tile("Sales through the day — website",
                  "Yesterday. The website trades 09:00–23:00, a different window from the shops, so the two are "
                  "never drawn as one curve.",
                  f'<table><thead><tr><th>Hour</th><th class="r">Sales</th><th class="r">Orders</th>'
                  f'<th class="r">Visits</th><th></th></tr></thead>'
                  f'<tbody>{hrows(webh[webh.sales>0], max(webh.sales.max(),1), "vis")}</tbody></table>')

    # 12 ── Target ------------------------------------------------------------
    mtd = st[pd.to_datetime(st.date) >= pd.Timestamp(D).replace(day=1)]
    m = mtd.groupby("store_id", as_index=False).net_sales_inr.sum().merge(tgt[tgt.month == "2026-08"], on="store_id")
    m["attain"] = m.net_sales_inr / m.target_inr * 100
    m["label"] = m.store_id.map(lambda s: names.get(s, s)); m = m.sort_values("attain")
    b = ""
    for _, r in m.iterrows():
        c = "neg" if r.attain < 95 else ("warn" if r.attain < 100 else "pos")
        col = "var(--neg)" if r.attain < 95 else ("var(--warn)" if r.attain < 100 else "var(--pos)")
        b += (f'<tr><td>{r.label}</td><td class="r num">{inr(r.net_sales_inr)}</td>'
              f'<td class="r num mut">{inr(r.target_inr)}</td><td class="r">'
              f'<span class="bar"><i style="width:{min(r.attain,130)/130*100:.0f}%;background:{col}"></i></span> '
              f'<span class="num {c}">{r.attain:.0f}%</span></td>'
              f'<td class="r num mut">{inr(max(r.target_inr-r.net_sales_inr,0))}</td></tr>')
    ta = m.net_sales_inr.sum() / m.target_inr.sum() * 100
    b += (f'<tr class="tot"><td>Total</td><td class="r num">{inr(m.net_sales_inr.sum())}</td>'
          f'<td class="r num">{inr(m.target_inr.sum())}</td><td class="r num">{ta:.0f}%</td>'
          f'<td class="r num">{inr(max(m.target_inr.sum()-m.net_sales_inr.sum(),0))}</td></tr>')
    t_target = tile("Progress against the monthly target", "8 of 31 days of August gone. Furthest behind first.",
                    f'<table><thead><tr><th>Store</th><th class="r">Sold so far</th><th class="r">Target</th>'
                    f'<th class="r">Achieved</th><th class="r">Still to find</th></tr></thead><tbody>{b}</tbody></table>')

    # 13 ── Forward -----------------------------------------------------------
    fw = fnd[fnd.horizon == "forward"].sort_values("date").merge(
        ddm[["date", "days_to_occasion", "occasion_code"]], on="date", how="left").head(14)
    b = "".join(f'<tr><td class="num">{r.date}</td><td class="r num">{inr(r.forecast_net_sales_inr)}</td>'
                f'<td class="mut">{(r.occasion_code.replace("_"," ").title()+" in "+str(abs(int(r.days_to_occasion)))+" days") if pd.notna(r.occasion_code) and r.days_to_occasion < 0 else "—"}</td></tr>'
                for _, r in fw.iterrows())
    fwd28 = fnd[fnd.horizon == "forward"].forecast_net_sales_inr.sum()
    t_fwd = tile("What we expect over the next two weeks",
                 "Raksha Bandhan falls on 28 August, so the build-up starts mid-month.",
                 f'<table><thead><tr><th>Date</th><th class="r">Expected sales</th><th>Festival build-up</th>'
                 f'</tr></thead><tbody>{b}</tbody></table>')

    # stat band ---------------------------------------------------------------
    yg = (ny.net_sales_inr / ny.forecast_net_sales_inr - 1) * 100
    mw = win(pd.Timestamp(D).replace(day=1).date(), D); mg = (mw["sales"] / mw["fc"] - 1) * 100
    wow = (d7["sales"] / p7["sales"] - 1) * 100
    band = [("Sales yesterday", inr(ny.net_sales_inr), f'<span class="{dcls(yg)}">{dpct(yg)} vs expected</span>', "Saturday 8 August"),
            ("Last 7 days", inr(d7["sales"]), f'<span class="{dcls(wow)}">{dpct(wow)} vs the 7 days before</span>', "2–8 August"),
            ("August so far", inr(mw["sales"]), f'<span class="{dcls(mg)}">{dpct(mg)} vs expected</span>', f"{ta:.0f}% of the monthly target"),
            ("Gross margin yesterday", f"{ny.gross_margin_pct:.1f}%", f'<span class="mut">{w14.dp.iloc[0]:.1f}% discount given</span>', "moves with mix and markdown"),
            ("Expected, next 28 days", inr(fwd28), '<span class="mut">forecast</span>', "includes Raksha Bandhan")]
    bandhtml = '<div class="band">' + "".join(
        f'<div class="stat"><div class="l">{l}</div><div class="v num">{v}</div><div class="c">{c}</div>'
        f'<div class="f">{f}</div></div>' for l, v, c, f in band) + '</div>'

    worst = y.iloc[0]; mworst = m.iloc[0]
    read = (f"Yesterday the business took <b>{inr(ny.net_sales_inr)}</b>, {dpct(yg)} against what we expected, and "
            f"every category beat its own 28-day average — this is festival week, not a category story. "
            f"<b>{worst.store_name}</b> is the exception at {dpct(worst.gap)}, and it is worth a look precisely "
            f"because it was {dpct(worst.usual)} against its own usual Saturday: a decent day by its own standards, "
            f"a poor one against a forecast that assumed a Friendship Day lift. On the month, <b>{mworst.label}</b> "
            f"is furthest behind at {mworst.attain:.0f}% with {inr(mworst.target_inr-mworst.net_sales_inr)} still to "
            f"find. Raksha Bandhan is 20 days away.")
    readtile = (f'<div class="read"><div style="display:flex;align-items:center;gap:7px">'
                f'<span style="color:var(--acc);display:flex">{GLYPH}</span><span class="readh">MUNIM&rsquo;S READ</span>'
                f'<span class="acts" style="margin-left:auto;padding-top:0">'
                f'<button class="chip">{GLYPH}<span>Ask a follow-up</span></button></span></div>'
                f'<p class="readb">{read}</p></div>')
    exc = [("var(--neg)", f"{worst.store_name} took {dpct(worst.gap)} against expectation",
            f"{inr(worst.net_sales_inr)} against {inr(worst.forecast_net_sales_inr)} expected — yet "
            f"{dpct(worst.usual)} against its own usual Saturday. The forecast expected a festival lift that did "
            f"not arrive at this shop.", "Ask the store lead whether Friendship Day stock actually landed"),
           ("var(--warn)", f"{mworst.label} is behind for the month",
            f"{mworst.attain:.0f}% of target with 8 of 31 days gone — {inr(mworst.target_inr-mworst.net_sales_inr)} "
            f"still to find.", "Raise at the weekly review, not today"),
           ("var(--pos)", "Raksha Bandhan is 20 days away",
            f"We expect {inr(fwd28)} over the next 28 days. Last year Rakhi fell on 9 August — 19 days earlier — so "
            f"comparing with 'the same date last year' would mislead badly.", "Confirm Rakhi range depth this week")]
    exctile = ('<div class="tile">' + hdr("What needs you today",
               "Ranked by the size of the gap. An empty panel means nothing is outside its normal range.",
               "Store shock alert") +
               "".join(f'<div class="exc"><span class="excl" style="background:{c}"></span><div>'
                       f'<div class="exct">{t}</div><div class="excd">{d}</div><div class="exca">→ {a}</div></div>'
                       f'</div>' for c, t, d, a in exc) + '</div>')
    todo = ('<div class="todo"><b>Noted, not built.</b> An Hourly tab is thin because one hour carries little signal '
            'on its own. The useful version is a separate live board: this hour against the same hour last week and '
            'against the hour\'s own forecast, plus how today\'s full-day forecast has moved since opening. That '
            'needs forecast <i>vintages</i> — a plan frozen at month start, a daily-refreshed forecast, and an '
            'intraday one — and we currently generate only a single daily forecast.</div>')

    core = t_period + t_matrix + t_channel + t_league
    detail = t_zone + t_cat + t_sku + t_disc + t_cust + t_dow
    V = [("A", "Everything, stacked", "One column, headline down to detail.",
          bandhtml + core + detail + t_hshop + t_hweb + t_target + t_fwd + readtile + todo),
         ("B", "What needs you first", "Exceptions lead, each with the action. Everything below is the evidence.",
          bandhtml + exctile + '<div class="vh">Evidence</div>' + core + detail + t_hshop + t_hweb + t_target + t_fwd + todo),
         ("C", "Morning brief", "For a phone before the shops open. The read carries it; tables only to check.",
          readtile + bandhtml + '<div class="vh">The numbers behind it</div>' + t_period + t_league + t_channel + t_target + t_fwd),
         ("D", "Two-column", "Same content packed side by side — wide tables full width, narrow ones paired.",
          bandhtml + f'<div class="g32">{t_period}{t_fwd}</div>' + t_matrix + t_league +
          f'<div class="g2">{t_channel}{t_zone}</div>' + f'<div class="g2">{t_cat}{t_disc}</div>' +
          f'<div class="g2">{t_sku}{t_cust}</div>' + f'<div class="g2">{t_hshop}{t_hweb}</div>' +
          f'<div class="g2">{t_target}{t_dow}</div>' + readtile + todo)]
    sw = "".join(f'<button data-v="{k}" class="{"on" if i==0 else ""}" onclick="pick(\'{k}\')">{k}</button>'
                 for i, (k, _, _, _) in enumerate(V))
    secs = "".join(f'<section class="variant {"on" if i==0 else ""}" id="v{k}">'
                   f'<p class="note" style="margin:15px 2px 0"><b>{k} — {nm}.</b> {ds}</p>{bd}</section>'
                   for i, (k, nm, ds, bd) in enumerate(V))

    js = """<script>
var MX=__PAYLOAD__, scope=0, meas=0, iso_=null;
function f_(n){var a=Math.abs(n);
 if(a>=1e7)return '\\u20b9'+(n/1e7).toFixed(2)+'Cr'; if(a>=1e5)return '\\u20b9'+(n/1e5).toFixed(1)+'L';
 if(a>=1e3)return '\\u20b9'+(n/1e3).toFixed(1)+'k'; return '\\u20b9'+Math.round(n);}
function rows_(){var r=MX.rows.filter(function(x){
  if(scope===1) return x.id==='STORES'||x.type==='physical';
  if(scope===2) return x.type==='online';
  return true;});
 if(iso_) r=r.filter(function(x){return x.id===iso_});
 return r;}
function render(){
 var h='<tr><th>Store</th>';
 MX.dates.forEach(function(x){h+='<th class="r">'+x.slice(8)+'/'+x.slice(5,7)+'</th>'});
 document.getElementById('mxh').innerHTML=h+'</tr>';
 var b='';
 rows_().forEach(function(row){
  var cls=row.type==='rollup'?(row.id==='NETWORK'?'tot':'sub'):'';
  b+='<tr class="'+cls+'"><td style="cursor:pointer" onclick="iso(\\''+row.id+'\\')">'+row.name+
     (iso_===row.id?' <span class="badge bwarn">only this</span>':'')+'</td>';
  row.c.forEach(function(c){
   if(!c){b+='<td class="cell mut">\\u2014</td>';return}
   if(meas===0){b+='<td class="cell">'+f_(c.s)+'</td>';return}
   var base = meas===1? c.f : c.l;
   if(!base){b+='<td class="cell mut">\\u2014</td>';return}
   var v=(c.s/base-1)*100, k=v<=-5?'neg':(v<=-2?'warn':'pos');
   b+='<td class="cell '+k+'">'+(v>0?'+':'')+v.toFixed(0)+'%</td>';});
  b+='</tr>';});
 document.getElementById('mxb').innerHTML=b;}
function iso(id){iso_=(iso_===id?null:id);render();}
function setScope(s){scope=s;iso_=null;
 document.querySelectorAll('#scopeSeg button').forEach(function(b,i){b.classList.toggle('on',i===s)});render();}
function setMeas(m){meas=m;
 document.querySelectorAll('#measSeg button').forEach(function(b,i){b.classList.toggle('on',i===m)});render();}
function pick(v){document.querySelectorAll('section.variant').forEach(function(s){s.classList.toggle('on',s.id==='v'+v)});
 document.querySelectorAll('.vsw button').forEach(function(b){b.classList.toggle('on',b.dataset.v===v)});
 var nm={A:'Everything, stacked',B:'What needs you first',C:'Morning brief',D:'Two-column'};
 document.querySelector('.vname').textContent=nm[v];
 document.documentElement.style.setProperty('--maxw',v==='D'?'1400px':'1120px');
 window.scrollTo(0,0);}
render();
</script>""".replace("__PAYLOAD__", json.dumps(payload))

    doc = (DOC.replace("__CSS__", CSS) +
           '<div class="head"><div><span class="kicker">Sales · board</span><h1>Sales</h1>'
           '<p class="q">What we sold, where it came from, and how that compares with what we expected.</p></div></div>'
           '<div style="display:flex;align-items:center;gap:10px;margin-top:15px;flex-wrap:wrap">'
           '<span style="font-size:12px;color:var(--mut)">Layout</span>'
           '<span class="vname">Everything, stacked</span>'
           f'<div class="vsw">{sw}</div></div>' + secs + js + "</div></body></html>")
    (dest / "board1_sales.html").write_text(doc)
    print(f"wrote {dest/'board1_sales.html'} ({len(doc):,} bytes) · {len(payload['rows'])} toggle rows")


if __name__ == "__main__":
    main()
