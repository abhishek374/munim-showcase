"""
Products & Drops board — the third Munim board, after the Sales board and the
Hourly deep dive. Imports the shared shell (lab_shell) rather than copying it;
adds only the CSS classes genuinely new to this board's patterns (outline
gutter, badges, pager, cross buttons, ramp bars, occasion drill-down), mirrored
from build_board_sales.py's own local extension of the same shell.

Built to mockup/Product_Board_v4.dc.html (sign-off copy). Data is real, from
data/v3 — the mockup's "2,180 SKUs" is fabricated sample-data dressing; the
real catalogue is 120 SKUs and every number on this board is computed from it.

Run: python3 build_board_product.py
"""
from __future__ import annotations

import html as _html
import json
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table
from lab_shell import CSS as BASE_CSS, GLYPH, PICON, GRID_JS, PHONE_JS

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "v3"
OUTP = ROOT / "board_product.html"


# ── formatting helpers (same grammar as the Sales board) ────────────────────
def inr(n):
    if n is None or (isinstance(n, float) and np.isnan(n)):
        return "—"
    n = float(n)
    a = abs(n)
    if a >= 1_00_00_000: return f"₹{n/1_00_00_000:.2f}Cr"
    if a >= 1_00_000:    return f"₹{n/1_00_000:.1f}L"
    if a >= 1_000:       return f"₹{n/1_000:.1f}k"
    return f"₹{round(n)}"


def num(n):
    if n is None or (isinstance(n, float) and np.isnan(n)):
        return "—"
    return f"{int(round(n)):,}"


def pct(v, d=0):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return "—"
    return f"{v:.{d}f}%"


def dpct(v, d=1):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return "—"
    return f"{v:+.{d}f}%"


def dcls(v, warn=-3.0, bad=-8.0, good=5.0):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return ""
    if v <= bad: return "neg"
    if v <= warn: return "warn"
    if v >= good: return "pos"
    return ""


def esc(s):
    return _html.escape(str(s), quote=True)


def dt(d):
    return pd.Timestamp(d).strftime("%d %b")


def dtw(d):
    return pd.Timestamp(d).strftime("%a %d %b")


# ── local CSS extension (namespaced; not a re-invention of house tokens) ────
# The outline-gutter block is copied verbatim from build_board_sales.py's own
# local extension of the shell — the same pattern, so a second board does not
# invent a second way to draw a collapse control. Badges/cardbar likewise.
# Pager, cross buttons, ramp bars and the occasion drill-down grid are new to
# THIS board (no other card needed them) and are namespaced accordingly.
LOCAL_CSS = """
th.ogc,td.ogc{padding-left:36px!important;position:relative}
table.dense th.ogc,table.dense td.ogc{padding-left:30px!important}
td.ogs{padding-left:12px!important;padding-right:12px}
.ogwrap{position:sticky;left:12px;display:flex;align-items:flex-start;gap:9px;width:max-content;max-width:520px}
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
tr.opt.ohid{display:none}
/* Top-sellers pager rows carry data-page but never opt — scoped to this
   attribute alone so it can't interact with the .opt.ohid fold pattern above. */
tr[data-page].ohid{display:none}
.badge{display:inline-flex;border-radius:999px;padding:1px 8px;font-size:10px;font-weight:500;vertical-align:1px;white-space:nowrap}
.bneg{background:color-mix(in srgb,var(--neg) 12%,transparent);color:var(--neg)}
.bwarn{background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--warn)}
.bpos{background:color-mix(in srgb,var(--pos) 12%,transparent);color:var(--pos)}
.bmut{background:var(--hov);color:var(--mut)}
tr.tot td{background:var(--acc-soft);font-weight:600;border-top:2px solid var(--rule2)}
tr.skur td{background:var(--panel,var(--hov));font-size:12px;color:var(--mut)}
.pgr{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--mut)}
.pgr button{border:1px solid var(--rule2);background:var(--surface);border-radius:7px;font:inherit;
font-size:12px;color:var(--mut);padding:2px 10px;cursor:pointer}
.pgr button:disabled{opacity:.35;cursor:default}
.occrow{cursor:pointer}
.occrow:hover td{background:var(--hov)}
.occopen td{background:var(--hov);font-weight:600}
.occdet{background:var(--panel,var(--hov))}
.occdet td{white-space:normal}
.occdet.ohid{display:none}
.ramp{display:flex;gap:6px;align-items:flex-end;height:60px;margin-top:22px}
.ramp .rb{width:34px;background:color-mix(in srgb,var(--acc) 55%,#d9a13c);border-radius:3px 3px 0 0;position:relative}
.ramp .rl{position:absolute;top:100%;left:0;right:0;text-align:center;font-size:9px;color:var(--mut2);margin-top:3px}
.ramp .rv{position:absolute;bottom:100%;left:0;right:0;text-align:center;font-size:9.5px;color:var(--mut);margin-bottom:2px;white-space:nowrap}
.detgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;padding:4px 0 6px}
.detblk .dh{font-size:10.5px;color:var(--mut2);text-transform:uppercase;letter-spacing:.06em;margin-bottom:5px}
.detblk .drow{display:flex;justify-content:space-between;gap:12px;font-size:12px;padding:2.5px 0}
.band{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:12px;margin-top:20px}
.stat{background:var(--surface);border:1px solid var(--rule);border-radius:14px;padding:14px 15px;box-shadow:var(--shadow-sm)}
.stat .l{font-size:11px;color:var(--mut2)}
.stat .v{font-size:29px;font-weight:600;letter-spacing:-.02em;line-height:1.1;margin-top:5px}
.stat .c{font-size:12px;margin-top:3px}.stat .f{font-size:10.5px;color:var(--mut2);margin-top:3px}
section.variant{display:none}section.variant.on{display:block}
/* Attributes card: .mut (var(--mut2)) reads too close to --surface at 11px in
   this table's numeric cells (~2.7:1 contrast) — reads as blank rather than
   a light value. Scoped bump to the darker --mut (~5.4:1) for this card only. */
#attrU td.mut,#attrU td .mut{color:var(--mut)}
/* What-needs-you-today exceptions card — ported verbatim from
   build_board_sales.py's own local extension of the shell (not in lab_shell
   itself), so the pattern doesn't drift between the two boards that use it. */
.exc{display:flex;gap:13px;padding:13px 18px;border-top:1px solid var(--rule)}
.exc:first-of-type{border-top:0}
.excl{width:5px;align-self:stretch;border-radius:3px;flex:0 0 5px}
.exct{font-size:13.5px;font-weight:600}.excd{font-size:12.5px;color:var(--mut);margin-top:3px;line-height:1.5}
.exca{font-size:12px;color:var(--acc);margin-top:5px;font-weight:500}
@media (max-width:700px){
 .band{grid-template-columns:1fr 1fr;gap:8px}
 .stat{padding:10px 11px;border-radius:11px}
 .stat .l{font-size:10px}.stat .v{font-size:20px;margin-top:2px}.stat .c{font-size:10.5px}.stat .f{font-size:9.5px}
 .exc{padding:11px 12px;gap:10px}
 .exct{font-size:12.5px;line-height:1.35}
 .excd{font-size:11.5px;line-height:1.45}
 .exca{font-size:11.5px}
}
"""

# Tiny board-local JS: outline collapse (mountOutline from the shared shell
# already handles this — no local reinvention), a seg-switch for the
# server-rendered channel/quadrant/count-value panes (all panes are FULL
# markup; JS only toggles which is visible — a JS-disabled reader sees the
# first/default pane complete, never an empty one), the occasion row
# drill-down toggle, and the top-sellers pager. All are enhancements over a
# complete server-rendered table, per guideline §8.
LOCAL_JS = r"""
function swap(groupId, val){
  document.querySelectorAll('#'+groupId+' > section.variant').forEach(function(s){
    s.classList.toggle('on', s.dataset.v === val);
  });
  document.querySelectorAll('#'+groupId+'Seg button').forEach(function(b){
    b.classList.toggle('on', b.dataset.v === val);
  });
}
document.addEventListener('click', function(e){
  var b = e.target.closest('[data-swap]');
  if (b){ swap(b.dataset.swap, b.dataset.v); }
  var o = e.target.closest('.occrow');
  if (o && o.dataset.det){
    var det = document.getElementById(o.dataset.det);
    var open = !det.classList.contains('ohid');
    det.classList.toggle('ohid', open);
    o.classList.toggle('occopen', !open);
  }
  var og = e.target.closest('.ogb');
  if (og){
    var tr = og.closest('tr[data-sid]');
    if (tr && tr.dataset.sid){
      var sid = tr.dataset.sid;
      var open = !tr.classList.contains('on');
      tr.classList.toggle('on', open);
      og.textContent = open ? '−' : '+';
      document.querySelectorAll('tr[data-sid="'+sid+'"]').forEach(function(r){
        if (r === tr) return;
        r.classList.toggle('og-on', open);
        if (r.classList.contains('opt')) r.classList.toggle('ohid', !open);
      });
    }
  }
});
/* top-sellers pager: rows already carry data-page in the markup (JS-free
   readers see every row); JS slices them into pages of PAGE rows as an enhancement */
(function(){
  document.querySelectorAll('[data-pager]').forEach(function(host){
    var body = document.getElementById(host.dataset.pager);
    if (!body) return;
    var rows = [].slice.call(body.querySelectorAll('tr[data-page]'));
    var pages = Math.max.apply(null, rows.map(function(r){return +r.dataset.page;})) + 1;
    var cur = 0;
    function draw(){
      rows.forEach(function(r){ r.classList.toggle('ohid', +r.dataset.page !== cur); });
      host.querySelector('.pgi').textContent = 'page ' + (cur+1) + ' of ' + pages;
      host.querySelector('.pprev').disabled = cur === 0;
      host.querySelector('.pnext').disabled = cur === pages - 1;
    }
    host.querySelector('.pprev').addEventListener('click', function(){ if (cur>0){cur--; draw();}});
    host.querySelector('.pnext').addEventListener('click', function(){ if (cur<pages-1){cur++; draw();}});
    draw();
  });
})();
"""


def tile(title, sub, body, legend="", extra="", pulse=None, header_right=""):
    btn = (f'<button class="chip">{PICON}<span>{esc(pulse)}</span></button>' if pulse
           else f'<button class="abtn" title="Add to a pulse">{PICON}</button>')
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    # The title/sub block must be an explicit shrinkable flex item (flex:1;
    # min-width:0) — without it, flexbox sizes the row's wrap decision off the
    # sub text's unwrapped (max-content) width, so a long subtitle alone can
    # push header_right onto its own line, flush left, even though the text
    # visually wraps fine once rendered. header_right stays a fixed, non-
    # shrinking block so it never gets squeezed into wrapping itself.
    th_inner = (f'<div class="th" style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">'
                f'<div style="flex:1;min-width:0"><div class="tt">{title}</div><div class="ts">{sub}</div></div>'
                f'<div style="flex:0 0 auto">{header_right}</div></div>') if header_right else \
               f'<div class="th"><div class="tt">{title}</div><div class="ts">{sub}</div></div>'
    return (f'<div class="tile"><div class="thw">{th_inner}<div class="acts">{extra}'
            f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>{btn}</div></div>'
            f'{body}{lg}</div>')


def seg(group_id, opts, default):
    """opts: list of (val, label). Renders the switcher only — panes render separately."""
    btns = "".join(f'<button data-swap="{group_id}" data-v="{v}" class="{"on" if v==default else ""}">{esc(l)}</button>'
                    for v, l in opts)
    return f'<div class="seg" id="{group_id}Seg">{btns}</div>'


