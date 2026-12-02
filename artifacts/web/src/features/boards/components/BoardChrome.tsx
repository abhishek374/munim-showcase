/**
 * Board chrome — the shared furniture every board renders inside.
 *
 * BoardHeader, KpiBand + DrillDownPanel, TileCard and MunimReadStrip live
 * together because they are one visual system and are always used as a set.
 *
 * Note the header is deliberately sparse: pin and create-pulse moved off the
 * board page into the sidebar's per-row ⋯ menu during design review, so only
 * the Ask Munim action and the Network-Pulse-only view toggle remain here.
 */
import { isDemoMode } from "@/lib/demo-mode";
import * as React from "react";
import { useLocation, useSearch } from "wouter";
import { ChevronDown, X, Activity, Pencil } from "lucide-react";
import { toast } from "sonner";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { MunimGlyph } from "@/components/MunimGlyph";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { handleBoardError, sectionLabel, useBoards, useUpdateBoard } from "@/features/boards/api";
import { useBrandCopyConditions } from "@/features/boards/capabilities";
import { BoardOwnership } from "./BoardOwnership";
import { DockBus } from "../dock-bus";
import { useAuthUserId } from "@/features/auth";
import {
  SortFooter,
  SummaryDividerRow,
  TileSortScope,
  TileSortScopeContext,
  flattenChildren,
  orderGroup,
  planFlatTable,
  sortableHead,
  useGrammarSort,
} from "./table-sort-grammar";
import { TablePager, planPages } from "./TablePager";

// ── Formatting ────────────────────────────────────────────────────────────────

type NumericValue = number | string | null | undefined;

/**
 * API responses should carry numbers as JSON numbers. This small display-boundary
 * guard keeps an older cached response containing numeric text from crashing an
 * entire board, while still rendering malformed values as an honest em dash.
 */
function finiteNumber(value: NumericValue): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** ₹ in lakh/crore — the convention the rest of the product already uses. */
export function inr(n: NumericValue): string {
  const value = finiteNumber(n);
  if (value == null) return "—";
  // Tiers promote BEFORE rounding (PULSE-GUIDELINES "Numbers"): a value that
  // would print as ₹100.0L is ₹1.00Cr, ₹1000.0k is ₹1.0L, ₹1000 is ₹1.0k.
  // A negative reads "−₹71.0k" — a real minus (U+2212) before the symbol,
  // never "₹-71.0k" — and a value that rounds to ₹0 carries no sign.
  const abs = Math.abs(value);
  const body =
    abs >= 99_95_000
      ? `₹${(abs / 1_00_00_000).toFixed(2)}Cr`
      : abs >= 99_950
        ? `₹${(abs / 1_00_000).toFixed(1)}L`
        : abs >= 999.5
          ? `₹${(abs / 1_000).toFixed(1)}k`
          : `₹${Math.round(abs)}`;
  return value < 0 && body !== "₹0" ? `−${body}` : body;
}

export function num(n: NumericValue): string {
  const value = finiteNumber(n);
  return value == null ? "—" : value.toLocaleString("en-IN");
}

export function pct(n: NumericValue, digits = 1): string {
  const value = finiteNumber(n);
  if (value == null) return "—";
  // A real minus sign (U+2212), not a hyphen — PULSE-GUIDELINES "Numbers".
  // table-sort's parser already reads "−" back as negative.
  const sign = value > 0 ? "+" : value < 0 ? "\u2212" : "";
  return `${sign}${Math.abs(value).toFixed(digits)}%`;
}

/** Positive/negative colour for a delta. `invert` for metrics where down is good. */
export function deltaColor(
  n: NumericValue,
  invert = false,
): string {
  const value = finiteNumber(n);
  if (value == null || value === 0) return "var(--mut)";
  const good = invert ? value < 0 : value > 0;
  return good ? "var(--pos)" : "var(--neg)";
}

// ── Delta ─────────────────────────────────────────────────────────────────────

export function Delta({
  value,
  invert,
  suffix,
}: {
  value: number | null | undefined;
  invert?: boolean;
  suffix?: string;
}) {
  return (
    <span
      className="num text-[12px]"
      style={{ color: deltaColor(value, invert) }}
    >
      {pct(value)}
      {suffix ? ` ${suffix}` : ""}
    </span>
  );
}

// ── Status badge ──────────────────────────────────────────────────────────────

export type StatusTone =
  | "neutral"
  | "positive"
  | "warning"
  | "negative"
  | "accent";

/**
 * Small state label on a tile — "active", "9d overrun", "closed", "paused".
 *
 * TONAL, never solid. shadcn's Badge defaults fill the whole chip with the
 * accent or destructive colour at full strength, which made a one-word status
 * the loudest thing in a card whose point is the number underneath it. A tinted
 * background with coloured text reads as a label rather than an alarm, and
 * stays legible in both themes because both halves derive from the same token.
 *
 * Use this rather than ui/badge for anything on a board tile, so tiles
 * generated on the fly inherit the rule instead of re-deriving it.
 * See docs/design-guidelines.md.
 */
