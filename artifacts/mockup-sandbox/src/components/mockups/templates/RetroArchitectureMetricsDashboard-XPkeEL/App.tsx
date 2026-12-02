import { useState, useEffect, useRef } from 'react';
import {
  ArrowUpRight, ArrowDownRight, Building2, Ruler, Award, Users,
  TrendingUp, Clock, MapPin, ChevronRight, Layers, Compass, Sun, Activity
} from 'lucide-react';
import {
  ResponsiveContainer, AreaChart, Area, BarChart, Bar, XAxis, YAxis,
  Tooltip, CartesianGrid, Cell, LineChart, Line
} from 'recharts';
import { motion } from 'framer-motion';

/* ---------------- DATA ---------------- */

const KPIS = [
  { id: 'k1', label: 'Active Commissions', value: '23', delta: '+4 vs Q3', up: true, icon: Building2, tint: '#FFD9C7', hot: '#FF5A1F' },
  { id: 'k2', label: 'Sq Ft In Design', value: '1.84M', delta: '+12.6%', up: true, icon: Ruler, tint: '#CDE8D5', hot: '#0E9F4E' },
  { id: 'k3', label: 'Billable Utilization', value: '78.2%', delta: '−2.1 pts', up: false, icon: Clock, tint: '#FBE7A1', hot: '#E8A200' },
  { id: 'k4', label: 'Design Awards YTD', value: '11', delta: '+5 vs 2023', up: true, icon: Award, tint: '#E3D5F5', hot: '#7A3FF2' },
  { id: 'k5', label: 'Studio Headcount', value: '142', delta: '+18 hires', up: true, icon: Users, tint: '#F8D2DE', hot: '#E8336E' },
  { id: 'k6', label: 'Carbon Δ vs Baseline', value: '−41%', delta: 'on track', up: true, icon: Sun, tint: '#CFE6F7', hot: '#1273D4' },
];

const PROJECTS = [
  {
    id: 'p1', name: 'Meridian Vertical Forest', client: 'Halcyon Development Group',
    location: 'Portland, OR', sector: 'Mixed-Use', phase: 'Construction Docs',
    img: 'https://images.unsplash.com/photo-1486325212027-8081e485255e?w=900&h=600&fit=crop',
    fee: '$4.2M', sqft: '420K', completion: 72, tint: '#FFD9C7', hot: '#FF5A1F',
    spark: [22, 31, 28, 44, 52, 61, 72],
  },
  {
    id: 'p2', name: 'Tidewater Civic Hall', client: 'City of Sausalito',
    location: 'Sausalito, CA', sector: 'Civic', phase: 'Design Development',
    img: 'https://images.unsplash.com/photo-1487958449943-2429e8be8625?w=900&h=600&fit=crop',
    fee: '$2.8M', sqft: '96K', completion: 48, tint: '#CDE8D5', hot: '#0E9F4E',
    spark: [10, 14, 22, 30, 35, 41, 48],
  },
  {
    id: 'p3', name: 'Solstice Research Campus', client: 'Heliotrope Labs',
    location: 'Boulder, CO', sector: 'Science + Tech', phase: 'Schematic Design',
    img: 'https://images.unsplash.com/photo-1431576901776-e539bd916ba2?w=900&h=600&fit=crop',
    fee: '$6.7M', sqft: '610K', completion: 31, tint: '#E3D5F5', hot: '#7A3FF2',
    spark: [4, 8, 12, 18, 22, 27, 31],
  },
  {
    id: 'p4', name: 'Larkspur Transit Pavilion', client: 'Bay Area Rapid Transit',
    location: 'Larkspur, CA', sector: 'Infrastructure', phase: 'Construction Admin',
    img: 'https://images.unsplash.com/photo-1449157291145-7efd050a4d0e?w=900&h=600&fit=crop',
    fee: '$1.9M', sqft: '54K', completion: 88, tint: '#FBE7A1', hot: '#E8A200',
    spark: [55, 61, 66, 71, 78, 83, 88],
  },
  {
    id: 'p5', name: 'Cinder House Gallery', client: 'Obsidian Arts Foundation',
    location: 'Marfa, TX', sector: 'Cultural', phase: 'Concept',
    img: 'https://images.unsplash.com/photo-1518005020951-eccb494ad742?w=900&h=600&fit=crop',
    fee: '$1.1M', sqft: '28K', completion: 14, tint: '#F8D2DE', hot: '#E8336E',
    spark: [2, 3, 5, 7, 9, 11, 14],
  },
  {
    id: 'p6', name: 'North Fjord Eco-Resort', client: 'Aurora Hospitality Partners',
    location: 'Juneau, AK', sector: 'Hospitality', phase: 'Design Development',
    img: 'https://images.unsplash.com/photo-1479839672679-a46483c0e7c8?w=900&h=600&fit=crop',
    fee: '$3.5M', sqft: '180K', completion: 56, tint: '#CFE6F7', hot: '#1273D4',
    spark: [18, 24, 31, 38, 44, 50, 56],
  },
];