def cell(main, sub=None, cls=""):
    s = f'<div class="sub2 {cls}">{sub}</div>' if sub else ""
    return f'<td class="r"><div class="num v1">{main}</div>{s}</td>'


# ═════════════════════════════════════════════════════════════════════════
# DATA
# ═════════════════════════════════════════════════════════════════════════
def load():
    d = {}
    d["ssd"] = pd.read_parquet(DATA / "sales_sku_day.parquet")
    d["sku"] = read_table(DATA, "dim_sku")
    d["sto"] = read_table(DATA, "dim_store")
    d["sa"] = read_table(DATA, "sku_attribute")
    d["sca"] = read_table(DATA, "sku_channel_availability")
    d["inv"] = pd.read_parquet(DATA / "inventory_snapshot.parquet")
    d["fsku"] = pd.read_parquet(DATA / "forecast_sku_day.parquet")
    d["fsto"] = pd.read_parquet(DATA / "forecast_store_day.parquet")
    d["docc"] = read_table(DATA, "dim_occasion")
    d["ddate"] = pd.read_parquet(DATA / "dim_date.parquet")
    d["ddrop"] = read_table(DATA, "dim_drop")
    d["bdrop"] = read_table(DATA, "bridge_drop_sku")
    d["tgt"] = read_table(DATA, "targets")
    d["cohort"] = read_table(DATA, "sku_cohort")

    ssd = d["ssd"]
    ssd["_d"] = pd.to_datetime(ssd.date)
    D = ssd["_d"].max()
    d["D"] = D

    global DATA_START
    DATA_START = ssd["_d"].min()
    d["DATA_START"] = DATA_START

    sto = d["sto"]
    sto_cur = sto[sto.is_current].copy()
    d["sto_cur"] = sto_cur
    stype = dict(zip(sto_cur.store_id, sto_cur.store_type))
    ssd["kind"] = ssd.store_id.map(stype)
    d["stype"] = stype
    d["names"] = dict(zip(sto_cur.store_id, sto_cur.store_name))
    d["phys_stores"] = sorted(sto_cur[sto_cur.store_type == "physical"].store_id)
    d["n_phys"] = len(d["phys_stores"])

    sku = d["sku"]
    sku["_l"] = pd.to_datetime(sku.launch_date)
    sku["_x"] = pd.to_datetime(sku.discontinued_date)
    d["names_sku"] = dict(zip(sku.sku_id, sku.sku_name))
    d["cat_sku"] = dict(zip(sku.sku_id, sku.category))
    d["price_sku"] = dict(zip(sku.sku_id, sku.list_price))
    d["cost_sku"] = dict(zip(sku.sku_id, sku.unit_cost))
    d["pb_sku"] = dict(zip(sku.sku_id, sku.price_band))

    sca = d["sca"]
    sca["lf"] = pd.to_datetime(sca.listed_from)
    sca["lt"] = pd.to_datetime(sca.listed_to)

    fsku = d["fsku"]
    fsku["_d"] = pd.to_datetime(fsku.date)
    fsto = d["fsto"]
    fsto["_d"] = pd.to_datetime(fsto.date)

    inv = d["inv"]
    inv["_d"] = pd.to_datetime(inv.snapshot_date)

    docc = d["docc"]
    docc["_occ"] = pd.to_datetime(docc.occasion_date)
    docc["_ws"] = pd.to_datetime(docc.window_start)
    docc["_we"] = pd.to_datetime(docc.window_end)

    ddrop = d["ddrop"]
    ddrop["_l"] = pd.to_datetime(ddrop.launch_date)
    ddrop["_e"] = pd.to_datetime(ddrop.range_end_date)

    coh = d["cohort"]
    coh["_l"] = pd.to_datetime(coh.launch_date)
    coh["_cd"] = pd.to_datetime(coh.cohort_date)

    return d


def ranged_skus(d, on_date, store_ids=None):
    """SKUs purchasable somewhere (or in store_ids) on on_date."""
    sca = d["sca"]
    m = sca.is_purchasable & (sca.lf <= on_date) & (sca["lt"].isna() | (sca["lt"] >= on_date))
    if store_ids is not None:
        m &= sca.store_id.isin(store_ids)
    return set(sca[m].sku_id)


def ranged_stores_for_sku(d, sku_id, on_date):
    sca = d["sca"]
    m = ((sca.sku_id == sku_id) & sca.is_purchasable &
         (sca.lf <= on_date) & (sca["lt"].isna() | (sca["lt"] >= on_date)))
    return set(sca[m].store_id) & set(d["phys_stores"])


def top_n_to_share(g, share=0.8):
    """g: Series of sales, desc-sortable. Returns count of top SKUs to reach `share`."""
    g = g.sort_values(ascending=False)
    tot = g.sum()
    if tot <= 0:
        return 0
    cum = g.cumsum() / tot
    return int((cum < share).sum()) + 1


def window(ssd, a, b, kind=None):
    m = (ssd["_d"] >= a) & (ssd["_d"] <= b)
    if kind:
        m &= ssd.kind == kind
    return ssd[m]


def new_sku_share(d, w, D):
    """Sales share of SKUs launched within 30 days of D (the ranking window's
    reference date). With this catalogue, nothing landed inside the trailing
    30 days as of D — a real, stated gap, not a zero we invented."""
    sku = d["sku"]
    new_ids = set(sku[sku["_l"] > D - pd.Timedelta(days=30)].sku_id)
    tot = w.net_sales_inr.sum()
    if tot <= 0:
        return 0.0, 0
    return float(w[w.sku_id.isin(new_ids)].net_sales_inr.sum() / tot * 100), len(new_ids)


def day_metrics(d, a, b, kind=None):
    """One window's worth of the stat-band / catalog-pulse metrics."""
    ssd = d["ssd"]
    w = window(ssd, a, b, kind)
    sales = w.net_sales_inr.sum()
    days = (b - a).days + 1
    active = w[w.units > 0].sku_id.nunique()
    store_ids = (d["phys_stores"] if kind == "physical" else
                 (["web"] if kind == "online" else None))
    rng = ranged_skus(d, b, store_ids)
    pct_sold = (active / len(rng) * 100) if rng else None
    g = w.groupby("sku_id").net_sales_inr.sum()
    n80 = top_n_to_share(g) if len(g) else 0
    nshare, _ = new_sku_share(d, w, b)
    fsku = d["fsku"]
    exp = fsku[(fsku["_d"] >= a) & (fsku["_d"] <= b)]
    if kind:
        stype = d["stype"]
        exp = exp[exp.store_id.map(stype) == kind]
    expected = exp.forecast_net_sales_inr.sum()
    vs = ((sales / expected - 1) * 100) if expected else None
    return dict(sales=sales, days=days, active=active, ranged=len(rng), pct_sold=pct_sold,
                n80=n80, nshare=nshare, expected=expected, vs=vs)


def pct_target(pct_sold, is_weekend):
    tgt = 35 if is_weekend else 30
    return tgt, (pct_sold is not None and pct_sold >= tgt)


def card_stat_band(d):
    D = d["D"]
    n_sku = len(d["sku"])
    is_weekend = D.day_name() in ("Saturday", "Sunday")
    m = day_metrics(d, D, D)
    tgt_pct, ok_pct = pct_target(m["pct_sold"], is_weekend)
    mv = day_metrics(d, D, D, "physical")
    mw = day_metrics(d, D, D, "online")
    vscls = dcls(m["vs"]) if m["vs"] is not None else ""
    pcls = "pos" if ok_pct else ("warn" if m["pct_sold"] and m["pct_sold"] >= tgt_pct - 5 else "neg")
    n80cls = "pos" if m["n80"] >= 60 else ("warn" if m["n80"] >= 45 else "neg")
    nscls = "pos" if 8 <= m["nshare"] <= 15 else "warn"

    # newest-launch age, computed live — the "no SKU has launched in the
    # trailing 30 days" caveat below only fires while that's actually true
    newest_age = int((D - d["sku"]["_l"].max()).days)
    zero_note = f' — genuinely, not missing (newest SKU is {newest_age}d old)' if m["nshare"] == 0 else ''

    blocks = [
        ("Sales · yesterday", f'<span class="num {vscls}">{inr(m["sales"])}</span>',
         (f'<span class="{vscls}">{dpct(m["vs"])} vs expected</span>' if m["vs"] is not None else '<span class="mut">no forecast for this day</span>'),
         f'retail {inr(mv["sales"])} · web {inr(mw["sales"])}'),
        ("% of catalog sold", f'<span class="num {pcls}">{pct(m["pct_sold"])}</span>',
         f'<span class="mut">{num(m["active"])} of {num(m["ranged"])} ranged · target ≥{tgt_pct}% on a {"weekend" if is_weekend else "weekday"}</span>',
         ''),
        ("SKUs to 80%", f'<span class="num {n80cls}">{num(m["n80"])}</span>',
         '<span class="mut">SKUs to 80% of sales · target ≥60</span>',
         ''),
        ("New-SKU share", f'<span class="num {nscls}">{pct(m["nshare"])}</span>',
         f'<span class="mut">of sales, ≤30d-old SKUs · target 8–15%{zero_note}</span>',
         ''),
    ]
    stats = "".join(
        f'<div class="stat"><div class="l">{lbl}</div><div class="v">{v}</div><div class="c">{c}</div>'
        + (f'<div class="f">{f}</div>' if f else '') + '</div>'
        for lbl, v, c, f in blocks)
    return f'<div class="band">{stats}</div>', m, mv, mw, D, is_weekend


def pulse_row_html(win_label, note, m, is_weekend, per_day=False):
    tgt_pct, ok_pct = pct_target(m["pct_sold"], is_weekend)
    pcls = "" if ok_pct else "warn"
    ncls = "" if (8 <= m["nshare"] <= 15) else ("warn" if m["nshare"] else "")
    sales = m["sales"] / m["days"] if per_day else m["sales"]
    salestr = inr(sales) + ("/d" if per_day else "")
    vs = m["vs"]
    return (f'<tr><td>{win_label}<div class="sub2">{note}</div></td>'
            f'<td class="r num">{salestr}<div class="sub2" style="text-align:right">'
            f'{dpct(vs) + " vs expected" if vs is not None else "—"}</div></td>'
            f'<td class="r num">{num(m["active"])}</td>'
            f'<td class="r num {pcls}">{pct(m["pct_sold"])}</td>'
            f'<td class="r num">{num(m["n80"])}</td>'
            f'<td class="r num {ncls}">{pct(m["nshare"])}</td></tr>')


