"""
Template-2 cards (dimension down, windows across), shared by the board and the lab.

Three cards: area, category, best-and-worst products. Each carries

  * a multi-select measure filter, defaulting to Sales + the average-value measure
  * a scope filter (everything / the retail stores / the website) where the
    dimension is not itself a channel — so not on area, which already IS one
  * for products, an ANCHOR switch: the top / falling / never-moved lists are
    re-ranked on yesterday, the last 7 days or the last 30

Products gains a third section, "never moved". A SKU that sold nothing at all is
invisible to both a top list and a fallers list — a fallers list ranks on a
percentage change, and something that was already zero has no percentage. It is
also the most actionable list on the card, because it is pure frozen cash.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table

from lab_windows import build_compact

SCOPES = [("all", "Everything"), ("shop", "Retail stores"), ("web", "Website")]


def _build(members, src, keycol, metrics, cols):
    rows, data = {}, {}
    for mk, lab, note, cls in members:
        rows[mk] = dict(label=lab, note=note, cls=cls, days=1)
    for c in cols:
        if c["maturing"]:
            data[c["k"]] = None
            continue
        w = src[(src._d >= c["a"]) & (src._d <= c["b"])]
        if not len(w):
            data[c["k"]] = None
            continue
        g = w.groupby(keycol).agg(**metrics)
        cell = {}
        for mk, *_ in members:
            if mk not in g.index:
                continue
            r = g.loc[mk]
            sales = float(r.sales); units = float(r.units); dv = c["days"]
            bills = float(r.bills) if "bills" in metrics else None
            cell[mk] = {"sales": sales / dv, "units": units / dv,
                        "bills": (bills / dv) if bills is not None else None,
                        "basket": (sales / bills) if bills else None,
                        "price": (sales / units) if units else None,
                        "_s": sales}
        t = cell.get("__TOTAL__")
        if t:
            for v in cell.values():
                v["mix"] = v["_s"] / t["_s"] * 100 if t["_s"] else None
        data[c["k"]] = cell or None
    return {"rows": rows, "cols": cols, "data": data}


def build_all(out: Path):
    atd = pd.read_parquet(out / "agg_trading_day.parquet")
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    sku = read_table(out, "dim_sku")
    sto = read_table(out, "dim_store")
    D = atd.date.max()
    COLS = build_compact(D)
    stype = dict(zip(sto.store_id, sto.store_type))
    fr = lambda df: df.assign(_d=pd.to_datetime(df.date))
    dd = lambda n: D - pd.Timedelta(days=n).to_pytimedelta()

    # ── area (no scope filter — the areas ARE the scopes) ────────────────────
    st = fr(atd[atd.grain_level == "store"].merge(
        sto[sto.is_current][["store_id", "zone", "store_type"]], on="store_id"))
    st["area"] = np.where(st.store_type == "online", "Website", st.zone + " Bengaluru")
    st_all = pd.concat([st, st.assign(area="__TOTAL__")], ignore_index=True)
    order = st[st.date > dd(30)].groupby("area").net_sales_inr.sum().sort_values(ascending=False)
    AMEM = ([("Website", "Website", "its own forecast", "")] +
            [(a, a, "", "") for a in order.index if a != "Website"] +
            [("__TOTAL__", "All areas", "", "tot")])
    MET_A = dict(sales=("net_sales_inr", "sum"), units=("units", "sum"),
                 bills=("bills", "sum"))
    area = _build(AMEM, st_all, "area", MET_A, COLS)
    area["sections"] = [["", [m[0] for m in AMEM], ""]]
    area["firstCol"] = "Area"

    # ── scoped frames for category and products ─────────────────────────────
    base = fr(ssd.merge(sku[["sku_id", "sku_name", "category"]], on="sku_id"))
    base["kind"] = base.store_id.map(stype)
    scoped = {"all": base,
              "shop": base[base.kind == "physical"],
              "web": base[base.kind == "online"]}

    # Stock on hand, for ranking the never-moved list by frozen value — a SKU
    # sitting on Rs4L of stock and selling nothing matters more than one sitting
    # on Rs4,000 of it.
    inv = pd.read_parquet(out / "inventory_snapshot.parquet")
    inv = inv[inv.snapshot_date == inv.snapshot_date.max()].copy()
    inv["kind"] = inv.store_id.map(stype)
    inv["val"] = inv.stock_value_inr
    inv = inv[inv.qty_on_hand > 0]
    inv_scope = {"all": inv, "shop": inv[inv.kind == "physical"],
                 "web": inv[inv.kind == "online"]}

    # Every SKU that was on sale in the window, whether or not it sold. A SKU
    # absent from BOTH the current and prior groupby has no row in either, so an
    # outer join of the two drops it — which is exactly the population the
    # never-moved list is looking for. Reindex over the live catalogue instead.
    sku["_l"] = pd.to_datetime(sku.launch_date)
    sku["_x"] = pd.to_datetime(sku.discontinued_date)

    MET_C = dict(sales=("net_sales_inr", "sum"), units=("units", "sum"))
    cat, prod, prod_anchor = {}, {}, {}
    for sk, _ in SCOPES:
        b = scoped[sk]
        ca = pd.concat([b, b.assign(category="__TOTAL__")], ignore_index=True)
        co = b[b.date > dd(30)].groupby("category").net_sales_inr.sum().sort_values(ascending=False)
        CMEM = [(c, c, "", "") for c in co.index] + [("__TOTAL__", "All categories", "", "tot")]
        cat[sk] = _build(CMEM, ca, "category", MET_C, COLS)
        cat[sk]["sections"] = [["", [m[0] for m in CMEM], ""]]
        cat[sk]["firstCol"] = "Category"

        # ── products: three lists, re-ranked on each anchor window ───────────
        names = dict(zip(sku.sku_id, sku.sku_name))
        cats = dict(zip(sku.sku_id, sku.category))
        live = set(b.sku_id)
        anchors, keep = {}, set()
        for ak, an, nd in (("yday", "Yesterday", 1), ("d7", "Last 7 days", 7),
                           ("d30", "Last 30 days", 30)):
            w = b[b.date > dd(nd)]
            cur = w.groupby("sku_id").net_sales_inr.sum()
            # the comparable window immediately before, at the same length
            pw = b[(b.date > dd(nd * 2)) & (b.date <= dd(nd))]
            prv = pw.groupby("sku_id").net_sales_inr.sum()
            wstart = pd.Timestamp(dd(nd * 2))
            on_sale = sku[(sku._l <= wstart) &
                          (sku._x.isna() | (sku._x >= pd.Timestamp(D)))].sku_id
            f = (pd.DataFrame({"cur": cur}).join(prv.rename("prv"), how="outer")
                 .reindex(sorted(set(on_sale) | set(cur.index) | set(prv.index)))
                 .fillna(0.0))
            top = f.nlargest(6, "cur")
            movers = f[(f.prv > 8000 * nd / 30) & (f.cur > 0)].copy()
            movers["vs"] = (movers.cur / movers.prv - 1) * 100
            fall = movers.nsmallest(6, "vs")
            # Never moved, at STORE x SKU. Across twelve channels nothing is dead
            # everywhere — something always sells somewhere, so a network-level
            # zero test returns an empty list and reads as a broken card. What
            # actually costs money is a product frozen in a PARTICULAR store, so
            # that is what this counts: pairs holding stock that sold nothing in
            # the window, rolled up to the product and ranked by frozen value.
            sold = set(map(tuple, w[w.units > 0][["store_id", "sku_id"]].drop_duplicates().values))
            iv = inv_scope[sk]
            dead = iv[~iv.set_index(["store_id", "sku_id"]).index.isin(sold)]
            dg = dead.groupby("sku_id").agg(val=("val", "sum"), nstore=("store_id", "nunique"))
            dg = dg[dg.val > 0]
            never = dg.nlargest(6, "val")
            nstore = {str(i): int(v) for i, v in never.nstore.items()}
            anchors[ak] = {
                "label": an,
                "top": [str(i) for i in top.index],
                "fall": [str(i) for i in fall.index],
                "never": [str(i) for i in never.index],
                "vs": {str(i): round(float(v), 1) for i, v in movers.vs.items()},
                "frozen": {str(i): float(v) for i, v in never.val.items()},
                "nstore": nstore,
                "frozen_total": float(dg.val.sum()),
                "dead_pairs": int(len(dead)),
            }
            keep |= set(anchors[ak]["top"]) | set(anchors[ak]["fall"]) | set(anchors[ak]["never"])
        PMEM = ([(s, names.get(s, s), cats.get(s, ""), "") for s in sorted(keep)] +
                [("__TOTAL__", "All products", "", "tot")])
        pa = pd.concat([b[b.sku_id.isin(keep)], b.assign(sku_id="__TOTAL__")], ignore_index=True)
        prod[sk] = _build(PMEM, pa, "sku_id", MET_C, COLS)
        prod[sk]["firstCol"] = "Product"
        prod_anchor[sk] = anchors

    return {"cols": COLS, "area": area, "cat": cat, "prod": prod,
            "anchors": prod_anchor, "scopes": SCOPES}


# ── the client half ──────────────────────────────────────────────────────────
JS = r"""
var DIM = __DIM__;
var DMET = {sales:'Sales', units:'Units', bills:'Bills', basket:'Avg basket', price:'Avg price'};
/* Default is sales PLUS the average-value measure. One number tells you the
   size of something; the pair tells you whether it grew because more people
   bought or because each of them spent more, which is a different decision. */