const REVENUE_BY_SECTOR = [
  { sector: 'Civic', value: 6.4, hot: '#FF5A1F', tint: '#FFD9C7' },
  { sector: 'Mixed-Use', value: 8.9, hot: '#0E9F4E', tint: '#CDE8D5' },
  { sector: 'Cultural', value: 3.2, hot: '#E8336E', tint: '#F8D2DE' },
  { sector: 'Sci+Tech', value: 7.1, hot: '#7A3FF2', tint: '#E3D5F5' },
  { sector: 'Hospitality', value: 4.6, hot: '#1273D4', tint: '#CFE6F7' },
  { sector: 'Infra', value: 2.8, hot: '#E8A200', tint: '#FBE7A1' },
];

const PIPELINE = [
  { m: 'Jan', booked: 2.1, proposed: 3.4 },
  { m: 'Feb', booked: 2.4, proposed: 3.1 },
  { m: 'Mar', booked: 2.9, proposed: 4.2 },
  { m: 'Apr', booked: 3.3, proposed: 3.8 },
  { m: 'May', booked: 3.1, proposed: 4.6 },
  { m: 'Jun', booked: 3.8, proposed: 5.1 },
  { m: 'Jul', booked: 4.2, proposed: 4.9 },
  { m: 'Aug', booked: 4.6, proposed: 5.7 },
  { m: 'Sep', booked: 5.1, proposed: 6.2 },
  { m: 'Oct', booked: 5.5, proposed: 6.8 },
];

const STUDIO_LOAD = [
  { studio: 'Studio North', lead: 'M. Okafor', projects: 7, util: 84, tint: '#FFD9C7', hot: '#FF5A1F' },
  { studio: 'Studio Tide', lead: 'R. Kawaguchi', projects: 5, util: 76, tint: '#CDE8D5', hot: '#0E9F4E' },
  { studio: 'Studio Mesa', lead: 'A. Lindqvist', projects: 6, util: 81, tint: '#E3D5F5', hot: '#7A3FF2' },
  { studio: 'Studio Cinder', lead: 'D. Mbeki', projects: 5, util: 72, tint: '#F8D2DE', hot: '#E8336E' },
];

/* ---------------- HOOKS ---------------- */

function useTypewriter(text: string, speed = 55, startDelay = 350) {
  const [out, setOut] = useState('');
  const [done, setDone] = useState(false);
  useEffect(() => {
    let i = 0;
    let interval: ReturnType<typeof setInterval> | undefined;
    const t = setTimeout(() => {
      interval = setInterval(() => {
        i++;
        setOut(text.slice(0, i));
        if (i >= text.length) { clearInterval(interval); setDone(true); }
      }, speed);
    }, startDelay);
    return () => { clearTimeout(t); clearInterval(interval); };
  }, [text, speed, startDelay]);
  return [out, done];
}

/* ---------------- SMALL COMPONENTS ---------------- */