def card_catalog_pulse(d, is_weekend):
    D = d["D"]
    ssd = d["ssd"]
    panes = []
    for kind, klabel in ((None, "all"), ("physical", "physical"), ("online", "online")):
        rows = []
        for i in range(7):
            dd = D - pd.Timedelta(days=i)
            wd = dd.day_name() in ("Saturday", "Sunday")
            m = day_metrics(d, dd, dd, kind)
            note = "yesterday" if i == 0 else ""
            rows.append(pulse_row_html(dtw(dd), note, m, wd))
        M0 = D.replace(day=1)
        prevm_end = M0 - pd.Timedelta(days=1)
        M1 = prevm_end.replace(day=1)
        m7 = day_metrics(d, D - pd.Timedelta(days=6), D, kind)
        m30 = day_metrics(d, D - pd.Timedelta(days=29), D, kind)
        mmtd = day_metrics(d, M0, D, kind)
        mprev = day_metrics(d, M1, prevm_end, kind)
        avg_rows = [
            pulse_row_html("7-day average", f"{dt(D - pd.Timedelta(days=6))} – {dt(D)} · per day", m7, is_weekend, per_day=True),
            pulse_row_html("30-day average", f"{dt(D - pd.Timedelta(days=29))} – {dt(D)} · per day", m30, is_weekend, per_day=True),
            pulse_row_html(f"{D.strftime('%B')} so far", f"avg of {mmtd['days']} days", mmtd, is_weekend, per_day=True),
            pulse_row_html(f"{D.strftime('%B')} · total", f"{mmtd['days']} of {D.days_in_month} days", mmtd, is_weekend, per_day=False),
            pulse_row_html(f"{M1.strftime('%B')} · total", "full month", mprev, is_weekend, per_day=False),
        ]
        body = "".join(rows) + f'<tr class="sec"><td colspan="6">Averages &amp; totals</td></tr>' + "".join(avg_rows)
        panes.append(f'<section class="variant {"on" if kind is None else ""}" data-v="{klabel}"><table>'
                      '<thead><tr><th>Window</th><th class="r">Sales</th><th class="r">Active SKUs</th>'
                      '<th class="r">% sold / ranged</th><th class="r">SKUs to 80%</th><th class="r">New-SKU share</th></tr></thead>'
                      f'<tbody>{body}</tbody></table></section>')
    body_html = f'<div class="sc" id="pulseG">{"".join(panes)}</div>'
    return tile(
        "Catalog pulse",
        "The blocks above, day by day — last 7 days, then averages and month totals.",
        body_html,
        header_right=seg("pulseG", [("all", "Overall"), ("physical", "Retail"), ("online", "Website")], "all"),
        legend=(f'<span>Active SKUs = sold ≥1 unit; % sold/ranged target ≥30% weekday, ≥35% weekend. '
                f'SKUs to 80% (top SKUs carrying 80% of sales) target ≥60. New-SKU share (≤30d-old SKUs) target 8–15%.</span>'
                f'<span>A run of misses on % sold or new-SKU share for 3+ days → check ranging and the drop calendar below.</span>'))


# ── SKU maturity ─────────────────────────────────────────────────────────────
# Set from sales_sku_day's own first date in load() below — not a hardcoded
# constant, so the D-N eligibility window tracks the data if it's ever
# regenerated with a different start.
DATA_START = None


def milestone_pct(subset, first_sale, N, D):
    """% of subset that sold >=1 unit within N days of its own launch — only
    counting members (a) old enough to have reached day N and (b) launched on
    or after the sales data's own start date, so a SKU whose real first sale
    could have happened before the data window even opens is never silently
    counted as a non-seller. Returns (pct or None, n_eligible)."""
    elig = subset[(subset.age_days >= N) & (subset["_l"] >= DATA_START)]
    if not len(elig):
        return None, 0
    hit = elig[elig.first_sale.notna() & ((elig.first_sale - elig["_l"]).dt.days <= N)]
    return len(hit) / len(elig) * 100, len(elig)


def cohort_row(label, note, subset, ssd, D, first_sale_map):
    n = len(subset)
    n_meas = int((subset["_l"] >= DATA_START).sum())
    d0, e0 = milestone_pct(subset, subset, 0, D)
    d5, e5 = milestone_pct(subset, subset, 5, D)
    d15, e15 = milestone_pct(subset, subset, 15, D)
    d30, e30 = milestone_pct(subset, subset, 30, D)
    sold_ever = subset[subset.first_sale.notna()]
    till = len(sold_ever) / n * 100 if n else None
    ids = set(subset.sku_id)
    w = ssd[ssd.sku_id.isin(ids)]
    units_tot = w.units.sum()
    web_units = w[w.kind == "online"].units.sum()
    webshare = (web_units / units_tot * 100) if units_tot else None
    price = subset.list_price.mean() if n else None

    if n_meas == 0:
        read = (f"launched before the sales data window opens ({DATA_START.strftime('%d %b %Y')}) — "
                f"the D-N maturity clock is unmeasurable for this cohort")
    elif e5 == 0:
        read = "still maturing — youngest measurable member has not reached day 5"
    else:
        read = None
    return dict(label=label, note=note, n=n, n_meas=n_meas, d0=d0, d5=d5, d15=d15, d30=d30,
                till=till, web=webshare, price=price, read=read)


def cohort_gap(r, mile_ref):
    """First available milestone (D5, else D15, else D30) for a cohort row,
    compared against the whole-catalogue baseline for that same milestone.
    Returns (key, cohort_value, baseline_value, gap) — gap is None when no
    catalogue baseline exists for that milestone. Returns None when the
    cohort has no milestone reading at all yet (still maturing/unmeasured).
    Shared by maturity_row_html (the "ahead/behind the curve" read text) and
    the What-needs-you-today exceptions card, so the two can never disagree
    about which cohort is worst or by how much."""
    for k in ("d5", "d15", "d30"):
        if r[k] is not None:
            base = mile_ref.get(k)
            gap = None if base is None else r[k] - base
            return k, r[k], base, gap
    return None


def maturity_row_html(r, mile_ref):
    def m(v):
        return "—" if v is None else pct(v)
    read = r["read"]
    if read is None:
        g = cohort_gap(r, mile_ref)
        if g is None:
            read = "still maturing"
        else:
            k, val, base, gap = g
            if gap is None:
                read = ""
            elif gap >= 8:
                read = f"ahead of the catalogue's {k.upper()} curve"
            elif gap <= -8:
                read = f"behind the catalogue's {k.upper()} curve"
            else:
                read = "in line with the catalogue's usual curve"
    return (f'<tr><td>{r["label"]}<div class="sub2">{r["note"]}</div></td>'
            f'<td class="r num">{num(r["n"])}</td>'
            f'<td class="r num">{m(r["d0"])}</td><td class="r num">{m(r["d5"])}</td>'
            f'<td class="r num">{m(r["d15"])}</td><td class="r num">{m(r["d30"])}</td>'
            f'<td class="r num">{m(r["till"])}</td><td class="r num">{m(r["web"])}</td>'
            f'<td class="r num mut">{inr(r["price"]) if r["price"] else "—"}</td>'
            f'<td class="mut" style="white-space:normal;font-size:11.5px;min-width:160px">{read}</td></tr>')


def age_bucket_row(win_label, note, w, sku):
    """New-SKU contribution by age: share of the window's units by age bucket
    at time of sale, and the web share within that bucket."""
    if not len(w):
        return dict(win=win_label, note=note, buckets={})
    ww = w.merge(sku[["sku_id", "_l"]], on="sku_id", how="left")
    ww["age_at_sale"] = (ww["_d"] - ww["_l"]).dt.days
    tot = ww.units.sum()
    out = {}
    for key, lo, hi in (("d1", 0, 0), ("new", 1, 7), ("m1", 8, 15), ("m2", 16, 30), ("old", 31, None)):
        m = ww.age_at_sale >= lo
        if hi is not None:
            m &= ww.age_at_sale <= hi
        sub = ww[m]
        share = sub.units.sum() / tot * 100 if tot else None
        webu = sub[sub.kind == "online"].units.sum()
        web = webu / sub.units.sum() * 100 if sub.units.sum() else None
        out[key] = (share, web)
    return dict(win=win_label, note=note, buckets=out)


def age_row_html(r):
    def cell2(key):
        s, w = r["buckets"].get(key, (None, None))
        sv = "—" if s is None else pct(s)
        wv = "—" if w is None else pct(w)
        return f'<td class="r num">{sv}</td><td class="r num mut">{wv}</td>'
    return (f'<tr><td>{r["win"]}<div class="sub2">{r["note"]}</div></td>'
            + "".join(cell2(k) for k in ("d1", "new", "m1", "m2", "old")) + '</tr>')


def build_maturity_pane(d, D, sku_base, coh, ssd_full, cohort_meta, cutoff, kind):
    """One channel's worth of the whole maturity table (whole-catalogue row +
    cohort rows + age-contribution sub-table), all recomputed against a
    channel-filtered slice of ssd (kind=None/'physical'/'online') — the same
    per-channel-recompute pattern card_catalog_pulse uses for day_metrics."""
    ssd = ssd_full if kind is None else ssd_full[ssd_full.kind == kind]
    n_sku = len(sku_base)
    first_sale = ssd[ssd.units > 0].groupby("sku_id")["_d"].min()
    sku = sku_base.copy()
    sku["first_sale"] = sku.sku_id.map(first_sale)
    sku["age_days"] = (D - sku["_l"]).dt.days
    sku = sku.merge(coh[["sku_id", "cohort_id", "_cd", "cohort_label", "source", "drop_name"]],
                     on="sku_id", how="left")

    whole = cohort_row("Whole catalogue", f"all {n_sku} SKUs, by their own launch date", sku, ssd, D, first_sale)
    mile_ref = {"d5": whole["d5"], "d15": whole["d15"], "d30": whole["d30"]}
    d30_gap = f'{100-whole["d30"]:.0f}%' if whole["d30"] is not None else "—"
    n_pre_window = int((sku["_l"] < DATA_START).sum())
    whole_html = (f'<tr class="tot"><td>Whole catalogue<div class="sub2" style="font-weight:400">all {n_sku} SKUs, by their own launch date</div></td>'
                  f'<td class="r num">{num(whole["n"])}</td>'
                  f'<td class="r num">{pct(whole["d0"])}</td><td class="r num">{pct(whole["d5"])}</td>'
                  f'<td class="r num">{pct(whole["d15"])}</td><td class="r num">{pct(whole["d30"])}</td>'
                  f'<td class="r num">{pct(whole["till"])}</td><td class="r num">{pct(whole["web"])}</td>'
                  f'<td class="r num mut">{inr(whole["price"])}</td>'
                  f'<td class="mut" style="font-weight:400;font-size:11.5px">'
                  f'D-N milestones measurable for only {whole["n_meas"]} of {whole["n"]} SKUs (launched on/after '
                  f'{DATA_START.strftime("%d %b %Y")}, when the sales data starts — {n_pre_window} launched earlier) '
                  f'· {d30_gap} of those never sold in their first 30 days</td></tr>')

    # cohorts come from sku_cohort.csv (gen_sku_cohorts.py) — a drop-launch
    # match where one genuinely exists (source == 'drop_launch'), else a
    # chained 7-day rolling window over launch dates. Ordered newest first.
    # Only the last 3 months of cohorts are shown (older ones are hidden, not
    # dropped from the data — the "Whole catalogue" row above is still every
    # SKU regardless of this trim).
    recent_meta = cohort_meta[cohort_meta["_cd"] >= cutoff]
    cohort_rows = []
    cohort_raws = []  # kept alongside the rendered rows so a caller (the
    # exceptions card) can find the worst-gap cohort via cohort_gap() without
    # re-deriving D5/D15/D30 itself — same numbers, one source.
    for row in recent_meta.itertuples():
        subset = sku[sku["cohort_id"] == row.cohort_id]
        n_here = len(subset)
        label = row.cohort_label
        if row.source == "drop_launch":
            note = f"{esc(row.drop_name)} · drop launch"
        else:
            note = f"{n_here} SKU{'s' if n_here != 1 else ''} launched within 7 days of each other"
        r = cohort_row(label, note, subset, ssd, D, first_sale)
        cohort_raws.append(r)
        cohort_rows.append(maturity_row_html(r, mile_ref))

    # new-SKU contribution by age — trailing single days, then non-overlapping
    # trailing windows (7d / 8-15d ago / 16-30d ago), then this-month/last-month
    # calendar totals. "Ago" is counted the same way the 3 daily rows are
    # (D itself = 1 day ago / "yesterday"), so 7d (1-7 days ago) hands off to
    # 8-15d ago with no gap and no overlap.
    windows = []
    for i in range(3):
        dd = D - pd.Timedelta(days=i)
        windows.append((dtw(dd), "yesterday" if i == 0 else "", window(ssd, dd, dd)))
    windows.append(("Last 7 days", f"{dt(D-pd.Timedelta(days=6))} – {dt(D)}", window(ssd, D - pd.Timedelta(days=6), D)))
    windows.append(("8-15 days ago", f"{dt(D-pd.Timedelta(days=14))} – {dt(D-pd.Timedelta(days=7))}",
                     window(ssd, D - pd.Timedelta(days=14), D - pd.Timedelta(days=7))))
    windows.append(("16-30 days ago", f"{dt(D-pd.Timedelta(days=29))} – {dt(D-pd.Timedelta(days=15))}",
                     window(ssd, D - pd.Timedelta(days=29), D - pd.Timedelta(days=15))))
    windows.append(("Last 30 days", f"{dt(D-pd.Timedelta(days=29))} – {dt(D)}", window(ssd, D - pd.Timedelta(days=29), D)))
    M0 = D.replace(day=1); M0e = M0 - pd.Timedelta(days=1); M1 = M0e.replace(day=1)
    M1e = M1 - pd.Timedelta(days=1); M2 = M1e.replace(day=1)
    windows.append((M1.strftime("%B"), "full month", window(ssd, M1, M0e)))
    windows.append((M2.strftime("%B"), "full month", window(ssd, M2, M1e)))
    age_rows = "".join(age_row_html(age_bucket_row(w, n, ww, sku)) for w, n, ww in windows)

    # Two SEPARATE tables — the cohort grid (10 cols) and the age-contribution
    # grid (11 cols: Window + 5 age buckets × 2 sub-columns) do not share a
    # column count, and cramming both into one <table> makes the browser fight
    # to reconcile widths across rows that disagree (house rule §11.6: one
    # <table> = one column shape). Each age-bucket sub-column carries its own
    # explicit, individually-legible label (Share / Web, repeated per bucket)
    # rather than relying on a colspan + a caption nobody's sure spans right.
    cohort_tbl = (f'<table><thead><tr><th>Launch cohort</th><th class="r">SKUs</th>'
                  f'<th class="r">Sold by D0</th><th class="r">D5</th><th class="r">D15</th><th class="r">D30</th>'
                  f'<th class="r">Till date<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-weight:400;font-style:italic;white-space:normal;max-width:130px">% sold ≥1 unit, as of today</span></th>'
                  f'<th class="r">Web share<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-weight:400;font-style:italic">share of units, till date</span></th>'
                  f'<th class="r">Avg unit price</th><th>Read</th></tr></thead><tbody>'
                  f'{whole_html}{"".join(cohort_rows)}</tbody></table>')
    age_heading = ('<div class="secn" style="padding:14px 18px 6px;font-size:11px;color:var(--mut2)">'
                   'New-SKU contribution by age · share of that window\'s units from SKUs of that age, with the web share of those units</div>')
    age_tbl = (f'<table><thead><tr><th>Window</th>'
               + "".join(f'<th class="r">{lbl} · Share</th><th class="r">{lbl} · Web</th>' for lbl in
                         ("&lt;1 day", "1–7 days", "8–15 days", "16–30 days", "Over 30 days"))
               + f'</tr></thead><tbody>{age_rows}</tbody></table>')
    body = cohort_tbl + age_heading + age_tbl
    return body, n_pre_window, cohort_raws, mile_ref


