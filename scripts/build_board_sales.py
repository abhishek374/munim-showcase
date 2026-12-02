"""
Sales board — single scrollable layout (the chosen variant B shape).

Built against review notes:
  * one headline, no duplicate title
  * "What needs you today" is Munim's recommendation and leads the page; the
    old Munim's Read at the bottom is dropped as a repeat of it
  * every tile ends in an action — a number with no question attached is decor
  * standard comparison windows everywhere: yesterday, last 7 days, 30-day
    average per day, 90-day average per day
  * a metric and its expectation sit one above the other in the same cell,
    rather than in separate columns
  * the website is a peer in store comparisons — it has its own forecast and
    its own weekday shape
  * target moved up; targets broken down by day elapsed
  * dates are always rows, never columns, except in the day-by-day grid where
    the grid IS the point
  * scope toggle removed from the day grid (retail stores and web are already rows);
    the measure toggle stays and works

Run: python build_board_sales.py --out out --dest boards
"""
from __future__ import annotations

import argparse, glob, json
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

from lab_windows import build_sections
from lab_shell import GRID_JS, PHONE_JS
import cards_dim
import build_lab_charts as cards_charts


def inr(n):
    n = float(n)
    if abs(n) >= 1_00_00_000: return f"₹{n/1_00_00_000:.2f}Cr"
    if abs(n) >= 1_00_000:    return f"₹{n/1_00_000:.1f}L"
    if abs(n) >= 1_000:       return f"₹{n/1_000:.1f}k"
    return f"₹{round(n)}"


def num(n): return f"{int(round(n)):,}"
def dpct(v): return f"{v:+.1f}%"
def dcls(v, warn=-3.0, bad=-8.0, good=5.0):
    """Colour is the exception, not the default.

    The first version returned "pos" for anything above -2%, so a board where
    most things are fine came out almost entirely green and the colour stopped
    carrying information. A number only earns a colour when it is far enough
    from normal to be worth acting on; everything in between stays ink-black,
    which is the majority of any healthy board.
    """
    if v <= bad: return "neg"
    if v <= warn: return "warn"
    if v >= good: return "pos"
    return ""
def dt(d): return pd.Timestamp(d).strftime("%d %b")


GLYPH = ('<svg viewBox="0 0 64 64" width="13" height="13" style="display:block">'
         '<circle cx="32" cy="15.5" r="6" fill="none" stroke="currentColor" stroke-width="3.4"/>'
         '<path d="M18 27.5h28" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>'
         '<path d="M21 33.5h22l-3 17.5a4 4 0 0 1-3.9 3h-8.2a4 4 0 0 1-3.9-3z" fill="currentColor"/></svg>')
PICON = ('<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" '
         'stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>')


def cell(main, sub=None, cls="", align="r"):
    """A metric and its comparison in ONE cell, stacked — not two columns."""
    s = f'<div class="sub2 {cls}">{sub}</div>' if sub else ""
    return f'<td class="{align}"><div class="num v1">{main}</div>{s}</td>'


def tile(title, sub, body, action, pulse=None, extra="", legend="", raw=False):
    btn = (f'<button class="chip" title="In pulse: {pulse}">{PICON}<span>{pulse}</span></button>'
           if pulse else f'<button class="abtn" title="Add to a pulse">{PICON}</button>')
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    return (f'<div class="tile"><div class="thw"><div class="th"><div class="tt">{title}</div>'
            f'<div class="ts">{sub}</div></div><div class="acts">{extra}'
            f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>{btn}</div></div>'
            + (body if raw else f'<div class="sc">{body}</div>')
            + f'{lg}<div class="act">→ {action}</div></div>')


def grid_tile(title, sub, host_id, action, legend="", pulse=None, bar=None):
    """A tile whose body is drawn client-side by the shared grid renderer."""
    body = (bar or "") + f'<div class="sc" id="{host_id}"></div>'
    return tile(title, sub, body, action, pulse=pulse, legend=legend, raw=True)


def metric_bar(sid, label):
    """A slot the client fills with a multi-select measure filter, sitting with
    the table rather than in the card's top-right corner."""
    return (f'<div class="cardbar"><span class="lbl">{label}</span>'
            f'<span id="{sid}Seg"></span></div>')


def payload(rows, secs, groups, compute):
    """Materialise every (window x group) cell once, for the client renderer."""
    data = {}
    for k, r in rows.items():
        if r["maturing"]:
            data[k] = None
            continue
        c = {}
        for g in groups:
            v = compute(g, pd.Timestamp(r["a"]).date(), pd.Timestamp(r["b"]).date(), r["days"])
            if v:
                c[g] = v
        data[k] = c or None
    return {"rows": rows, "sections": [[l, list(rs), n] for l, rs, n in secs], "data": data}


DEVBAR = (
    # Which layout you get is decided by the width of the window, not by this
    # bar — a phone gets the phone layout without being asked. The bar is here
    # to check the other layouts from a desktop, so it starts on Auto and
    # remembers only a deliberate override.
    '<div class="devbar" id="devbar">'
    '<button data-d="auto">Auto</button><button data-d="">Desktop</button>'
    '<button data-d="tablet">Tablet</button><button data-d="phone">Phone</button></div>'
    '<script>(function(){'
    'var bar=document.getElementById("devbar");'
    'function apply(m,remember){'
    ' document.body.className=(m&&m!=="auto")?"dev-"+m:"";'
    ' [].forEach.call(bar.children,function(x){x.classList.toggle("on",x.dataset.d===m);});'
    ' if(remember!==false) PREF.set("dev",m);'
    ' if(window.NARROW_CYCLE) setTimeout(window.NARROW_CYCLE,30);}'
    '[].forEach.call(bar.children,function(b){'
    ' b.addEventListener("click",function(){apply(b.dataset.d,true);});});'
    'apply(PREF.get("dev","auto"),false);})();</script>')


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
.wrap{max-width:1720px;margin:0 auto;padding:24px 22px 70px;container-type:inline-size;container-name:board}
.topbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:18px}
.tbtn{font:inherit;font-size:12px;padding:5px 11px;border-radius:9px;border:1px solid var(--rule2);
background:transparent;color:var(--mut);cursor:pointer}
h1{margin:0;font-size:clamp(24px,2.4vw,31px);font-weight:600;letter-spacing:-.02em}
.q{margin:7px 0 0;font-size:13.5px;color:var(--mut);max-width:660px}
.band{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:12px;margin-top:20px}
.stat{background:var(--surface);border:1px solid var(--rule);border-radius:14px;padding:14px 15px;box-shadow:var(--shadow-sm)}
.stat .l{font-size:11px;color:var(--mut2)}
.stat .v{font-size:29px;font-weight:600;letter-spacing:-.02em;line-height:1.1;margin-top:5px}
.stat .c{font-size:12px;margin-top:3px}.stat .f{font-size:10.5px;color:var(--mut2);margin-top:3px}
.tile{background:var(--surface);border:1px solid var(--rule);border-radius:14px;box-shadow:var(--shadow-sm);
margin-top:13px;overflow:hidden}
.th{padding:14px 18px 10px}.tt{font-size:14px;font-weight:600}
.ts{font-size:11.5px;color:var(--mut2);margin-top:2px}
.sc{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:560px}
th{font-size:11px;font-weight:500;color:var(--mut2);text-align:left;padding:0 11px 7px;white-space:nowrap;vertical-align:bottom}
td{font-size:13px;padding:7px 11px;border-top:1px solid var(--rule);white-space:nowrap;vertical-align:top}
th:first-child,td:first-child{padding-left:18px}th:last-child,td:last-child{padding-right:18px}
th.r,td.r{text-align:right}
.v1{font-size:13px;line-height:1.25}
.sub2{font-size:10.5px;color:var(--mut2);line-height:1.3;margin-top:1px}
tr.sub td{background:var(--hov);font-weight:600}
tr.sec td{background:var(--hov);font-weight:600}
tr.tot td{background:var(--acc-soft);font-weight:600;border-top:2px solid var(--rule2)}
.pos{color:var(--pos)}.neg{color:var(--neg)}.warn{color:var(--warn)}.mut{color:var(--mut2)}
.badge{display:inline-flex;border-radius:999px;padding:1px 8px;font-size:10px;font-weight:500}
.bneg{background:color-mix(in srgb,var(--neg) 12%,transparent);color:var(--neg)}
.bwarn{background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--warn)}
.bpos{background:color-mix(in srgb,var(--pos) 12%,transparent);color:var(--pos)}
.legend{padding:9px 18px;border-top:1px solid var(--rule);font-size:10.5px;color:var(--mut2);display:flex;gap:15px;flex-wrap:wrap}
.act{padding:10px 18px;border-top:1px solid var(--rule);background:var(--hov);font-size:12px;color:var(--acc);font-weight:500}
.exc{display:flex;gap:13px;padding:13px 18px;border-top:1px solid var(--rule)}
.exc:first-of-type{border-top:0}
.excl{width:5px;align-self:stretch;border-radius:3px;flex:0 0 5px}
.exct{font-size:13.5px;font-weight:600}.excd{font-size:12.5px;color:var(--mut);margin-top:3px;line-height:1.5}
.exca{font-size:12px;color:var(--acc);margin-top:5px;font-weight:500}
.bar{display:inline-block;height:7px;border-radius:99px;background:var(--rule);width:66px;overflow:hidden;vertical-align:middle}
.bar>i{display:block;height:100%;border-radius:99px}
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
.seg.msel button.on{background:var(--acc-soft);color:var(--acc);font-weight:500}
.seg.msel button[data-m=all].on{background:var(--ink);color:var(--bg)}
.vh{margin:30px 0 0;font-size:11px;font-weight:600;letter-spacing:.07em;color:var(--mut2);text-transform:uppercase}
td.cellx{text-align:right;font-family:'Spline Sans Mono',monospace;font-variant-numeric:tabular-nums;font-size:12px;vertical-align:middle}
th.grp{font-size:11.5px;font-weight:600;color:var(--ink);padding-bottom:4px;border-bottom:1px solid var(--rule2);text-align:right}
th.gs,td.gs{border-left:1px solid var(--rule2)}
table.mtx{min-width:760px}
/* compact: the merged store card is nine columns of stacked cells and was
   138px over the pane at 1280. Same content, tighter box. */
table.cmp th,table.cmp td{padding:6px 6px}
table.cmp th:first-child,table.cmp td:first-child{padding-left:16px}
table.cmp .v1{font-size:12px}
table.cmp .sub2{font-size:9.5px;line-height:1.25}
table.cmp th{font-size:10px;white-space:normal;line-height:1.2}
table.cmp th.grp{font-size:11px}
/* Filters belong with the thing they filter. In the top-right of the card they
   read as card chrome and it is not obvious they only touch one column group. */
.cardbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
padding:0 18px 10px;border-bottom:1px solid var(--rule);margin-bottom:-1px}
.cardbar .lbl{font-size:10.5px;color:var(--mut2);text-transform:uppercase;letter-spacing:.06em}
/* A dimension card's controls are two different kinds of thing. The filter row
   narrows what is shown; the ranking row decides which rows exist at all, so it
   is set apart rather than stacked as a third identical segment. */
