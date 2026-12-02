"""
The lab shell: CSS, and a JS grid that renders any (rows x outer x inner) table.

Everything is rendered client-side from one embedded payload, so every variant
of a card is guaranteed to be showing the same numbers — a variant can differ in
shape but cannot differ in fact. It also means switching variants is instant and
nothing has to be re-rendered server-side.
"""

CSS = """
:root{--bg:#f7f4ef;--surface:#fffdf9;--ink:#22201d;--mut:#6d6862;--mut2:#a29c93;--rule:#e7e1d6;
--rule2:#d3cbbd;--acc:#b3271b;--acc-soft:rgba(179,39,27,.09);--pos:#1f6b4f;--neg:#b3271b;--warn:#9a6212;
--hov:rgba(34,32,29,.05);--shadow-sm:0 1px 2px rgba(34,32,29,.05)}
[data-theme=dark]{--bg:#171512;--surface:#211e1a;--ink:#ece7df;--mut:#a59e94;--mut2:#6e685f;--rule:#2e2a25;
--rule2:#3d3830;--acc:#e05a41;--acc-soft:rgba(224,90,65,.13);--pos:#4fae8a;--neg:#e05a41;--warn:#d99a3d;
--hov:rgba(236,231,223,.05);--shadow-sm:0 1px 2px rgba(0,0,0,.3)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:Outfit,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.num{font-family:'Spline Sans Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}
.wrap{max-width:1720px;margin:0 auto;padding:24px 20px 80px;container-type:inline-size;container-name:board}
h1{margin:0;font-size:26px;font-weight:600;letter-spacing:-.02em}
.q{margin:7px 0 0;font-size:13.5px;color:var(--mut);max-width:760px;line-height:1.55}
.bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin:18px 0 2px}
.lbl{font-size:11px;color:var(--mut2);text-transform:uppercase;letter-spacing:.06em}
.seg{display:flex;border:1px solid var(--rule2);border-radius:9px;padding:2px;height:28px}
.seg button{border:0;background:transparent;font:inherit;font-size:12px;padding:0 11px;border-radius:7px;
color:var(--mut);cursor:pointer;white-space:nowrap}
.seg button.on{background:var(--ink);color:var(--bg)}
/* multi-select: several can be lit at once, so the lit state is a tint rather
   than a solid — a solid on three of four buttons reads as a broken radio */
.seg.msel button.on{background:var(--acc-soft);color:var(--acc);font-weight:500}
.seg.msel button[data-m=all].on{background:var(--ink);color:var(--bg)}
.tile{background:var(--surface);border:1px solid var(--rule);border-radius:14px;box-shadow:var(--shadow-sm);
margin-top:13px;overflow:hidden}
.thw{display:flex;align-items:flex-start;gap:10px;padding-right:16px}.thw .th{flex:1;min-width:0}
.th{padding:14px 18px 10px}.tt{font-size:14px;font-weight:600}
.ts{font-size:11.5px;color:var(--mut2);margin-top:2px;line-height:1.45}
.acts{display:flex;gap:6px;align-items:center;padding-top:14px;flex-shrink:0}
.abtn{width:26px;height:26px;border-radius:9px;border:1px solid var(--rule);background:transparent;
color:var(--mut2);display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.chip{height:26px;border-radius:9px;border:1px solid var(--rule);background:transparent;color:var(--mut);
display:flex;align-items:center;gap:5px;padding:0 9px;font:inherit;font-size:11.5px;cursor:pointer;white-space:nowrap}
.sc{overflow-x:auto}
table{width:100%;border-collapse:collapse}
th{font-size:11px;font-weight:500;color:var(--mut2);text-align:left;padding:0 9px 7px;white-space:nowrap;vertical-align:bottom}
td{font-size:13px;padding:7px 9px;border-top:1px solid var(--rule);white-space:nowrap;vertical-align:top}
th:first-child,td:first-child{padding-left:18px;position:sticky;left:0;background:var(--surface);z-index:1}
th:last-child,td:last-child{padding-right:18px}
th.r,td.r{text-align:right}
th.grp{font-size:11.5px;font-weight:600;color:var(--ink);padding-top:12px;padding-bottom:4px;
border-bottom:1px solid var(--rule2);text-align:right}
th.bkt{font-size:10px;font-weight:500;color:var(--mut2);text-transform:uppercase;letter-spacing:.07em;
text-align:center;padding:10px 8px 5px;border-bottom:1px solid var(--rule)}
table.dense th.bkt{font-size:9px;padding-top:8px}
th.gs,td.gs{border-left:1px solid var(--rule2)}
.v1{font-size:13px;line-height:1.25}
.sub2{font-size:10.5px;color:var(--mut2);line-height:1.3;margin-top:1px}
tr.sec td{background:var(--hov);font-weight:600;font-size:12px}
.moreb{margin-left:10px;border:1px solid var(--rule2);background:transparent;color:var(--mut);
font:inherit;font-size:10.5px;font-weight:400;padding:1px 8px;border-radius:99px;cursor:pointer}
.moreb:hover{background:var(--surface);color:var(--ink)}
tr.sec .secn{font-weight:400;color:var(--mut2);font-size:10.5px;margin-top:2px;white-space:normal;max-width:900px}
tr.tot td{background:var(--acc-soft);font-weight:600}
tr.mat td{color:var(--mut2)}
tr.mat td:first-child{box-shadow:inset 3px 0 0 var(--warn)}
.pos{color:var(--pos)}.neg{color:var(--neg)}.warn{color:var(--warn)}.mut{color:var(--mut2)}
.legend{padding:9px 18px;border-top:1px solid var(--rule);font-size:10.5px;color:var(--mut2);
display:flex;gap:15px;flex-wrap:wrap;line-height:1.5}
.act{padding:10px 18px;border-top:1px solid var(--rule);background:var(--hov);font-size:12px;color:var(--acc);font-weight:500}
.vnote{font-size:12.5px;color:var(--mut);margin:16px 2px 0;line-height:1.6;max-width:980px}
.vnote b{color:var(--ink)}
section.variant{display:none}section.variant.on{display:block}
/* Dense mode: the fifteen-column arrangements have to fit one pane, because a
   matrix you have to scroll sideways stops being a matrix — you can no longer
   compare the left group with the right one, which is the only reason to put
   them in one table. Everything below buys width back without dropping a
   column: tighter padding, a smaller number, wrapped headers, and sub-notes
   cut to the shortest form that is still unambiguous. */
table.dense{table-layout:fixed}
table.dense th,table.dense td{padding:5px 6px}
table.dense th:first-child,table.dense td:first-child{padding-left:14px;padding-right:8px;width:112px}
table.dense td:last-child,table.dense th:last-child{padding-right:14px}
table.dense .v1{font-size:11.5px;letter-spacing:-.02em}
table.dense .sub2{font-size:9px;margin-top:0}
table.dense th{font-size:9.5px;white-space:normal;line-height:1.2;padding-bottom:5px}
table.dense th.grp{font-size:10.5px;padding-top:10px}
table.dense td:first-child{font-size:11.5px;line-height:1.2}
/* a product name is not a date label — let it wrap rather than spill */
table.dense td:first-child,table.dense th:first-child{white-space:normal}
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
 table td,table th{padding:6px 8px;white-space:nowrap}
 table.dense .v1{font-size:11.5px} table.dense .sub2{font-size:9px}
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
 table td,table th{padding:6px 8px;white-space:nowrap}
 table.dense .v1{font-size:11.5px} table.dense .sub2{font-size:9px}
}

.hbar{display:inline-flex;height:9px;width:130px;border-radius:99px;overflow:hidden;background:var(--rule);vertical-align:middle}
.hbar i{display:block;height:100%}
.sw{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px;vertical-align:-1px}
"""

