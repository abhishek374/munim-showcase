import { useState } from 'react';
import { ArrowUpRight, X, Plus, Minus } from 'lucide-react';

const INDUSTRY = [
  { item: 'Venue you\'ll never see again', cost: 12800 },
  { item: 'Planner who calls you "the bride"', cost: 4900 },
  { item: 'Flowers (dead by midnight)', cost: 2700 },
  { item: 'Photographer\'s "premium album"', cost: 3400 },
  { item: 'Catering for 132 near-strangers', cost: 8600 },
  { item: 'A DJ named Chad', cost: 1800 },
];

const PACKAGES = [
  {
    id: 'elope',
    name: 'The Vanishing Act',
    price: 2400,
    line: 'Two of you. One officiant. Zero opinions from your aunt.',
    details: ['Permit, paperwork, getaway logistics', 'One photographer who shoots film', 'Dinner reservation you actually want'],
  },
  {
    id: 'riot',
    name: 'The Backyard Riot',
    price: 6800,
    line: 'Thirty people you love. A long table. Loud music until someone complains.',
    details: ['Full design + day-of command', 'Chef, not caterer', 'A playlist, not a DJ named Chad'],
  },
  {
    id: 'mutiny',
    name: 'The Full Mutiny',
    price: 12500,
    line: 'Everything a wedding should be. Nothing it\'s supposed to be.',
    details: ['Venue scouting in places without ballrooms', 'Eight-week build, not fourteen months', 'We handle every vendor. You handle the vows.'],
  },
];

const fmt = (n: number) => '$' + n.toLocaleString('en-US');