.cardbar .cbrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;width:100%}
.cardbar .cbrow+.cbrow{margin-top:7px;padding-top:8px;border-top:1px dotted var(--rule)}
.cardbar .cbrow .lbl{min-width:64px}
.cbrank .lbl{color:var(--acc)}
.cbrank .seg{border-color:var(--acc);background:var(--acc-soft)}
.cbrank .seg button.on{background:var(--acc);color:var(--surface)}
.cbhint{font-size:10.5px;color:var(--mut2);font-style:italic}
tr.sec td{background:var(--hov);font-weight:600;font-size:12px}
tr.sec .secn{font-weight:400;color:var(--mut2);font-size:10.5px;margin-top:2px;white-space:normal;max-width:900px}
/* ── the outline ─────────────────────────────────────────────────────────
   Excel's row grouping. The +/- box and the bracket are INSET into the first
   column rather than given a column of their own: a real gutter column gets
   spare width handed to it by auto table layout — 30px asked for, 72px back —
   and the bracket ends up floating in the middle of nothing.

   Everything that must survive a sideways scroll is position:sticky. The
   section heading's cell spans the entire table, so sticking the cell is a
   no-op and an absolutely positioned control inside it slides straight off
   the left edge. Sticking the CONTENTS is what keeps "Each day" next to the
   dates it belongs to. */
th.ogc,td.ogc{padding-left:36px!important;position:relative}
table.dense th.ogc,table.dense td.ogc{padding-left:30px!important}
td.ogs{padding-left:12px!important;padding-right:12px}
.ogwrap{position:sticky;left:12px;display:flex;align-items:flex-start;gap:9px;width:max-content;
max-width:min(900px,86vw)}
.ogwrap.plain{padding-left:24px}
.ogb{width:15px;height:15px;flex:0 0 15px;margin-top:1px;border:1px solid var(--rule2);border-radius:3px;
background:var(--surface);color:var(--mut);font-size:12px;line-height:0;display:flex;align-items:center;
justify-content:center;cursor:pointer;padding:0;font-family:'Spline Sans Mono',ui-monospace,monospace;
-webkit-appearance:none;appearance:none}
.ogb:hover{border-color:var(--acc);color:var(--acc)}
.ogb:focus-visible{outline:2px solid var(--acc);outline-offset:1px}
.ogx{min-width:0}
.secl{white-space:nowrap}
td.ogc .brk{position:absolute;left:19px;top:0;bottom:0;width:1px;background:var(--rule2);display:none}
tr.og-on td.ogc .brk{display:block}
tr.og-on td.ogc .brk.end{bottom:50%}
tr.og-on td.ogc .brk.end:after{content:'';position:absolute;left:0;bottom:0;width:6px;height:1px;
background:var(--rule2)}
tr.ohid{display:none}
.mcards{display:none}
/* every chart is drawn twice — a pane version and a phone version.
   Only one is ever in the layout, so neither has to scroll. */
.cvN{display:none}
tr.sub td{background:transparent;font-weight:600}
tr.sub td:first-child{box-shadow:inset 3px 0 0 var(--rule2)}
tr.sec td{background:var(--hov)}
tr.sec .secn{position:static;white-space:normal;max-width:none}
/* the board-level default switch lives in the topbar */
.tgrp{display:flex;gap:8px;align-items:center;margin-left:auto;flex-wrap:wrap}
tr.mat td{color:var(--mut2)}
tr.mat td:first-child{box-shadow:inset 3px 0 0 var(--warn)}
.gtbl th:first-child,.gtbl td:first-child,.snap th:first-child,.snap td:first-child{position:sticky;left:0;background:var(--surface);z-index:1}
tr.sec td:first-child,tr.tot td:first-child{background:inherit}
table.dense{table-layout:fixed}
table.dense th,table.dense td{padding:5px 6px}
table.dense th:first-child,table.dense td:first-child{padding-left:14px;padding-right:8px;width:112px}
table.dense td:last-child,table.dense th:last-child{padding-right:14px}
table.dense .v1{font-size:11.5px;letter-spacing:-.02em}
table.dense .sub2{font-size:9px;margin-top:0}
table.dense th{font-size:9.5px;white-space:normal;line-height:1.2;padding-bottom:5px}
table.dense th.grp{font-size:10.5px;padding-top:10px}
table.dense td:first-child{font-size:11.5px;line-height:1.2}
table.dense td:first-child .sub2{font-size:8.5px}
table.dense tr.sec td{font-size:11px}
table.dense tr.sec .secn{font-size:9.5px}
/* Scroll affordance. A wide table on a phone is unreadable if nothing tells you
   it moves. These are the classic CSS-only scroll shadows: the two `local`
   layers are surface-coloured masks that travel WITH the content, the two
   `scroll` layers are the shadows underneath. Net effect — a soft edge appears
   on whichever side has content off-screen, and vanishes when you reach the end.
   No JS, no resize listener, correct on first paint. */
.sc{overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:thin;
background:
 linear-gradient(to right, var(--surface) 40%, rgba(255,255,255,0)) left center / 34px 100% no-repeat,
 linear-gradient(to left, var(--surface) 40%, rgba(255,255,255,0)) right center / 34px 100% no-repeat,
 radial-gradient(farthest-side at 0 50%, rgba(34,32,29,.13), rgba(34,32,29,0)) left center / 13px 100% no-repeat,
 radial-gradient(farthest-side at 100% 50%, rgba(34,32,29,.13), rgba(34,32,29,0)) right center / 13px 100% no-repeat;
background-attachment: local, local, scroll, scroll}
[data-theme=dark] .sc{background:
 linear-gradient(to right, var(--surface) 40%, rgba(0,0,0,0)) left center / 34px 100% no-repeat,
 linear-gradient(to left, var(--surface) 40%, rgba(0,0,0,0)) right center / 34px 100% no-repeat,
 radial-gradient(farthest-side at 0 50%, rgba(0,0,0,.5), rgba(0,0,0,0)) left center / 13px 100% no-repeat,
 radial-gradient(farthest-side at 100% 50%, rgba(0,0,0,.5), rgba(0,0,0,0)) right center / 13px 100% no-repeat;
background-attachment: local, local, scroll, scroll}

/* Device preview. Sets the wrapper's width, which the container queries above
   respond to — so this is the real narrow layout, not a mock of it. */
.devbar{position:fixed;right:14px;bottom:14px;z-index:60;display:flex;gap:2px;padding:3px;
border-radius:11px;border:1px solid var(--rule2);background:var(--surface);
box-shadow:0 4px 16px rgba(0,0,0,.12)}
.devbar button{border:0;background:transparent;font:inherit;font-size:11.5px;padding:5px 10px;
border-radius:8px;color:var(--mut);cursor:pointer}
.devbar button.on{background:var(--ink);color:var(--bg)}
body.dev-phone .wrap{max-width:390px;box-shadow:0 0 0 1px var(--rule2);border-radius:18px}
body.dev-tablet .wrap{max-width:834px;box-shadow:0 0 0 1px var(--rule2);border-radius:18px}
.sc::-webkit-scrollbar{height:8px}
.sc::-webkit-scrollbar-thumb{background:var(--rule2);border-radius:99px}
.sc::-webkit-scrollbar-track{background:transparent}


/* Narrow layout. Expressed as a CONTAINER query as well as a media query, so
   the device switcher below reproduces phone layout exactly rather than
   approximating it — container queries key off the wrapper's own width, which
   is what the switcher changes. */
@media (max-width:700px) {
 h1{font-size:21px} .q{font-size:12.5px}
 .th{padding:12px 13px 8px} .tt{font-size:13px} .ts{font-size:11px}
 .legend,.act{padding-left:13px;padding-right:13px}
 .tile{border-radius:12px}
 .bar{gap:6px} .seg button{padding:0 8px;font-size:11.5px}
 .band{grid-template-columns:1fr 1fr}
 .panes{grid-template-columns:1fr}
 /* A fixed layout divides the width equally, which at 390px gives 45px columns
    and text that overlaps its neighbour. Let the table be its natural width and
    SCROLL instead — the row label is pinned, so nothing is lost. */
 table.dense{table-layout:auto;min-width:780px}
 table.mtx{min-width:700px} table.cmp{min-width:840px} table.gtbl{min-width:700px}
 table th:first-child,table td:first-child{position:sticky;left:0;z-index:2;
  background:var(--surface);padding-left:13px;box-shadow:1px 0 0 var(--rule2)}
 tr.tot td:first-child,tr.sec td:first-child{background:var(--surface)}
 th.ogc,td.ogc,table.dense th.ogc,table.dense td.ogc{padding-left:31px!important}
 td.ogs{padding-left:9px!important}
 .ogwrap{left:9px;max-width:none}
 td.ogc .brk{left:15px}
 tr.sec td{box-shadow:none}
 table td,table th{padding:6px 8px;white-space:nowrap}
 table.dense .v1{font-size:11.5px} table.dense .sub2{font-size:9px}

 /* ── narrow layout: rows become cards ─────────────────────────────────── */
 .wrap{padding:16px 12px 60px}
 h1{font-size:20px}
 .q{font-size:12.5px;line-height:1.5}
 .topbar{gap:8px;margin-bottom:12px}
 .tgrp{margin-left:0;width:100%}
 .band{gap:8px;margin-top:14px}
 .stat{padding:10px 11px;border-radius:11px}
 .stat .l{font-size:10px}
 .stat .v{font-size:20px;margin-top:2px;letter-spacing:-.03em}
 .stat .c{font-size:10.5px;line-height:1.35}
 .stat .f{font-size:9.5px}
 .thw{flex-wrap:wrap;padding-right:12px}
 .thw .th{flex:1 1 100%;padding:12px 12px 6px}
 .acts{flex:1 1 100%;padding:0 0 10px 12px;justify-content:flex-start}
 .exc{padding:11px 12px;gap:10px}
 .exct{font-size:12.5px;line-height:1.35}
 .excd{font-size:11.5px;line-height:1.45}
 .exca{font-size:11.5px}
 .legend span{flex:1 1 100%}
 .todo{padding:11px 12px;font-size:11.5px}
 .mcards{display:block;padding:0 0 4px}
 .sc.mhide{display:none}
 .msec{padding:10px 12px 8px;background:var(--hov);border-top:1px solid var(--rule);
  font-size:12px;font-weight:600;display:flex;align-items:center;gap:9px;flex-wrap:wrap}
 .msec .ogb{flex:0 0 15px}
 .msec .secn{flex:1 1 100%;font-weight:400;color:var(--mut2);font-size:10px;line-height:1.4}
 .mrow{border-top:1px solid var(--rule);padding:9px 12px 10px}
 .mrow.tot{background:var(--acc-soft)}
 .mrow.mat{box-shadow:inset 3px 0 0 var(--warn)}
 .mrow.mat .mrl{color:var(--mut2)}
 .mrh{display:flex;align-items:baseline;gap:7px;margin-bottom:6px}
 .mrl{font-size:12.5px;font-weight:600;letter-spacing:-.01em}
 .mrn{font-size:9.5px;color:var(--mut2)}
 .mgt{font-size:9px;letter-spacing:.07em;text-transform:uppercase;color:var(--mut2);
  margin:7px 0 3px;padding-top:6px;border-top:1px dotted var(--rule)}
 .mgrp:first-child .mgt{margin-top:0;padding-top:0;border-top:0}
 .mkv{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:5px 10px}
 .mk{display:flex;flex-direction:column}
 .mk .k{font-size:9.5px;color:var(--mut2);line-height:1.25}
 .mk .v{font-size:13px;font-weight:600;letter-spacing:-.02em;
  font-family:'Spline Sans Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
 .mk .s{font-size:9px;color:var(--mut2);line-height:1.25}
 .mpick{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;
  border-bottom:1px solid var(--rule)}
 .mpick .lbl{font-size:9.5px;color:var(--mut2);text-transform:uppercase;letter-spacing:.06em}
 .mpick .seg{flex-wrap:wrap;height:auto;padding:2px}
 .mpick .seg button{padding:3px 8px;font-size:11px;line-height:1.3}
 .mpg{display:flex;align-items:center;gap:8px;flex:1 1 100%;flex-wrap:wrap}
 .mpg .bk{font-size:9px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut2);
  min-width:74px;flex:0 0 74px}
 /* Charts scale with their box, so their type scales too — at 390px an 8px
    label lands at about 2px. The wide charts scroll at a floor width and the
    type is sized back up to meet it; the two-panel chart fits and only needs
    the type. */
 .cvW{display:none} .cvN{display:block}
 .chartwrap{padding-left:12px;padding-right:12px}
 .panes{gap:14px}
 .ptitle{font-size:12px}.psub{font-size:10.5px}
 .legend2{padding-left:12px;padding-right:12px}
}