def card_sku_maturity(d):
    D, ssd, sku, coh = d["D"], d["ssd"], d["sku"], d["cohort"]
    n_sku = len(sku)

    n_cohorts = coh["cohort_id"].nunique()
    cohort_sizes = coh.groupby("cohort_id").size()
    median_sz = cohort_sizes.median()
    max_sz = int(cohort_sizes.max())
    cohort_meta = (coh[["cohort_id", "_cd", "cohort_label", "source", "drop_name"]]
                    .drop_duplicates("cohort_id").sort_values("_cd", ascending=False))
    cutoff = D - pd.DateOffset(months=3)
    n_hidden = int((cohort_meta["_cd"] < cutoff).sum())

    panes = []
    n_pre_window = 0
    diag_cohorts, diag_mile_ref = [], {}
    for kind, klabel in ((None, "all"), ("physical", "physical"), ("online", "online")):
        pane_body, n_pre_window, cohort_raws, mile_ref = build_maturity_pane(d, D, sku, coh, ssd, cohort_meta, cutoff, kind)
        panes.append(f'<section class="variant {"on" if kind is None else ""}" data-v="{klabel}">{pane_body}</section>')
        if kind is None:
            diag_cohorts, diag_mile_ref = cohort_raws, mile_ref
    body = f'<div class="sc" id="maturityChanG">{"".join(panes)}</div>'

    # Worst-gap recent cohort vs the whole-catalogue D5/D15/D30 baseline (all
    # channels), for the What-needs-you-today exceptions card — same
    # cohort_gap() the table's own "behind the catalogue's curve" read uses.
    # Only a genuinely negative gap counts (a cohort at or ahead of the
    # baseline is not something today's exceptions panel should flag).
    worst_cohort = None
    worst_gap = None
    for r in diag_cohorts:
        g = cohort_gap(r, diag_mile_ref)
        if g is None or g[3] is None or g[3] >= 0:
            continue
        if worst_gap is None or g[3] < worst_gap:
            worst_gap = g[3]
            worst_cohort = dict(label=r["label"], note=r["note"], n=r["n"], key=g[0], val=g[1], base=g[2], gap=g[3])

    tile_html = tile(
        "SKU maturity",
        "Cohorts = SKUs launched within days of each other, tracked from their own launch date (top row = whole catalogue).",
        body,
        header_right=seg("maturityChanG", [("all", "Overall"), ("physical", "Retail"), ("online", "Website")], "all"),
        legend=(f'<span>D-N = % of the cohort sold ≥1 unit by day N after launch — only counting members old enough '
                f'to have reached day N and launched on/after {DATA_START.strftime("%d %b %Y")}, when the sales data starts '
                f'({n_pre_window} of {n_sku} SKUs launched earlier and are unmeasurable, a real gap not a zero).</span>'
                f'<span>Only cohorts launched in the last 3 months are listed below the whole-catalogue row '
                f'({n_hidden} older hidden, not deleted).</span>'
                f'<span>A cohort behind the catalogue\'s D5 curve → check ranging and floor placement; unsold cohort '
                f'stock lives on Inventory.</span>'))
    return tile_html, worst_cohort


# ── Top sellers ───────────────────────────────────────────────────────────────
def card_top_sellers(d):
    D, ssd, sku = d["D"], d["ssd"], d["sku"]
    PAGE = 10
    ranks = [("yday", "Yesterday", D, D), ("d7", "Last 7 days", D - pd.Timedelta(days=6), D),
             ("d30", "Last 30 days", D - pd.Timedelta(days=29), D)]
    chans = [("all", "All channels", None), ("physical", "Retail", "physical"), ("online", "Website", "online")]
    share_note = {"yday": "share of yesterday's units", "d7": "share of the last 7 days' units",
                  "d30": "share of the last 30 days' units"}
    panes = []
    for rk, rlabel, a, b in ranks:
        for ck, clabel, kind in chans:
            w = window(ssd, a, b, kind)
            g = w.groupby("sku_id").agg(u=("units", "sum")).reset_index()
            g = g[g.u > 0].sort_values("u", ascending=False)
            tot_units = g.u.sum()
            u7 = window(ssd, D - pd.Timedelta(days=6), D, kind).groupby("sku_id").units.sum()
            u30 = window(ssd, D - pd.Timedelta(days=29), D, kind).groupby("sku_id").units.sum()
            uy = window(ssd, D, D, kind).groupby("sku_id").units.sum()
            wall = window(ssd, a, b, None).groupby("sku_id").units.sum()  # own units across all channels, same window
            rows = []
            for i, row in enumerate(g.itertuples()):
                sid = row.sku_id
                own_total = wall.get(sid, 0)
                own_web = window(ssd, a, b, "online").groupby("sku_id").units.sum().get(sid, 0)
                webshare = (own_web / own_total * 100) if own_total else None
                price = d["price_sku"].get(sid)
                ushare = row.u / tot_units * 100 if tot_units else 0
                rows.append(
                    f'<tr data-page="{i // PAGE}"><td class="num mut">{i+1}</td>'
                    f'<td>{esc(d["names_sku"].get(sid, sid))}<div class="sub2">{esc(d["cat_sku"].get(sid, ""))}</div></td>'
                    f'<td class="r num">{num(uy.get(sid, 0))}</td>'
                    f'<td class="r num">{pct(ushare, 2)}</td>'
                    f'<td class="r num mut">{num(u7.get(sid, 0))}</td>'
                    f'<td class="r num mut">{num(u30.get(sid, 0))}</td>'
                    f'<td class="r num">{"—" if webshare is None else pct(webshare)}</td>'
                    f'<td class="r num mut">{inr(price)}</td></tr>')
            n_selling = len(g)
            avg_u = g.u.mean() if n_selling else 0
            avg_u7 = u7[u7.index.isin(g.sku_id)].mean() if n_selling else 0
            avg_u30 = u30[u30.index.isin(g.sku_id)].mean() if n_selling else 0
            avg_price = np.mean([d["price_sku"].get(s) for s in g.sku_id if d["price_sku"].get(s)]) if n_selling else 0
            avg_webshare = np.nanmean([
                (window(ssd, a, b, "online").groupby("sku_id").units.sum().get(s, 0) / wall.get(s, 1) * 100)
                for s in g.sku_id]) if n_selling else 0
            total_row = (f'<tr class="tot"><td></td><td>Average per selling SKU '
                         f'<div class="sub2">across all {n_selling} SKUs active in this window</div></td>'
                         f'<td class="r num">{avg_u:.1f}</td>'
                         f'<td class="r num">{pct(100/n_selling if n_selling else 0, 2)}</td>'
                         f'<td class="r num">{avg_u7:.1f}</td><td class="r num">{avg_u30:.1f}</td>'
                         f'<td class="r num">{pct(avg_webshare)}</td><td class="r num">{inr(avg_price)}*</td></tr>')
            pane_id = f"ts_{rk}_{ck}"
            table = (f'<table><thead><tr><th class="r" style="text-align:left">#</th><th>SKU</th>'
                     f'<th class="r">Units · yest</th>'
                     f'<th class="r">% of units sold<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-weight:400;font-style:italic">{share_note[rk]}</span></th>'
                     f'<th class="r">7d</th><th class="r">30d</th>'
                     f'<th class="r">Web share</th><th class="r">Unit price</th></tr></thead>'
                     f'<tbody id="{pane_id}">{"".join(rows)}{total_row}</tbody></table>')
            pgr = (f'<div class="pgr" data-pager="{pane_id}"><button class="pprev">‹</button>'
                   f'<span class="pgi num">page 1 of {max(1,-(-n_selling//PAGE))}</span><button class="pnext">›</button></div>')
            panes.append(f'<section class="variant {"on" if rk=="yday" and ck=="all" else ""}" data-v="{rk}|{ck}">{table}{pgr}</section>')
    # nested seg switch: rank picker toggles which (rank,chan) key is shown; channel too
    js_extra = """
<script>
(function(){
  var cur = {r:'yday', c:'all'};
  function apply(){
    document.querySelectorAll('#topsG > section.variant').forEach(function(s){
      s.classList.toggle('on', s.dataset.v === (cur.r+'|'+cur.c));
    });
  }
  document.querySelectorAll('#topsRSeg button').forEach(function(b){
    b.addEventListener('click', function(){ cur.r = b.dataset.v;
      document.querySelectorAll('#topsRSeg button').forEach(function(x){x.classList.toggle('on', x===b);}); apply(); });
  });
  document.querySelectorAll('#topsCSeg button').forEach(function(b){
    b.addEventListener('click', function(){ cur.c = b.dataset.v;
      document.querySelectorAll('#topsCSeg button').forEach(function(x){x.classList.toggle('on', x===b);}); apply(); });
  });
})();
</script>"""
    # Both seg groups on one right-aligned row — the buttons (Yesterday/7d/30d,
    # All/Retail/Website) are self-explanatory without a "Ranked on"/"Channel"
    # caption forcing a second line.
    controls = ('<div style="display:flex;gap:10px;align-items:center;justify-content:flex-end;flex-wrap:nowrap">'
                '<div class="seg" id="topsRSeg"><button class="on" data-v="yday">Yesterday</button>'
                '<button data-v="d7">7d</button><button data-v="d30">30d</button></div>'
                '<div class="seg" id="topsCSeg"><button class="on" data-v="all">All</button>'
                '<button data-v="physical">Retail</button><button data-v="online">Website</button></div></div>')
    return tile(
        "Top sellers",
        f"What actually sold, ranked by units — all {sku.shape[0]} SKUs. Web share is of each SKU's own units.",
        f'<div class="sc" id="topsG">{"".join(panes)}</div>' + js_extra,
        header_right=controls,
        legend='<span>The average row is the comparator — a top seller far above it is a genuine multiple, not noise.</span>'
               '<span>Moving 10× the average with thin cover → Inventory (replenish).</span>')