export default function App() {
  const [selected, setSelected] = useState<string | null>('riot');
  const industryTotal = INDUSTRY.reduce((s, i) => s + i.cost, 0);

  return (
    <div className="rw-root relative min-h-screen bg-[#f3f0e9] text-[#141312] overflow-hidden selection:bg-[#e8330f] selection:text-[#f3f0e9]">
      <link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Space+Grotesk:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
      <style dangerouslySetInnerHTML={{ __html: `
        .rw-root { font-family: 'Space Grotesk', sans-serif; }
        .rw-display { font-family: 'Archivo Black', sans-serif; line-height: 0.8; letter-spacing: -0.02em; }
        .rw-mono { font-family: 'JetBrains Mono', monospace; }

        @keyframes rw-grain {
          0%, 100% { transform: translate(0, 0); }
          10% { transform: translate(-2%, -3%); }
          30% { transform: translate(3%, -2%); }
          50% { transform: translate(-3%, 2%); }
          70% { transform: translate(2%, 3%); }
          90% { transform: translate(-1%, 1%); }
        }
        .rw-grain {
          position: fixed; inset: -50%;
          width: 200%; height: 200%;
          pointer-events: none;
          opacity: 0.5;
          z-index: 50;
          background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 300 300' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.16'/%3E%3C/svg%3E");
          animation: rw-grain 7s steps(8) infinite;
        }
        @keyframes rw-drift {
          0%, 100% { background-position: 0% 50%; }
          50% { background-position: 100% 50%; }
        }
        .rw-wash {
          position: fixed; inset: 0; z-index: 0; pointer-events: none;
          background: linear-gradient(115deg, #f3f0e9 0%, #ece7dc 38%, #f3f0e9 62%, #e9e3d5 100%);
          background-size: 300% 300%;
          animation: rw-drift 18s ease-in-out infinite;
        }
        .rw-strike { position: relative; display: inline-block; }
        .rw-strike::after {
          content: ''; position: absolute; left: -4%; right: -4%; top: 52%;
          height: 0.09em; background: #e8330f; transform: rotate(-3deg);
        }
        .rw-row { transition: background-color 160ms ease, padding-left 160ms ease; }
        .rw-row:hover { background-color: rgba(20,19,18,0.04); padding-left: 0.5rem; }
        ::-webkit-scrollbar { width: 10px; }
        ::-webkit-scrollbar-track { background: #f3f0e9; }
        ::-webkit-scrollbar-thumb { background: #141312; }
      `}} />

      <div className="rw-wash" />
      <div className="rw-grain" />

      <div className="relative z-10">

        {/* ── Top strip ─────────────────────────────── */}
        <header className="flex items-baseline justify-between px-[5vw] pt-7 pb-0">
          <span className="rw-mono text-[11px] tracking-[0.28em] uppercase">Runaway — wedding planning</span>
          <span className="rw-mono text-[11px] tracking-[0.28em] uppercase hidden sm:block">est. nowhere, 2021</span>
          <span className="rw-mono text-[11px] tracking-[0.28em] uppercase text-[#e8330f]">no ballrooms. ever.</span>
        </header>

        {/* ── Display ──────────────────────────────── */}
        <section className="px-[5vw] pt-[9vh] pb-[6vh]">
          <h1 className="rw-display text-[16vw] uppercase">
            Run<br />
            away<span className="text-[#e8330f]">.</span>
          </h1>
          <div className="mt-10 ml-[2px] flex flex-col md:flex-row md:items-end gap-6 md:gap-0 md:justify-between">
            <p className="max-w-[34ch] text-[17px] leading-snug text-[#3c3935]">
              Wedding planning for people who hate weddings.
              We don't do seating charts, sweetheart tables, or chair covers.
              We do the day you actually want — and we do the math out loud.
            </p>
            <p className="rw-mono text-[11px] tracking-[0.2em] uppercase text-[#8a847a]">scroll for the receipts ↓</p>
          </div>
        </section>

        {/* ── Pricing comparison ───────────────────── */}
        <section className="border-t border-[#141312]">
          <div className="grid grid-cols-1 lg:grid-cols-2">

            {/* Their math */}
            <div className="border-b lg:border-b-0 lg:border-r border-[#141312] px-[5vw] lg:pr-[3.5vw] pt-12 pb-16">
              <div className="flex items-center gap-3 mb-12">
                <X size={16} strokeWidth={2.5} className="text-[#e8330f]" />
                <h2 className="rw-mono text-[11px] tracking-[0.3em] uppercase">Their math — the average American wedding</h2>
              </div>

              <ul>
                {INDUSTRY.map((row, i) => (
                  <li key={i} className="rw-row flex items-baseline justify-between py-[14px] border-b border-[#141312]/15">
                    <span className="text-[15px] text-[#3c3935]">{row.item}</span>
                    <span className="rw-mono text-[14px] text-[#8a847a]">{fmt(row.cost)}</span>
                  </li>
                ))}
              </ul>

              <div className="mt-14 flex items-end justify-between">
                <span className="rw-mono text-[11px] tracking-[0.25em] uppercase text-[#8a847a] pb-2">one day,<br />fourteen months,<br />zero refunds</span>
                <span className="rw-display rw-strike text-[11vw] lg:text-[5.5vw]">{fmt(industryTotal)}</span>
              </div>
            </div>

            {/* Our math */}
            <div className="px-[5vw] lg:pl-[3.5vw] pt-12 pb-16">
              <div className="flex items-center gap-3 mb-12">
                <ArrowUpRight size={16} strokeWidth={2.5} className="text-[#e8330f]" />
                <h2 className="rw-mono text-[11px] tracking-[0.3em] uppercase">Our math — three ways out</h2>
              </div>

              <div>
                {PACKAGES.map((pkg) => {
                  const open = selected === pkg.id;
                  return (
                    <div key={pkg.id} className="border-b border-[#141312]/15">
                      <button
                        onClick={() => setSelected(open ? null : pkg.id)}
                        className="w-full text-left py-5 group"
                      >
                        <div className="flex items-baseline justify-between gap-4">
                          <span className={`rw-display text-[26px] sm:text-[32px] uppercase transition-colors ${open ? 'text-[#e8330f]' : 'group-hover:text-[#e8330f]'}`}>
                            {pkg.name}
                          </span>
                          <span className="flex items-center gap-3 shrink-0">
                            <span className="rw-mono text-[15px]">{fmt(pkg.price)}</span>
                            {open
                              ? <Minus size={14} strokeWidth={2.5} className="text-[#e8330f]" />
                              : <Plus size={14} strokeWidth={2.5} className="text-[#8a847a] group-hover:text-[#141312] transition-colors" />}
                          </span>
                        </div>
                      </button>

                      <div className={`overflow-hidden transition-all duration-300 ease-out ${open ? 'max-h-72 opacity-100' : 'max-h-0 opacity-0'}`}>
                        <div className="pb-7 pr-2">
                          <p className="text-[15px] text-[#3c3935] max-w-[40ch] mb-5">{pkg.line}</p>
                          <ul className="space-y-2">
                            {pkg.details.map((d, i) => (
                              <li key={i} className="rw-mono text-[12px] text-[#8a847a] flex gap-3">
                                <span className="text-[#e8330f]">/</span>{d}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <p className="mt-14 rw-mono text-[11px] tracking-[0.2em] uppercase text-[#8a847a] leading-relaxed">
                flat fees. no commissions from vendors.<br />
                if we recommend it, it's because it's good — not because we get a cut.
              </p>
            </div>
          </div>
        </section>

        {/* ── Card / contact strip ─────────────────── */}
        <footer className="border-t border-[#141312] bg-[#141312] text-[#f3f0e9]">
          <div className="px-[5vw] pt-12 pb-10">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-10">
              <div>
                <p className="rw-display uppercase text-[9vw] md:text-[4.5vw] leading-[0.85]">
                  Mara Voss<span className="text-[#e8330f]">,</span><br />
                  Accomplice
                </p>
              </div>
              <div className="rw-mono text-[12px] leading-[2] tracking-[0.12em] text-[#b8b2a6] md:text-right">
                <a href="#" className="block hover:text-[#e8330f] transition-colors">mara@runaway.studio</a>
                <a href="#" className="block hover:text-[#e8330f] transition-colors">+1 (503) 220-4187</a>
                <span className="block">portland / anywhere with a road</span>
                <span className="block text-[#f3f0e9]">by appointment. never on weekends.</span>
              </div>
            </div>
            <div className="mt-12 pt-5 border-t border-[#f3f0e9]/15 flex items-center justify-between">
              <span className="rw-mono text-[10px] tracking-[0.3em] uppercase text-[#6f6a61]">runaway.studio</span>
              <span className="rw-mono text-[10px] tracking-[0.3em] uppercase text-[#e8330f]">til death — sure. taffeta — never.</span>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}