export function StatusBadge({
  children,
  tone = "neutral",
  wrap = false,
}: {
  children: React.ReactNode;
  tone?: StatusTone;
  /** Let the label wrap onto 2 lines instead of forcing the pill (and its
   * column) to stay one-line-wide. Off by default — every other call site
   * keeps today's single-line pill — opt in where a label can run long
   * enough to overflow a tightened column (Web Flow's Product opportunities
   * "Opportunity" column, whose labels grew past one line, e.g. "Investigate
   * checkout friction", 3-Sep). */
  wrap?: boolean;
}) {
  const fg =
    tone === "positive"
      ? "var(--pos)"
      : tone === "warning"
        ? "var(--warn)"
        : tone === "negative"
          ? "var(--neg)"
          : tone === "accent"
            ? "var(--acc)"
            : "var(--mut)";

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-[1px] text-[10px] font-medium",
        wrap ? "whitespace-normal text-center leading-[1.25]" : "whitespace-nowrap",
      )}
      style={{
        // 12% tint of the same colour as the text — one token, two roles, so a
        // theme change can never desynchronise the pair.
        background:
          tone === "neutral"
            ? "var(--hov)"
            : `color-mix(in srgb, ${fg} 12%, transparent)`,
        color: fg,
      }}
    >
      {children}
    </span>
  );
}

// ── Board header ──────────────────────────────────────────────────────────────

export interface BoardView {
  key: string;
  label: string;
}

/**
 * Board header.
 *
 * `slug` makes the board record the single source of the board's name. Three
 * pages had drifted from it — the sidebar said "Product Drops", "Store
 * Intelligence" and "Campaigns" while the pages read "Collection Drops",
 * "Store vs Store" and "Campaign Readout" — because each page hardcoded its
 * own h1. Passing the slug means renaming a board in one place renames it
 * everywhere. `title` stays as the fallback shown while boards load, and for
 * any header not backed by a board record.
 */