# ── Winners & losers ─────────────────────────────────────────────────────────
def classify_skus(d):
    """One classification per SKU: quadrant, velocity deltas for all three
    windows, contribution, GM contribution, retail/web split, unit price."""
    D, ssd, sku, fsku = d["D"], d["ssd"], d["sku"], d["fsku"]
    w30 = window(ssd, D - pd.Timedelta(days=29), D)
    f30 = fsku[(fsku["_d"] > D - pd.Timedelta(days=29)) & (fsku["_d"] <= D)]
    band = f30.groupby("sku_id").agg(lo=("lower_80_units", "sum"), hi=("upper_80_units", "sum"))
    act = w30.groupby("sku_id").units.sum()
    sales30 = w30.groupby("sku_id").net_sales_inr.sum()
    cogs30 = w30.groupby("sku_id").cogs_inr.sum()
    tot_sales = sales30.sum()
    tot_gp = (sales30 - cogs30.reindex(sales30.index, fill_value=0)).sum()
    g = sales30.sort_values(ascending=False)
    n80 = top_n_to_share(g)
    high_contrib = set(g.index[:n80])
    web30 = w30[w30.kind == "online"].groupby("sku_id").net_sales_inr.sum()
    ret30 = w30[w30.kind == "physical"].groupby("sku_id").net_sales_inr.sum()

    def vel_delta(sid, rk):
        if rk == "yday":
            base = window(ssd, D - pd.Timedelta(days=7), D - pd.Timedelta(days=1)).groupby("sku_id")
            base_u = base.units.sum().get(sid, 0) / 7
            base_v = base.net_sales_inr.sum().get(sid, 0) / 7
            cur_u = window(ssd, D, D).groupby("sku_id").units.sum().get(sid, 0)
            cur_v = window(ssd, D, D).groupby("sku_id").net_sales_inr.sum().get(sid, 0)
        elif rk == "d7":
            cw = window(ssd, D - pd.Timedelta(days=6), D)
            pw = window(ssd, D - pd.Timedelta(days=13), D - pd.Timedelta(days=7))
            base_u = pw.groupby("sku_id").units.sum().get(sid, 0)
            base_v = pw.groupby("sku_id").net_sales_inr.sum().get(sid, 0)
            cur_u = cw.groupby("sku_id").units.sum().get(sid, 0)
            cur_v = cw.groupby("sku_id").net_sales_inr.sum().get(sid, 0)
        else:
            cw = window(ssd, D - pd.Timedelta(days=29), D)
            pw = window(ssd, D - pd.Timedelta(days=59), D - pd.Timedelta(days=30))
            base_u = pw.groupby("sku_id").units.sum().get(sid, 0)
            base_v = pw.groupby("sku_id").net_sales_inr.sum().get(sid, 0)
            cur_u = cw.groupby("sku_id").units.sum().get(sid, 0)
            cur_v = cw.groupby("sku_id").net_sales_inr.sum().get(sid, 0)
        if base_u < 20 and base_v < 2000:
            return None
        return (cur_v / base_v - 1) * 100 if base_v else None

    ranged_today = ranged_skus(d, D)
    rows = {}
    for sid in sku.sku_id:
        a = act.get(sid, 0)
        lo, hi = band.lo.get(sid, np.nan), band.hi.get(sid, np.nan)
        if pd.isna(lo) or pd.isna(hi):
            status = "steady"
        elif a > hi:
            status = "accel"
        elif a < lo:
            status = "decl"
        else:
            status = "steady"
        dormant = (a == 0) and (sid in ranged_today)
        if dormant:
            quad = "Dormant"
        elif status == "accel":
            quad = "Winner" if sid in high_contrib else "Emerging"
        elif status == "decl":
            quad = "Protect" if sid in high_contrib else "Exit?"
        else:
            quad = "Steady"
        s30 = sales30.get(sid, 0)
        gp = s30 - cogs30.get(sid, 0)
        rv, wv = ret30.get(sid, 0), web30.get(sid, 0)
        rows[sid] = dict(
            sku=sid, name=d["names_sku"].get(sid, sid), cat=d["cat_sku"].get(sid, ""),
            quad=quad, s30=s30, gm_contrib=(gp / tot_gp * 100) if tot_gp else 0,
            contrib=(s30 / tot_sales * 100) if tot_sales else 0,
            split=(f"{rv/(rv+wv)*100:.0f} / {wv/(rv+wv)*100:.0f}" if (rv + wv) else "—"),
            price=d["price_sku"].get(sid),
            vel={rk: vel_delta(sid, rk) for rk in ("yday", "d7", "d30")},
        )
    return rows


QUAD_BADGE = {"Winner": "bpos", "Emerging": "bpos", "Protect": "bwarn", "Exit?": "bneg",
              "Steady": "bmut", "Dormant": "bneg"}
VEL_LABEL = {"yday": "yesterday vs the SKU's own trailing 7-day average",
             "d7": "last 7 days vs the prior 7 days", "d30": "last 30 days vs the prior 30 days"}
VEL_SHORT = {"yday": "yest vs own 7d avg", "d7": "last 7d vs prior 7d", "d30": "last 30d vs prior 30d"}


def wl_row_html(r, rk, sid=None, fold=False):
    v = r["vel"][rk]
    if v is None:
        vhtml, vcls = "—", "mut"
    else:
        vcls = "pos" if v > 0 else ("neg" if v < 0 else "")
        vhtml = dpct(v)
    trattr = f' class="opt ohid" data-sid="{sid}"' if fold else ""
    brk = '<span class="brk"></span>' if fold else ""
    return (f'<tr{trattr}><td class="ogc">{brk}{esc(r["name"])}<div class="sub2">{esc(r["cat"])}</div></td>'
            f'<td><span class="badge {QUAD_BADGE[r["quad"]]}">{r["quad"]}</span></td>'
            f'<td class="r num {vcls}">{vhtml}</td>'
            f'<td class="r num">{inr(r["s30"])}</td>'
            f'<td class="r num mut">{r["split"]}</td>'
            f'<td class="r num">{pct(r["contrib"], 1)}</td>'
            f'<td class="r num">{pct(r["gm_contrib"], 1)}</td>'
            f'<td class="r num mut">{inr(r["price"])}</td></tr>')


def card_winners_losers(d):
    rows = classify_skus(d)
    by_quad = {}
    for r in rows.values():
        by_quad.setdefault(r["quad"], []).append(r)
    for q in by_quad:
        by_quad[q].sort(key=lambda r: r["s30"], reverse=True)
    n_accel = len(by_quad.get("Winner", [])) + len(by_quad.get("Emerging", []))
    n_decl = len(by_quad.get("Protect", [])) + len(by_quad.get("Exit?", []))
    band_rows = sorted(by_quad.get("Winner", []) + by_quad.get("Emerging", []), key=lambda r: r["s30"], reverse=True)
    decl_rows = sorted(by_quad.get("Protect", []) + by_quad.get("Exit?", []), key=lambda r: r["s30"], reverse=True)

    quad_defs = [("band", f"Band-breakers · {n_accel + n_decl}"),
                 ("Winner", f"Winner · {len(by_quad.get('Winner', []))}"),
                 ("Protect", f"Protect · {len(by_quad.get('Protect', []))}"),
                 ("Emerging", f"Emerging · {len(by_quad.get('Emerging', []))}"),
                 ("Exit?", f"Exit? · {len(by_quad.get('Exit?', []))}"),
                 ("Steady", f"Steady · {len(by_quad.get('Steady', []))}"),
                 ("Dormant", f"Dormant · {len(by_quad.get('Dormant', []))}")]
    QUAD_NOTE = {"Winner": "high contribution + accelerating", "Protect": "high contribution + declining — investigate before touching price",
                 "Emerging": "low contribution + accelerating", "Exit?": "low contribution + declining",
                 "Steady": "inside their band — the quiet majority", "Dormant": "0 sales for 30d+ while ranged — chronic non-sellers"}

    rk_panes = []
    for rk in ("yday", "d7", "d30"):
        head = ('<thead><tr><th class="ogc">SKU</th>'
                f'<th>Quadrant<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-style:italic">contribution × momentum, vs forecast band</span></th>'
                f'<th class="r">Δ velocity<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-style:italic">{VEL_SHORT[rk]}</span></th>'
                '<th class="r">Sales 30d</th><th class="r">Retail / web</th>'
                '<th class="r">Contrib</th><th class="r">GM contrib</th><th class="r">Unit price</th></tr></thead>')
        # band mode: accelerating (top5→all) and declining (top5→all)
        acc_body = "".join(wl_row_html(r, rk) for r in band_rows[:5])
        acc_rest = "".join(wl_row_html(r, rk, sid="wlacc", fold=True) for r in band_rows[5:])
        dec_body = "".join(wl_row_html(r, rk) for r in decl_rows[:5])
        dec_rest = "".join(wl_row_html(r, rk, sid="wldec", fold=True) for r in decl_rows[5:])
        band_tbl = (f'<table>{head}<tbody>'
                    f'<tr class="sec" data-sid="wlacc"><td class="ogc" colspan="8">'
                    f'<div class="ogwrap"><button class="ogb">+</button><div><span>Accelerating · {n_accel} SKUs rising past their forecast band</span>'
                    f'<div class="secn">top 5 shown by default · + for all {n_accel}</div></div></div></td></tr>'
                    f'{acc_body}{acc_rest}'
                    f'<tr class="sec" data-sid="wldec"><td class="ogc" colspan="8">'
                    f'<div class="ogwrap"><button class="ogb">+</button><div><span>Declining · {n_decl} SKUs falling past their forecast band</span>'
                    f'<div class="secn">top 5 shown by default · + for all {n_decl}</div></div></div></td></tr>'
                    f'{dec_body}{dec_rest}'
                    f'</tbody></table>')
        rk_panes.append(f'<section class="variant {"on" if rk=="yday" else ""}" data-v="{rk}">{band_tbl}</section>')

    quad_panes = []
    for qk, qlabel in quad_defs:
        if qk == "band":
            continue
        rws = by_quad.get(qk, [])
        head = ('<table><thead><tr><th class="ogc">SKU</th><th>Quadrant</th><th class="r">Δ velocity</th>'
                '<th class="r">Sales 30d</th><th class="r">Retail / web</th><th class="r">Contrib</th>'
                '<th class="r">GM contrib</th><th class="r">Unit price</th></tr></thead><tbody>')
        body = f'<tr class="sec"><td class="ogc" colspan="8">{qlabel} <span class="secn">· {QUAD_NOTE[qk]}</span></td></tr>'
        body += "".join(wl_row_html(r, "d30") for r in rws)
        quad_panes.append(f'<section class="variant" data-v="q{qk}">{head}{body}</tbody></table></section>')

    # Both pickers right-aligned, on the header row (see tile()'s header_right)
    # rather than a stacked .cardbar below it.
    controls = ('<div style="display:flex;gap:10px;align-items:center;justify-content:flex-end;flex-wrap:wrap">'
                + '<div class="seg" id="wlQSeg">'
                + "".join(f'<button data-swap="wlQ" data-v="{("band" if qk=="band" else "q"+qk)}" class="{"on" if qk=="band" else ""}">{esc(ql)}</button>' for qk, ql in quad_defs)
                + '</div><div class="seg" id="wlRSeg">'
                + "".join(f'<button data-swap="wlR" data-v="{rk}" class="{"on" if rk=="yday" else ""}">{lab}</button>' for rk, lab in
                          (("yday", "Yesterday"), ("d7", "7d"), ("d30", "30d")))
                + '</div></div>')

    body = (f'<div class="sc" id="wlQ"><section class="variant on" data-v="band"><div id="wlR">{"".join(rk_panes)}</div></section>'
            + "".join(quad_panes) + '</div>')
    return tile(
        "Winners &amp; losers",
        "Every SKU classified by contribution × momentum against its 30-day forecast band.",
        body,
        header_right=controls,
        legend='<span>Quadrants: <b>Winner</b> high contribution + accelerating · <b>Protect</b> high + declining · '
               '<b>Emerging</b> low + accelerating · <b>Exit?</b> low + declining · <b>Steady</b> inside band · <b>Dormant</b> 0 sales 30d+ while ranged.</span>'
               '<span>The Ranked-on picker changes both which SKUs appear and the velocity formula: Δ% needs ≥20 units '
               'or ₹2,000 in the base window so one stray sale can\'t spike a dead SKU.</span>'
               '<span>Winners/Emerging thin on cover → Inventory (replenish); Protect → investigate before repricing; '
               'Exit?/Dormant → Inventory (clear / kill review).</span>')