/* Narrow layout. Expressed as a CONTAINER query as well as a media query, so
   the device switcher below reproduces phone layout exactly rather than
   approximating it — container queries key off the wrapper's own width, which
   is what the switcher changes. */
@container board (max-width:700px) {
 h1{font-size:21px} .q{font-size:12.5px}
 .th{padding:12px 13px 8px} .tt{font-size:13px} .ts{font-size:11px}
 .legend,.act{padding-left:13px;padding-right:13px}
 .tile{border-radius:12px}
 .bar{gap:6px} .seg button{padding:0 8px;font-size:11.5px}
 .band{grid-template-columns:1fr 1fr}
 .panes{grid-template-columns:1fr}
 /* A fixed layout divides the width equally, which at 390px gives 45px columns
    and text that overlaps its neighbour. Let the table be its natural width and
    SCROLL instead — the row label is pinned, so nothing is lost. */
 table.dense{table-layout:auto;min-width:780px}
 table.mtx{min-width:700px} table.cmp{min-width:840px} table.gtbl{min-width:700px}
 table th:first-child,table td:first-child{position:sticky;left:0;z-index:2;
  background:var(--surface);padding-left:13px;box-shadow:1px 0 0 var(--rule2)}
 tr.tot td:first-child,tr.sec td:first-child{background:var(--surface)}
 th.ogc,td.ogc,table.dense th.ogc,table.dense td.ogc{padding-left:31px!important}
 td.ogs{padding-left:9px!important}
 .ogwrap{left:9px;max-width:none}
 td.ogc .brk{left:15px}
 tr.sec td{box-shadow:none}
 table td,table th{padding:6px 8px;white-space:nowrap}
 table.dense .v1{font-size:11.5px} table.dense .sub2{font-size:9px}

 /* ── narrow layout: rows become cards ─────────────────────────────────── */
 .wrap{padding:16px 12px 60px}
 h1{font-size:20px}
 .q{font-size:12.5px;line-height:1.5}
 .topbar{gap:8px;margin-bottom:12px}
 .tgrp{margin-left:0;width:100%}
 .band{gap:8px;margin-top:14px}
 .stat{padding:10px 11px;border-radius:11px}
 .stat .l{font-size:10px}
 .stat .v{font-size:20px;margin-top:2px;letter-spacing:-.03em}
 .stat .c{font-size:10.5px;line-height:1.35}
 .stat .f{font-size:9.5px}
 .thw{flex-wrap:wrap;padding-right:12px}
 .thw .th{flex:1 1 100%;padding:12px 12px 6px}
 .acts{flex:1 1 100%;padding:0 0 10px 12px;justify-content:flex-start}
 .exc{padding:11px 12px;gap:10px}
 .exct{font-size:12.5px;line-height:1.35}
 .excd{font-size:11.5px;line-height:1.45}
 .exca{font-size:11.5px}
 .legend span{flex:1 1 100%}
 .todo{padding:11px 12px;font-size:11.5px}
 .mcards{display:block;padding:0 0 4px}
 .sc.mhide{display:none}
 .msec{padding:10px 12px 8px;background:var(--hov);border-top:1px solid var(--rule);
  font-size:12px;font-weight:600;display:flex;align-items:center;gap:9px;flex-wrap:wrap}
 .msec .ogb{flex:0 0 15px}
 .msec .secn{flex:1 1 100%;font-weight:400;color:var(--mut2);font-size:10px;line-height:1.4}
 .mrow{border-top:1px solid var(--rule);padding:9px 12px 10px}
 .mrow.tot{background:var(--acc-soft)}
 .mrow.mat{box-shadow:inset 3px 0 0 var(--warn)}
 .mrow.mat .mrl{color:var(--mut2)}
 .mrh{display:flex;align-items:baseline;gap:7px;margin-bottom:6px}
 .mrl{font-size:12.5px;font-weight:600;letter-spacing:-.01em}
 .mrn{font-size:9.5px;color:var(--mut2)}
 .mgt{font-size:9px;letter-spacing:.07em;text-transform:uppercase;color:var(--mut2);
  margin:7px 0 3px;padding-top:6px;border-top:1px dotted var(--rule)}
 .mgrp:first-child .mgt{margin-top:0;padding-top:0;border-top:0}
 .mkv{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:5px 10px}
 .mk{display:flex;flex-direction:column}
 .mk .k{font-size:9.5px;color:var(--mut2);line-height:1.25}
 .mk .v{font-size:13px;font-weight:600;letter-spacing:-.02em;
  font-family:'Spline Sans Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
 .mk .s{font-size:9px;color:var(--mut2);line-height:1.25}
 .mpick{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;
  border-bottom:1px solid var(--rule)}
 .mpick .lbl{font-size:9.5px;color:var(--mut2);text-transform:uppercase;letter-spacing:.06em}
 .mpick .seg{flex-wrap:wrap;height:auto;padding:2px}
 .mpick .seg button{padding:3px 8px;font-size:11px;line-height:1.3}
 .mpg{display:flex;align-items:center;gap:8px;flex:1 1 100%;flex-wrap:wrap}
 .mpg .bk{font-size:9px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut2);
  min-width:74px;flex:0 0 74px}
 /* Charts scale with their box, so their type scales too — at 390px an 8px
    label lands at about 2px. The wide charts scroll at a floor width and the
    type is sized back up to meet it; the two-panel chart fits and only needs
    the type. */
 .cvW{display:none} .cvN{display:block}
 .chartwrap{padding-left:12px;padding-right:12px}
 .panes{gap:14px}
 .ptitle{font-size:12px}.psub{font-size:10.5px}
 .legend2{padding-left:12px;padding-right:12px}
}