GLYPH = ('<svg viewBox="0 0 64 64" width="13" height="13" style="display:block">'
         '<circle cx="32" cy="15.5" r="6" fill="none" stroke="currentColor" stroke-width="3.4"/>'
         '<path d="M18 27.5h28" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>'
         '<path d="M21 33.5h22l-3 17.5a4 4 0 0 1-3.9 3h-8.2a4 4 0 0 1-3.9-3z" fill="currentColor"/></svg>')
PICON = ('<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" '
         'stroke-linecap="round" stroke-linejoin="round" style="display:block">'
         '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>')

# The one renderer every variant goes through.
GRID_JS = """
function inr(n){if(n===null||n===undefined)return '\\u2014';var a=Math.abs(n);
 if(a>=1e7)return '\\u20b9'+(n/1e7).toFixed(2)+'Cr'; if(a>=1e5)return '\\u20b9'+(n/1e5).toFixed(1)+'L';
 if(a>=1e3)return '\\u20b9'+(n/1e3).toFixed(1)+'k'; return '\\u20b9'+Math.round(n);}
function nf(n){return (n===null||n===undefined)?'\\u2014':Math.round(n).toLocaleString('en-IN');}
function rup(n){return (n===null||n===undefined)?'\\u2014':'\\u20b9'+Math.round(n).toLocaleString('en-IN');}
function pc(n,d){return (n===null||n===undefined)?'':(n>0?'+':'')+n.toFixed(d===undefined?1:d)+'%';}
/* colour only past a threshold; neutral ink for the majority */
function dcls(v){return v<=-8?'neg':(v<=-3?'warn':(v>=5?'pos':''));}


/* ── saved preferences ──────────────────────────────────────────────────
   Which sections are open, which measures are lit, which scope a dimension
   card is on, and whether the reader has overridden the device layout. All
   of it survives a reload, because a board you have to re-configure every
   morning is a board you stop configuring. Keyed per board, and wrapped in
   try/catch so a browser with storage disabled degrades to session-only
   rather than throwing on first paint. */
var PREF = (function(){
 var K = 'munim.board.' + (document.body.dataset.board || 'board'), M = {};
 try { M = JSON.parse(localStorage.getItem(K) || '{}') || {}; } catch(e) { M = {}; }
 function save(){ try { localStorage.setItem(K, JSON.stringify(M)); } catch(e) {} }
 return {
  get: function(k, d){ return (k in M) ? M[k] : d; },
  set: function(k, v){ M[k] = v; save(); },
  drop: function(prefix){
   Object.keys(M).forEach(function(k){ if (k.indexOf(prefix) === 0) delete M[k]; });
   save(); },
  clear: function(){ M = {}; try { localStorage.removeItem(K); } catch(e) {} }
 };
})();

/* the board-level answer to "open or collapsed by default", itself saved */
function secDefault(){ return PREF.get('secdefault', document.body.dataset.secdefault !== 'closed'); }

/* Restore a saved multi-select, but only if it still names measures this
   card actually has — a saved key from an older build must not blank a card. */
function prefOn(id, all, dflt){
 var v = PREF.get('meas:' + id, null);
 if (!Array.isArray(v)) return dflt;
 v = v.filter(function(k){ return all.indexOf(k) >= 0; });
 return v.length ? v : dflt;
}
function prefPick(id, on){ PREF.set('meas:' + id, on); }

/* ── the outline ────────────────────────────────────────────────────────
   Excel's row grouping, on any table that carries section rows. The control
   is a small +/- box in a gutter column, and while a section is open a
   bracket runs down the rows it owns so its extent is visible without
   counting. Rows are hidden with a class rather than dropped from the DOM,
   so opening a section does not cost a re-render and does not move the
   reader's scroll position.

   Markup contract, produced by grid() below and by the static cards:
     tr.sec[data-sid]      the section header, gutter cell holds the button
     tr[data-sid].opt      a row that folds away when the section is closed
     tr[data-sid]          a row that stays visible either way (a "pin")
   A section whose label is empty, or which has no .opt rows, gets no
   control — the box would be decoration. */
function osec(sid, open, remember){
 var rows = document.querySelectorAll('[data-sid="' + sid + '"]');
 [].forEach.call(rows, function(el){
  if (el.classList.contains('sec')){
   el.classList.toggle('on', open);
   var b = el.querySelector('.ogb');
   if (b){ b.textContent = open ? '−' : '+';
           b.setAttribute('aria-expanded', open ? 'true' : 'false');
           b.title = (open ? 'Collapse ' : 'Expand ') + (b.dataset.lab || 'section'); }
  } else {
   el.classList.toggle('og-on', open);
   if (el.classList.contains('opt')) el.classList.toggle('ohid', !open);
  }
 });
 if (remember !== false) PREF.set('sec:' + sid, open);
 /* the narrow layout re-renders each table as cards; it needs to know */
 document.dispatchEvent(new CustomEvent('outline:change', {detail:{sid:sid, open:open}}));
}

function mountOutline(root){
 var seen = {};
 [].forEach.call((root || document).querySelectorAll('tr.sec[data-sid]'), function(tr){
  var sid = tr.dataset.sid;
  if (seen[sid]) return; seen[sid] = 1;
  var btn = tr.querySelector('.ogb');
  if (btn && !btn.dataset.wired){
   btn.dataset.wired = '1';
   btn.addEventListener('click', function(e){
    e.stopPropagation();
    osec(sid, !tr.classList.contains('on'));
   });
  }
  osec(sid, !!PREF.get('sec:' + sid, secDefault()), false);
 });
}

/* The control is inset into the first column rather than given a column of
   its own. A real gutter column looks right until the table lays itself out:
   auto layout hands spare width to every column in proportion, so a 30px
   gutter came back 72px wide and the bracket floated in the middle of it.
   Inset, the geometry is fixed by padding and cannot be redistributed.

   Both parts are position:sticky rather than absolute, because the section
   heading spans the whole table — an absolutely placed control inside it
   scrolls away sideways, which is exactly what used to happen to the word
   "Each day" while the dates below it stayed pinned. */
function ogHead(sid, label, note){
 return '<div class="ogwrap"><button class="ogb" data-lab="' + label + '" ' +
        'aria-expanded="false">+</button><div class="ogx"><span class="secl">' + label +
        '</span>' + (note ? '<div class="secn">' + note + '</div>' : '') + '</div></div>';
}
function ogBrk(end){ return '<span class="brk' + (end ? ' end' : '') + '"></span>'; }

/* rows x (outer x inner). cell(rowKey,outerKey,innerKey) -> {v,s,c} */
function grid(host, pay, outer, inner, cell, opts){
 opts = opts || {};
 var dense = !!opts.dense;
 var ncol = outer.length*inner.length;
 /* An optional bucket row above the column groups. Without it a column headed
    "Last 7 days" is genuinely ambiguous — total or average? — and the answer
    differs from its neighbour. With it, the answer is one row up and applies to
    everything under it, which is the same contract the ROW blocks give in
    template 1. */
 var buckets = opts.buckets;
 var span = (buckets ? 3 : 2);
 var h = '';
 if (buckets) {
  h += '<tr><th class="ogc" rowspan="3"'+(opts.firstColW?' style="width:'+opts.firstColW+'px"':'')
     +'>'+(opts.firstCol||'Window')+'</th>';
  buckets.forEach(function(bk){
   h += '<th class="r bkt gs" colspan="'+(bk.n*inner.length)+'">'+bk.label+'</th>';});
  h += '</tr><tr>';
 } else {
  h += '<tr><th class="ogc" rowspan="2"'+(opts.firstColW?' style="width:'+opts.firstColW+'px"':'')
     +'>'+(opts.firstCol||'Window')+'</th>';
 }
 outer.forEach(function(o){
  h += '<th class="r grp gs" colspan="'+inner.length+'">'+(o.badge||'')+o.label+'</th>';});
 h += '</tr><tr>';
 outer.forEach(function(){ inner.forEach(function(i,ix){
  h += '<th class="r'+(ix===0?' gs':'')+'">'+i.label+'</th>';});});
 h += '</tr>';
 var b = '';
 /* Sections, as an Excel-style outline. A section may name a few PINNED rows
    that stay put when it is closed; everything else in it folds. Two things
    that the earlier "+ N more" pill got wrong and this does not: the rows
    are always in the DOM, so opening one is a class flip rather than a
    re-render that loses your scroll position, and the state is read from —
    and written back to — PREF, so a redraw caused by a measure toggle does
    not silently re-open everything. */
 pay.sections.forEach(function(s, si){
  var sid  = (opts.key || 'g') + '|' + si;
  var pin  = s[3];
  var opt  = pin ? s[1].filter(function(k){ return pin.indexOf(k) < 0; }) : s[1].slice();
  /* an unlabelled section, or one with nothing to fold, gets no control */
  var live = !!s[0] && opt.length > 0;
  var open = live ? !!PREF.get('sec:' + sid, secDefault()) : true;
  var cls  = 'sec' + (open ? ' on' : '');
  b += '<tr class="' + cls + '"' + (live ? ' data-sid="' + sid + '"' : '') + '>' +
       '<td class="ogs" colspan="' + (ncol + 1) + '">' +
       (live ? ogHead(sid, s[0], s[2])
             : '<div class="ogwrap plain"><div class="ogx"><span class="secl">' + s[0] + '</span>' +
               (s[2] ? '<div class="secn">' + s[2] + '</div>' : '') + '</div></div>') +
       '</td></tr>';
  s[1].forEach(function(rk, ix){
   var r = pay.rows[rk];
   var fold = live && opt.indexOf(rk) >= 0;
   var rcls = (r.cls || '') + (fold ? ' opt' : '') + (fold && !open ? ' ohid' : '') +
              (live && open ? ' og-on' : '');
   b += '<tr class="' + rcls.trim() + '"' + (live ? ' data-sid="' + sid + '"' : '') + '>' +
        '<td class="ogc">' + (live ? ogBrk(ix === s[1].length - 1) : '') + r.label +
        (r.note ? '<div class="sub2">' + r.note + '</div>' : '') + '</td>';
   outer.forEach(function(o){ inner.forEach(function(i, ix2){
    var c = cell(rk, o.k, i.k) || {};
    b += '<td class="r' + (ix2 === 0 ? ' gs' : '') + '">' +
         '<div class="num v1">' + (c.v === undefined ? '—' : c.v) + '</div>' +
         (c.s ? '<div class="sub2 ' + (c.c || '') + '">' + c.s + '</div>' : '') + '</td>'; }); });
   b += '</tr>';
  });
 });
 host.innerHTML = '<table class="gtbl '+(dense?'dense':'')+'"><thead>'+h+
   '</thead><tbody>'+b+'</tbody></table>';
 mountOutline(host);
}
var REDRAW = {};
function pick(v,ids){ids.forEach(function(x){
  document.getElementById('v'+x).classList.toggle('on',x===v);});
 document.querySelectorAll('#vsw button').forEach(function(b){
  b.classList.toggle('on',b.dataset.v===v);});
 draw(); window.scrollTo(0,0);}
function segset(id,val,fn){document.querySelectorAll('#'+id+' button').forEach(function(b){
  b.classList.toggle('on',b.dataset.v===val);}); fn(); }
"""