var DCARD = {
 gArea:{all:['sales','bills','basket'], on:['sales','basket'], scope:null,  anchor:null},
 gCat: {all:['sales','units','price'],  on:['sales','price'],  scope:'all', anchor:null},
 gProd:{all:['sales','units','price'],  on:['sales','price'],  scope:'all', anchor:'d30'}};

function dimPay(id){
 var C=DCARD[id];
 if(id==='gArea') return DIM.area;
 return (id==='gCat'? DIM.cat : DIM.prod)[C.scope];
}
function dimSections(id){
 var C=DCARD[id];
 if(id!=='gProd') return dimPay(id).sections;
 var a=DIM.anchors[C.scope][C.anchor], lab=a.label.toLowerCase();
 var s=[];
 /* Closed, each list shows its top three — a collapsed section that shows
    nothing is one you have to open to find out whether it was worth opening.
    Three is the number anyone reads out loud; the other three are one click. */
 var top3=function(ks){return ks.slice(0,3);};
 if(a.top.length)   s.push(['Biggest sellers · '+a.label, a.top,
   'Ranked on '+lab+'. Biggest by rupees — not automatically the healthiest.', top3(a.top)]);
 if(a.fall.length)  s.push(['Falling fastest · '+a.label, a.fall,
   'Each against its own previous '+lab.replace('last ','')+', so a small SKU can out-rank a big one.',
   top3(a.fall)]);
 if(a.never.length) s.push(['Never moved · '+a.label, a.never,
   'Stock on the floor that sold nothing in the window — counted per STORE, because across twelve '
   +'channels nothing is dead everywhere. '+inr(a.frozen_total)+' frozen across '+a.dead_pairs
   +' store-product pairs. Invisible to both lists above: a fallers list ranks on a percentage, '
   +'and zero has no percentage.', top3(a.never)]);
 s.push(['', ['__TOTAL__'], '']);
 return s;
}
function dimCell(pay,rk,ck,m,wide){
 var d=pay.data[ck]; var o=d?d[rk]:null; if(!o||o[m]===null||o[m]===undefined) return {};
 if(m==='sales') return {v:inr(o.sales),
   s:(rk==='__TOTAL__'? '' : (o.mix===null||o.mix===undefined?'':o.mix.toFixed(0)+(wide?'%':'% of sales')))};
 if(m==='basket') return {v:rup(o.basket), s:(wide?'':'per bill')};
 if(m==='price')  return {v:rup(o.price),  s:(wide?'':'per unit')};
 return {v:nf(o[m]), s:(wide?'':(m==='bills'?'bills':'units'))};
}
function dimDraw(id){
 var C=DCARD[id], pay=dimPay(id), ms=C.on, wide=ms.length>1;
 var secs=dimSections(id);
 // the never-moved rows carry their own note: what is frozen, and in how many
 // stores. Their measure cells are legitimately zero, so the row label has to
 // do the work.
 var rows=pay.rows;
 if(id==='gProd'){
  var a=DIM.anchors[C.scope][C.anchor];
  rows=Object.assign({},pay.rows);
  a.never.forEach(function(k){
   if(!rows[k]) return;
   /* append, do not replace: a SKU can be a top seller network-wide AND dead in
      one store, and it appears in both sections sharing one row record */
   var fz=inr(a.frozen[k])+' frozen in '+a.nstore[k]+(a.nstore[k]===1?' store':' stores');
   rows[k]=Object.assign({},rows[k],{note:(rows[k].note? rows[k].note+' \u00b7 ':'')+fz});});
 }
 var p2={rows:rows, sections:secs, data:pay.data, cols:pay.cols};
 var outer=pay.cols.map(function(c){return {k:c.k,label:c.label};});
 var inner=ms.map(function(m){return {k:m,label:DMET[m]};});
 var n=outer.length*inner.length;
 /* Bucket the window columns by kind, so "Last 7 days" is unambiguous: the
    answer to total-or-average is one header row up and covers everything
    beneath it — the same contract the row blocks give in template 1. */
 var BK=[['day','Single day'],['avg','Average per day'],['total','Total']], buckets=[];
 BK.forEach(function(t){
  var cnt=pay.cols.filter(function(c){return c.kind===t[0];}).length;
  if(cnt) buckets.push({label:t[1], n:cnt});});
 grid(document.getElementById(id), p2, outer, inner,
      function(rk,ck,m){return dimCell(pay,rk,ck,m,wide);},
      {dense:n>8, firstCol:pay.firstCol, buckets:buckets, key:id,
       firstColW:(id==='gProd'?208:(id==='gCat'?150:132))});
 REDRAW[id]=function(){dimDraw(id);};
 var w=document.getElementById(id+'W');
 if(w) w.innerHTML = n>12 ? '<span>This view is <b>'+n+' columns</b>, above the 12 this house '
   +'style allows in one table — it scrolls, and the row label stays pinned.</span>' : '';
 dimPaint(id);
}
function dimPaint(id){
 var C=DCARD[id];
 [['M',C.on,null],['S',null,C.scope],['A',null,C.anchor]].forEach(function(t){
  var box=document.getElementById(id+t[0]+'box'); if(!box) return;
  Array.prototype.forEach.call(box.children,function(b){
   var k=b.dataset.v;
   b.classList.toggle('on', t[1] ? (k==='all'? C.on.length===C.all.length : C.on.indexOf(k)>=0)
                                 : k===t[2]);});});
}
function dimPickM(id,k){
 var C=DCARD[id];
 if(k==='all') C.on=C.all.slice();
 else if(C.on.length===C.all.length) C.on=[k];
 else{var i=C.on.indexOf(k);
  if(i>=0){if(C.on.length>1)C.on.splice(i,1);} else C.on.push(k);
  C.on.sort(function(a,b){return C.all.indexOf(a)-C.all.indexOf(b);});}
 prefPick(id, C.on); dimDraw(id);
}
function dimPickS(id,k){DCARD[id].scope=k;PREF.set('scope:'+id,k);dimDraw(id);}
function dimPickA(id,k){DCARD[id].anchor=k;PREF.set('anchor:'+id,k);dimDraw(id);}
function dimMount(){
 /* saved choices, applied before the first draw so the card never flashes
    the default and then re-renders */
 Object.keys(DCARD).forEach(function(id){
  var C=DCARD[id];
  C.on=prefOn(id,C.all,C.on);
  if(C.scope)  C.scope =PREF.get('scope:'+id,  C.scope);
  if(C.anchor) C.anchor=PREF.get('anchor:'+id, C.anchor);});
 Object.keys(DCARD).forEach(function(id){
  var C=DCARD[id], host=document.getElementById(id+'H'); if(!host) return;
  host.innerHTML='';
  /* Three controls in a stack read as three of the same thing, and they are
     not. Measures and scope FILTER what you are looking at — they change the
     columns and which channel feeds them. The window is not a filter: it is
     what the ranking MEANS, and changing it changes which products are on the
     card at all. So it sits on its own line, labelled for what it does. */
  function row(cls,label){
   var r=document.createElement('div'); r.className='cbrow '+(cls||'');
   if(label){var l=document.createElement('span'); l.className='lbl'; l.textContent=label;
             r.appendChild(l);}
   host.appendChild(r); return r;
  }
  function seg(into,sfx,items,handler,multi){
   var box=document.createElement('div');
   box.className='seg'+(multi?' msel':''); box.id=id+sfx+'box';
   items.forEach(function(it){
    var b=document.createElement('button'); b.dataset.v=it[0]; b.textContent=it[1];
    b.addEventListener('click',function(){handler(id,it[0]);}); box.appendChild(b);});
   into.appendChild(box);
  }
  var filters=row('cbfilters', C.scope? 'Show' : 'Measures');
  seg(filters,'M',[['all','All']].concat(C.all.map(function(m){return [m,DMET[m]];})),dimPickM,true);
  if(C.scope) seg(filters,'S',DIM.scopes.map(function(s){return [s[0],s[1]];}),dimPickS);
  if(C.anchor){
   var rank=row('cbrank','Ranked on');
   seg(rank,'A',[['yday','Yesterday'],['d7','Last 7 days'],['d30','Last 30 days']],dimPickA);
   var hint=document.createElement('span'); hint.className='cbhint';
   hint.textContent='changes which products appear, not just their order';
   rank.appendChild(hint);
  }
  dimDraw(id);});
}
"""


def payload_js(data) -> str:
    return JS.replace("__DIM__", json.dumps(data, default=str))