# ── What attributes are working? ─────────────────────────────────────────────
# (Distribution opportunity — round 1's "parked" notice tile — was removed in
# round 3 at Abhishek's request; the reasoning for why it was parked lives in
# the project docs, not on the board.)
def attr_value_map(d, code):
    """value_text per sku_id for this attribute code (from sku_attribute), or
    dim_sku's own column for the two catalogue-level dimensions."""
    if code == "__category__":
        return d["cat_sku"]
    if code == "__priceband__":
        return d["pb_sku"]
    sa = d["sa"]
    sub = sa[sa.attribute_code == code]
    return dict(zip(sub.sku_id, sub.value_text))


def attr_table(d, code, label, unit_mode, rank_days=30):
    D, ssd = d["D"], d["ssd"]
    vmap = attr_value_map(d, code)
    inv = d["inv"]
    inv_d = inv[inv["_d"] == D]
    inv_d = inv_d.assign(val=inv_d.stock_value_inr, attr=inv_d.sku_id.map(vmap))
    stock_tot = inv_d.val.sum()
    stock_share = inv_d.groupby("attr").val.sum() / stock_tot * 100 if stock_tot else pd.Series(dtype=float)

    def share_for(a, b):
        w = window(ssd, a, b)
        w = w.assign(attr=w.sku_id.map(vmap))
        m = "net_sales_inr" if unit_mode == "value" else "units"
        tot = w[m].sum()
        g = w.groupby("attr")[m].sum()
        return (g / tot * 100) if tot else pd.Series(dtype=float), tot

    sy, _ = share_for(D, D)
    s7, _ = share_for(D - pd.Timedelta(days=6), D)
    s15, _ = share_for(D - pd.Timedelta(days=14), D)
    s30, tot30 = share_for(D - pd.Timedelta(days=29), D)
    wy = window(ssd, D, D).assign(attr=lambda x: x.sku_id.map(vmap))
    unitsy = wy.groupby("attr").units.sum()
    w30 = window(ssd, D - pd.Timedelta(days=29), D).assign(attr=lambda x: x.sku_id.map(vmap))
    units30 = w30.groupby("attr").units.sum()
    sales30 = w30.groupby("attr").net_sales_inr.sum()
    values = sorted(set(vmap.values()) - {None, np.nan}, key=lambda v: -s30.get(v, 0))
    values = [v for v in values if isinstance(v, str)]

    def idx_cls(idx):
        return "pos" if idx >= 120 else ("neg" if idx <= 80 else "")

    rows_html, xid = [], 0
    for v in values:
        idx = (s30.get(v, 0) / stock_share.get(v, np.nan) * 100) if stock_share.get(v, 0) else None
        idx_str = "—" if idx is None or not np.isfinite(idx) else f"{idx:.0f}"
        idx_c = idx_cls(idx) if idx is not None and np.isfinite(idx) else ""
        skus_here = [s for s, vv in vmap.items() if vv == v]
        top_skus = sorted(skus_here, key=lambda s: -sales30.get(vmap.get(s) and s, 0))
        # top 5 by their own 30d sales within this value
        s30_by_sku = window(ssd, D - pd.Timedelta(days=29), D)[window(ssd, D - pd.Timedelta(days=29), D).sku_id.isin(skus_here)].groupby("sku_id").net_sales_inr.sum()
        top5 = s30_by_sku.sort_values(ascending=False).head(5)
        sid_key = f"{code}-{xid}"; xid += 1
        rows_html.append((v, sy, s7, s15, s30, unitsy, units30, sales30, idx_str, idx_c, sid_key, top5, s30_by_sku.sum()))

    body = []
    for i, (v, sy_, s7_, s15_, s30_, uy_, u30_, sl30_, idxs, idxc, sidk, top5, own_tot) in enumerate(rows_html):
        has = len(top5) > 0
        rid = f"{code}r{i}"
        body.append(
            f'<tr data-sid="{rid}"><td class="ogc"><div class="ogwrap">'
            f'<button class="ogb">{"+" if has else "·"}</button>'
            f'<span>{esc(v)}</span></div></td>'
            f'<td class="r num mut">{num(uy_.get(v, 0))}</td>'
            f'<td class="r num mut">{pct(sy_.get(v, 0), 1) if hasattr(sy_,"get") else "—"}</td>'
            f'<td class="r num mut">{pct(s7_.get(v, 0), 1)}</td>'
            f'<td class="r num mut">{pct(s15_.get(v, 0), 1)}</td>'
            f'<td class="r num">{pct(s30_.get(v, 0), 1)}</td>'
            f'<td class="r num mut">{num(u30_.get(v, 0))}</td>'
            f'<td class="r num mut">{inr(sl30_.get(v, 0))}</td>'
            f'<td class="r num {idxc}">{idxs}</td></tr>')
        if has:
            for sid, sv in top5.items():
                sh = sv / own_tot * 100 if own_tot else 0
                body.append(f'<tr class="skur opt ohid" data-sid="{rid}"><td class="ogc"><span class="brk"></span>{esc(d["names_sku"].get(sid, sid))}</td>'
                            f'<td class="r num" colspan="6">{pct(sh,1)} of {esc(v)} · 30d</td>'
                            f'<td class="r num mut">{inr(sv)}</td><td></td></tr>')
    units_tot = w30.units.sum()
    sales_tot = w30.net_sales_inr.sum()
    header = (f'<tr class="sec"><td class="ogc" colspan="5">{label}</td>'
              f'<td class="r num" style="font-weight:600">{num(units_tot)}</td>'
              f'<td class="r num" style="font-weight:600">{inr(sales_tot)}</td>'
              f'<td class="r mut" style="font-weight:400;font-size:10.5px" colspan="2">'
              f'{"count share" if unit_mode=="count" else "value share"} of {len(values)} values, 30d total</td></tr>')
    return header + "".join(body)


ATTR_DIMS = [
    ("__category__", "Category"), ("__priceband__", "Price band"),
    ("colour_family", "Colour"), ("brand_ip", "Character / IP"),
    ("material_class", "Material"), ("size_class", "Size"),
    ("utility", "Utility"), ("breakability", "Breakability"),
    ("giftability", "Giftability"), ("personalisable", "Personalisable"),
    ("gender_skew", "Gender skew"),
]

def card_attributes(d):
    n_sku = len(d["sku"])
    panes = []
    for unit_mode in ("count", "value"):
        body = "".join(attr_table(d, code, label, unit_mode) for code, label in ATTR_DIMS)
        panes.append(f'<section class="variant {"on" if unit_mode=="count" else ""}" data-v="{unit_mode}"><table>'
                      '<thead><tr><th class="ogc">Value</th><th class="r">Units · yest</th><th class="r">Share · yest</th><th class="r">7d</th>'
                      '<th class="r">15d</th><th class="r">30d ▾</th><th class="r">Units · 30d</th><th class="r">Sales · 30d</th>'
                      '<th class="r">Index<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-style:italic">sales ÷ stock share, 30d</span></th></tr></thead>'
                      f'<tbody>{body}</tbody></table></section>')
    controls = ('<div class="seg" id="attrUSeg"><button class="on" data-swap="attrU" data-v="count">Count</button>'
                '<button data-swap="attrU" data-v="value">Value</button></div>')

    return tile(
        "What attributes are working?",
        "One table per attribute · index = sales share ÷ stock share.",
        f'<div class="sc" id="attrU">{"".join(panes)}</div>',
        header_right=controls,
        legend=f'<span>{len(ATTR_DIMS)-2} universal attributes shown, plus Category and Price band — category-scoped '
                f'attributes (animal type, capacity, page count, …) are excluded, meaningless outside their category. '
                f'The + on a row opens its top 5 SKUs.</span>'
                f'<span>Every table is ranked on 30 days (the yest/7d/15d/30d picker isn\'t wired interactively yet).</span>'
                f'<span>Over-indexers set the next drop\'s buy weights and the occasion plan below; under-indexers past '
                f'−20 shape the clearance list on Inventory.</span>')


# ── Demand calendar ───────────────────────────────────────────────────────────
def net_per_day(ssd, a, b):
    w = window(ssd, a, b)
    n = (b - a).days + 1
    return w.net_sales_inr.sum() / n if n else 0, w


def uplift_vs_baseline(ssd, ws, we, base_days=14):
    perday, w = net_per_day(ssd, ws, we)
    base_a, base_b = ws - pd.Timedelta(days=base_days), ws - pd.Timedelta(days=1)
    base_perday, _ = net_per_day(ssd, base_a, base_b)
    up = (perday / base_perday - 1) * 100 if base_perday else None
    return up, perday, base_perday, w


def ramp_bars(ssd, occ_date, base_perday, offsets=(-21, -14, -7, -3, 0)):
    bars, maxv = [], 0
    vals = []
    for t in offsets:
        dd = occ_date + pd.Timedelta(days=t)
        v, _ = net_per_day(ssd, dd, dd)
        up = (v / base_perday - 1) * 100 if base_perday else 0
        vals.append(up)
    maxv = max(vals + [1])
    for t, up in zip(offsets, vals):
        h = max(4, min(52, int(52 * max(up, 0) / maxv))) if maxv > 0 else 4
        lab = "peak" if t == 0 else f"T{t:+d}".replace("+", "")
        bars.append(dict(t=lab, v=dpct(up, 0), h=h))
    return bars, vals