PHONE_JS = r"""
/* ══ narrow layout ═════════════════════════════════════════════════════════
   Below 700px a wide table is a choice between a font nobody can read and a
   sideways scroll that hides the column you are comparing against. So it stops
   being a table: each row becomes a small card with its measures underneath,
   and nothing scrolls sideways.

   It reads the RENDERED table rather than the payload behind it — headers are
   resolved from their rowspan/colspan into leaf columns carrying a label path
   — because every grid card redraws itself whenever a measure is toggled, and
   because the server-rendered cards (the snapshot, the store league) have no
   payload to read. One renderer covers all of them.

   Past four columns the card gets a group picker rather than sixteen numbers
   stacked per row: on a phone that is the difference between a card you scroll
   past and one you read.

   Which layout you get is decided by width. The Desktop/Tablet/Phone switcher
   is an override for checking the other layouts, and it is remembered — but it
   starts on Auto, so a phone gets the phone layout without being told. */
(function(){
 var NARROW = window.matchMedia('(max-width:700px)');
 var PICK = {}, BUSY = false, OBS = [];
 var txt = function(el){ return (el.textContent || '').trim(); };
 function ownText(el){
  var t = '';
  [].forEach.call(el.childNodes, function(n){ if (n.nodeType === 3) t += n.textContent; });
  return t.trim();
 }
 function narrow(){
  return NARROW.matches || document.body.classList.contains('dev-phone');
 }

 function headMatrix(table){
  var rows = table.tHead ? [].slice.call(table.tHead.rows) : [], G = [];
  rows.forEach(function(r, ri){ G[ri] = G[ri] || []; });
  rows.forEach(function(r, ri){
   var ci = 0;
   [].forEach.call(r.cells, function(cell){
    while (G[ri][ci] !== undefined) ci++;
    for (var i = 0; i < cell.rowSpan; i++){
     G[ri+i] = G[ri+i] || [];
     for (var j = 0; j < cell.colSpan; j++) G[ri+i][ci+j] = cell;
    }
    ci += cell.colSpan;
   });
  });
  return G;
 }
 function columns(table){
  var G = headMatrix(table);
  if (!G.length) return null;
  var n = Math.max.apply(null, G.map(function(r){ return r.length; }));
  var out = [];
  for (var c = 1; c < n; c++){
   var path = [], seen = null;
   for (var r = 0; r < G.length; r++){
    var cell = G[r] && G[r][c];
    if (!cell || cell === seen) continue;
    seen = cell;
    var sub = cell.querySelector('.sub2');
    var t = sub ? (ownText(cell) + ' · ' + txt(sub)).trim() : txt(cell);
    if (t) path.push(t);
   }
   out.push({i:c, path:path, measure:path[path.length-1] || '',
             group:path.slice(0, -1).join(' · ')});
  }
  return {cols:out, n:n, rowLabel:(G[0] && G[0][0] ? txt(G[0][0]) : '')};
 }
 /* a date matrix — reading ACROSS the dates is the job, leave it scrolling */
 function isDateMatrix(spec){
  return spec.cols.length > 8 &&
   spec.cols.filter(function(c){ return /^\d{1,2}[\/-]\d{1,2}$/.test(c.measure); }).length > 4;
 }
 function groupsOf(spec){
  var g = [];
  spec.cols.forEach(function(c){ if (g.indexOf(c.group) < 0) g.push(c.group); });
  return g;
 }
 /* the first group that has numbers in it: the leftmost group on several
    cards is the still-maturing day, which is all em-dashes */
 function firstLive(table, spec, groups){
  for (var i = 0; i < groups.length; i++){
   var idx = spec.cols.filter(function(c){ return c.group === groups[i]; })
                      .map(function(c){ return c.i; });
   var live = false;
   [].forEach.call(table.tBodies[0].rows, function(tr){
    if (live || tr.cells.length < 2) return;
    idx.forEach(function(j){
     var td = tr.cells[j]; if (!td) return;
     var v = txt(td.querySelector('.v1') || td);
     if (v && v !== '—' && v !== '-') live = true;
    });
   });
   if (live) return groups[i];
  }
  return groups[0];
 }
 function picker(groups, cur, key){
  var pick = document.createElement('div');
  pick.className = 'mpick';
  pick.innerHTML = '<span class="lbl">Showing</span>';
  var tiered = groups.length > 3 && groups.every(function(g){ return g.indexOf(' · ') > 0; });
  function btn(g, label){
   var b = document.createElement('button');
   b.textContent = label; b.className = (g === cur ? 'on' : '');
   b.addEventListener('click', function(){ PICK[key] = g; run(); });
   return b;
  }
  if (tiered){
   var seen = {};
   groups.forEach(function(g){
    var parts = g.split(' · '), bk = parts[0], leaf = parts.slice(1).join(' · ');
    var row = seen[bk];
    if (!row){
     row = seen[bk] = document.createElement('div');
     row.className = 'mpg';
     row.innerHTML = '<span class="bk"></span>';
     row.firstChild.textContent = bk;
     var sg = document.createElement('div'); sg.className = 'seg'; row.appendChild(sg);
     pick.appendChild(row);
    }
    row.lastChild.appendChild(btn(g, leaf));
   });
  } else {
   var seg = document.createElement('div'); seg.className = 'seg';
   groups.forEach(function(g){ seg.appendChild(btn(g, g)); });
   pick.appendChild(seg);
  }
  return pick;
 }

 function cards(table, spec, showGroup){
  var box = document.createElement('div');
  box.className = 'mcards';
  var body = table.tBodies[0];
  if (!body) return box;
  [].forEach.call(body.rows, function(tr){
   if (tr.classList.contains('ohid')) return;          // folded away
   var cells = tr.cells;
   if (tr.classList.contains('sec') || (cells.length === 1 && cells[0].colSpan > 1)){
    var sid = tr.dataset.sid;
    var slab = txt(cells[0].querySelector('.secl') || cells[0]);
    if (!slab && !sid) return;                    // an unlabelled spacer row
    var s = document.createElement('div');
    s.className = 'msec';
    if (sid){
     /* the same outline control, not a proxy for it: the state is global,
        so the card view can drive osec() directly */
     var btn = document.createElement('button');
     btn.className = 'ogb';
     btn.textContent = tr.classList.contains('on') ? '−' : '+';
     btn.addEventListener('click', function(){ osec(sid, !tr.classList.contains('on')); });
     s.appendChild(btn);
    }
    var lab = document.createElement('span');
    lab.className = 'msecl';
    lab.textContent = slab;
    s.appendChild(lab);
    var note = cells[0].querySelector('.secn');
    if (note){ var nn = document.createElement('div');
               nn.className = 'secn'; nn.textContent = txt(note); s.appendChild(nn); }
    box.appendChild(s); return;
   }
   if (cells.length < 2) return;
   var row = document.createElement('div');
   row.className = 'mrow ' + tr.className.replace(/\bog-on\b/, '').trim();
   var lc = cells[0], sub = lc.querySelector('.sub2');
   var head = document.createElement('div'); head.className = 'mrh';
   var l = document.createElement('span'); l.className = 'mrl';
   l.textContent = ownText(lc);
   head.appendChild(l);
   if (sub){ var n2 = document.createElement('span'); n2.className = 'mrn';
             n2.textContent = txt(sub); head.appendChild(n2); }
   row.appendChild(head);

   var lastGroup = null, kv = null;
   spec.cols.forEach(function(col){
    var td = cells[col.i]; if (!td) return;
    var v = td.querySelector('.v1'), s2 = td.querySelector('.sub2');
    if (col.group !== lastGroup){
     lastGroup = col.group;
     var grp = document.createElement('div'); grp.className = 'mgrp';
     if (col.group && showGroup){
      var gt = document.createElement('div'); gt.className = 'mgt';
      gt.textContent = col.group; grp.appendChild(gt);
     }
     kv = document.createElement('div'); kv.className = 'mkv';
     grp.appendChild(kv); row.appendChild(grp);
    }
    var k = document.createElement('div'); k.className = 'mk';
    k.innerHTML = '<span class="k"></span><span class="v"></span>' + (s2 ? '<span class="s"></span>' : '');
    k.querySelector('.k').textContent = col.measure;
    k.querySelector('.v').textContent = v ? txt(v) : txt(td);
    if (s2){ var sn = k.querySelector('.s');
             sn.textContent = txt(s2);
             sn.className = 's ' + s2.className.replace('sub2', '').trim(); }
    kv.appendChild(k);
   });
   box.appendChild(row);
  });
  return box;
 }

 function build(host, table, key){
  var spec = columns(table);
  if (!spec || !spec.cols.length || isDateMatrix(spec)) return;
  var groups = groupsOf(spec), use = spec, pick = null;
  if (spec.cols.length > 4 && groups.length > 1){
   var cur = PICK[key] = (PICK[key] && groups.indexOf(PICK[key]) >= 0)
                       ? PICK[key] : firstLive(table, spec, groups);
   use  = {cols: spec.cols.filter(function(c){ return c.group === cur; }), rowLabel: spec.rowLabel};
   pick = picker(groups, cur, key);
  }
  /* every group holding exactly one measure is a key/value list, not eight
     headed groups of one row each — name the cells after the group instead */
  var flat = groups.length > 1 &&
             groups.every(function(g){
              return use.cols.filter(function(c){ return c.group === g; }).length === 1; });
  if (flat) use = {cols: use.cols.map(function(c){
                     return {i:c.i, path:c.path, measure:c.group, group:''}; }),
                   rowLabel: use.rowLabel};
  var made = cards(table, use, !pick && !flat && groups.length > 1);
  if (pick) made.insertBefore(pick, made.firstChild);
  host.parentNode.insertBefore(made, host);
  host.classList.add('mhide');
 }

 function run(){
  if (BUSY) return;
  BUSY = true;
  [].forEach.call(document.querySelectorAll('.mcards'), function(n){ n.remove(); });
  [].forEach.call(document.querySelectorAll('.sc.mhide'), function(n){ n.classList.remove('mhide'); });
  if (narrow()){
   [].forEach.call(document.querySelectorAll('.tile .sc'), function(host, i){
    var table = host.querySelector('table');
    if (table) build(host, table, host.id || ('t' + i));
   });
  }
  BUSY = false;
 }
 function watch(){
  OBS.forEach(function(o){ o.disconnect(); });
  OBS = [];
  [].forEach.call(document.querySelectorAll('.tile .sc'), function(host){
   if (host.classList.contains('mhide')) return;
   var o = new MutationObserver(function(){
    o.disconnect();
    requestAnimationFrame(function(){ run(); watch(); });
   });
   o.observe(host, {childList:true, subtree:true});
   OBS.push(o);
  });
 }
 function cycle(){ run(); watch(); }

 document.addEventListener('outline:change', function(){
  if (narrow()) requestAnimationFrame(cycle);
 });
 NARROW.addEventListener('change', cycle);
 window.addEventListener('load', cycle);
 window.NARROW_CYCLE = cycle;
 setTimeout(cycle, 200);
})();
"""