table.mtx td,table.mtx th{padding-left:9px;padding-right:9px}
table.mtx td:first-child,table.mtx th:first-child{padding-left:18px}
table.mtx thead tr:first-child th{padding-top:12px}
table.mtx td:first-child{white-space:nowrap}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out"); ap.add_argument("--dest", default="boards")
    a = ap.parse_args(); out, dest = Path(a.out), Path(a.dest); dest.mkdir(exist_ok=True)

    atd = pd.read_parquet(out / "agg_trading_day.parquet")
    ath = pd.read_parquet(out / "agg_trading_hour.parquet")
    fnd = pd.read_parquet(out / "forecast_network_day.parquet")
    fsd = pd.read_parquet(out / "forecast_store_day.parquet")
    ddm = pd.read_parquet(out / "dim_date.parquet")
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    sku = read_table(out, "dim_sku"); sto = read_table(out, "dim_store")
    tgt = read_table(out, "targets"); wss = pd.read_parquet(out / "web_session.parquet")
    D = atd.date.max()
    day = lambda n: pd.Timedelta(days=n).to_pytimedelta()
    names = dict(zip(sto.store_id, sto.store_name)); stype = dict(zip(sto.store_id, sto.store_type))
    net = atd[atd.grain_level == "network"].set_index("date")
    ch = atd[atd.grain_level == "channel"]; st = atd[atd.grain_level == "store"]
    ny = net.loc[D]

    # windows used everywhere on this board
    # Windows used across the board. Two finished months plus the running one,
    # rather than a rolling 90 days — that is how the business actually reviews.
    M0 = pd.Timestamp(D).replace(day=1).date()
    M1 = (pd.Timestamp(M0) - pd.Timedelta(days=1)).replace(day=1).date()
    M2 = (pd.Timestamp(M1) - pd.Timedelta(days=1)).replace(day=1).date()
    M1_end = (pd.Timestamp(M0) - pd.Timedelta(days=1)).date()
    M2_end = (pd.Timestamp(M1) - pd.Timedelta(days=1)).date()
    MLAB0 = pd.Timestamp(M0).strftime("%B") + " so far"
    MLAB1 = pd.Timestamp(M1).strftime("%B"); MLAB2 = pd.Timestamp(M2).strftime("%B")
    WINS = [("Yesterday", D, D, 1), ("Last 7 days", D - day(6), D, 1),
            ("Last 30 days", D - day(29), D, 1),
            (MLAB0, M0, D, 1), (MLAB1, M1, M1_end, 1), (MLAB2, M2, M2_end, 1)]

    def wsum(df, a_, b_, col="net_sales_inr"):
        return df[(df.date >= a_) & (df.date <= b_)][col].sum()

    days_gone_pre, days_month_pre = pd.Timestamp(D).day, pd.Timestamp(D).days_in_month

    # The row grammar is defined once in lab_windows and shared with the labs,
    # so the board and the prototypes cannot drift apart.
    LROWS, LSECS = build_sections(D)

    # ── the house row grammar ────────────────────────────────────────────────
    # Derived from LROWS/LSECS — the SAME definition every other card uses —
    # rather than a hand-written copy. The copy had drifted: its Average block
    # started at "Last 30 days" while its Total block started at "Last 7 days",
    # so the snapshot was silently missing the seven-day average, and neither
    # block carried June-July. Two lists that are meant to be identical will
    # always drift; one list cannot.
    BLOCKS = [(lab, [(LROWS[k]["label"], LROWS[k]["note"],
                      pd.Timestamp(LROWS[k]["a"]).date(), pd.Timestamp(LROWS[k]["b"]).date(),
                      LROWS[k]["days"], LROWS[k]["cls"]) for k in keys])
              for lab, keys, _note in LSECS if lab != "Today"]
    LG_EXPECTED = ('<span><b>Expected</b> = the demand forecast — a model that knows the festival calendar, '
                   'the day of week and the drop clock. It is not last week and not an average.</span>')
    LG_BLOCKS = ('<span>Rows are grouped: <b>Each day</b> is that day alone, <b>Average per day</b> divides the '
                 'window by its days, <b>Total</b> is the window added up. A running month is only ever compared '
                 'with finished ones as an average.</span>')

    # ── 1 What needs you today (this is Munim's recommendation) ──────────────
    bi = st[st.date == D][["store_id", "baseline_index", "gross_margin_pct"]]
    y = st[st.date == D].merge(sto[sto.is_current][["store_id", "store_name", "store_type", "sqft"]], on="store_id")
    y["gap"] = (y.net_sales_inr / y.forecast_net_sales_inr - 1) * 100
    y["usual"] = y.baseline_index - 100
    y = y.sort_values("gap")
    worst = y.iloc[0]
    mtd = st[pd.to_datetime(st.date) >= pd.Timestamp(D).replace(day=1)]
    m = mtd.groupby("store_id", as_index=False).net_sales_inr.sum().merge(tgt[tgt.month == "2026-08"], on="store_id")
    m["attain"] = m.net_sales_inr / m.target_inr * 100
    m["label"] = m.store_id.map(lambda s: names.get(s, s))
    days_gone, days_month = pd.Timestamp(D).day, pd.Timestamp(D).days_in_month
    # Pace, weighted by the calendar rather than by the clock. A linear
    # target x days_elapsed / days_in_month says every store is ahead in the
    # first week of August, because Friendship Day fell on the 2nd and pulled
    # two normal days' trade into one. The month is not sold evenly and nobody
    # plans it that way, so pace is measured against the share of the month the
    # FORECAST expects to have landed by today.
    fs = fsd.copy()
    fs["_d"] = pd.to_datetime(fs.date)
    aug = fs[(fs._d >= str(M0)) & (fs._d <= str(pd.Timestamp(M0) + pd.offsets.MonthEnd(0)))]
    share = (aug[aug._d <= str(D)].groupby("store_id").forecast_net_sales_inr.sum()
             / aug.groupby("store_id").forecast_net_sales_inr.sum())
    lin = days_gone / days_month
    m["cal_share"] = m.store_id.map(share).fillna(lin).clip(0.02, 0.98)
    m["should_be"] = m.target_inr * m.cal_share
    m["vs_pace"] = (m.net_sales_inr / m.should_be - 1) * 100
    _cs = m.cal_share.mean()
    m = m.sort_values("vs_pace")
    mworst = m.iloc[0]
    fwd28 = fnd[fnd.horizon == "forward"].forecast_net_sales_inr.sum()
    prev28 = wsum(net.reset_index(), D - day(27), D)
    fwd_vs = (fwd28 / prev28 - 1) * 100

    exc = [("var(--neg)", f"{worst.store_name} took {dpct(worst.gap)} against expectation",
            f"{inr(worst.net_sales_inr)} against {inr(worst.forecast_net_sales_inr)} expected — but "
            f"{dpct(worst.usual)} against its own usual Saturday. A decent day by its own standards, a poor one "
            f"against a forecast that assumed a Friendship Day lift.",
            "Ask the store lead whether Friendship Day stock actually landed"),
           ("var(--warn)", f"{mworst.label} is behind the pace it needs for August",
            f"{inr(mworst.net_sales_inr)} of a {inr(mworst.target_inr)} target with {days_gone} of {days_month} days "
            f"gone. To be on pace it should be at {inr(mworst.should_be)} — it is {dpct(mworst.vs_pace)} short, and "
            f"needs {inr((mworst.target_inr-mworst.net_sales_inr)/(days_month-days_gone))} a day to close it.",
            "Agree a daily number with this store lead at the weekly review"),
           ("var(--pos)", f"Raksha Bandhan is 20 days away — we expect {inr(fwd28)} over the next 28 days",
            f"That is {dpct(fwd_vs)} against the 28 days just gone. Last year Rakhi fell on 9 August, 19 days "
            f"earlier, so any 'same date last year' comparison this month is comparing peak week with dead week.",
            "Confirm Rakhi range depth and store allocation this week")]
    t_exc = ('<div class="tile"><div class="thw"><div class="th"><div class="tt">What needs you today</div>'
             '<div class="ts">Munim\'s read of the whole board, ranked by the size of the gap. An empty panel means '
             'nothing is outside its normal range.</div></div><div class="acts">'
             f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>'
             f'<button class="chip" title="In pulse: Morning brief">{PICON}<span>Morning brief</span></button>'
             '</div></div>' +
             "".join(f'<div class="exc"><span class="excl" style="background:{c}"></span><div>'
                     f'<div class="exct">{t}</div><div class="excd">{d}</div><div class="exca">→ {ac}</div></div>'
                     f'</div>' for c, t, d, ac in exc) + '</div>')

    # ── 2 Sales snapshot (periods, with total) ───────────────────────────────
    def win(a_, b_):
        w = net[(net.index >= a_) & (net.index <= b_)]
        return dict(s=w.net_sales_inr.sum(), f=w.forecast_net_sales_inr.sum(), b=w.bills.sum(),
                    c=w.cogs_inr.sum(), g=w.gross_sales_inr.sum(), d=w.discount_inr.sum(), n=len(w))
    def srow(label, note, a_, b_, dv, cls=""):
        w = win(a_, b_)
        if not w["b"]:
            return ""
        gap = (w["s"] / w["f"] - 1) * 100 if w["f"] else 0
        gm_cost = (1 - w["c"] / w["g"]) * 100          # margin before discount
        gm_net = (1 - w["c"] / w["s"]) * 100           # margin after discount
        n = f'<div class="sub2">{note}</div>' if note else ""
        return (f'<tr class="{cls}"><td>{label}{n}</td>'
                + cell(inr(w["s"] / dv), f'{dpct(gap)} vs expected' if w["f"] else "&nbsp;", dcls(gap))
                + cell(num(w["b"] / dv), "bills")
                + cell(f'₹{w["s"]/w["b"]:,.0f}', "average bill")
                + cell(f'{gm_cost:.1f}%', "before discount")
                + cell(f'{gm_net:.1f}%', f'{w["d"]/w["g"]*100:.1f}% discounted') + '</tr>')

    # The snapshot is built server-side rather than by grid(), but it carries
    # the same row grammar, so it gets the same outline: one pinned row per
    # block (the newest day, the seven-day average, the seven-day total) and
    # the rest folded behind the gutter control. The markup contract is the
    # one mountOutline() reads - tr.sec[data-sid] for the heading, .opt on a
    # row that folds away when the section closes.
    b = ""
    for bi, (blab, rows) in enumerate(BLOCKS):
        sid = f"snap|{bi}"
        b += (f'<tr class="sec" data-sid="{sid}"><td class="ogs" colspan="6">'
              f'<div class="ogwrap"><button class="ogb" data-lab="{blab}" aria-expanded="false">+'
              f'</button><div class="ogx"><span class="secl">{blab}</span></div></div></td></tr>')
        drawn = [(rl, note, a_, b_, dv, cls, srow(rl, note, a_, b_, dv, cls))
                 for rl, note, a_, b_, dv, cls in rows]
        drawn = [d for d in drawn if d[6]]
        for ri, d in enumerate(drawn):
            r = d[6]
            pin = (ri == 0)                       # the newest window in the block
            end = "end" if ri == len(drawn) - 1 else ""
            r = r.replace('<tr class="', f'<tr data-sid="{sid}" class="{"" if pin else "opt "}', 1)
            r = r.replace("<td>", f'<td class="ogc"><span class="brk {end}"></span>', 1)
            b += r
    t_snap = tile("Sales snapshot",
                  "Retail stores plus the website. Each of the last ten days — so the previous Saturday, Friday and "
                  "Thursday sit next to yesterday's — then averages, then totals.",
                  f'<table class="snap"><thead><tr><th class="ogc">Window</th>'
                  f'<th class="r">Sales</th><th class="r">Bills</th>'
                  f'<th class="r">Average bill</th><th class="r">Margin on cost</th>'
                  f'<th class="r">Margin after discount</th></tr></thead><tbody>{b}</tbody></table>',
                  "Read the ten days first, comparing like weekday with like weekday: one bad Saturday is weather, "
                  "two in a row is a problem. Then check the running month against the two finished ones.",
                  pulse="Morning brief",
                  legend=LG_BLOCKS + LG_EXPECTED +
                         '<span><b>Margin on cost</b> ignores discount; <b>margin after discount</b> is what we '
                         'actually kept. Both are ratios, so they are never averaged or totalled.</span>'
                         '<span><b>Average bill</b> is the window\'s sales divided by its bills, not a mean of '
                         'daily averages.</span>')

    # ── 3 Month pace, per store — feeds the merged store card below ─────────
    MONTHS = [("m0", MLAB0, (M0, D)), ("m1", MLAB1, (M1, M1_end)), ("m2", MLAB2, (M2, M2_end))]
    tg_all = read_table(out, "targets"); tg_all["m"] = tg_all.month.astype(str)
    mvals, mtgts = {}, {}
    for mk, _lab, (a_, b_) in MONTHS:
        w = st[(st.date >= a_) & (st.date <= b_)]
        mvals[mk] = w.groupby("store_id").net_sales_inr.sum().to_dict()
        mtgts[mk] = (tg_all[tg_all.m == pd.Timestamp(a_).strftime("%Y-%m")]
                     .groupby("store_id").target_inr.sum().to_dict())
    JUL0 = pd.Timestamp(M1).date(); JUL1 = pd.Timestamp(M1_end).date()
    jul_by_store = (st[(st.date >= JUL0) & (st.date <= JUL1)]
                    .groupby("store_id").net_sales_inr.sum())
    tg = read_table(out, "targets")
    tg["m"] = tg.month.astype(str)
    jul_tgt = (tg[tg.m == pd.Timestamp(M1).strftime("%Y-%m")]
               .groupby("store_id").target_inr.sum())
    yday_by_store = st[st.date == D].set_index("store_id").net_sales_inr
    l7_by_store = st[st.date > D - day(7)].groupby("store_id").net_sales_inr.sum()
    days_left = max(days_month - days_gone, 1)
    m["need_pd"] = (m.target_inr - m.net_sales_inr) / days_left
    m["run7"] = m.store_id.map(l7_by_store).fillna(0) / 7
    m["stretch"] = np.where(m.run7 > 0, (m.need_pd / m.run7 - 1) * 100, 0)
    pace = m.set_index("store_id")
    # Where August lands if the rest of the month goes to forecast. "27% of
    # target on day 8" says nothing about whether that is ahead or behind —
    # this does, and the run rate needed says what it would take to change it.
    fwd_rest = (fsd[(pd.to_datetime(fsd.date) > str(D)) &
                    (pd.to_datetime(fsd.date) <= str(pd.Timestamp(M0) + pd.offsets.MonthEnd(0)))]
                .groupby("store_id").forecast_net_sales_inr.sum())
    tot_need = (m.target_inr.sum() - m.net_sales_inr.sum()) / days_left
    tstretch = (tot_need / (l7_by_store.sum() / 7) - 1) * 100
    tpace = (m.net_sales_inr.sum() / m.should_be.sum() - 1) * 100

    # ── 4 Sales by channel — the lab template, one shared renderer ──────────
    chan_src = {"web": ch[ch.store_id == "web"], "STORES": ch[ch.store_id == "STORES"],
                "NETWORK": net.reset_index()}

    def chan_compute(gk, a_, b_, dv):
        src = chan_src[gk]
        w = src[(src.date >= a_) & (src.date <= b_)]
        if not len(w) or not w.bills.sum():
            return None
        sl = float(w.net_sales_inr.sum()); bl = float(w.bills.sum())
        gr = float(w.gross_sales_inr.sum()); cg = float(w.cogs_inr.sum())
        fc = float(w.forecast_net_sales_inr.sum())
        return {"sales": sl / dv, "bills": bl / dv, "atv": sl / bl,
                "margin": (1 - cg / sl) * 100, "mcost": (1 - cg / gr) * 100,
                "gap": ((sl / fc - 1) * 100) if fc else None, "_s": sl, "_b": bl}

    PAY_CHAN = payload(LROWS, LSECS, ["web", "STORES", "NETWORK"], chan_compute)
    for _k, _c in PAY_CHAN["data"].items():
        if _c and _c.get("NETWORK"):
            for _g, _v in _c.items():
                _v["share"] = _v["_s"] / _c["NETWORK"]["_s"] * 100
                _v["bshare"] = _v["_b"] / _c["NETWORK"]["_b"] * 100

    t_chan = grid_tile(
        "Sales by channel",
        "Website, the retail stores and the total side by side. The website is a column rather "
        "than a filter, so nothing has to be switched to see both — and it has its own forecast "
        "and its own weekday shape.",
        "gChan",
        "Web and retail stores should not move together. Diverging for more than a week is usually "
        "stock availability, not demand — check the transfer list before blaming the campaign.",
        pulse="Morning brief", bar=metric_bar("chan", "Measures"),
        legend=LG_BLOCKS + LG_EXPECTED +
               '<span><b>Margin</b> is after discount; the note under it is the same margin '
               'before discount, so the gap between them is what markdown cost. Both are '
               'ratios, so neither is averaged per day nor totalled.</span>'
               '<span><b>Average bill</b> is the window\'s sales ÷ its bills, not a mean of '
               'daily averages. The share under <b>bills</b> is share of bills, not of rupees — '
               'web takes a bigger share of money than of transactions.</span>')

    # ── 5 Store-wise, day by day (measure toggle only) ───────────────────────
    days = sorted(net.index)[-14:]
    prev = {d: d - day(7) for d in days}
    sx = st.set_index(["store_id", "date"])
    mxp = {"dates": [str(d) for d in days], "rows": []}
    for gid, glab, sel in (("NETWORK", "All channels", atd.grain_level == "network"),
                           ("STORES", "Retail stores", (atd.grain_level == "channel") & (atd.store_id == "STORES"))):
        g = atd[sel].set_index("date"); cells = []
        for d in days:
            if d not in g.index: cells.append(None); continue
            r = g.loc[d]
            lw = g.loc[prev[d]].net_sales_inr if prev[d] in g.index else None
            cells.append({"s": float(r.net_sales_inr), "f": float(r.forecast_net_sales_inr),
                          "l": None if lw is None else float(lw)})
        mxp["rows"].append({"id": gid, "name": glab, "type": "rollup", "c": cells})
    for sid in [s for s in sto[sto.is_current].store_id if s in set(st.store_id)]:
        cells = []
        for d in days:
            if (sid, d) not in sx.index: cells.append(None); continue
            r = sx.loc[(sid, d)]
            lw = sx.loc[(sid, prev[d])].net_sales_inr if (sid, prev[d]) in sx.index else None
            cells.append({"s": float(r.net_sales_inr), "f": float(r.forecast_net_sales_inr),
                          "l": None if lw is None else float(lw)})
        mxp["rows"].append({"id": sid, "name": names.get(sid, sid),
                                "type": stype.get(sid, "physical"), "c": cells})
    seg = ""  # the measure filter is mounted client-side, in the card bar
    t_grid = tile("Store-wise sales, day by day", "The last 14 days. Retail stores, the website and the totals are all rows, "
                  "so there is nothing to filter. All three measures are on by default and stack inside one "
                  "cell; drop to one when you want a grid you can scan in a single pass.",
                  '<div class="cardbar"><span class="lbl">Measures</span><span id="measSeg"></span></div>'
                  '<div class="sc"><table id="mx"><thead id="mxh"></thead>'
                  '<tbody id="mxb"></tbody></table></div>',
                  "Look for a store that is red on the same weekday two weeks running — that is a rota problem, "
                  "not a bad day.", raw=True,
                  legend='<span>Click a store name to isolate it; click again to go back.</span>'
                         '<span>In the cells, <b>exp</b> is against the forecast for that store on that '
                         'day and <b>wk</b> is against the same weekday a week earlier. Both are '
                         'on by default because they disagree usefully — where the forecast is '
                         'happy and last week is not, the calendar explains it.</span>'
                         '<span>Fourteen date columns is already past the twelve this house style '
                         'allows in one table — it is allowed here because the grid IS the point: '
                         'reading across a row for a pattern is the whole job.</span>')

    # ── 6 Store by store: yesterday AND the month, in one card ──────────────
    # These were two tiles. Both were store-per-row and both led with yesterday's
    # sales, so the same number appeared twice on the page with two different
    # comparisons attached — which is how a reader ends up trusting neither.
    # One card, two column groups: what happened yesterday, and whether the month
    # is going to land.
    # Baseline: the MEDIAN of the same weekday over the trailing eight weeks,
    # not the mean of the last thirty days. Two reasons, both of which showed up
    # as every store reading -25 to -35% on a perfectly ordinary Saturday:
    #   * a 30-day mean mixes Saturdays with Mondays, and Saturday runs about
    #     1.5x Monday, so the comparison is dominated by the day of week
    #   * Friendship Day sat inside that window at roughly 2x a normal day, and
    #     a mean has no defence against two outliers in thirty
    # Median of like-for-like days has both problems designed out.
    sat = [D - day(7 * k) for k in range(1, 9)]
    base = (st[st.date.isin(sat)].assign(
                atv=lambda d: d.net_sales_inr / d.bills,
                gm=lambda d: (1 - d.cogs_inr / d.net_sales_inr) * 100)
              .groupby("store_id")
              .agg(sales_pd=("net_sales_inr", "median"), bills_pd=("bills", "median"),
                   atv30=("atv", "median"), gm=("gm", "median")))
    w30 = base
    WD = pd.Timestamp(D).strftime("%A")
    y2 = y.merge(w30, left_on="store_id", right_index=True, how="left")
    y2["is_web"] = (y2.store_id == "web").astype(int)
    y2 = y2.sort_values(["is_web", "net_sales_inr"], ascending=[False, False])

    def vs30(cur, base):
        if not base or pd.isna(base):
            return "&nbsp;", ""
        v = (cur / base - 1) * 100
        return f'{dpct(v)} vs typical {WD[:3]}', dcls(v, -3, -8)

    b = ""
    for _, r in y2.iterrows():
        pr = pace.loc[r.store_id] if r.store_id in pace.index else None
        wb = ' <span class="badge bpos">web</span>' if r.store_type == "online" else ""
        fl = ' <span class="badge bneg">behind</span>' if r.gap <= -5 else (
             ' <span class="badge bwarn">watch</span>' if r.gap <= -2 else "")
        s_sub, s_cls = vs30(r.net_sales_inr, r.sales_pd)
        b_sub, b_cls = vs30(r.bills, r.bills_pd)
        a_sub, a_cls = vs30(r.net_sales_inr / r.bills, r.atv30)
        g_sub, g_cls = vs30(r.gross_margin_pct, r.gm)
        b += (f'<tr><td>{r.store_name}{wb}{fl}</td>'
              + cell(inr(r.net_sales_inr), f'{dpct(r.gap)} vs expected<br>{s_sub}', dcls(r.gap)).replace('<td class="r"', '<td class="r gs y-sales"')
              + cell(num(r.bills), b_sub, b_cls).replace('<td class="r"', '<td class="r y-bills"')
              + cell(f'₹{r.net_sales_inr/r.bills:,.0f}', a_sub, a_cls).replace('<td class="r"', '<td class="r y-atv"')
              + cell(f'{r.gross_margin_pct:.0f}%', g_sub, g_cls).replace('<td class="r"', '<td class="r y-margin"')
              + cell(inr(float(l7_by_store.get(r.store_id, 0)) / 7), "per day"
                     ).replace('<td class="r"', '<td class="r gs"'))
        if pr is None:
            b += '<td class="r gs mut" colspan="5">no target set</td></tr>'
            continue
        pc_ = "neg" if pr.vs_pace < -5 else ("warn" if pr.vs_pace < 0 else "pos")
        b += (cell(inr(pr.net_sales_inr), f'{days_gone} of {days_month} days').replace('<td class="r"', '<td class="r gs"')
              + cell(inr(pr.target_inr), f'{pr.attain:.0f}% achieved')
              + cell(dpct(pr.vs_pace), f'should be at {inr(pr.should_be)}', pc_)
              + cell(inr(pr.net_sales_inr + float(fwd_rest.get(r.store_id, 0.0))),
                     f'{(((pr.net_sales_inr + float(fwd_rest.get(r.store_id, 0.0))) / pr.target_inr) * 100 - 100):+.1f}% vs target'
                     if pr.target_inr else "&nbsp;",
                     dcls(((pr.net_sales_inr + float(fwd_rest.get(r.store_id, 0.0))) / pr.target_inr * 100 - 100)
                          if pr.target_inr else 0, -3, -8, 3))
              + cell(inr(pr.need_pd), f'{dpct(pr.stretch)} on the last 7 days',
                     "neg" if pr.stretch > 15 else ("warn" if pr.stretch > 0 else "pos"))
              + '</tr>')
    b += (f'<tr class="tot"><td>Total</td>'
          + cell(inr(ny.net_sales_inr), f'{dpct((ny.net_sales_inr/ny.forecast_net_sales_inr-1)*100)} vs expected',
                 dcls((ny.net_sales_inr / ny.forecast_net_sales_inr - 1) * 100)).replace('<td class="r"', '<td class="r gs y-sales"')
          + cell(num(ny.bills), "bills").replace('<td class="r"', '<td class="r y-bills"')
          + cell(f'₹{ny.net_sales_inr/ny.bills:,.0f}', "average bill").replace('<td class="r"', '<td class="r y-atv"')
          + cell(f'{(1-ny.cogs_inr/ny.net_sales_inr)*100:.0f}%', "margin").replace('<td class="r"', '<td class="r y-margin"')
          + cell(inr(float(l7_by_store.sum()) / 7), "per day").replace('<td class="r"', '<td class="r gs"')
          + cell(inr(m.net_sales_inr.sum()), f'{days_gone} of {days_month} days').replace('<td class="r"', '<td class="r gs"')
          + cell(inr(m.target_inr.sum()), f'{m.net_sales_inr.sum()/m.target_inr.sum()*100:.0f}% achieved')
          + cell(dpct(tpace), f'should be at {inr(m.should_be.sum())}', dcls(tpace))
          + cell(inr(m.net_sales_inr.sum() + float(fwd_rest.sum())),
                 f'{((m.net_sales_inr.sum() + float(fwd_rest.sum())) / m.target_inr.sum() * 100 - 100):+.1f}% vs target',
                 dcls((m.net_sales_inr.sum() + float(fwd_rest.sum())) / m.target_inr.sum() * 100 - 100, -3, -8, 3))
          + cell(inr(tot_need), f'{dpct(tstretch)} on the last 7 days',
                 "neg" if tstretch > 15 else "pos")
          + '</tr>')

    t_store = tile(
        "Store by store — yesterday, and this month",
        "What happened yesterday on the left, whether August lands on the right. Weakest against "
        "expectation first. The website is a peer — it has its own forecast and its own weekday "
        "shape.",
        '<div class="cardbar"><span class="lbl">Yesterday measures</span>'
        '<span id="stSeg"></span></div>'
        '<div class="sc"><table class="mtx cmp" id="stTbl" data-subs="sales,bills,atv,margin">'
        '<thead><tr><th rowspan="2">Store</th>'
        '<th class="r grp gs" id="stGrp" colspan="4">Yesterday</th>'
        '<th class="r grp gs" rowspan="2">Last 7 days<div class="sub2">average day</div></th>'
        f'<th class="r grp gs" colspan="5">{MLAB0} — against target</th></tr><tr>'
        '<th class="r gs y-sales">Sales</th><th class="r y-bills">Bills</th>'
        '<th class="r y-atv">Average bill</th><th class="r y-margin">Margin</th>'
        '<th class="r gs">Sold so far</th><th class="r">Month target</th>'
        '<th class="r">Ahead / behind pace</th><th class="r">On track for</th>'
        '<th class="r">Needed per day</th>'
        f'</tr></thead><tbody>{b}</tbody></table></div>',
        "The last column is the decision: where the daily number needed sits well above the "
        "last seven days' run rate, the gap will not close on its own.",
        pulse="Morning brief", raw=True,
        legend='<span>Every yesterday metric carries its own baseline underneath — the '
               f'<b>median of the last eight {WD}s</b>, so the day of week is held constant '
               'and a festival inside the window cannot drag the comparison the way a '
               '30-day mean did.</span>'
               '<span>Where <b>vs expected</b> and the typical-day baseline disagree, the '
               'forecast is telling you something the store\'s own recent history cannot — '
               'usually a festival effect that did or did not land there.</span>'
               '<span><b>Ahead / behind pace</b> is not "behind the month" — it is behind where '
               '<i>today</i> should be. The share of the month that should have landed by now '
               f'is the forecast\'s, not the calendar\'s: <b>{_cs*100:.0f}%</b> of August against '
               f'{lin*100:.0f}% of its days, because Friendship Day fell on the 2nd.</span>'
               '<span>The <b>month target</b> is the month\'s forecast plus a stretch of 0–8% '
               'per store. A flat trailing run rate does not know August carries two festivals '
               'and set the target 18% low, so every store read ahead all month against a '
               'number that was simply too low.</span>')

    # ── 6b Month on month: three closed-or-running months, side by side ──────
    # Sales only. Target lives one card up — repeating "% of target" here made
    # the same judgement twice with two different denominators (a part month
    # against a whole month's target, next to two closed ones), which is how a
    # reader ends up trusting neither.
    mrows = ""
    for _, r in y2.iterrows():
        wb = ' <span class="badge bpos">web</span>' if r.store_type == "online" else ""
        mrows += f'<tr><td>{r.store_name}{wb}</td>'
        for mk, lab_, (a_, b_) in MONTHS:
            v = mvals[mk].get(r.store_id)
            if v is None:
                mrows += '<td class="r gs mut">—</td>'; continue
            if mk == "m0":
                sub, cls = f'{days_gone} of {days_month} days', ""
            else:
                older = mvals["m2"].get(r.store_id) if mk == "m1" else None
                if older:
                    ch = (v / older - 1) * 100
                    sub, cls = f'{ch:+.1f}% vs {MLAB2}', dcls(ch, -3, -8, 3)
                else:
                    sub, cls = "full month", ""
            mrows += cell(inr(v), sub, cls).replace('<td class="r"', '<td class="r gs"')
        mrows += '</tr>'
    mrows += '<tr class="tot"><td>Total</td>'
    for mk, lab_, _ in MONTHS:
        tv = sum(v for v in mvals[mk].values() if v is not None)
        if mk == "m0":
            sub, cls = f'{days_gone} of {days_month} days', ""
        elif mk == "m1":
            t2 = sum(v for v in mvals["m2"].values() if v is not None)
            ch = (tv / t2 - 1) * 100 if t2 else 0
            sub, cls = f'{ch:+.1f}% vs {MLAB2}', dcls(ch, -3, -8, 3)
        else:
            sub, cls = "full month", ""
        mrows += cell(inr(tv), sub, cls).replace('<td class="r"', '<td class="r gs"')
    mrows += '</tr>'

    t_month = tile(
        "Store by store — month on month",
        "Sales only — the running month next to the two that closed. Target and pace live on the "
        "card above; this one answers a different question, which is whether the business is "
        "growing.",
        '<div class="sc"><table class="mtx cmp"><thead><tr><th>Store</th>'
        + "".join(f'<th class="r gs">{lab}</th>' for _, lab, _ in MONTHS)
        + f'</tr></thead><tbody>{mrows}</tbody></table></div>',
        "A store shrinking month on month while the network grows is losing share to something — "
        "a competitor, a range gap, or a staffing problem. The target card will not show you "
        "that; this one will.",
        raw=True,
        legend='<span>August is a <b>part month</b> and is labelled as one — it is not '
               'comparable with the two beside it and no percentage pretends otherwise. The '
               'card above paces it against target properly.</span>'
               '<span>July carries its change against June, which is the only like-for-like '
               'comparison on this card: two closed months of the same kind.</span>')

    # ── 7/8/9 Area, category, products — the shared template-2 cards ───────
    DIM = cards_dim.build_all(out)

    def dimtile(title, sub, host, action, legend, pulse=None):
        return tile(title, sub,
                    f'<div class="cardbar"><span id="{host}H"></span></div>'
                    f'<div class="sc" id="{host}"></div>',
                    action, pulse=pulse, raw=True, legend=legend)

    LG_DIM = ('<span>Columns are windows. <b>Today</b> and <b>Yesterday</b> are single days; '
              '<b>Last 7</b>, <b>Last 30</b> and the two <b>avg</b> columns are averages per '
              'day; the two <b>total</b> columns are the months added up. The running month '
              'appears as both, so it can be read against a finished month as a rate.</span>'
              '<span>The share under sales is share of that window, so it adds to 100% down '
              'the column. <b>Average basket</b> and <b>average price</b> are ratios — never '
              'divided by days, never summed.</span>')

    t_area = dimtile(
        "Sales by area of the city",
        "Website first, then areas by size over the last 30 days. The website is an area in its "
        "own right rather than something spread across the others.",
        "gArea",
        "An area whose last-7 average sits below its last-30 two weeks running is a catchment "
        "problem, not a store problem — check for a competitor opening.", LG_DIM)

    t_cat = dimtile(
        "Sales by category",
        "Categories by size over the last 30 days. Margin varies a lot between them, so a mix "
        "shift moves the blended margin on its own.",
        "gCat",
        "A category falling on the last-7 against last-30 while the network is flat is a range "
        "problem — take it to the drop review, not the store leads.",
        LG_DIM + '<span><b>Everything / retail stores / website</b> re-ranks and recomputes the whole '
                 'card. Categories do not sell in the same order online as they do in a '
                 'retail store, and that difference is the point of the switch.</span>')

    t_prod = dimtile(
        "Best and worst products",
        "Three lists over one set of columns. The window they are ranked on is a switch, not a "
        "fixed choice — yesterday for a reaction, 30 days for a decision.",
        "gProd",
        "A faller with healthy margin is usually availability. A faller with collapsing margin "
        "is already being marked down. A never-mover is neither — it is cash you have already "
        "spent, sitting on a shelf.",
        LG_DIM + '<span><b>Never moved</b> is counted per store, not per product: across twelve '
                 'channels almost nothing is dead everywhere, and a network-level zero test '
                 'returns an empty list. A product frozen in four stores is four decisions.</span>')

    # ── 10 Discounting moves to a pricing board ─────────────────────────────
    # Left as a pointer, not a tile: on a sales board a discount table is a fact
    # with no lever attached. It needs price elasticity, promo-vs-markdown split
    # and a saving-per-rupee-discounted ratio to be worth anyone's time, and all
    # of that is a pricing conversation. The two margin columns in the snapshot
    # carry the part the sales board genuinely needs — what cost took, and what
    # discount took on top.
    t_disc = ""

    # ── 11 Customers — same template, customer type as the column group ─────
    cv = pd.read_parquet(out / "fact_customer_visit.parquet")
    cv = cv.assign(_d=pd.to_datetime(cv.date))
    SEGN = ["First-time", "Regular", "Returning"]
    _cm = {}

    def cstats(a_, b_):
        k = (a_, b_)
        if k not in _cm:
            w = cv[(cv._d >= str(a_)) & (cv._d <= str(b_))]
            _cm[k] = (w.groupby("seg").agg(sales=("sales", "sum"),
                                           cust=("customer_id", "nunique")),
                      float(w.sales.sum()), int(w.customer_id.nunique()))
        return _cm[k]

    def cust_compute(gk, a_, b_, dv):
        g, tot_s, tot_n = cstats(a_, b_)
        if gk == "ALL":
            sl, n = tot_s, tot_n
        elif gk in g.index:
            sl, n = float(g.loc[gk].sales), int(g.loc[gk].cust)
        else:
            return None
        if not n:
            return None
        return {"sales": sl / dv, "cust": n / dv, "spend": sl / n,
                "mix": (sl / tot_s * 100) if tot_s else None,
                "cmix": (n / tot_n * 100) if tot_n else None}

    PAY_CUST = payload(LROWS, LSECS, SEGN + ["ALL"], cust_compute)
    # Open at four rows, not twenty-three: today, yesterday, the 7-day average
    # and the 7-day total. Everything else folds behind a count in its section
    # header — present, one click away, not competing for attention.
    PIN = {"Today": ["today"], "Each day": ["d0"],
           "Average per day": ["w7_a"], "Total": ["w7_t"]}
    for sec in PAY_CUST["sections"]:
        if sec[0] in PIN:
            sec.append([k for k in PIN[sec[0]] if k in sec[1]])

    t_cust = grid_tile(
        "First-time, regular, returning",
        "The same grid as sales by channel, with customer type as the column group. Identified "
        "customers only — about half of retail-store bills carry a phone number, and roughly two thirds "
        "of web orders.",
        "gCust",
        "Returning volume is what a win-back campaign is supposed to move. If it is flat in "
        "the week after a send, the campaign did not work — whatever the open rate says.",

        bar=metric_bar("cust", "Measures"),
        legend=LG_BLOCKS +
               '<span>Classified by the gap since that customer\'s own previous purchase: '
               '<b>first-time</b> = first ever · <b>regular</b> = within 30 days · '
               '<b>returning</b> = more than 30 days since their last visit.</span>'
               '<span><b>Sales mix</b> adds to 100%. <b>Customer mix</b> does not on any window '
               'longer than a day — the same person can be first-time on the 2nd and regular on '
               'the 20th and is counted in both. <b>All identified</b> is a distinct count, not '
               'their sum.</span>'
               '<span><b>Spend each</b> is the window\'s sales ÷ its distinct customers. Over 30 '
               'days that is what a customer of that type spent in total, across however many '
               'visits — it is never divided by days.</span>')

    # ── 12 Hours ─────────────────────────────────────────────────────────────
    hs = ath[ath.grain_level == "store"].merge(sto[sto.is_current][["store_id", "store_type"]], on="store_id")
    def hour_tile(kind, title, sub, action):
        cur = hs[(hs.date == D) & (hs.store_type == kind)].groupby("hour", as_index=False).agg(
            sales=("net_sales_inr", "sum"), bills=("bills", "sum"))
        h7 = hs[(hs.date > D - day(7)) & (hs.store_type == kind)].groupby("hour", as_index=False).net_sales_inr.mean()
        h7 = h7.rename(columns={"net_sales_inr": "avg7"})
        c = cur.merge(h7, on="hour", how="left")
        c["vs"] = (c.sales / c.avg7 - 1) * 100
        mx = max(c.sales.max(), 1)
        rows = ""
        for _, r in c.iterrows():
            flag = ' <span class="badge bneg">weak</span>' if r.vs <= -15 else ""
            rows += (f'<tr><td class="num">{int(r.hour):02d}:00{flag}</td>'
                     + cell(inr(r.sales), f'{dpct(r.vs)} vs 7-day average', dcls(r.vs, -8, -15))
                     + cell(num(r.bills), "bills")
                     + f'<td><span class="bar" style="width:100px"><i style="width:{r.sales/mx*100:.0f}%;'
                       f'background:var(--acc)"></i></span></td></tr>')
        return tile(title, sub, f'<table><thead><tr><th>Hour</th><th class="r">Sales</th><th class="r">Bills</th>'
                    f'<th></th></tr></thead><tbody>{rows}</tbody></table>', action)
    t_hshop = hour_tile("physical", "Sales through the day — retail stores",
                        "Yesterday against the last 7 days at the same hour. Retail stores trade 10:00–20:00.",
                        "Two weak evening hours on the same store repeated across days is a rota gap — the fix is "
                        "staffing, not promotion.")
    t_hweb = hour_tile("online", "Sales through the day — website",
                       "Yesterday against the last 7 days at the same hour. The website trades 09:00–23:00, a "
                       "different window from the retail stores, so the two are never one curve.",
                       "Web troughs usually mean traffic, not conversion — check whether a campaign send landed "
                       "at the wrong hour.")

    # ── 13 Day of week ───────────────────────────────────────────────────────
    n8 = net.reset_index(); n8["wd"] = pd.to_datetime(n8.date).dt.day_name()
    def dwin(a_, b_):
        w = n8[(n8.date >= a_) & (n8.date <= b_)]
        return w.groupby("wd").net_sales_inr.mean()
    d30, d90 = dwin(D - day(29), D), dwin(D - day(89), D)
    ordr = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    mx = d30.max()
    b = ""
    for w_ in ordr:
        v30, v90 = d30.get(w_, 0), d90.get(w_, 0)
        chg = (v30 / v90 - 1) * 100 if v90 else 0
        b += (f'<tr><td>{w_}</td>' + cell(inr(v30), "avg per day, 30 days")
              + cell(inr(v90), "avg per day, 90 days")
              + cell(dpct(chg), "30-day vs 90-day", dcls(chg, -4, -10))
              + f'<td><span class="bar" style="width:120px"><i style="width:{v30/mx*100:.0f}%;'
                f'background:{"var(--acc)" if v30==mx else "var(--rule2)"}"></i></span></td></tr>')
    t_dow = tile("Which days of the week sell", "Average per day, last 30 days against last 90.",
                 f'<table><thead><tr><th>Day</th><th class="r">Last 30 days</th><th class="r">Last 90 days</th>'
                 f'<th class="r">Shift</th><th></th></tr></thead><tbody>{b}</tbody></table>',
                 "Use the shift column to set the rota, not the raw level — a weekday that is growing deserves "
                 "cover before a Saturday that is already peaking.")

    # ── 14 Forward, broken down by store ─────────────────────────────────────
    fwd_s = fsd[fsd.horizon == "forward"].groupby("store_id", as_index=False).forecast_net_sales_inr.sum()
    last28_s = st[st.date > D - day(28)].groupby("store_id", as_index=False).net_sales_inr.sum()
    fwd_s = fwd_s.merge(last28_s, on="store_id", how="left")
    fwd_s["chg"] = (fwd_s.forecast_net_sales_inr / fwd_s.net_sales_inr - 1) * 100
    fwd_s["label"] = fwd_s.store_id.map(lambda s: names.get(s, s))
    fwd_s = fwd_s.sort_values("forecast_net_sales_inr", ascending=False)
    b = "".join(f'<tr><td>{r.label}</td>' + cell(inr(r.forecast_net_sales_inr), "next 28 days")
                + cell(inr(r.net_sales_inr), "last 28 days")
                + cell(dpct(r.chg), "change", dcls(r.chg, 0, -5))
                + cell(inr(r.forecast_net_sales_inr / 28), "per day") + '</tr>'
                for _, r in fwd_s.iterrows())
    b += (f'<tr class="tot"><td>Total</td>' + cell(inr(fwd28), "next 28 days")
          + cell(inr(prev28), "last 28 days") + cell(dpct(fwd_vs), "change", dcls(fwd_vs, 0, -5))
          + cell(inr(fwd28 / 28), "per day") + '</tr>')
    fw = fnd[fnd.horizon == "forward"].sort_values("date").merge(
        ddm[["date", "days_to_occasion", "occasion_code"]], on="date", how="left").head(14)
    rows_f = "".join(f'<tr><td class="num">{dt(r.date)}</td>' + cell(inr(r.forecast_net_sales_inr), "expected")
                     + f'<td class="mut">{(r.occasion_code.replace("_"," ").title()+" in "+str(abs(int(r.days_to_occasion)))+" days") if pd.notna(r.occasion_code) and r.days_to_occasion < 0 else "—"}</td></tr>'
                     for _, r in fw.iterrows())
    t_fwd = tile("What we expect over the next 28 days",
                 f"Store by store, then day by day. Raksha Bandhan falls on 28 August, so the build-up starts "
                 f"mid-month. In total this is {dpct(fwd_vs)} against the 28 days just gone.",
                 f'<table><thead><tr><th>Store</th><th class="r">Expected</th><th class="r">Last 28 days</th>'
                 f'<th class="r">Change</th><th class="r">Per day</th></tr></thead><tbody>{b}</tbody></table>'
                 f'<table style="margin-top:2px"><thead><tr><th>Date</th><th class="r">Expected sales</th>'
                 f'<th>Festival build-up</th></tr></thead><tbody>{rows_f}</tbody></table>',
                 "Any store expected to grow less than the network into Rakhi is either under-allocated on the "
                 "range or was under-allocated last year and the model has learned it. Check which.")

    # ── stat band ────────────────────────────────────────────────────────────
    n7 = win(D - day(6), D)["s"]; np7 = win(D - day(13), D - day(7))["s"]
    yg = (ny.net_sales_inr / ny.forecast_net_sales_inr - 1) * 100
    mw = win(pd.Timestamp(D).replace(day=1).date(), D); mg = (mw["s"] / mw["f"] - 1) * 100
    wow = (n7 / np7 - 1) * 100
    run_rate = mw["s"] / days_gone
    aug_proj = run_rate * days_month
    aug_tgt = m.target_inr.sum()
    band = [("Sales yesterday", inr(ny.net_sales_inr), f'<span class="{dcls(yg)}">{dpct(yg)} vs expected</span>',
             "Saturday 8 August"),
            ("Last 7 days", inr(n7), f'<span class="{dcls(wow)}">{dpct(wow)} vs the 7 days before</span>',
             f"{dt(D-day(6))} – {dt(D)}"),
            ("August so far", inr(mw["s"]), f'<span class="{dcls(mg)}">{dpct(mg)} vs expected</span>',
             f"{days_gone} of {days_month} days"),
            ("August, projected", inr(aug_proj),
             f'<span class="{dcls((aug_proj/aug_tgt-1)*100,0,-5)}">{dpct((aug_proj/aug_tgt-1)*100)} vs target</span>',
             "at the run rate so far"),
            ("Next 28 days", inr(fwd28), f'<span class="{dcls(fwd_vs,0,-5)}">{dpct(fwd_vs)} vs last 28</span>',
             "Raksha Bandhan on 28 Aug")]
    bandhtml = '<div class="band">' + "".join(
        f'<div class="stat"><div class="l">{l}</div><div class="v num">{v}</div><div class="c">{c}</div>'
        f'<div class="f">{f}</div></div>' for l, v, c, f in band) + '</div>'

    todo = ('<div class="todo"><b>Moved and queued.</b> <b>Discounting has left this board</b> — on a sales board '
            'it is a fact with no lever attached. It belongs on a pricing board with elasticity, a promo-vs-markdown '
            'split and a saving-per-rupee-discounted ratio; the two margin columns in the snapshot carry the part '
            'sales genuinely needs. <b>For the inventory board:</b> percentage of SKUs that sold at all, per store '
            'per day, and over 7 / 30 days and the month — with the non-sellers list one question away. '
            '<b>Still queued:</b> forecast vintages (a plan frozen at month start, a daily-refreshed forecast and an '
            'intraday one) so an hourly view can show how today\'s expectation has moved since opening; linking '
            'every metric to its own baseline in the semantic layer so a tile never has to be told which comparison '
            'it owns; a "today so far" mode that marks the number as still maturing; and basket composition, which '
            'needs no new data.</div>')

    CHART_HTML, CHART_JS, CHART_CSS = cards_charts.build_cards(out)

    js = ("""<script>
__GRID__
var PAY_CHAN=__PCHAN__, PAY_CUST=__PCUST__;
var CH_G=[{k:'web',label:'Website',badge:'<span class="badge bpos" style="margin-right:5px">web</span>'},
          {k:'STORES',label:'Retail stores'},{k:'NETWORK',label:'Total'}];
var CH_M={sales:'Sales',bills:'Bills',atv:'Average bill',margin:'Margin'};
var CH_SHORT={sales:'Sales',bills:'Bills',atv:'Avg bill',margin:'Margin'};
var SEG_G=[{k:'First-time',label:'First-time'},{k:'Regular',label:'Regular'},
           {k:'Returning',label:'Returning'},{k:'ALL',label:'All identified'}];
var CU_M={sales:'Sales',cust:'Customers',spend:'Spend each'};
/* Full labels: the short forms were shorthand from the single-select days,
   and with two measures on by default there is room to say what they are. */
var CU_SHORT={sales:'Sales',cust:'Customers',spend:'Spend each'};
/* Multi-select, same contract as every other card: from All one click narrows,
   after that each click adds or removes, one always stays lit. */
var MS={chan:{all:['sales','bills','atv','margin'], on:['sales','atv'],   lab:CH_SHORT, draw:null},
        cust:{all:['sales','cust','spend'],         on:['sales','spend'], lab:CU_SHORT, draw:null}};
/* whatever the reader last chose wins over the shipped default */
Object.keys(MS).forEach(function(id){ MS[id].on = prefOn(id, MS[id].all, MS[id].on); });

function chanCell(rk,g,m,wide){
 var d=PAY_CHAN.data[rk]; var o=d?d[g]:null; if(!o) return {};
 var has=!(o.gap===null||o.gap===undefined);
 if(m==='sales') return {v:inr(o.sales), s:has?(pc(o.gap)+(wide?'':' vs expected')):'', c:has?dcls(o.gap):''};
 if(m==='bills') return {v:nf(o.bills), s:(g==='NETWORK'?'':o.bshare.toFixed(0)+(wide?'%':'% of bills'))};
 if(m==='atv')   return {v:rup(o.atv), s:(wide?'':'per bill')};
 return {v:o.margin.toFixed(1)+'%', s:o.mcost.toFixed(1)+(wide?' gross':'% before discount')};
}
function custCell(rk,g,m,wide){
 var d=PAY_CUST.data[rk]; var o=d?d[g]:null; if(!o) return {};
 var all=(g==='ALL');
 if(m==='sales') return {v:inr(o.sales),
   s: all?(wide?'':'identified'):(o.mix===null?'':o.mix.toFixed(0)+(wide?'%':'% of sales'))};
 if(m==='cust') return {v:nf(o.cust),
   s: all?'distinct':(o.cmix===null?'':o.cmix.toFixed(0)+(wide?'%':'% of customers'))};
 var days=PAY_CUST.rows[rk].days;
 return {v:rup(o.spend), s:(days>1?(wide?days+'d':'over '+days+' days'):(wide?'':'per customer'))};
}
function drawChan(){var on=MS.chan.on, wide=on.length>1;
 grid(document.getElementById('gChan'), PAY_CHAN, CH_G,
      on.map(function(k){return {k:k,label:wide?CH_SHORT[k]:CH_M[k]};}),
      function(rk,g,m){return chanCell(rk,g,m,wide);}, {dense:wide});}
function drawCust(){var on=MS.cust.on, wide=on.length>1;
 grid(document.getElementById('gCust'), PAY_CUST, SEG_G,
      on.map(function(k){return {k:k,label:CU_SHORT[k]};}),
      function(rk,g,m){return custCell(rk,g,m,wide);}, {dense:on.length>2, key:'cust'});}
REDRAW['cust']=function(){drawCust();};
MS.chan.draw=drawChan; MS.cust.draw=drawCust;
function msPaint(id){var C=MS[id], box=document.getElementById(id+'Box'); if(!box) return;
 Array.prototype.forEach.call(box.children,function(b){var k=b.dataset.v;
  b.classList.toggle('on', k==='all'? C.on.length===C.all.length : C.on.indexOf(k)>=0);});}
function msPick(id,k){var C=MS[id];
 if(k==='all') C.on=C.all.slice();
 else if(C.on.length===C.all.length) C.on=[k];
 else{var i=C.on.indexOf(k);
  if(i>=0){if(C.on.length>1)C.on.splice(i,1);} else C.on.push(k);
  C.on.sort(function(a,b){return C.all.indexOf(a)-C.all.indexOf(b);});}
 prefPick(id, C.on); C.draw(); msPaint(id);}
['chan','cust'].forEach(function(id){
 var host=document.getElementById(id+'Seg'); if(!host) return;
 var C=MS[id], box=document.createElement('div');
 box.className='seg msel'; box.id=id+'Box';
 ['all'].concat(C.all).forEach(function(k){
  var b=document.createElement('button'); b.dataset.v=k;
  b.textContent=(k==='all'?'All':C.lab[k]);
  b.addEventListener('click',function(){msPick(id,k);}); box.appendChild(b);});
 host.appendChild(box); msPaint(id);});
drawChan(); drawCust(); dimMount();

var MX=__PAYLOAD__, iso_=null;
var GM=['sales','exp','wk'];   // all three on by default
function f_(n){var a=Math.abs(n);
 if(a>=1e7)return '\\u20b9'+(n/1e7).toFixed(2)+'Cr'; if(a>=1e5)return '\\u20b9'+(n/1e5).toFixed(1)+'L';
 if(a>=1e3)return '\\u20b9'+(n/1e3).toFixed(1)+'k'; return '\\u20b9'+Math.round(n);}
function render(){
 var h='<tr><th>Store</th>';
 MX.dates.forEach(function(x){h+='<th class="r">'+x.slice(8)+'/'+x.slice(5,7)+'</th>'});
 document.getElementById('mxh').innerHTML=h+'</tr>';
 var b='', rows=MX.rows;
 if(iso_) rows=rows.filter(function(x){return x.id===iso_});
 rows.forEach(function(row){
  var cls=row.type==='rollup'?(row.id==='NETWORK'?'tot':'sub'):'';
  b+='<tr class="'+cls+'"><td style="cursor:pointer" onclick="iso(\\''+row.id+'\\')">'+row.name+
     (iso_===row.id?' <span class="badge bwarn">only this</span>':'')+'</td>';
  row.c.forEach(function(c){
   if(!c){b+='<td class="cellx mut">\\u2014</td>';return}
   /* One cell, whatever is selected stacked inside it. Sales on top when it is
      on; the two comparisons underneath, each labelled, so a cell showing only
      percentages still says what they are against. */
   var t='<td class="cellx">';
   if(GM.indexOf('sales')>=0) t+='<div>'+f_(c.s)+'</div>';
   [['exp',c.f,'exp'],['wk',c.l,'wk']].forEach(function(pr){
    if(GM.indexOf(pr[0])<0) return;
    if(!pr[1]){t+='<div class="sub2">&nbsp;</div>';return}
    var q=(c.s/pr[1]-1)*100, kk=(q<=-8?'neg':(q<=-3?'warn':(q>=5?'pos':'')));
    var lead=(GM.indexOf('sales')<0 && GM[0]===pr[0]);
    t+='<div class="'+(lead?'num v1 ':'sub2 ')+kk+'">'+(q>0?'+':'')+q.toFixed(0)+'% '
      +(lead?'':pr[2])+'</div>';});
   b+=t+'</td>';});
  b+='</tr>';});
 document.getElementById('mxb').innerHTML=b;}
function iso(id){iso_=(iso_===id?null:id);render();}
var GM_ALL=['sales','exp','wk'],
    GM_LAB={sales:'Sales', exp:'vs expected', wk:'vs last week'};
function gmPick(m){
 if(m==='all') GM=GM_ALL.slice();
 else if(GM.length===GM_ALL.length) GM=[m];
 else{var i=GM.indexOf(m);
  if(i>=0){if(GM.length>1)GM.splice(i,1);} else GM.push(m);
  GM.sort(function(a,b){return GM_ALL.indexOf(a)-GM_ALL.indexOf(b);});}
 gmPaint(); render();}
function gmPaint(){var box=document.getElementById('measBox'); if(!box) return;
 Array.prototype.forEach.call(box.children,function(b){var k=b.dataset.v;
  b.classList.toggle('on', k==='all'? GM.length===GM_ALL.length : GM.indexOf(k)>=0);});}
(function(){var host=document.getElementById('measSeg'); if(!host) return;
 var box=document.createElement('div'); box.className='seg msel'; box.id='measBox';
 ['all'].concat(GM_ALL).forEach(function(m){
  var b=document.createElement('button'); b.dataset.v=m;
  b.textContent=(m==='all'?'All':GM_LAB[m]);
  b.addEventListener('click',function(){gmPick(m);}); box.appendChild(b);});
 host.appendChild(box); gmPaint();})();
/* Multi-select over the Yesterday group. Several measures can be lit at once —
   "sales and bills only" is the common ask and a one-of toggle cannot say it.
   One measure always stays lit, so the group can never collapse to nothing.
   Built as DOM rather than an HTML string: inline onclick needs quote escaping
   through Python -> JS -> attribute, and that is where it goes wrong. */
var ST_ALL=['sales','bills','atv','margin'],
    ST_LAB={sales:'Sales',bills:'Bills',atv:'Avg bill',margin:'Margin'},
    ST_ON=prefOn('stores', ST_ALL, ST_ALL.slice());   // all four by default: this is the
                                     // morning checklist, not a grid
function stApply(){
 var t=document.getElementById('stTbl'); if(!t) return;
 ST_ALL.forEach(function(m){
  var show=ST_ON.indexOf(m)>=0, lead=(m===ST_ON[0]);
  t.querySelectorAll('.y-'+m).forEach(function(e){
   e.style.display=show?'':'none'; e.classList.toggle('gs',lead);});});
 document.getElementById('stGrp').colSpan=ST_ON.length;
 var box=document.getElementById('stSegBox'); if(!box) return;
 Array.prototype.forEach.call(box.children,function(b){
  var k=b.dataset.m;
  b.classList.toggle('on', k==='all'? ST_ON.length===ST_ALL.length : ST_ON.indexOf(k)>=0);});
}
function stPick(m){
 if(m==='all'){ ST_ON=ST_ALL.slice(); }
 else if(ST_ON.length===ST_ALL.length){ ST_ON=[m]; }   // from All, one click narrows
 else{var i=ST_ON.indexOf(m);
  if(i>=0){if(ST_ON.length>1)ST_ON.splice(i,1);} else ST_ON.push(m);
  ST_ON.sort(function(a,b){return ST_ALL.indexOf(a)-ST_ALL.indexOf(b);});}
 prefPick('stores', ST_ON); stApply();
}

(function(){var host=document.getElementById('stSeg'); if(!host) return;
 var box=document.createElement('div'); box.className='seg msel'; box.id='stSegBox';
 ['all'].concat(ST_ALL).forEach(function(m){
  var b=document.createElement('button'); b.dataset.m=m;
  b.textContent=(m==='all'?'All':ST_LAB[m]);
  b.addEventListener('click',function(){stPick(m);}); box.appendChild(b);});
 host.appendChild(box); stApply();})();
render();

/* ── boot ───────────────────────────────────────────────────────────────
   The grid cards mount their own outline as they draw. The snapshot is
   server-rendered, so it is mounted once here. Both read the same saved
   state, so a section closed on one visit is closed on the next. */
mountOutline(document);

(function(){
 var box = document.getElementById('secdef');
 function paint(){
  var open = secDefault();
  [].forEach.call(box.children, function(b){
   b.classList.toggle('on', (b.dataset.v === 'open') === open); });
 }
 [].forEach.call(box.children, function(b){
  b.addEventListener('click', function(){
   /* changing the default is not a bulk expand: it drops the per-section
      overrides so every section goes back to answering to the default */
   PREF.set('secdefault', b.dataset.v === 'open');
   PREF.drop('sec:');
   paint();
   [].forEach.call(document.querySelectorAll('tr.sec[data-sid]'), function(tr){
    osec(tr.dataset.sid, secDefault(), false); });
  }); });
 paint();
})();
__PHONE__
</script>"""
          .replace("__GRID__", GRID_JS + cards_dim.payload_js(DIM) + CHART_JS)
          .replace("__PHONE__", PHONE_JS)
          .replace("__PCHAN__", json.dumps(PAY_CHAN, default=str))
          .replace("__PCUST__", json.dumps(PAY_CUST, default=str))
          .replace("__PAYLOAD__", json.dumps(mxp)))

    doc = ("""<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sales</title>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600&family=Spline+Sans+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>__CSS__</style></head><body data-board="sales" data-secdefault="open"><div class="wrap">
<div class="topbar"><h1>Sales</h1>
<div class="tgrp"><span class="lbl">Sections</span>
<div class="seg" id="secdef"><button data-v="open">Open</button><button data-v="closed">Collapsed</button></div>
<button class="tbtn" onclick="var h=document.documentElement;
 h.dataset.theme=h.dataset.theme==='dark'?'light':'dark'">Light / dark</button></div></div>
<p class="q">What we sold, where it came from, and how that compares with what we expected —
for the daily check and the weekly sales review. Saturday 8 August 2026.</p>
""".replace("__CSS__", CSS + CHART_CSS)
           + bandhtml + t_exc
           + '<div class="vh">Sales snapshot</div>' + t_snap + t_chan
           + '<div class="vh">Store by store</div>' + t_store + t_month + t_grid
           + '<div class="vh">Where it came from</div>' + t_area + t_cat + t_prod
           + '<div class="vh">What moved it</div>' + t_cust + CHART_HTML + todo
           + js + DEVBAR + "</div></body></html>")
    (dest / "board_sales.html").write_text(doc)
    print(f"wrote {dest/'board_sales.html'} ({len(doc):,} bytes)")


if __name__ == "__main__":
    main()