def ramp_start_label(vals, offsets):
    """First T-bucket whose uplift reaches 30% of the peak — a rough
    acceleration point, not a fitted changepoint (no per-day granularity
    finer than these buckets is computed here)."""
    peak = max(vals) if vals else 0
    if peak <= 0:
        return "gradual", None
    for t, v in zip(offsets, vals):
        if v >= 0.3 * peak:
            return (f"T{t:+d}".replace("+", "") if t != 0 else "peak"), t
    return f"T{offsets[0]:+d}".replace("+", ""), offsets[0]


def cat_uplift(d, ws, we, base_days=14):
    ssd = d["ssd"]
    w = window(ssd, ws, we).assign(cat=lambda x: x.sku_id.map(d["cat_sku"]))
    base_a, base_b = ws - pd.Timedelta(days=base_days), ws - pd.Timedelta(days=1)
    bw = window(ssd, base_a, base_b).assign(cat=lambda x: x.sku_id.map(d["cat_sku"]))
    n_days, n_base = (we - ws).days + 1, base_days
    cur = w.groupby("cat").net_sales_inr.sum() / n_days
    base = bw.groupby("cat").net_sales_inr.sum() / n_base
    idx = sorted(set(cur.index) | set(base.index))
    out = []
    for c in idx:
        cu, ba = cur.get(c, 0), base.get(c, 0)
        if ba < 200:
            continue
        out.append((c, (cu / ba - 1) * 100))
    out.sort(key=lambda x: -x[1])
    return out


def top_skus_in_window(d, ws, we, n=4):
    ssd = d["ssd"]
    w = window(ssd, ws, we)
    g = w.groupby("sku_id").units.sum().sort_values(ascending=False)
    return [(d["names_sku"].get(s, s), int(v)) for s, v in g.head(n).items()]


def occ_detail_html(d, ws, we, occ_date, base_perday, dh1_title="What worked · categories"):
    cats = cat_uplift(d, ws, we)[:4]
    skus = top_skus_in_window(d, ws, we)
    bars, vals = ramp_bars(d["ssd"], occ_date, base_perday)
    uplift_rows = "".join(f'<div class="drow"><span>{esc(c)}</span><span class="num {"pos" if v>=0 else "neg"}">{dpct(v,0)}</span></div>' for c, v in cats)
    sku_rows = "".join(f'<div class="drow"><span>{esc(n)}</span><span class="num pos">{v} units</span></div>' for n, v in skus)
    ramp_html = "".join(f'<div class="rb" style="height:{b["h"]}px"><span class="rv">{b["v"]}</span><span class="rl">{b["t"]}</span></div>' for b in bars)
    return (f'<div class="detgrid"><div class="detblk"><div class="dh">{dh1_title}</div>{uplift_rows}</div>'
            f'<div class="detblk"><div class="dh">What worked · top SKUs</div>{sku_rows}</div>'
            f'<div class="detblk"><div class="dh">Demand ramp · uplift vs baseline by T-day</div>'
            f'<div class="ramp">{ramp_html}</div><div style="height:16px"></div>'
            f'<div class="drow" style="font-size:11px;color:var(--mut2)">Baseline = average daily sales in the 14 days before the window opened.</div></div>'
            f'<div class="detblk"><div class="dh">Prepare this year</div>'
            f'<div class="drow" style="justify-content:flex-start;gap:8px"><span class="num" style="color:var(--acc);flex:0 0 auto">→</span>'
            f'<span style="white-space:normal">Lead weighting with {esc(cats[0][0]) if cats else "the top mover"} '
            f'({dpct(cats[0][1],0) if cats else "—"} last time) — check current stock ahead of the ramp.</span></div></div></div>')


def card_calendar_ahead(d):
    D, docc, ssd, fsku = d["D"], d["docc"], d["ssd"], d["fsku"]
    ahead = docc[docc["_occ"] > D].sort_values("_occ")
    ahead = ahead.assign(days_out=(ahead["_occ"] - D).dt.days)
    ahead = ahead[ahead.days_out <= 145]
    rows = []
    nearest_signal = None  # the nearest upcoming occasion with an actual
    # prior-year comparable (a "real signal", in this card's own terms — not
    # the "no comparable year" fallback) — fed to the exceptions card so its
    # opportunity item never disagrees with what this card itself shows.
    for i, (_, o) in enumerate(ahead.iterrows()):
        prior = docc[(docc.occasion_code == o['occasion_code']) & (docc.year == o['year'] - 1)]
        det_html, ramp_at, worked, signal, scls = "", "gradual", "—", "no comparable year", "bmut"
        if len(prior):
            p = prior.iloc[0]
            up, perday, base_perday, _ = uplift_vs_baseline(d["ssd"], p["_ws"], p["_we"])
            cats = cat_uplift(d, p["_ws"], p["_we"])
            worked = ", ".join(f"{c} {dpct(v,0)}" for c, v in cats[:2]) if cats else "no clear signal"
            bars, vals = ramp_bars(d["ssd"], p["_occ"], base_perday)
            ramp_at, _ = ramp_start_label(vals, (-21, -14, -7, -3, 0))
            if up is not None and up >= 40:
                signal, scls = "stock ahead of the ramp", "bneg"
            elif up is not None and up >= 15:
                signal, scls = "review range depth", "bwarn"
            else:
                signal, scls = "steady, no special buy", "bmut"
            days_out = int(o["days_out"])
            if days_out <= 40 and i < 3:
                det_html = occ_detail_html(d, p["_ws"], p["_we"], p["_occ"], base_perday)
            if nearest_signal is None:
                ws_this, we_this = o["_ws"], o["_we"]
                window_days = (we_this - ws_this).days + 1
                fwd_total = fsku[(fsku["_d"] >= ws_this) & (fsku["_d"] <= we_this)].forecast_net_sales_inr.sum()
                recent_start = D - pd.Timedelta(days=window_days - 1)
                recent_actual = window(ssd, recent_start, D).net_sales_inr.sum()
                vs_recent = (fwd_total / recent_actual - 1) * 100 if recent_actual else None
                nearest_signal = dict(name=o["occasion_name"], days_out=int(o["days_out"]),
                                       window_days=window_days, fwd_total=fwd_total, vs_recent=vs_recent,
                                       up=up, worked=worked, signal=signal)
        else:
            worked = "first tracked year — no prior-year comparable in this data window"
        days_out = int(o["days_out"])
        occ_name, occ_code, occ_d = o["occasion_name"], o["occasion_code"], o["_occ"]
        row_id = f"occf{i}"
        det_fallback = '<span class="mut">Drill-down not built for this row in this pass — see report for the representative subset covered.</span>'
        det_body = det_html or det_fallback
        det_block = f'<tr class="occdet ohid" id="{row_id}"><td colspan="6" style="padding:14px 18px">{det_body}</td></tr>'
        last_cmp = (esc(occ_code) + f" '{int(p['year']) % 100:02d}") if len(prior) else "—"
        rows.append(
            f'<tr class="occrow" data-det="{row_id}"><td class="num">{days_out}d</td>'
            f'<td>{esc(occ_name)}<div class="sub2">peak {dt(occ_d)}</div></td>'
            f'<td class="num">{ramp_at}</td>'
            f'<td class="mut">{last_cmp}</td>'
            f'<td style="white-space:normal;min-width:180px;font-size:12px">{esc(worked)}</td>'
            f'<td><span class="badge {scls}">{esc(signal)}</span></td></tr>' + det_block)
    body = ('<table><thead><tr><th>In</th><th>Occasion</th>'
            '<th>Ramp starts<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-style:italic">acceleration point, from last year\'s curve</span></th>'
            '<th>Last comparable</th><th>What worked</th><th>Signal</th></tr></thead><tbody>' + "".join(rows) + '</tbody></table>')
    tile_html = tile(
        "Demand calendar — ahead",
        f"Every demand moment in the next ~{int(ahead.days_out.max())} days ({len(ahead)} occasions), vs its last "
        f"comparable year. Tap a row for the drill-down (nearest 3 only).",
        f'<div class="sc">{body}</div>',
        legend='<span>Uplift is measured against the 14 trading days before the window opened, not a calendar average.</span>'
               '<span>Ramp = the T-day bucket where last year\'s uplift first reached 30% of its peak — a rough read '
               'from 5-point buckets, not a fitted changepoint.</span>'
               '<span>Each occasion\'s top mover sets the current stock check before its ramp date.</span>')
    return tile_html, nearest_signal


def card_calendar_behind(d):
    D, docc, ddrop = d["D"], d["docc"], d["ddrop"]
    behind = docc[docc["_occ"] <= D].copy()
    behind["days_ago"] = (D - behind["_occ"]).dt.days
    behind = behind[behind.days_ago <= 95].sort_values("days_ago")
    rows, i = [], 0
    for _, o in behind.iterrows():
        ws, we, occ_d = o["_ws"], o["_we"], o["_occ"]
        up, perday, base_perday, _ = uplift_vs_baseline(d["ssd"], ws, min(we, D))
        cats = cat_uplift(d, ws, min(we, D))
        headline = (f"{dpct(up,0)} uplift vs baseline" if up is not None else "no baseline signal") + \
                   (f"; {cats[0][0]} led at {dpct(cats[0][1],0)}" if cats else "")
        status = "closed" if we < D else "read so far"
        scls = "bmut" if status == "closed" else "bwarn"
        row_id = f"occb{i}"
        det_html = occ_detail_html(d, ws, min(we, D), occ_d, base_perday, dh1_title="What actually happened") if i < 2 else ""
        det_fallback = '<span class="mut">Drill-down not built for this row in this pass.</span>'
        det_body = det_html or det_fallback
        det_block = f'<tr class="occdet ohid" id="{row_id}"><td colspan="6" style="padding:14px 18px">{det_body}</td></tr>'
        rows.append(
            f'<tr class="occrow" data-det="{row_id}"><td class="num">{int(o["days_ago"])}d ago</td>'
            f'<td>{esc(o["occasion_name"])}<div class="sub2">{dt(occ_d)}</div></td><td class="mut">occasion</td>'
            f'<td class="num" style="font-size:12px">{dt(ws)} → {dt(we)}</td>'
            f'<td style="white-space:normal;min-width:180px;font-size:12px">{esc(headline)}</td>'
            f'<td><span class="badge {scls}">{status}</span></td></tr>' + det_block)
        i += 1
    for dr in ddrop.itertuples():
        launch, end = pd.Timestamp(dr.launch_date), pd.Timestamp(dr.range_end_date)
        end_capped = min(end, D)
        if end < D - pd.Timedelta(days=95) or launch > D:
            continue
        skus_here = set(d["bdrop"][d["bdrop"].drop_id == dr.drop_id].sku_id)
        w = window(d["ssd"], launch, end_capped)
        w = w[w.sku_id.isin(skus_here)]
        units_sold = w.units.sum()
        planned = d["bdrop"][d["bdrop"].drop_id == dr.drop_id].units_planned.sum()
        days_live = (end_capped - launch).days + 1
        window_days = (end - launch).days + 1
        status = "live" if end >= D else "closed"
        # NOT a true sell-through rate: these drop SKUs pre-exist the drop and
        # keep selling through their normal (non-drop) channels for the whole
        # window, so network units sold during the window is not comparable to
        # the drop's own planned buy — units_sold routinely dwarfs units_planned
        # (e.g. 14x on one drop here). A real drop-attributed sell-through would
        # need per-transaction drop tagging, which this dataset does not carry.
        # Stated plainly rather than shown as a (wrong) percentage.
        scls = "bwarn" if status == "live" else "bmut"
        headline = (f"day {days_live} of {window_days} · {num(units_sold)} units sold network-wide for these "
                    f"{len(skus_here)} SKUs (not a sell-through rate — see caveat)")
        row_id = f"occbd{dr.drop_id}"
        det_html = (f'<div class="detgrid"><div class="detblk"><div class="dh">Cohort</div>'
                     f'<div class="drow"><span>SKUs in drop</span><span class="num">{len(skus_here)}</span></div>'
                     f'<div class="drow"><span>Units planned (drop buy)</span><span class="num">{num(planned)}</span></div>'
                     f'<div class="drow"><span>Units sold, network-wide</span><span class="num">{num(units_sold)}</span></div>'
                     f'<div class="drow" style="font-size:11px;color:var(--mut2)">These SKUs pre-date the drop and keep '
                     f'selling through normal channels — the ratio above is not a sell-through rate.</div></div></div>')
        det_block = (f'<tr class="occdet ohid" id="{row_id}"><td colspan="6" style="padding:14px 18px">{det_html}</td></tr>')
        days_ago_lab = "live" if status == "live" else f"{(D-end).days}d ago"
        rows.append(
            f'<tr class="occrow" data-det="{row_id}"><td class="num">{days_ago_lab}</td>'
            f'<td>{esc(dr.drop_name)}<div class="sub2">launched {dt(launch)} · day {days_live} of {window_days}</div></td>'
            f'<td class="mut">drop</td>'
            f'<td class="num" style="font-size:12px">{dt(launch)} → {"running" if status=="live" else dt(end)}</td>'
            f'<td style="white-space:normal;min-width:180px;font-size:12px">{esc(headline)}</td>'
            f'<td><span class="badge {scls}">{status}</span></td></tr>' + det_block)
    body = ('<table><thead><tr><th>Ended</th><th>Event</th><th>Type</th>'
            '<th>Demand window<span class="fm" style="display:block;font-size:9.5px;color:var(--mut2);font-style:italic">start of uplift → back at baseline</span></th>'
            '<th>Headline</th><th>Status</th></tr></thead><tbody>' + "".join(rows) + '</tbody></table>')
    return tile(
        "Demand calendar — behind",
        "The same calendar backwards — occasions and drops from the last ~3 months, studied after the fact.",
        f'<div class="sc">{body}</div>',
        legend='<span>Uplift windows come from the occasion registry\'s pre/post days; drop windows run launch → range-end, '
               'capped at today for live drops (using <code>dim_drop</code>/<code>bridge_drop_sku</code> directly, not the '
               'broken <code>agg_drop_status</code>).</span>'
               '<span>Units sold ≠ sell-through: drop SKUs also sell through normal channels for the whole window, so '
               'network units routinely dwarf the drop\'s planned buy — both numbers are reported separately.</span>'
               '<span>Each event\'s read feeds the matching ahead entry and, for leftover stock, the Inventory board.</span>')