MAX_COLS = 12
"""House limit for a table view.

Past twelve data columns a table stops being scannable — you lose the ability to
hold a row in your head while your eye travels, and on a phone it is a scroll
either way. The remedy is never a smaller font: it is to move the wide axis into
ROWS. That is the whole reason template 2 exists (dimension down, dates across),
and the reason dates stay as rows everywhere else.

Two sanctioned exceptions, both declared on the card:
  * the day-by-day grid, where reading across fourteen dates IS the job
  * an All-measures view the reader opted into, which is a temporary expansion
    of a table that is under the limit by default
"""


def width_note(ncols, what="columns"):
    return ("" if ncols <= MAX_COLS else
            f'<span>This view is <b>{ncols} {what}</b>, above the {MAX_COLS} this house '
            f'style allows in one table — it scrolls, and the row label stays pinned. '
            f'Pick a single measure to come back under the limit.</span>')


def tile(title, sub, host_id, action, legend="", pulse=None, extra="", seg_id=None):
    btn = (f'<button class="chip">{PICON}<span>{pulse}</span></button>' if pulse
           else f'<button class="abtn" title="Add to a pulse">{PICON}</button>')
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    sg = f'<span id="{seg_id}H"></span>' if seg_id else ""
    return (f'<div class="tile"><div class="thw"><div class="th"><div class="tt">{title}</div>'
            f'<div class="ts">{sub}</div></div><div class="acts">{sg}{extra}'
            f'<button class="abtn" title="Ask Munim about this">{GLYPH}</button>{btn}</div></div>'
            f'<div class="sc" id="{host_id}"></div>{lg}<div class="act">→ {action}</div></div>')


def page(title, intro, controls, body, js, date_line):
    return f"""<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600&family=Spline+Sans+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>{CSS}</style></head><body><div class="wrap">
<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
<h1>{title}</h1>
<button class="chip" style="margin-left:auto" onclick="var h=document.documentElement;
 h.dataset.theme=h.dataset.theme==='dark'?'light':'dark'">Light / dark</button></div>
<p class="q">{intro} {date_line}</p>
{controls}
{body}
<div class="devbar"><button class="on" onclick="dev('',this)">Desktop</button><button onclick="dev('tablet',this)">Tablet</button><button onclick="dev('phone',this)">Phone</button></div><script>function dev(m,b){{document.body.className=m?"dev-"+m:"";Array.prototype.forEach.call(b.parentNode.children,function(x){{x.classList.toggle("on",x===b)}});}}</script>
<script>{js}</script>
</div></body></html>"""