function Sparkline({ data, color }: { data: number[]; color: string }) {
  const chartData = data.map((v: number, i: number) => ({ i, v }));
  return (
    <ResponsiveContainer width="100%" height={36}>
      <LineChart data={chartData} margin={{ top: 4, bottom: 4, left: 0, right: 0 }}>
        <Line type="monotone" dataKey="v" stroke={color} strokeWidth={2.5} dot={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}

const ChartTip = ({ active, payload, label }: { active?: boolean; payload?: any[]; label?: string }) => {
  if (!active || !payload || !payload.length) return null;
  return (
    <div style={{ fontFamily: "'Space Mono', monospace" }}
      className="bg-[#1E1A16] text-[#FAF3E7] text-[11px] px-3 py-2 border-2 border-[#1E1A16] shadow-[4px_4px_0_#FF5A1F]">
      <div className="font-bold mb-1 uppercase tracking-wider">{label}</div>
      {payload.map((p: any) => (
        <div key={p.dataKey} className="flex items-center gap-2">
          <span className="w-2 h-2 inline-block" style={{ background: p.color || p.fill }} />
          {p.name}: ${p.value}M
        </div>
      ))}
    </div>
  );
};

/* ---------------- MAIN ---------------- */

export default function App() {
  const heroText = 'BUILDINGS, MEASURED.';
  const [typed, typedDone] = useTypewriter(heroText, 60);
  const [sectorHover, setSectorHover] = useState<number | null>(null);
  const [filter, setFilter] = useState('All');
  const [period, setPeriod] = useState('FY 2024');

  const sectors = ['All', ...new Set(PROJECTS.map(p => p.sector))];
  const visibleProjects = filter === 'All' ? PROJECTS : PROJECTS.filter(p => p.sector === filter);

  return (
    <div className="min-h-screen bg-[#FAF3E7] text-[#1E1A16]" style={{ fontFamily: "'Archivo', sans-serif" }}>
      <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,600;9..144,700;9..144,900&family=Archivo:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap" rel="stylesheet" />
      <style dangerouslySetInnerHTML={{ __html: `
        * { box-sizing: border-box; }
        ::selection { background:#FF5A1F; color:#FAF3E7; }
        .hscroll { overflow-x:auto; overflow-y:hidden; scroll-snap-type:x proximity; scrollbar-width:thin; scrollbar-color:#1E1A16 #EFE3CD; }
        .hscroll::-webkit-scrollbar { height:10px; }
        .hscroll::-webkit-scrollbar-track { background:#EFE3CD; border-top:2px solid #1E1A16; }
        .hscroll::-webkit-scrollbar-thumb { background:#1E1A16; }
        .hscroll::-webkit-scrollbar-thumb:hover { background:#FF5A1F; }
        .snapcard { scroll-snap-align:start; }
        @keyframes blinkCaret { 0%,49% {opacity:1;} 50%,100% {opacity:0;} }
        .caret { display:inline-block; width:0.55em; height:0.92em; background:#FF5A1F; margin-left:6px; transform:translateY(0.08em); animation:blinkCaret 0.85s step-end infinite; }
        @keyframes marquee { 0% { transform:translateX(0); } 100% { transform:translateX(-50%); } }
        .marquee-track { animation:marquee 28s linear infinite; }
        .grain { position:fixed; inset:0; pointer-events:none; opacity:0.05; z-index:60;
          background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E"); }
        .kpi-card { transition: background-color .25s ease, transform .25s ease, box-shadow .25s ease; }
        .kpi-card:hover { transform:translate(-3px,-3px); }
        .proj-card { transition: transform .3s cubic-bezier(.2,.8,.2,1), box-shadow .3s ease; }
        .proj-card:hover { transform:translate(-4px,-4px); box-shadow:8px 8px 0 #1E1A16; }
        .proj-img { filter:saturate(.55) sepia(.18) contrast(.98); transition:filter .4s ease, transform .6s cubic-bezier(.2,.8,.2,1); }
        .proj-card:hover .proj-img { filter:saturate(1.25) sepia(0); transform:scale(1.05); }
      `}} />
      <div className="grain" />

      {/* ============ NAV ============ */}
      <header className="sticky top-0 z-50 bg-[#FAF3E7] border-b-2 border-[#1E1A16]">
        <div className="flex items-stretch">
          <div className="flex items-center gap-3 px-6 py-4 border-r-2 border-[#1E1A16]">
            <div className="w-9 h-9 bg-[#1E1A16] flex items-center justify-center">
              <Compass size={20} className="text-[#FAF3E7]" />
            </div>
            <div className="leading-none">
              <div style={{ fontFamily: "'Fraunces', serif" }} className="text-lg font-black tracking-tight">PARALLAX</div>
              <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[9px] tracking-[0.25em] uppercase text-[#6B5F52]">Architecture Studio</div>
            </div>
          </div>
          <nav className="hidden md:flex items-stretch text-sm font-semibold">
            {['Overview', 'Portfolio', 'Pipeline', 'Studios', 'Reports'].map((item, i) => (
              <a key={item} href="#"
                className={`flex items-center px-6 border-r-2 border-[#1E1A16] transition-colors duration-200 ${i === 0 ? 'bg-[#1E1A16] text-[#FAF3E7]' : 'hover:bg-[#FF5A1F] hover:text-[#FAF3E7]'}`}>
                {item}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-stretch">
            <button
              onClick={() => setPeriod(period === 'FY 2024' ? 'FY 2023' : 'FY 2024')}
              style={{ fontFamily: "'Space Mono', monospace" }}
              className="hidden sm:flex items-center gap-2 px-5 border-l-2 border-[#1E1A16] text-xs font-bold hover:bg-[#FBE7A1] transition-colors">
              <Activity size={14} /> {period}
            </button>
            <div className="flex items-center gap-3 px-6 border-l-2 border-[#1E1A16] bg-[#E3D5F5]">
              <div className="w-8 h-8 rounded-full bg-[#7A3FF2] text-[#FAF3E7] flex items-center justify-center text-xs font-bold">IV</div>
              <span className="hidden lg:block text-sm font-semibold">Ines Varga · Principal</span>
            </div>
          </div>
        </div>
      </header>

      {/* ============ HERO ============ */}
      <section className="border-b-2 border-[#1E1A16]">
        <div className="grid lg:grid-cols-12">
          <div className="lg:col-span-8 px-6 md:px-12 pt-14 pb-12 border-b-2 lg:border-b-0 lg:border-r-2 border-[#1E1A16]">
            <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[11px] tracking-[0.3em] uppercase text-[#6B5F52] mb-5 flex items-center gap-3">
              <span className="w-8 h-[2px] bg-[#FF5A1F] inline-block" />
              Practice Performance · {period} · Q4 Review
            </div>
            <h1 style={{ fontFamily: "'Fraunces', serif" }}
              className="text-[44px] sm:text-[64px] lg:text-[84px] leading-[0.95] font-black tracking-tight min-h-[1.9em] sm:min-h-[1em]">
              {typed}
              <span className="caret" style={{ visibility: typedDone ? 'hidden' : 'visible' }} />
            </h1>
            <motion.p
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: typedDone ? 1 : 0, y: typedDone ? 0 : 12 }}
              transition={{ duration: 0.5 }}
              className="mt-6 max-w-xl text-[15px] leading-relaxed text-[#4A4036]">
              Every commission tracked from concept sketch to ribbon cutting. Fees, carbon,
              utilization, awards — the whole practice rendered in numbers, scrolling sideways
              like a drafting table that never ends.
            </motion.p>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: typedDone ? 1 : 0 }}
              transition={{ duration: 0.5, delay: 0.15 }}
              className="mt-8 flex flex-wrap gap-3">
              <button className="group flex items-center gap-2 bg-[#1E1A16] text-[#FAF3E7] px-6 py-3 text-sm font-bold border-2 border-[#1E1A16] hover:bg-[#FF5A1F] hover:border-[#FF5A1F] transition-colors">
                Export Q4 Report <ArrowUpRight size={16} className="group-hover:rotate-45 transition-transform" />
              </button>
              <button className="flex items-center gap-2 bg-[#FAF3E7] px-6 py-3 text-sm font-bold border-2 border-[#1E1A16] hover:bg-[#FBE7A1] transition-colors">
                Compare to FY 2023
              </button>
            </motion.div>
          </div>
          <div className="lg:col-span-4 grid grid-rows-3">
            {[
              { label: 'Net Revenue YTD', val: '$33.0M', sub: '+18.4% YoY', bg: '#FFD9C7' },
              { label: 'Avg Fee per Sq Ft', val: '$17.92', sub: 'firm-wide blended', bg: '#CDE8D5' },
              { label: 'Win Rate (Pursuits)', val: '64%', sub: '21 of 33 shortlists', bg: '#FBE7A1' },
            ].map((s, i) => (
              <div key={s.label}
                className={`px-8 py-6 flex flex-col justify-center group cursor-default transition-colors duration-300 ${i < 2 ? 'border-b-2 border-[#1E1A16]' : ''}`}
                style={{ background: s.bg }}>
                <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[10px] tracking-[0.25em] uppercase text-[#4A4036]">{s.label}</div>
                <div style={{ fontFamily: "'Fraunces', serif" }} className="text-4xl font-black mt-1">{s.val}</div>
                <div className="text-xs font-semibold mt-1 text-[#4A4036]">{s.sub}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ============ KPI HORIZONTAL SCROLL ============ */}
      <section className="border-b-2 border-[#1E1A16]">
        <div className="flex items-center justify-between px-6 md:px-12 py-4 border-b-2 border-[#1E1A16]">
          <h2 style={{ fontFamily: "'Fraunces', serif" }} className="text-2xl font-black flex items-center gap-3">
            <span className="text-[#FF5A1F]">01</span> Practice Vitals
          </h2>
          <span style={{ fontFamily: "'Space Mono', monospace" }} className="text-[10px] tracking-[0.25em] uppercase text-[#6B5F52] flex items-center gap-2">
            scroll <ChevronRight size={14} /> <ChevronRight size={14} className="-ml-3" />
          </span>
        </div>
        <div className="hscroll">
          <div className="flex w-max">
            {KPIS.map((k) => {
              const Icon = k.icon;
              return (
                <div key={k.id}
                  className="kpi-card snapcard group w-[260px] shrink-0 border-r-2 border-[#1E1A16] px-6 py-7 cursor-default"
                  style={{ background: k.tint }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = k.hot; e.currentTarget.style.boxShadow = `6px 6px 0 #1E1A16`; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = k.tint; e.currentTarget.style.boxShadow = 'none'; }}>
                  <div className="flex items-center justify-between">
                    <div className="w-10 h-10 bg-[#1E1A16] flex items-center justify-center">
                      <Icon size={18} className="text-[#FAF3E7]" />
                    </div>
                    <span style={{ fontFamily: "'Space Mono', monospace" }}
                      className={`text-[11px] font-bold flex items-center gap-1 px-2 py-1 border-2 border-[#1E1A16] bg-[#FAF3E7]`}>
                      {k.up ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}{k.delta}
                    </span>
                  </div>
                  <div style={{ fontFamily: "'Fraunces', serif" }}
                    className="text-[52px] leading-none font-black mt-6 group-hover:text-[#FAF3E7] transition-colors">
                    {k.value}
                  </div>
                  <div className="text-sm font-bold mt-2 group-hover:text-[#FAF3E7] transition-colors">{k.label}</div>
                </div>
              );
            })}
            <div className="w-[120px] shrink-0 flex items-center justify-center bg-[#EFE3CD]">
              <Layers size={22} className="text-[#6B5F52]" />
            </div>
          </div>
        </div>
      </section>

      {/* ============ PORTFOLIO HORIZONTAL SCROLL ============ */}
      <section className="border-b-2 border-[#1E1A16]">
        <div className="flex flex-wrap items-center justify-between gap-4 px-6 md:px-12 py-4 border-b-2 border-[#1E1A16]">
          <h2 style={{ fontFamily: "'Fraunces', serif" }} className="text-2xl font-black flex items-center gap-3">
            <span className="text-[#FF5A1F]">02</span> Live Commissions
          </h2>
          <div className="flex flex-wrap gap-2">
            {sectors.map((s) => (
              <button key={s} onClick={() => setFilter(s)}
                style={{ fontFamily: "'Space Mono', monospace" }}
                className={`text-[11px] font-bold px-3 py-1.5 border-2 border-[#1E1A16] transition-colors ${filter === s ? 'bg-[#1E1A16] text-[#FAF3E7]' : 'bg-[#FAF3E7] hover:bg-[#FF5A1F] hover:text-[#FAF3E7]'}`}>
                {s}
              </button>
            ))}
          </div>
        </div>
        <div className="hscroll bg-[#EFE3CD]">
          <div className="flex w-max gap-6 px-6 md:px-12 py-8">
            {visibleProjects.map((p) => (
              <article key={p.id} className="proj-card snapcard w-[340px] shrink-0 bg-[#FAF3E7] border-2 border-[#1E1A16] cursor-pointer">
                <div className="relative h-[180px] overflow-hidden border-b-2 border-[#1E1A16]">
                  <img src={p.img} alt={p.name} className="proj-img w-full h-full object-cover" />
                  <span style={{ fontFamily: "'Space Mono', monospace", background: p.tint }}
                    className="absolute top-3 left-3 text-[10px] font-bold px-2 py-1 border-2 border-[#1E1A16] uppercase tracking-wider">
                    {p.sector}
                  </span>
                  <span style={{ fontFamily: "'Space Mono', monospace" }}
                    className="absolute top-3 right-3 text-[10px] font-bold px-2 py-1 border-2 border-[#1E1A16] bg-[#1E1A16] text-[#FAF3E7]">
                    {p.fee}
                  </span>
                </div>
                <div className="p-5">
                  <h3 style={{ fontFamily: "'Fraunces', serif" }} className="text-xl font-black leading-tight">{p.name}</h3>
                  <div className="text-xs font-semibold text-[#6B5F52] mt-1">{p.client}</div>
                  <div style={{ fontFamily: "'Space Mono', monospace" }} className="flex items-center gap-1.5 text-[11px] mt-3 text-[#4A4036]">
                    <MapPin size={12} /> {p.location} · {p.sqft} sq ft
                  </div>

                  <div className="mt-4 flex items-end justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex justify-between text-[10px] font-bold mb-1" style={{ fontFamily: "'Space Mono', monospace" }}>
                        <span className="uppercase tracking-wider">{p.phase}</span>
                        <span>{p.completion}%</span>
                      </div>
                      <div className="h-3 border-2 border-[#1E1A16] bg-[#FAF3E7]">
                        <div className="h-full" style={{ width: `${p.completion}%`, background: p.hot }} />
                      </div>
                    </div>
                    <div className="w-[90px]">
                      <Sparkline data={p.spark} color={p.hot} />
                    </div>
                  </div>

                  <button className="mt-5 w-full flex items-center justify-between text-sm font-bold border-2 border-[#1E1A16] px-4 py-2.5 transition-colors hover:text-[#FAF3E7]"
                    style={{ background: p.tint }}
                    onMouseEnter={(e) => e.currentTarget.style.background = p.hot}
                    onMouseLeave={(e) => e.currentTarget.style.background = p.tint}>
                    Open case study <ArrowUpRight size={16} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* ============ CHARTS ============ */}
      <section className="border-b-2 border-[#1E1A16]">
        <div className="px-6 md:px-12 py-4 border-b-2 border-[#1E1A16]">
          <h2 style={{ fontFamily: "'Fraunces', serif" }} className="text-2xl font-black flex items-center gap-3">
            <span className="text-[#FF5A1F]">03</span> Revenue & Pipeline
          </h2>
        </div>
        <div className="grid lg:grid-cols-2">
          {/* Sector bar */}
          <div className="px-6 md:px-10 py-8 border-b-2 lg:border-b-0 lg:border-r-2 border-[#1E1A16]">
            <div className="flex items-center justify-between mb-6">
              <div>
                <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[10px] tracking-[0.25em] uppercase text-[#6B5F52]">Net Fees by Sector</div>
                <div style={{ fontFamily: "'Fraunces', serif" }} className="text-3xl font-black mt-1">$33.0M total</div>
              </div>
              <span style={{ fontFamily: "'Space Mono', monospace" }} className="text-[11px] font-bold px-2 py-1 border-2 border-[#1E1A16] bg-[#CDE8D5] flex items-center gap-1">
                <TrendingUp size={12} /> +18.4%
              </span>
            </div>
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={REVENUE_BY_SECTOR} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="4 4" stroke="#D9CBB2" vertical={false} />
                <XAxis dataKey="sector" tick={{ fontFamily: "'Space Mono', monospace", fontSize: 11, fill: '#4A4036' }} axisLine={{ stroke: '#1E1A16', strokeWidth: 2 }} tickLine={false} />
                <YAxis tick={{ fontFamily: "'Space Mono', monospace", fontSize: 11, fill: '#4A4036' }} axisLine={false} tickLine={false} unit="M" />
                <Tooltip cursor={{ fill: 'rgba(30,26,22,0.06)' }} content={<ChartTip />} />
                <Bar dataKey="value" name="Net fees" radius={[0, 0, 0, 0]} stroke="#1E1A16" strokeWidth={2}
                  onMouseEnter={(_, i) => setSectorHover(i)} onMouseLeave={() => setSectorHover(null)}>
                  {REVENUE_BY_SECTOR.map((d, i) => (
                    <Cell key={d.sector} fill={sectorHover === i ? d.hot : d.tint} style={{ transition: 'fill .25s ease' }} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          {/* Pipeline area */}
          <div className="px-6 md:px-10 py-8 bg-[#EFE3CD]">
            <div className="flex items-center justify-between mb-6">
              <div>
                <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[10px] tracking-[0.25em] uppercase text-[#6B5F52]">Booked vs Proposed Pipeline</div>
                <div style={{ fontFamily: "'Fraunces', serif" }} className="text-3xl font-black mt-1">$6.8M proposed · Oct</div>
              </div>
              <div className="flex gap-2 text-[10px] font-bold" style={{ fontFamily: "'Space Mono', monospace" }}>
                <span className="flex items-center gap-1.5 px-2 py-1 border-2 border-[#1E1A16] bg-[#FAF3E7]"><span className="w-2.5 h-2.5 bg-[#FF5A1F] inline-block" />BOOKED</span>
                <span className="flex items-center gap-1.5 px-2 py-1 border-2 border-[#1E1A16] bg-[#FAF3E7]"><span className="w-2.5 h-2.5 bg-[#7A3FF2] inline-block" />PROPOSED</span>
              </div>
            </div>
            <ResponsiveContainer width="100%" height={280}>
              <AreaChart data={PIPELINE} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="booked" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#FF5A1F" stopOpacity={0.55} />
                    <stop offset="100%" stopColor="#FFD9C7" stopOpacity={0.15} />
                  </linearGradient>
                  <linearGradient id="proposed" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#7A3FF2" stopOpacity={0.4} />
                    <stop offset="100%" stopColor="#E3D5F5" stopOpacity={0.1} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="4 4" stroke="#D9CBB2" vertical={false} />
                <XAxis dataKey="m" tick={{ fontFamily: "'Space Mono', monospace", fontSize: 11, fill: '#4A4036' }} axisLine={{ stroke: '#1E1A16', strokeWidth: 2 }} tickLine={false} />
                <YAxis tick={{ fontFamily: "'Space Mono', monospace", fontSize: 11, fill: '#4A4036' }} axisLine={false} tickLine={false} unit="M" />
                <Tooltip content={<ChartTip />} />
                <Area type="monotone" dataKey="proposed" name="Proposed" stroke="#7A3FF2" strokeWidth={2.5} fill="url(#proposed)" />
                <Area type="monotone" dataKey="booked" name="Booked" stroke="#FF5A1F" strokeWidth={2.5} fill="url(#booked)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </section>

      {/* ============ STUDIO LOAD HORIZONTAL ============ */}
      <section className="border-b-2 border-[#1E1A16]">
        <div className="flex items-center justify-between px-6 md:px-12 py-4 border-b-2 border-[#1E1A16]">
          <h2 style={{ fontFamily: "'Fraunces', serif" }} className="text-2xl font-black flex items-center gap-3">
            <span className="text-[#FF5A1F]">04</span> Studio Load
          </h2>
          <span style={{ fontFamily: "'Space Mono', monospace" }} className="text-[10px] tracking-[0.25em] uppercase text-[#6B5F52]">target utilization 75%</span>
        </div>
        <div className="hscroll">
          <div className="flex w-max">
            {STUDIO_LOAD.map((s) => (
              <div key={s.studio} className="snapcard w-[320px] shrink-0 border-r-2 border-[#1E1A16] px-7 py-6 group transition-colors duration-300"
                style={{ background: s.tint }}
                onMouseEnter={(e) => e.currentTarget.style.background = s.hot}
                onMouseLeave={(e) => e.currentTarget.style.background = s.tint}>
                <div className="flex justify-between items-baseline">
                  <h3 style={{ fontFamily: "'Fraunces', serif" }} className="text-2xl font-black group-hover:text-[#FAF3E7] transition-colors">{s.studio}</h3>
                  <span style={{ fontFamily: "'Space Mono', monospace" }} className="text-xs font-bold bg-[#FAF3E7] border-2 border-[#1E1A16] px-2 py-0.5">{s.projects} prj</span>
                </div>
                <div className="text-xs font-semibold mt-1 text-[#4A4036] group-hover:text-[#FAF3E7]/80 transition-colors">Lead · {s.lead}</div>
                <div className="mt-5">
                  <div className="flex justify-between text-[11px] font-bold mb-1.5 group-hover:text-[#FAF3E7] transition-colors" style={{ fontFamily: "'Space Mono', monospace" }}>
                    <span>UTILIZATION</span><span>{s.util}%</span>
                  </div>
                  <div className="h-4 border-2 border-[#1E1A16] bg-[#FAF3E7] relative">
                    <div className="h-full bg-[#1E1A16]" style={{ width: `${s.util}%` }} />
                    <div className="absolute top-[-4px] bottom-[-4px] w-[2px] bg-[#1E1A16]" style={{ left: '75%' }} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ============ MARQUEE FOOTER ============ */}
      <footer className="bg-[#1E1A16] text-[#FAF3E7]">
        <div className="overflow-hidden border-b-2 border-[#FAF3E7]/20 py-3">
          <div className="marquee-track flex w-max gap-10 whitespace-nowrap" style={{ fontFamily: "'Space Mono', monospace" }}>
            {[...Array(2)].map((_, r) => (
              <div key={r} className="flex gap-10 text-[12px] tracking-[0.2em] uppercase">
                <span>● 11 design awards in 2024</span>
                <span className="text-[#FF5A1F]">● 1.84M sq ft in active design</span>
                <span>● −41% embodied carbon vs baseline</span>
                <span className="text-[#FBE7A1]">● 64% pursuit win rate</span>
                <span>● 23 active commissions across 6 sectors</span>
                <span className="text-[#CDE8D5]">● next milestone: tidewater civic hall DD set, nov 14</span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-4 px-6 md:px-12 py-6">
          <div style={{ fontFamily: "'Fraunces', serif" }} className="text-xl font-black">PARALLAX<span className="text-[#FF5A1F]">.</span></div>
          <div style={{ fontFamily: "'Space Mono', monospace" }} className="text-[11px] tracking-[0.2em] uppercase text-[#FAF3E7]/60">
            Practice analytics · synced 4 minutes ago · Portland — Oakland — Marfa
          </div>
        </div>
      </footer>
    </div>
  );
}