# ── What needs you today ─────────────────────────────────────────────────────
def card_exceptions(d, worst_cohort, nearest_signal):
    """Mirrors build_board_sales.py's own 'What needs you today' panel
    (same markup/CSS pattern, same three-tier severity convention) but every
    number here is this board's own: the SKU classify_skus() already scores
    for Winners & Losers, the cohort maturity gap SKU maturity already scores,
    and the occasion card_calendar_ahead already scores. Nothing here is
    computed a second, possibly-inconsistent way."""
    exc = []

    # 1 — worst gap vs expectation today (red): the highest-30d-contribution
    # SKU currently in a declining quadrant. classify_skus() calls that
    # quadrant "Protect" (high contribution + falling outside its forecast
    # band); fall back to "Exit?" (low contribution + declining) only if
    # nothing is in Protect today.
    rows = classify_skus(d)
    D = d["D"]
    # A SKU already discontinued trips the declining-quadrant test trivially
    # (forecast still expects sales from a delisted item) — that is a forecast
    # data-quality gap, not a live "check ranging" action, so it is excluded
    # from the pick here (still visible in the Winners & Losers card itself).
    disc = set(d["sku"][d["sku"]["_x"].notna() & (d["sku"]["_x"] <= D)].sku_id)
    protect = sorted((r for r in rows.values() if r["quad"] == "Protect" and r["sku"] not in disc),
                      key=lambda r: r["s30"], reverse=True)
    exitq = sorted((r for r in rows.values() if r["quad"] == "Exit?" and r["sku"] not in disc),
                    key=lambda r: r["s30"], reverse=True)
    worst_sku, outside_band = (protect[0] if protect else (exitq[0] if exitq else None)), True
    if worst_sku is None:
        # No live SKU actually breached its forecast band today (a genuinely
        # quiet catalogue, not a bug — the Winners & Losers panel shows the
        # same empty Protect/Exit? lists). Fall back to the largest sales-at-
        # risk mover still inside its band: highest 30d-sales × |Δ velocity|,
        # same classify_skus() numbers, just not gated on the quadrant label.
        outside_band = False
        cands = [r for r in rows.values() if r["sku"] not in disc and r["vel"]["d30"] is not None and r["vel"]["d30"] < 0]
        cands.sort(key=lambda r: r["s30"] * abs(r["vel"]["d30"]), reverse=True)
        worst_sku = cands[0] if cands else None
    if worst_sku is not None:
        vel_rk = next((rk for rk in ("d30", "d7", "yday") if worst_sku["vel"][rk] is not None), None)
        vel = worst_sku["vel"][vel_rk] if vel_rk else None
        vel_lab = {"d30": "last 30 days vs the prior 30", "d7": "last 7 days vs the prior 7",
                   "yday": "yesterday vs its own trailing 7-day average"}.get(vel_rk, "recent run rate")
        vel_txt = dpct(vel) if vel is not None else "an unmeasurable"
        if outside_band:
            headline = f"{esc(worst_sku['name'])} is falling outside its forecast band"
            frame = "enough to fall outside the demand forecast's own band, not ordinary noise"
        else:
            headline = f"{esc(worst_sku['name'])} is the biggest sales-at-risk mover today"
            frame = "still inside its forecast band, but the largest sales value on a genuine downturn — worth a look before it becomes a band-breaker"
        exc.append(("var(--neg)", headline,
                     f"{inr(worst_sku['s30'])} in the last 30 days ({pct(worst_sku['contrib'], 1)} of network "
                     f"contribution). Velocity is {vel_txt} ({vel_lab}), {frame}.",
                     "Check ranging and stock cover for this SKU on Inventory"))

    # 2 — behind pace (amber): the recent launch cohort furthest behind the
    # whole catalogue's own D5/D15/D30 curve, from SKU maturity's cohort_gap().
    if worst_cohort is not None:
        k = worst_cohort["key"]
        exc.append(("var(--warn)",
                     f"{esc(worst_cohort['label'])} is behind the catalogue's {k.upper()} curve",
                     f"{pct(worst_cohort['val'])} of this {worst_cohort['n']}-SKU cohort had sold by {k.upper()} "
                     f"against a whole-catalogue baseline of {pct(worst_cohort['base'])} — {dpct(worst_cohort['gap'])} "
                     f"behind. {esc(worst_cohort['note'])}.",
                     "Check ranging and floor placement for this cohort"))

    # 3 — upcoming opportunity (green): the nearest occasion with a real
    # prior-year signal, from card_calendar_ahead's own scoring.
    if nearest_signal is not None:
        exc.append(("var(--pos)",
                     f"{esc(nearest_signal['name'])} is {nearest_signal['days_out']} days away — we expect "
                     f"{inr(nearest_signal['fwd_total'])} over its {nearest_signal['window_days']}-day window",
                     f"That is {dpct(nearest_signal['vs_recent']) if nearest_signal['vs_recent'] is not None else '—'} "
                     f"against the {nearest_signal['window_days']} days just gone. Last year this occasion ran "
                     f"{dpct(nearest_signal['up']) if nearest_signal['up'] is not None else '—'} over baseline, led by "
                     f"{esc(nearest_signal['worked'])}.",
                     "Confirm range depth and store allocation this week"))

    return ('<div class="tile"><div class="thw"><div class="th"><div class="tt">What needs you today</div>'
            '<div class="ts">Munim\'s read of the whole board, ranked by the size of the gap. An empty panel means '
            'nothing is outside its normal range.</div></div><div class="acts">'
            f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>'
            f'<button class="chip" title="In pulse: Morning brief">{PICON}<span>Morning brief</span></button>'
            '</div></div>' +
            "".join(f'<div class="exc"><span class="excl" style="background:{c}"></span><div>'
                    f'<div class="exct">{t}</div><div class="excd">{de}</div><div class="exca">→ {ac}</div></div>'
                    f'</div>' for c, t, de, ac in exc) + '</div>')


# ═════════════════════════════════════════════════════════════════════════
# ASSEMBLE
# ═════════════════════════════════════════════════════════════════════════
def main():
    d = load()
    D = d["D"]

    band_html, m, mv, mw, D, is_weekend = card_stat_band(d)
    pulse = card_catalog_pulse(d, is_weekend)
    tops = card_top_sellers(d)
    maturity, worst_cohort = card_sku_maturity(d)
    wl = card_winners_losers(d)
    attrs = card_attributes(d)
    cal_ahead, nearest_signal = card_calendar_ahead(d)
    cal_behind = card_calendar_behind(d)
    exceptions = card_exceptions(d, worst_cohort, nearest_signal)

    n_sku = len(d["sku"])
    date_line = f'Board built {D.strftime("%A %d %B %Y")} · data through {D.strftime("%d %b %Y")}'

    css = BASE_CSS + LOCAL_CSS
    # band_html then exceptions — mirrors build_board_sales.py's own page
    # assembly order (`bandhtml + t_exc`), not the "exceptions before the
    # stat band" shorthand: the actual Sales-board code puts the stat band
    # first and the exceptions panel immediately after it.
    body = (band_html + exceptions + pulse + tops + maturity + wl + attrs + cal_ahead + cal_behind)

    doc = f"""<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Products &amp; Drops — Munim</title>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600&family=Spline+Sans+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>{css}</style></head><body data-board="product"><div class="wrap">
<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">
<h1>Products &amp; Drops</h1>
<span style="font-size:11.5px;color:var(--mut2)">{date_line} · {n_sku} SKUs in the live catalogue</span>
</div>
<p class="q">What's selling, what's gaining or losing momentum, which characteristics work, and what demand moments
are coming. Stock actions (transfer, reorder, markdown, kill) live on the Inventory board; every card here hands off
to it.</p>
{body}
<p class="foot" style="margin-top:26px;border-top:1px solid var(--rule2);padding-top:10px;font-size:11px;color:var(--mut2);line-height:1.5">
Built from data/v3 — real sales, forecast, inventory and attribute data, not the mockup's sample figures. Known
simplifications vs. the signed-off mockup are called out inline on the affected cards (Attributes' ranked-on window
picker and the demand-calendar drill-down subset). No JavaScript is required to read any table on this board; script
only enhances collapse, pagination and the channel/quadrant switches.</p>
</div>
<script>{GRID_JS}{LOCAL_JS}{PHONE_JS}</script>
</body></html>"""

    OUTP.write_text(doc, encoding="utf-8")
    print(f"wrote {OUTP} ({len(doc):,} bytes)")

    # quick self-checks
    import re
    ids = re.findall(r'\bid="([^"]+)"', doc)
    dupes = {i for i in ids if ids.count(i) > 1}
    if dupes:
        print(f"WARNING: duplicate ids: {dupes}")
    else:
        print(f"no duplicate ids ({len(ids)} ids checked)")
    print(f"stat band D = {D.date()} ({D.strftime('%A')}); sales={inr(m['sales'])}; "
          f"%catalog sold={m['pct_sold']:.1f}%; SKUs to 80%={m['n80']}; new-SKU share={m['nshare']:.1f}%")


if __name__ == "__main__":
    main()