export function BoardHeader({
  section,
  slug,
  title,
  subtitle,
  askRef,
  askLabel,
  views,
  activeView,
  onViewChange,
  freshness,
}: {
  section: string;
  slug?: string;
  title: string;
  subtitle?: string;
  askRef: string;
  askLabel: string;
  views?: BoardView[];
  activeView?: string;
  onViewChange?: (v: string) => void;
  freshness?: React.ReactNode;
}) {
  const [, navigate] = useLocation();
  const openDock = React.useContext(DockBus);
  const { data: boards } = useBoards();
  const updateBoard = useUpdateBoard();
  const summary = slug ? boards?.boards.find((b) => b.slug === slug) : undefined;
  // "Trading · board" is the retail chain's word; a brand with no physical
  // stores reads "Sales · board" (sectionLabel). Legacy and the demo unchanged.
  const { noStores } = useBrandCopyConditions();
  const resolvedTitle = summary?.title ?? title;
  const canEdit = summary?.canEdit ?? true;
  // Inline rename (31-Aug): chat correctly refuses to rename boards and
  // pointed at "the board's own controls" — which didn't exist. Now they do.
  // null = not renaming; a string = the draft being typed.
  const [renameDraft, setRenameDraft] = React.useState<string | null>(null);
  const [subtitleOpen, setSubtitleOpen] = React.useState(false);

  function commitRename() {
    const next = renameDraft?.trim();
    setRenameDraft(null);
    if (!slug || !next || next === resolvedTitle) return;
    updateBoard.mutate(
      { slug, title: next },
      {
        onSuccess: () => toast(`Board renamed to “${next}”`),
        onError: (e) => {
          if (!handleBoardError(e)) toast(e instanceof Error ? e.message : "Couldn't rename the board");
        },
      },
    );
  }

  // Layout (16-Sep-2026, founder review on prod): title block, then ONE
  // status row — freshness left, controls hard right. The controls used to
  // sit in a second flex column BESIDE the title. That column, ~310px wide
  // from the freshness text, took its width off the subtitle (which wrapped
  // at ~70% of the board) and put the freshness line on the subtitle's own
  // baseline, so the row read as a continuation of the description; the ⋯
  // sat alone on the h1 line above the glyph; and once the header wrapped
  // (Ask dock open on a laptop, any phone) `justify-between` parked the lone
  // column at the START of its line, leaving the controls floating
  // mid-width. A row under the title has no width to steal and nothing to
  // wrap around, and `ml-auto` keeps the controls on the right edge even
  // when a board has no freshness line to push against.
  // Phone (20-Nov-2026 review): the same three pieces, reordered by CSS so
  // nothing renders twice — title block | controls on ONE row, then the
  // freshness line full width. The kicker hides and the subtitle folds to
  // one tappable line, so the header is two rows, not five. md+: title
  // block full width, then freshness left / controls right, as before.
  return (
    <div className="flex flex-wrap items-start gap-x-3">
      <div className="order-1 flex-1 min-w-0 md:basis-full">
        <span className="kicker max-md:!hidden">{sectionLabel(section, noStores)} · board</span>
        {/* Sized BELOW the KPI values (29px) on purpose.
            At 38px the board name was the loudest thing on the page while
            being the least informative — you already know which board you are
            on from the sidebar and the breadcrumb, whereas the numbers under
            it are the reason the page exists. It also left a 2.7× gap down to
            the 14px tile titles with nothing in between, which is what made
            everything below it look crushed. */}
        {renameDraft !== null && slug ? (
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitRename();
              if (e.key === "Escape") setRenameDraft(null);
            }}
            onBlur={() => setRenameDraft(null)}
            aria-label="Board name"
            data-testid="board-rename-input"
            className="mt-3 font-semibold w-full max-w-[520px] rounded-[8px] border px-2 py-0.5 outline-none"
            style={{
              fontSize: "clamp(21px, 2vw, 27px)",
              lineHeight: 1.15,
              letterSpacing: "-0.02em",
              borderColor: "var(--acc)",
              background: "var(--bg)",
              color: "var(--ink)",
            }}
          />
        ) : (
          <h1
            className="mt-0 md:mt-3 font-semibold group flex items-center gap-2"
            style={{
              fontSize: "clamp(21px, 2vw, 27px)",
              lineHeight: 1.15,
              letterSpacing: "-0.02em",
            }}
          >
            {resolvedTitle}
            {slug && canEdit && !isDemoMode() && (
              <button
                onClick={() => setRenameDraft(resolvedTitle)}
                aria-label="Rename this board"
                title="Rename this board"
                data-testid="board-rename"
                data-no-print
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity rounded-[7px] p-1"
                style={{ color: "var(--mut2)" }}
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}
          </h1>
        )}
        {subtitle && (
          // max-w keeps today's measure: the controls column used to cap the
          // subtitle at roughly this width, and 150 characters a line is not
          // a description anyone reads.
          <p
            className={cn(
              "mt-1 md:mt-2 text-sm leading-relaxed max-w-[820px]",
              subtitleOpen ? "md:line-clamp-2" : "line-clamp-1 md:line-clamp-2 max-md:cursor-pointer",
            )}
            style={{ color: "var(--mut)" }}
            onClick={() => setSubtitleOpen((o) => !o)}
          >
            {subtitle}
          </p>
        )}
      </div>

      <div className="contents">
        {/* freshness stays outside data-no-print: the print layout keeps the
            board title + this data-as-of line at the top of the page, the
            only thing in this row that is content rather than a control. */}
        {freshness && <div className="order-3 md:order-2 basis-full md:basis-auto min-w-0 mt-2 md:mt-3">{freshness}</div>}

        <div className="order-2 md:order-3 ml-auto md:mt-3 flex items-center gap-2 shrink-0">
          {/* The board's "⋯" menu: status, board actions, export — see
              BoardOwnership. Its View only / Private chips are state and print
              with the page; the trigger itself carries data-no-print. */}
          <BoardOwnership
            compact
            board={
              summary
                ? {
                    slug: summary.slug,
                    title: summary.title,
                    isSystem: summary.isSystem,
                    ownerEmail: summary.ownerEmail,
                    visibility: summary.visibility,
                    canEdit: summary.canEdit,
                    isOwner: summary.isOwner,
                  }
                : null
            }
          />
          <div className="flex items-center gap-2" data-no-print>
            {views && views.length > 1 && (
              <div
                className="flex items-center rounded-[9px] border p-0.5"
                style={{ borderColor: "var(--rule2)" }}
              >
                {views.map((v) => {
                  const active = v.key === activeView;
                  return (
                    <button
                      key={v.key}
                      onClick={() => onViewChange?.(v.key)}
                      className="rounded-[7px] px-2.5 py-1 text-[12px] font-medium transition-colors"
                      style={{
                        background: active ? "var(--acc)" : "transparent",
                        color: active ? "#fff" : "var(--mut)",
                      }}
                    >
                      {v.label}
                    </button>
                  );
                })}
              </div>
            )}

            {!isDemoMode() && (<Tooltip>
              <TooltipTrigger asChild>
                <button
                  onClick={() => {
                    // Inside the Studio frame the board's own dock takes the
                    // question; the /ask tab is the out-of-frame fallback.
                    if (openDock) return openDock(null);
                    navigate(
                      `/ask?ctx=board&ref=${encodeURIComponent(askRef)}&label=${encodeURIComponent(askLabel)}`,
                    );
                  }}
                  aria-label="Ask Munim about this board"
                  className="flex items-center justify-center w-[33px] h-[33px] rounded-[9px]"
                  style={{ background: "var(--acc)", color: "#fff" }}
                >
                  <MunimGlyph size={16} />
                </button>
              </TooltipTrigger>
              <TooltipContent>Ask Munim about this board</TooltipContent>
            </Tooltip>)}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── KPI band + drill-down ─────────────────────────────────────────────────────

export interface Kpi {
  id: string;
  label: string;
  value: string;
  delta?: number | null;
  /** Down-is-good metrics (frozen cash, days of cover). */
  invertDelta?: boolean;
  footnote?: string;
  /** Bars for the drill-down. Omit to make the KPI non-expandable. */
  series?: { label: string; value: number }[];
  /** Dashed pro-rated target line. */
  target?: number | null;
  seriesTitle?: string;
}

export function KpiBand({ kpis }: { kpis: Kpi[] }) {
  const [openId, setOpenId] = React.useState<string | null>(null);
  const open = kpis.find((k) => k.id === openId && k.series?.length);

  return (
    <>
      <div
        className="grid gap-2.5"
        // Phone: two a row (20-Nov-2026 — one a row put four numbers on a
        // whole screen). min() lets the 196px floor drop to half the width.
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(196px, calc(50% - 6px)), 1fr))" }}
        data-print-keep
      >
        {kpis.map((k) => {
          const isOpen = k.id === openId;
          const expandable = Boolean(k.series?.length);
          return (
            <button
              key={k.id}
              disabled={!expandable}
              onClick={() => setOpenId(isOpen ? null : k.id)}
              className={cn(
                "text-left rounded-[12px] border px-3.5 py-2.5 transition-all",
                expandable && "cursor-pointer",
              )}
              style={{
                background: "var(--surface)",
                borderColor: isOpen ? "var(--acc)" : "var(--rule)",
                boxShadow: "var(--shadow-sm)",
              }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="text-[11px] flex-1 leading-tight"
                  style={{ color: "var(--mut2)" }}
                >
                  {k.label}
                </span>
                {expandable && (
                  <ChevronDown
                    className="w-3 h-3 transition-transform duration-150"
                    data-no-print
                    style={{
                      color: "var(--mut2)",
                      transform: isOpen ? "rotate(180deg)" : undefined,
                    }}
                  />
                )}
              </div>
              <div
                className="num mt-1 font-semibold"
                style={{
                  fontSize: "clamp(22px, 6.4vw, 29px)",
                  letterSpacing: "-0.02em",
                  lineHeight: 1.05,
                }}
              >
                {k.value}
              </div>
              {(k.delta != null || k.footnote) && (
                <div className="mt-0.5 flex items-baseline gap-2 flex-wrap">
                  {k.delta != null && (
                    <Delta value={k.delta} invert={k.invertDelta} />
                  )}
                  {k.footnote && (
                    <span
                      className="text-[11px] leading-tight"
                      style={{ color: "var(--mut2)" }}
                    >
                      {k.footnote}
                    </span>
                  )}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {open && <DrillDownPanel kpi={open} onClose={() => setOpenId(null)} />}
    </>
  );
}

function DrillDownPanel({ kpi, onClose }: { kpi: Kpi; onClose: () => void }) {
  const data = kpi.series ?? [];

  return (
    <div
      className="mt-3.5 rounded-[14px] border p-4 md:p-5 animate-rise"
      style={{ background: "var(--surface)", borderColor: "var(--acc)" }}
    >
      <div className="flex items-center gap-3 flex-wrap">
        <span className="text-sm font-semibold">
          {kpi.seriesTitle ?? `${kpi.label} · by day`}
        </span>
        <button
          onClick={onClose}
          aria-label="Close drill-down"
          className="ml-auto flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border"
          style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="mt-4" style={{ height: 220 }} data-chart-frame>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={data}
            margin={{ top: 4, right: 4, bottom: 0, left: -14 }}
          >
            <CartesianGrid vertical={false} stroke="var(--rule)" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              tick={{ fontSize: 11, fill: "var(--mut2)" }}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              tick={{ fontSize: 11, fill: "var(--mut2)" }}
              tickFormatter={(v: number) =>
                v >= 1_00_000 ? `${(v / 1_00_000).toFixed(0)}L` : String(v)
              }
            />
            {kpi.target != null && (
              <ReferenceLine
                y={kpi.target}
                stroke="var(--acc)"
                strokeDasharray="4 4"
                strokeWidth={1.5}
              />
            )}
            <Bar
              dataKey="value"
              radius={[2, 2, 0, 0]}
              isAnimationActive={false}
            >
              {/* Last bar accent, the rest rule-2 — the design's emphasis rule */}
              {data.map((_, i) => (
                <Cell
                  key={i}
                  fill={i === data.length - 1 ? "var(--acc)" : "var(--rule2)"}
                />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>

      {kpi.target != null && (
        <div
          className="flex items-center gap-2 mt-2 text-[11px]"
          style={{ color: "var(--mut2)" }}
        >
          <span
            className="inline-block w-5 border-t"
            style={{ borderColor: "var(--acc)", borderStyle: "dashed" }}
          />
          Pro-rated target
        </div>
      )}
    </div>
  );
}

// ── Tile card ─────────────────────────────────────────────────────────────────

/**
 * A board tile. Carries the two small actions every table card gets: ask
 * (opens Ask with this tile as context, in a new thread) and pulse (opens the
 * composer seeded from this table).
 */
/**
 * Where a tile's filter control renders: a slot in the card header, right of the
 * title, LEFT of the Ask/pulse glyphs. Guideline 7 makes this placement law —
 * "filters live top-right of the card header, on the same line as the title,
 * never a separate bar underneath", because a full-width bar below the header
 * reads as misalignment and wasted space.
 *
 * The tile BODY owns its filter state (the control sits with the `useState` that
 * drives it), but the control has to PAINT in the header, a different subtree.
 * So TileCard publishes the slot node and `TileControls` portals into it. Null
 * outside a TileCard — Ask tiles and bare stat bands have no header to project
 * into, and TileControls falls back to rendering in place.
 */
export const TileHeaderSlot = React.createContext<HTMLElement | null>(null);

export function TileCard({
  title,
  subtitle,
  tileRef,
  presentation,
  className,
  children,
  legend,
  action,
  tourTarget,
  askGlyphTourTarget,
}: {
  title: string;
  subtitle?: string;
  tileRef: string;
  /**
   * How the tile is being looked at right now — collapsed sections today.
   * Travels with "create a pulse from this" so the card opens the way the
   * table did when the button was pressed, rather than resetting to defaults.
   */
  presentation?: Record<string, unknown> | null;
  className?: string;
  children: React.ReactNode;
  /** Definition notes shown in a muted band under the body ("Expected = …"). */
  legend?: React.ReactNode;
  /** What to DO with this tile — a number with no question attached is decor. */
  action?: string;
  /** `data-tour` value for the onboarding tour to spotlight this whole tile. */
  tourTarget?: string;
  /** `data-tour` value for the tour to spotlight just this tile's own Ask glyph. */
  askGlyphTourTarget?: string;
}) {
  const [, navigate] = useLocation();
  const openDock = React.useContext(DockBus);
  // Every table inside this tile remembers its column sort per person under
  // this tile's ref (BOARD-DESIGN-GUIDELINES §16) — see table-sort-grammar.
  const userId = useAuthUserId();
  const sortScope = React.useMemo(() => ({ userId, tileRef }), [userId, tileRef]);
  // State, not a ref: the portal must re-render once the slot node exists.
  const [controlSlot, setControlSlot] = React.useState<HTMLElement | null>(null);
  const [subtitleOpen, setSubtitleOpen] = React.useState(false);
  const [legendOpen, setLegendOpen] = React.useState(false);
  // Click-through target (handoff §2.2): an Actions item links to
  // /boards/<slug>?tile=<sourceTileKey>. The card whose tileRef matches
  // scrolls itself into view and flashes, so the user lands ON the tile the
  // exception came from instead of at the top of the board, hunting.
  const search = useSearch();
  const isRouteTarget = React.useMemo(
    () => new URLSearchParams(search).get("tile") === tileRef,
    [search, tileRef],
  );
  const sectionRef = React.useRef<HTMLElement | null>(null);
  const [flash, setFlash] = React.useState(false);
  React.useEffect(() => {
    if (!isRouteTarget) return;
    const node = sectionRef.current;
    // Deferred siblings above may still be skeleton-height; a beat lets the
    // first layout settle so the scroll lands where the tile actually is.
    const scrollTimer = window.setTimeout(() => {
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 120);
    setFlash(true);
    const flashTimer = window.setTimeout(() => setFlash(false), 2600);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(flashTimer);
    };
  }, [isRouteTarget]);
  // Dedupe-and-open-existing removed on Abhishek's call (2026-08-25): the
  // pulse icon always starts a NEW pulse (still confirm-gated on /pulse).
  // Junk-pulse buildup is accepted for now; a better dedupe comes later.

  return (
    <section
      ref={sectionRef}
      data-tile-ref={tileRef}
      data-tour={tourTarget}
      // Print: the unit the fragmentation rules in index.css act on — a tile
      // may break across sheets; its header never sits alone at the foot of
      // one, its legend/action never alone at the head of the next.
      data-print-tile
      className={cn("rounded-[14px] border overflow-hidden", className)}
      style={{
        background: "var(--surface)",
        borderColor: flash ? "var(--warn)" : "var(--rule)",
        boxShadow: flash ? "0 0 0 2px var(--warn)" : "var(--shadow-sm)",
        transition: "box-shadow 400ms ease, border-color 400ms ease",
      }}
    >
      {/* Phone: title + glyphs on one line, the filter slot wraps to its own
          full-width row beneath — on the same line it took its max-content width
          and squeezed the title into a one-word column. md+: title | filters |
          glyphs on one line (guideline 7). `empty:hidden` keeps a tile with no
          filter from gaining a blank row. */}
      <div className="flex flex-wrap items-start gap-x-2 gap-y-2.5 px-4 md:px-5 pt-4 pb-3">
        <div className="order-1 flex-1 min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          {subtitle && (
            // Phone: one line, tap for the rest (20-Nov-2026 — a 4-5 line
            // description beside the glyphs pushed every chart below the
            // fold). md+: unchanged.
            <p
              className={cn("text-[11.5px] mt-0.5", !subtitleOpen && "max-md:line-clamp-1 max-md:cursor-pointer")}
              style={{ color: "var(--mut2)" }}
              onClick={() => setSubtitleOpen((o) => !o)}
            >
              {subtitle}
            </p>
          )}
        </div>
        <div
          ref={setControlSlot}
          className="order-3 md:order-2 basis-full md:basis-auto empty:hidden flex items-center justify-start md:justify-end gap-2.5 flex-wrap min-w-0"
          data-no-print
        />
        {!isDemoMode() && (<div className="order-2 md:order-3 flex items-center gap-1.5 shrink-0" data-no-print>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={() => {
                  // In the Studio frame this opens the docked panel with the
                  // tile in context (the whole point of the dock: the tile
                  // stays on screen while it's discussed). /ask is the
                  // fallback for tiles rendered outside a DockFrame.
                  if (openDock) return openDock({ ref: tileRef, label: title });
                  navigate(
                    `/ask?ctx=tile&ref=${encodeURIComponent(tileRef)}&label=${encodeURIComponent(title)}`,
                  );
                }}
                aria-label={`Ask Munim about ${title}`}
                data-tour={askGlyphTourTarget}
                className="flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border"
                style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
              >
                <MunimGlyph size={13} />
              </button>
            </TooltipTrigger>
            <TooltipContent>Ask Munim about this</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  const state = presentation
                    ? `&presentation=${encodeURIComponent(JSON.stringify(presentation))}`
                    : "";
                  navigate(`/pulse?from=tile&ref=${encodeURIComponent(tileRef)}${state}`);
                }}
                aria-label={`Create a pulse from ${title}`}
                title="Create a pulse from this"
                className="relative z-10 flex min-w-8 min-h-8 touch-manipulation cursor-pointer items-center justify-center rounded-[9px] border"
                style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
              >
                <Activity className="w-3.5 h-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Create a pulse from this</TooltipContent>
          </Tooltip>
        </div>)}
      </div>
      {/* The body never scrolls sideways — DataTable owns that, so filters,
          notes and charts in the tile stay where they are while a wide
          table scrolls under them. overflow-x-clip stops a stray wide child
          from widening the page. */}
      <TileHeaderSlot.Provider value={controlSlot}>
        <div className="min-w-0 overflow-x-clip">
          <TileSortScope value={sortScope}>{children}</TileSortScope>
        </div>
      </TileHeaderSlot.Provider>
      {legend && (
        <>
          {/* Phone: the definitions fold behind one line (20-Nov-2026) — a
              paragraph under every chart buried the next tile. md+ and print
              (wider than md) always show them. */}
          <button
            type="button"
            onClick={() => setLegendOpen((o) => !o)}
            aria-expanded={legendOpen}
            className="md:hidden w-full text-left px-4 py-2 border-t text-[11px] font-medium"
            style={{ borderColor: "var(--rule)", color: "var(--mut)" }}
            data-no-print
          >
            {legendOpen ? "− Hide how to read this" : "+ How to read this"}
          </button>
          <div
            className={cn(
              "px-4 md:px-5 py-2.5 border-t text-[10.5px] flex-wrap gap-x-4 gap-y-1",
              legendOpen ? "flex" : "hidden md:flex",
            )}
            style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
            data-print-foot
          >
            {legend}
          </div>
        </>
      )}
      {action && (
        <div
          className="px-4 md:px-5 py-2.5 border-t text-[12px] font-medium"
          style={{
            borderColor: "var(--rule)",
            background: "var(--hov)",
            color: "var(--acc)",
          }}
          data-print-foot
        >
          → {action}
        </div>
      )}
    </section>
  );
}

// ── Tile body states ──────────────────────────────────────────────────────────

/**
 * Skeleton rows while a tile's query loads. One shared shape for all boards.
 *
 * `data-board-tile-loading` is a marker, not a style hook: SpecBoard has no
 * central view of its many tiles' individual queries (each vizKind owns its
 * own hook), so BoardLoadingStrip's `useAnyTileLoading` detects "something on
 * this board is still loading" by finding this attribute in the DOM instead —
 * the same signal a person reads visually, made queryable.
 */
export function TileLoading({ rows = 6 }: { rows?: number }) {
  return (
    <div className="p-5 space-y-2.5" data-board-tile-loading="true">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-6 w-full" />
      ))}
    </div>
  );
}

/** Error state for a tile body. 502 = the Python data service isn't running. */
export function TileError({ error }: { error: unknown }) {
  const msg = error instanceof Error ? error.message : String(error);
  const isGateway = msg.startsWith("502");
  return (
    <div className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
      {isGateway ? (
        <>
          The data service isn&rsquo;t responding. Start it with{" "}
          <code className="num text-[12px]">start-data-service.ps1</code> (port
          8091).
        </>
      ) : (
        msg
      )}
    </div>
  );
}

/**
 * The board-level "still loading" strip — sits directly under BoardHeader on
 * every board while its first data is pending, so the page never just sits
 * blank for the many seconds a cold board can take (founder-reported: the
 * whole board looked broken, not slow). One shared treatment, not a redesign:
 * SalesBoard derives `visible` from its own React Query states; SpecBoard,
 * which has no single view of its many tiles' queries, derives it from
 * `useAnyTileLoading` below.
 *
 * Sticky on phone widths only (`sticky top-0 md:static`) — a board's first
 * screen on a phone is often shorter than the header + strip, so pinning it
 * keeps the "still loading" message visible instead of scrolling out of view
 * the moment a tile skeleton pushes it up.
 */
export function BoardLoadingStrip({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div
      data-tour="board-loading-strip"
      data-no-print
      className="sticky top-0 md:static z-20 mt-3 flex items-center gap-2 rounded-[10px] border px-3 py-2 text-[12px]"
      style={{ background: "var(--surface)", borderColor: "var(--rule)", color: "var(--mut)" }}
      role="status"
      aria-live="polite"
    >
      <Spinner className="size-3.5 shrink-0" style={{ color: "var(--acc)" }} />
      Loading the board&hellip; first load can take a few seconds.
    </div>
  );
}

/**
 * "Is anything on this board still loading?" for boards with no central view
 * of their tiles' data — SpecBoard composes arbitrary vizKind components,
 * each owning its own query, so this reads the same `data-board-tile-loading`
 * marker TileLoading renders instead. A MutationObserver, not a poll: tiles
 * mount/unmount their loading marker as React re-renders them, which is
 * exactly the DOM change a MutationObserver reports.
 */
export function useAnyTileLoading(containerRef: React.RefObject<HTMLElement | null>): boolean {
  const [loading, setLoading] = React.useState(true);
  // Layout effect, not a plain effect: reads the just-committed DOM before the
  // browser paints, so a board whose tiles resolved from cache (no marker
  // present) never flashes the strip for a frame before correcting to false.
  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const check = () => setLoading(container.querySelector("[data-board-tile-loading]") != null);
    check();
    const observer = new MutationObserver(check);
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
    // Empty deps: the container ref is attached once on mount and its
    // identity never changes, so the observer is set up exactly once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return loading;
}

// ── Table primitives ──────────────────────────────────────────────────────────

export function Th({
  children,
  align = "left",
  size = "lg",
  wrap = false,
  sort,
  className,
}: {
  children: React.ReactNode;
  /** Set by the table grammar when this column is sortable: paints aria-sort
   * and the active colour. Tiles never pass it themselves. */
  sort?: "ascending" | "descending" | "none";
  /** Extra classes — a container-query visibility rule for a column that
   * folds into another at narrow widths (Metric Dictionary), never styling
   * that the size prop already decides. */
  className?: string;
  /** "center" is opt-in per table (Web Flow's Search tile, 3-Sep review) —
   * every other existing table keeps its left/right defaults. */
  align?: "left" | "right" | "center";
  /** "lg" (bolder, bigger type, tighter padding) is the STANDARD for every
   * board and pulse tile — omit this prop and you get it for free. Drop to
   * "sm" only as a deliberate exception for a genuinely crowded table: past
   * ~10 data columns, or fewer columns that each stack multiple metrics per
   * cell. See docs/design-guidelines.md §1 for the full rule and worked
   * examples before reaching for "sm". */
  size?: "sm" | "lg";
  /** Let the header text fold onto two lines instead of forcing the column
   * to stay one-line-wide — for a column whose header label is longer than
   * the (usually numeric) data underneath it needs to be
   * (BOARD-DESIGN-GUIDELINES.md §4: "a column is as wide as its content
   * needs, not as wide as its header text"). Off by default so every
   * existing table keeps its current one-line header. */
  wrap?: boolean;
}) {
  return (
    <th
      className={cn(
        wrap ? "whitespace-normal" : "whitespace-nowrap",
        size === "lg"
          ? "text-[12.5px] font-bold px-2 pb-1 first:pl-2.5 last:pr-3"
          : "text-[11px] font-medium px-3 pb-2 first:pl-5 last:pr-5",
        className,
      )}
      aria-sort={sort}
      style={{
        color: sort && sort !== "none" ? "var(--acc)" : "var(--mut2)",
        textAlign: align,
        lineHeight: wrap ? 1.25 : undefined,
        // A header like "Cart→purchase" has no space for the browser's
        // normal word-wrap to break on — without this it overflows into
        // the next column instead of folding, which table-layout:fixed
        // does not clip on its own (found live, 3-Sep: two wrapped headers
        // visibly overlapped at narrow column widths).
        overflowWrap: wrap ? "anywhere" : undefined,
      }}
    >
      {children}
    </th>
  );
}

export function Td({
  children,
  align = "left",
  mono,
  emphasis,
  size = "lg",
  style,
  className,
}: {
  children: React.ReactNode;
  align?: "left" | "right" | "center";
  mono?: boolean;
  emphasis?: boolean;
  /** "lg" companion to Th's — standard by default. See Th for the rule. */
  size?: "sm" | "lg";
  style?: React.CSSProperties;
  /** Same contract as Th's className — visibility/wrapping rules for a
   * column, merged after the defaults so `whitespace-normal` wins. */
  className?: string;
}) {
  return (
    <td
      className={cn(
        "whitespace-nowrap",
        size === "lg"
          ? "text-[14.5px] px-2 py-[4px] first:pl-2.5 last:pr-3"
          : "text-[13px] px-3 py-[9px] first:pl-5 last:pr-5",
        mono && "num",
        emphasis && "font-semibold",
        className,
      )}
      style={{ textAlign: align, ...style }}
    >
      {children}
    </td>
  );
}

export function DataTable({
  children,
  sortable = true,
  paginate,
  pageKey,
  style,
  className,
}: {
  children: React.ReactNode;
  /**
   * Header-click sorting is on by default (BOARD-DESIGN-GUIDELINES §16). Pass
   * false only where the rows are not peers of one another — a metrics-as-rows
   * grid like MonthlySnapshot — or where a grouped renderer sorts inside its
   * own sections and hands DataTable already-ordered rows.
   */
  sortable?: boolean;
  /**
   * Long-table rule (TABLE_PAGINATE_OVER / TABLE_PAGE_SIZE, founder
   * 3-Oct-2026): more than 20 data rows pages 10 at a time, after the header
   * sort, with summary rows on every page. On by default inside a tile
   * (TileCard), off elsewhere (the Metrics page lists everything). Pass false
   * where the renderer pages or folds its own population (RankedActionList).
   */
  paginate?: boolean;
  /** Anything else that re-orders or re-selects the rows (a tile control) —
   *  a change sends the pager back to page 1. */
  pageKey?: string;
  /** Merged over the default (`minWidth: 520`); pass `minWidth: undefined`
   * to drop it for a fixed-layout table. */
  style?: React.CSSProperties;
  className?: string;
}) {
  // Sort plan: a single header row over a body of plain data rows. Anything
  // else (section fragments, drill rows, mismatched cells) is left exactly as
  // the tile drew it — the grouped renderers own their own sorting.
  const kids = React.Children.toArray(children);
  const theadIdx = kids.findIndex((k) => React.isValidElement(k) && k.type === "thead");
  const tbodyIdx = kids.findIndex((k) => React.isValidElement(k) && k.type === "tbody");
  const plan =
    sortable && theadIdx >= 0 && tbodyIdx >= 0 ? planFlatTable(kids[theadIdx], kids[tbodyIdx], [Tr]) : null;
  const g = useGrammarSort(plan?.labels ?? []);
  const inTile = React.useContext(TileSortScopeContext) !== null;
  // Page state resets to page 1 whenever the order or the population changes
  // (a header sort, a channel / window control) — keyed, not effect-driven.
  const [pageState, setPageState] = React.useState<{ key: string; page: number }>({ key: "", page: 0 });

  let content: React.ReactNode = children;
  let footer: React.ReactNode = null;
  let headEl: React.ReactNode = theadIdx >= 0 ? kids[theadIdx] : null;
  let bodyRows: React.ReactNode[] | null =
    tbodyIdx >= 0 && React.isValidElement(kids[tbodyIdx])
      ? flattenChildren((kids[tbodyIdx] as React.ReactElement<{ children?: React.ReactNode }>).props.children)
      : null;
  if (plan) {
    const head = sortableHead(plan.headRow.props.children, g, plan.kinds, plan.sortableCols);
    const ordered = orderGroup(plan.rows, plan.leaves, g, plan.kinds);
    const body: React.ReactNode[] = [];
    ordered.items.forEach((row, i) => {
      if (i === ordered.summaryFrom) body.push(<SummaryDividerRow key="__summary-divider" colSpan={plan.labels.length} />);
      body.push(row);
    });
    const theadEl = kids[theadIdx] as React.ReactElement<{ children?: React.ReactNode }>;
    headEl = React.cloneElement(theadEl, undefined, React.cloneElement(plan.headRow, undefined, ...head));
    bodyRows = body;
    footer = <SortFooter colSpan={plan.labels.length} g={g} kinds={plan.kinds} />;
  }

  let pager: React.ReactNode = null;
  const resetKey = `${pageKey ?? ""}|${g.sort?.column ?? ""}|${g.sort?.dir ?? ""}|${bodyRows?.length ?? 0}`;
  const page = pageState.key === resetKey ? pageState.page : 0;
  const paged = (paginate ?? inTile) && bodyRows ? planPages(bodyRows, page, [Tr]) : null;
  if (paged) {
    bodyRows = paged.rows;
    pager = (
      <TablePager
        page={paged.pageIdx}
        pages={paged.pages}
        total={paged.total}
        setPage={(p) => setPageState({ key: resetKey, page: p })}
      />
    );
  }
  if (plan || paged) {
    const tbodyEl = kids[tbodyIdx] as React.ReactElement<{ children?: React.ReactNode }>;
    content = kids.map((k, idx) =>
      idx === theadIdx ? headEl : idx === tbodyIdx ? React.cloneElement(tbodyEl, undefined, ...(bodyRows ?? [])) : k,
    );
  }
  // gg-table: on narrow screens index.css pins the first column while the
  // rest scrolls — the row label survives a sideways scroll (mockup rule).
  // The table OWNS its sideways scroll (phone review 20-Nov-2026): the tile
  // body used to be the scroll box, so a tile's filters, notes and charts
  // slid away with a wide table. Only the table scrolls now; everything
  // else in the tile stays put (BOARD-DESIGN-GUIDELINES §9).
  const table = (
    <div className="overflow-x-auto gg-scroll-x max-w-full" data-table-scroll>
      <table className={cn("w-full border-collapse gg-table", className)} style={{ minWidth: 520, ...style }}>
        {content}
        {footer}
      </table>
    </div>
  );
  return pager ? (
    <>
      {table}
      {pager}
    </>
  ) : (
    table
  );
}

export function Tr({
  children,
  emphasis,
}: {
  children: React.ReactNode;
  emphasis?: boolean;
}) {
  return (
    <tr
      className="border-t"
      style={{
        borderColor: "var(--rule)",
        background: emphasis ? "var(--hov)" : undefined,
      }}
    >
      {children}
    </tr>
  );
}

// ── MTD pace bar ──────────────────────────────────────────────────────────────

/** 52px inline pace bar — green ≥90, amber 80–90, red <80. */
export function PaceBar({ pct: value }: { pct: number | null | undefined }) {
  if (value == null) return <span style={{ color: "var(--mut2)" }}>—</span>;
  const colour =
    value >= 90 ? "var(--pos)" : value >= 80 ? "var(--warn)" : "var(--neg)";
  return (
    <span className="inline-flex items-center gap-2">
      <span
        className="inline-block rounded-full overflow-hidden"
        style={{ width: 52, height: 6, background: "var(--rule)" }}
      >
        <span
          className="block h-full rounded-full"
          style={{
            width: `${Math.min(Math.max(value, 0), 100)}%`,
            background: colour,
          }}
        />
      </span>
      <span className="num text-[12px]" style={{ color: colour }}>
        {Math.round(value)}%
      </span>
    </span>
  );
}

// ── Munim's read ──────────────────────────────────────────────────────────────

export function MunimReadStrip({
  narrative,
  askRef,
  askLabel,
}: {
  narrative: string;
  askRef: string;
  askLabel: string;
}) {
  const [, navigate] = useLocation();
  const openDock = React.useContext(DockBus);

  return (
    <section
      className="rounded-[14px] border p-4 md:p-5"
      style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
    >
      <div className="flex items-center gap-2">
        <MunimGlyph size={16} className="text-[var(--acc)]" />
        <span
          className="text-[11px] font-semibold tracking-[0.05em]"
          style={{ color: "var(--mut2)" }}
        >
          MUNIM&rsquo;S READ
        </span>
      </div>
      <p className="mt-2.5 text-sm leading-relaxed max-w-[820px]">
        {narrative}
      </p>
      {!isDemoMode() && (<button
        onClick={() => {
          if (openDock) return openDock(null);
          navigate(
            `/ask?ctx=board&ref=${encodeURIComponent(askRef)}&label=${encodeURIComponent(askLabel)}`,
          );
        }}
        className="mt-3.5 rounded-[9px] border px-3 py-1.5 text-[12.5px] transition-colors"
        style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
      >
        Ask a follow-up →
      </button>)}
    </section>
  );
}

/** A metric and its comparison stacked in ONE cell, never two columns.
 *  NOT named `Cell`: recharts' Cell is already imported above for the chart
 *  renderers, and shadowing it silently breaks every <Cell fill=…/> in here. */
export function MetricCell({
  main,
  sub,
  subColor,
  size = "lg",
}: {
  main: string
  sub?: string | null
  subColor?: string
  /** "lg" pairs with Td/Th's size="lg" — standard by default. See Th for the rule. */
  size?: "sm" | "lg"
}) {
  return (
    <div className="text-right">
      <div className={`num leading-tight ${size === "lg" ? "text-[15px]" : "text-[13px]"}`}>{main}</div>
      {sub && (
        <div className={`${size === "lg" ? "leading-none text-[11px] mt-0.5" : "leading-snug text-[10.5px]"}`} style={{ color: subColor ?? "var(--mut2)" }}>
          {sub}
        </div>
      )}
    </div>
  )
}
