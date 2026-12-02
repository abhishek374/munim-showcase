/**
 * Board specs — boards as DATA, not code.
 *
 * A spec is the single home of a board's structure and copy: every tile has a
 * stable KEY, a title, the question it answers, its viz kind, the action line,
 * the visible legend sentence, and any named data gaps (design guideline 1.3:
 * state the gap, do not hide it). Three consumers read the same spec:
 *
 *   1. GET /api/boards/:slug ships it to the frontend, where a generic
 *      renderer (SpecBoard.tsx) draws the board — the page holds NO copy.
 *   2. resolveContext() lists the tiles to Ask Munim, so the chat sees the
 *      built-in tiles of a spec board by key and question.
 *   3. Future boards are new spec objects + existing viz kinds — recreatable
 *      and editable as data, which is what makes chat-driven board creation
 *      possible later.
 *
 * Copy comes from the accepted mockups (handoff bundle) and follows
 * docs/BOARD-DESIGN-GUIDELINES.md. Change a board here, in one place.
 */

import { businessName } from "../../lib/brand.js";
import { brandProxy, brandState } from "../../lib/brand-context.js";
import { LEGACY_NOW_HOUR, boardNowHour, getBrand } from "../../lib/brand-profile.js";
import { isFlagSetIn, type MaybeCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { currentFreshness, dataAsOfShort, type Freshness } from "../../lib/freshness.js";
import { gateBoardSpec, isActionsTile } from "./tile-gate.js";

export interface TileSpec {
  /** Stable id, "boardSlug:tile-name" — the tileRef, the Ask handle, the key. */
  key: string;
  title: string;
  subtitle: string;
  /** The question this tile answers — Ask Munim's handle on it. */
  question: string;
  /**
   * Dictionary metrics this tile READS, as "table.metric" refs into the
   * semantic layer — the tile's own declaration of what it shows, so the
   * Metric Dictionary's "Used in" and Munim's metric context are honest
   * instead of guessed. Registry-kind metrics must match metric_registry.py's
   * `board` field (check-metric-registry.ts enforces it); a tile may also
   * declare simple/ratio metrics it renders. Omitted on digest tiles
   * (summary / exceptions) that show actions, not metrics.
   */
  metrics?: string[];
  /** Which renderer draws it. New boards compose existing kinds. */
  vizKind:
    /** "What needs you today" — one renderer for every board; params.boards scopes it. */
    | "actions-today"
    | "now-band"
    | "stores-now"
    | "today-fill"
    | "week-month"
    | "product-status"
    | "inv-stat-band"
    | "inv-scorecard"
    | "inv-stockouts"
    | "inv-transfers"
    | "inv-cover"
    | "inv-dead-stock"
    | "inv-return-exposure"
    | "inv-index"
    | "inv-ageing-gmroi"
    | "prod-stat-band"
    | "prod-catalog-pulse"
    | "prod-top-sellers"
    | "prod-winners-losers"
    | "prod-sku-maturity"
    | "prod-attributes"
    | "prod-calendar-ahead"
    | "prod-calendar-behind"
    | "web-flow-stat-band"
    | "web-flow-rca"
    | "web-flow-mobile-experience"
    | "web-flow-site-health"
    | "web-flow-search"
    | "web-flow-payment-funnel"
    | "web-flow-product-opportunities"
    | "web-flow-journeys"
    | "input-scorecard"
    | "inputs-vs-target";
  /** What to DO if the number is bad — every tile ends in one. */
  action: string;
  /** First entry stays visible; the rest fold behind "How this is measured". */
  legend: string[];
  /** Named data gaps, stated on the card (guideline 1.3). */
  gaps?: string[];
  params?: Record<string, number | string>;
  /** True for tiles that are a plain summary strip, not a titled/legended card
   * (the stat band) — SpecBoard renders these without the TileCard shell. */
  bare?: boolean;
  /** Brand-mode copy — see BrandCopy. Legacy never reads it. */
  brandCopy?: BrandCopy<TileCopy>;
}

/** The copy a brand-mode override may replace on a tile. */
export interface TileCopy {
  subtitle?: string;
  action?: string;
  legend?: string[];
}

/**
 * Copy for a brand whose data lacks what the default copy names (brand
 * contract §1: hidden, never pointed at). `noStores` applies when the brand
 * has no physical stores (no retail, floor or footfall wording); `noInventory`
 * when it cannot see Inventory & Cash (no link to a board it does not have).
 * When both apply, `noInventory` is laid over `noStores` — so a `noInventory`
 * text is written store-neutral. Applied by getBoardSpec in brand mode only.
 */
export interface BrandCopy<T> {
  /** Any brand folder: copy that names something only the legacy chain has
   *  (its catalogue targets). Laid first, under noStores and noInventory. */
  brand?: T;
  noStores?: T;
  noInventory?: T;
}

export interface BoardSpec {
  slug: string;
  /** Fallback only — the board record's title wins everywhere. */
  title: string;
  subtitle: string;
  tiles: TileSpec[];
  /** Brand-mode board subtitle — see BrandCopy. */
  brandCopy?: BrandCopy<{ subtitle?: string }>;
}

/**
 * The built-in board specs as of `NOW_HOUR`, the hourly boards' "as of" clock
 * (tile params and prose). Legacy mode serves them at the fixed 16:00
 * (LEGACY_NOW_HOUR — PilotStore's synthetic latest day played back as today; the
 * demo fixtures and the materialization warm-list are keyed on it). With a
 * brand folder, getBoardSpec() serves them at the wall-clock hour in the
 * brand's timezone (boardNowHour).
 */
function boardSpecsAt(NOW_HOUR: number): Record<string, BoardSpec> {
  return {
  "sales-hourly": {
    slug: "sales-hourly",
    title: "Hourly sales deep dive",
    subtitle:
      "Where is today going to land, and who needs a call before it does. " +
      `The board stands at ${NOW_HOUR}:00 — hours before it have happened, this one is in progress — ` +
      "and every comparison is struck at the same hour, never a part day against a whole one.",
    tiles: [
      {
        key: "sales-hourly:now-band",
        title: "Sales so far today",
        subtitle: "Network, retail and website — sold by this hour against the same hours yesterday.",
        question: "How much have we sold so far today overall, on the website and across retail stores, versus the same time yesterday?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.bills", "v4_trading_day.avg_bill_value", "v4_trading_day.baseline", "hourly_billing.hourly_revenue"],
        vizKind: "now-band",
        bare: true,
        action: "A channel well behind its same-time-yesterday reading before midday is worth a call to the floor, not a wait for close.",
        legend: [],
        params: { nowHour: NOW_HOUR },
        brandCopy: {
          noStores: {
            subtitle: "Sold by this hour against the same hours yesterday.",
            action: "Well behind the same time yesterday before midday is worth a look at the site, the ads and the checkout now, not a wait for close.",
          },
        },
      },
      {
        // No rule items of its own yet (no server scan for this board): the
        // tile shows the board summary written after each sync, so the board
        // reads like every other one (founder, 20-Nov-2026).
        key: "sales-hourly:summary",
        title: "What needs you today",
        subtitle: "Munim's read of the whole board after the last sync. An empty panel means nothing is outside its normal range.",
        question: "What on the Sales live tracking board needs a decision today?",
        vizKind: "actions-today",
        action: "",
        legend: [],
        params: { boards: "sales-hourly" },
      },
      {
        key: "sales-hourly:stores-now",
        title: "Every store, right now",
        subtitle:
          "The network, then its two halves, then the stores worst-first — each against its own shape " +
          `for the day so far, not against each other. A store that fills late is not behind at ${NOW_HOUR}:00; ` +
          "a store behind its own shape is.",
        question: "Which stores are behind their own intraday shape right now, and by how much at close?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline"],
        vizKind: "stores-now",
        action:
          "One store under its own shape is a staffing or stock question for that store. Four at once is " +
          "weather, a campaign, or the plan being wrong — check the network row first.",
        legend: [
          "Index is what the store sold divided by what its own shape says it should have sold by this hour — the only column fair to compare across stores.",
          "Gap at close is the projection minus the plan in rupees — the number to take to a store lead: a percentage does not tell them how much trade to find. Early in the day it moves a lot on very little.",
          "The projection is a sentence, not a model: sold so far ÷ what the plan said should have landed by this hour, times the day's plan. It can be checked on a calculator.",
        ],
        params: { nowHour: NOW_HOUR },
      },
      {
        key: "sales-hourly:today-fill",
        title: "How today is filling",
        subtitle:
          "Each hour against the range the forecast allows for it. A bar only takes a colour when it " +
          "leaves that range — red below, green above — because inside it an hour is normal however far " +
          "it looks from the forecast line.",
        question: "Is today running inside the range the forecast allows, hour by hour, overall and per channel?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.forecast_net_sales"],
        vizKind: "today-fill",
        action:
          "An hour below the range is worth a call; an hour inside it is noise, however far from the " +
          "forecast line it looks.",
        legend: [
          "A bar only takes a colour when it leaves the range — and that range is a DAY-level 80% interval spread across the hours, so its lower edge sits near 60% of the forecast. A red bar is a genuinely bad hour, not a soft one.",
          "The hourly split — and the range with it — is the shape the last eight of the same weekday took at each store, so the hourly range sums back to exactly the 80% interval the model produced for the day.",
          "The 7-day average is context, not a target — it can sit above the range when the week contained a festival: the honest average and the wrong yardstick.",
        ],
        gaps: [
          "There is only one vintage of the forecast. The board shows the plan as it stands and projects off it; it cannot yet show how the expectation has moved since opening.",
        ],
        params: { nowHour: NOW_HOUR },
      },
      {
        key: "sales-hourly:week-month",
        title: "The week and the month",
        subtitle:
          "Overall, retail and website on the same plot — one colour each. Solid through the last " +
          "complete day, then dashed as forecast. Today is not plotted as an actual: a part day next to " +
          "whole ones invents a slump at the right-hand end.",
        question: "Where are the week and the month going to land, overall and by channel?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.mtd_sales", "v4_trading_day.forecast_net_sales"],
        vizKind: "week-month",
        action:
          "If the solid and dashed lines leave the last complete day at the same angle you are on plan " +
          "and the rest of the period will behave. A kink at the join is the thing to explain.",
        legend: [
          "Retail and website are separate lines, never one stacked column — they have different weeks, and adding them together hides which one moved.",
          "Cumulative, so the three share one scale honestly: the website is a tenth of retail here because it is a tenth of retail.",
          "The forecast for days already gone is the plan those days were held to; for days still to come it is the forward forecast. Both lines start from the same actual, so where they part is where the plan and the period disagree.",
        ],
        brandCopy: {
          noStores: {
            subtitle:
              "Solid through the last complete day, then dashed as forecast. Today is not plotted as an " +
              "actual: a part day next to whole ones invents a slump at the right-hand end.",
            legend: [
              "Cumulative through the period, so the actual and the forecast share one scale.",
              "The forecast for days already gone is the plan those days were held to; for days still to come it is the forward forecast. Both lines start from the same actual, so where they part is where the plan and the period disagree.",
            ],
          },
        },
      },
      {
        key: "sales-hourly:product-status",
        title: "What has run out, and what is selling",
        subtitle:
          "The lines at zero in a store that normally sells them, priced — then today's biggest sellers " +
          "underneath.",
        question: "Which products are out of stock and costing money, and what is selling today?",
        metrics: ["v4_inventory_snapshot.stockouts_on_sellers", "v4_inventory_snapshot.stockout_risk_per_day", "v4_trading_day.units_sold"],
        vizKind: "product-status",
        action:
          "A line at zero in a store that sells one a day is costing that much a day. Check the transfer " +
          "list before reordering — it may already be sitting in another store.",
        legend: [
          "Missed so far today is that store's own sales of the line over the last 28 days ÷ 28, times the share of its trading day already gone — an upper bound on one line, an order of magnitude on the total.",
          "It assumes the customer did not buy something else instead — stock is fungible, the estimate is not.",
        ],
        gaps: [
          "Not live. SKU sales are recorded at day grain, so the sellers list is the whole trading day rather than the hours above it. Scaling the SKU list itself to the hour would look live and be invented.",
        ],
        params: { nowHour: NOW_HOUR },
      },
    ],
  },
  "inventory-aging": {
    slug: "inventory-aging",
    title: "Inventory & Cash",
    subtitle:
      "Is capital sitting where demand wants it — and what single move frees the most? Act-today cards lead, " +
      "slow capital diagnostics follow; stock actions execute here.",
    tiles: [
      {
        key: "inventory-aging:stat-band",
        title: "",
        subtitle: "",
        question: "How much capital is in stock, how much is frozen, and how much is releasable today?",
        metrics: ["v4_inventory_current.capital_in_stock", "v4_inventory_snapshot.frozen_capital", "v4_inventory_snapshot.stockouts_on_sellers", "v4_inventory_snapshot.stockout_risk_per_day", "v4_inventory_snapshot.days_of_cover", "v4_inventory_snapshot.avg_stock_age_days"],
        vizKind: "inv-stat-band",
        action: "",
        legend: [],
        bare: true,
      },
      {
        key: "inventory-aging:summary",
        title: "What needs you today",
        subtitle: "Ranked by the size of the gap. Mark each one — the note stays on the board until the gap closes.",
        question: "What on this board needs a decision today, ranked by rupee impact?",
        vizKind: "actions-today",
        action: "",
        legend: [],
        params: { boards: "inventory-aging" },
      },
      {
        key: "inventory-aging:scorecard",
        title: "Working-capital goals",
        subtitle: "The team's scorecard for working capital — read at week close against the last two months and the target.",
        question: "Are we hitting the working-capital targets, this week and at the last two month-closes?",
        metrics: ["v4_inventory_snapshot.gmroi", "v4_inventory_snapshot.turns", "v4_inventory_snapshot.aged_pct", "v4_inventory_snapshot.stockout_rate"],
        vizKind: "inv-scorecard",
        action: "Any metric off target for two closes running is a standing agenda item at the weekly working-capital review — not a same-day fire.",
        legend: [
          "Stock-out rate and days-of-cover move daily; frozen capital, aged %, avg stock age, GMROI and stock turns settle at week close. The target is the week-close bar, not the intraday one.",
          "Stock-out rate = ranged-and-selling SKU×store pairs at zero stock ÷ all ranged-and-selling pairs × 100, latest snapshot. Frozen capital = stock value past its own shelf floor (evergreen 60d, occasion-tagged 30d) as % of total stock value. Aged % uses a flat 60-day floor regardless of perishability, so a perishable-heavy assortment can show it slightly below frozen capital's own (evergreen/perishable-aware) reading. Days of cover = average inventory value ÷ trailing daily COGS over the period. Avg stock age = days since last sale, value-weighted across on-hand stock — a proxy for freshness (no receipt date is recorded, so this reads recency of movement, not shelf-arrival age). GMROI = annualised gross margin ÷ average inventory at cost; stock turns = annualised COGS ÷ average inventory at cost. Targets live in inventory_targets.csv — edit the file to retune.",
        ],
      },
      {
        key: "inventory-aging:stockouts",
        title: "Stock-outs & urgent replenishment",
        subtitle: "Urgent = real demand plus thin cover, not merely few units. Sorted by rupees unserved per day; the 15-day velocity sizes each refill to ~15 days.",
        question: "Which SKUs are out of stock or dangerously thin right now, and what refills them fastest?",
        metrics: ["v4_inventory_snapshot.stockouts_on_sellers", "v4_inventory_snapshot.stockout_risk_per_day"],
        vizKind: "inv-stockouts",
        action: "Raise the transfer or PO on the move column. Transfers ship same-day between stores; PO rows carry the supplier lead — order by the date, not the stockout.",
        legend: [
          "A stockout counts only where the SKU is ranged and 7-day velocity > 0 — a never-ranged store is not a stockout.",
          "Transfer is preferred to a PO when a source store holds cover it will not use before this store sells it.",
        ],
      },
      {
        key: "inventory-aging:transfers",
        title: "Transfer opportunity — ranked by rupees released",
        subtitle: "Same SKU, wrong split — idle cover in one store, thin cover in another. Ranked by the gross profit each move recovers, with no new spend.",
        question: "Which stock transfers would release the most cash with no new spend?",
        metrics: ["v4_inventory_snapshot.transfer_freeable"],
        vizKind: "inv-transfers",
        action: "Raise each transfer. This card is the board's headline answer — the ordered list of moves that free the most cash with no purchasing.",
        legend: [
          "Moves that free ₹10,000 or more show by default; the + reveals the smaller ones. Greedy per-SKU match, no optimiser: a store above target+buffer is a source, one below min cover with velocity > 0 a sink.",
          "GP freed = the sink's own unit margin × units moved — the rupee is only real once the unit sells at the destination.",
        ],
      },
      {
        key: "inventory-aging:cover",
        title: "Current stock · days of cover",
        subtitle: "Every SKU by cover band, network-level, with the buy/reduce call built in. Cover = on-hand ÷ 30d velocity.",
        question: "For every SKU, is stock short, healthy, surplus or aged — and what's the recommended move?",
        metrics: ["v4_inventory_snapshot.days_of_cover", "v4_inventory_current.aged_stock_value"],
        vizKind: "inv-cover",
        action: "Short → the stock-out and transfer cards. Surplus → stop reorder / draw down. Aged → dead stock for the kill-or-transfer verdict.",
        legend: [
          "Short = under ~16 days' cover; Healthy = ~16–55 days; Surplus = over ~55 days; Aged = no sale in 60 days (evergreen) or 30 (perishable), which overrides the other three.",
          "Single-store shortages surface in the transfer card, not here. Recommendation: red to buy (short), amber to reduce (surplus). Target = 30d velocity × the cover target in inventory_targets.csv.",
        ],
      },
      {
        key: "inventory-aging:dead-stock",
        title: "Dead stock — SKU × store",
        subtitle: "Dead = low velocity plus shelf time plus stock on hand — not just few sales. Read at SKU×store: dead-here and dead-everywhere are different actions.",
        question: "Which SKUs are dead in one store but selling elsewhere, and which are dead everywhere?",
        metrics: ["v4_inventory_snapshot.dead_stock_value"],
        vizKind: "inv-dead-stock",
        action: "Store-dead → transfer to a store that sells it (feeds the transfer card). Network-dead → markdown, bundle, then stop reorder / discontinue. Confirm the demand read on Products & Drops before killing.",
        legend: [
          "Availability screen: a SKU stocked out for most of the window is not dead — it never had the chance. Dead requires stock on hand and time on the shelf.",
          "Shelf floor: evergreen 60 days, perishable (occasion-tagged) 30 days, since it ages against its own event, not the 90-day rule.",
        ],
      },
      {
        key: "inventory-aging:return-exposure",
        title: "Returns tying up capital",
        subtitle: "Two ways returns cost the network: refund cash paid out, and returns that go back on the shelf instead of leaving the system. Ranked by the two combined, trailing 28 days.",
        question: "Which SKUs are losing the most to returns, and which of those returns are piling back into stock instead of clearing out?",
        metrics: ["fact_returns.return_exposure_value", "fact_returns.return_rate", "fact_returns.restock_rate"],
        vizKind: "inv-return-exposure",
        action: "High returns → check quality/fit/listing accuracy against reason_code before reordering. Stuck → the restocked units are sitting in the SKU's own on-hand value above; treat as a markdown/bundle candidate the same as any slow mover, not a routine restock.",
        legend: [
          "Exposure = refund value paid out this SKU's returns, plus the value of the units disposed 'restock' (returned to shelf) rather than written off or sent back to the vendor — moves ₹10,000 or more show by default, the + reveals the rest.",
          "Return rate here is unit-based per SKU (returned units ÷ units sold, trailing 28 days) — a different grain from the board's own order-level return_rate metric, so the two numbers won't match by design; both are correct, they answer different questions.",
          "'Stuck' fires when a SKU's restock rate clears 75% — well above the ~62% network average — meaning most of what customers send back goes right back on the shelf rather than exiting via writeoff/RTV. It does not claim today's on-hand units are traceably the returned ones — the ledger tracks disposition, not unit identity.",
        ],
        gaps: [
          "Returns are web-channel only (fact_returns' own scope); on-hand value is network-wide across physical stores for the same SKU, since " + businessName() + "'s inventory has no per-channel split — this reads the shared catalogue, not web-channel stock specifically.",
        ],
      },
      {
        key: "inventory-aging:index",
        title: "Over- / under-stocked — inventory-to-sales index",
        subtitle: "Index = inventory share ÷ sales share. Above 100 over-weighted, below 100 starved; coloured past the ±30% band.",
        question: "Which categories are carrying more stock than their sales justify, or too little?",
        metrics: ["v4_inventory_snapshot.inventory_to_sales_index"],
        vizKind: "inv-index",
        action: "Over-indexers set the buy weights down on the next Products & Drops drop; under-indexers flag a replenish or range-extension check.",
        legend: [
          "The default window is 7 days — the most current read of where sales are pulling. Switch to 15 or 30 for a steadier picture before a buy decision.",
          "±30% is the noise band; inside it is balanced. Days cover = the category's stock value ÷ its own daily COGS over the same window.",
        ],
      },
      {
        key: "inventory-aging:ageing-gmroi",
        title: "Ageing, turns & GMROI — monthly snapshot",
        subtitle: "The slow scorecard at each month close — the running month first, the prior two closed. Category detail opens below.",
        question: "How is inventory productivity trending month on month — turns, GMROI, and aged stock?",
        metrics: ["v4_inventory_snapshot.gmroi", "v4_inventory_snapshot.turns", "v4_inventory_snapshot.aged_pct"],
        vizKind: "inv-ageing-gmroi",
        action: "A category below the turns and GMROI bars for two closes running is a range-width conversation for the quarterly assortment review — not a single-SKU fix.",
        legend: [
          "Colour fires past the target bar (turns < 2.5, GMROI < 2.0, aged > 10%). A high GMROI on low turns can still be healthy for a giftable line.",
          "Turns = annualised COGS ÷ average inventory at cost. GMROI = annualised gross margin ÷ average inventory at cost — targets from inventory_targets.csv.",
        ],
      },
    ],
  },
  "product-catalogue": {
    slug: "product-catalogue",
    title: "Product Catalogue",
    subtitle:
      "What the customer wants — what's selling, what's gaining or losing momentum, which characteristics " +
      "work, and what demand moments are coming. This is the demand board; every stock action executes on " +
      "Inventory & Cash, never here. Built card by card from the v3 catalogue.",
    brandCopy: {
      noInventory: {
        subtitle:
          "What the customer wants — what's selling, what's gaining or losing momentum, which characteristics " +
          "work, and what demand moments are coming. Built card by card from the catalogue.",
      },
    },
    tiles: [
      {
        key: "product-catalogue:stat-band",
        title: "",
        subtitle: "",
        question: "How did the catalogue sell yesterday — sales, breadth, concentration and newness?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.units_sold", "v4_input_metrics.new_sku_share"],
        vizKind: "prod-stat-band",
        action: "",
        legend: [],
        bare: true,
      },
      {
        key: "product-catalogue:exceptions",
        title: "What needs you today",
        subtitle: "Munim's read of the whole board, ranked by the size of the gap. An empty panel means nothing is outside its normal range.",
        question: "What on the Product Catalogue needs a decision today, ranked by impact?",
        vizKind: "actions-today",
        action: "",
        legend: [],
        params: { boards: "product-catalogue" },
      },
      {
        key: "product-catalogue:catalog-pulse",
        title: "Catalog pulse",
        subtitle:
          "The stat-band metrics day by day — the last 7 days, then averages and month totals. Overall, retail or website.",
        brandCopy: {
          // A brand has no catalogue targets of its own (product/catalog
          // `targets` is null): nothing is coloured, and the legend says so.
          brand: {
            legend: [
              "Active SKUs = sold ≥1 unit in the window. SKUs to 80% = the count of top SKUs carrying 80% of the window's sales (wider is safer). New-SKU share = sales from SKUs ≤30 days old.",
              "No catalogue targets are set for this business, so no figure is coloured as a verdict — read each day against the days around it and the averages below.",
              "% sold and SKUs to 80% both climb with window length — over 30 days nearly everything sells at least once — so compare a day with a day, and a window with the same window.",
            ],
          },
          noStores: { subtitle: "The stat-band metrics day by day — the last 7 days, then averages and month totals." },
        },
        question: "How are catalogue sales, breadth and newness trending day by day?",
        metrics: ["v4_trading_day.net_sales", "v4_trading_day.units_sold", "v4_input_metrics.new_sku_share"],
        vizKind: "prod-catalog-pulse",
        action:
          "Watch breadth and concentration together: sales up on fewer SKUs (SKUs-to-80% falling) is a narrowing catalogue, not a healthy one — check Winners & losers before the next drop.",
        legend: [
          "Green meets target, red misses: ≥30% of ranged SKUs sold on a weekday (≥35% on a weekend), ≥60 SKUs carrying 80% of the day, new SKUs 8–15% of sales.",
          "Active SKUs = sold ≥1 unit in the window. SKUs to 80% = the count of top SKUs carrying 80% of the window's sales (wider is safer). New-SKU share = sales from SKUs ≤30 days old.",
          "% sold and SKUs to 80% are judged on the daily rows only. Both climb with window length — over 30 days nearly everything sells at least once — so a multi-day row has no daily target to meet and is left uncoloured. New-SKU share is a share of sales, so it is judged on every row.",
        ],
      },
      {
        key: "product-catalogue:sku-maturity",
        title: "SKU maturity",
        subtitle:
          "Cohorts = SKUs launched within days of each other, tracked from their own launch date; the top row is the whole catalogue.",
        question: "How fast do new SKUs start selling after launch, by cohort — and how does new-SKU contribution split by age?",
        metrics: ["v4_input_metrics.new_sku_share", "sku_weekly_sales.sku_units_sold"],
        vizKind: "prod-sku-maturity",
        action:
          "A cohort behind the catalogue's D5 curve → check ranging and floor placement; unsold cohort stock lives on Inventory & Cash.",
        brandCopy: {
          noStores: { action: "A cohort behind the catalogue's D5 curve → check its listing and placement on the site; unsold cohort stock lives on Inventory & Cash." },
          noInventory: { action: "A cohort behind the catalogue's D5 curve → check its listing, placement and price before the next launch." },
        },
        legend: [
          "D-N = % of the cohort that sold ≥1 unit by day N after launch, counting only members old enough to have reached day N and launched on/after the sales data starts (earlier launches are unmeasurable — a real gap, not a zero).",
          "Only cohorts launched in the last 3 months are listed below the whole-catalogue row (older ones hidden, not deleted). The second table splits each window's units by SKU age at sale.",
        ],
      },
      {
        key: "product-catalogue:top-sellers",
        title: "Top sellers",
        subtitle:
          "What actually sold, ranked by units. Pick the ranking window and channel; the average row is the comparator.",
        question: "What are the top-selling SKUs by units, and how do they compare with the average?",
        metrics: ["sku_weekly_sales.sku_units_sold"],
        vizKind: "prod-top-sellers",
        action:
          "This is the reference list — no verdict. A SKU moving 10× the average with thin cover is a replenish call → Inventory & Cash.",
        brandCopy: { noInventory: { action: "This is the reference list — no verdict. A SKU moving 10× the average is a replenish call before it runs out." } },
        legend: [
          "Ranked by units in the chosen window; % of units is of that window's units; web share is of the SKU's own units.",
          "The average row is per selling SKU across all SKUs active in the window — a top seller far above it is a genuine multiple, not noise.",
        ],
      },
      {
        key: "product-catalogue:winners-losers",
        title: "Winners & losers",
        subtitle: "Every SKU classified by contribution × momentum against its 30-day forecast band.",
        question: "Which SKUs are accelerating or declining past their forecast band, and which are winners vs at-risk?",
        metrics: ["sku_weekly_sales.sku_units_sold"],
        vizKind: "prod-winners-losers",
        action:
          "Winners/Emerging thin on cover → Inventory (replenish); Protect → investigate before repricing; Exit?/Dormant → Inventory (clear / kill review).",
        brandCopy: {
          noInventory: { action: "Winners/Emerging → keep them in stock; Protect → investigate before repricing; Exit?/Dormant → a clear-out or delist review." },
        },
        legend: [
          "Quadrants: Winner = high contribution + accelerating; Protect = high + declining; Emerging = low + accelerating; Exit? = low + declining; Steady = inside band; Dormant = 0 sales 30d+ while ranged.",
          "The window picker changes the velocity formula; a Δ% needs ≥20 units or ₹2,000 in the base window so one stray sale can't spike a dead SKU.",
        ],
      },
      {
        key: "product-catalogue:attributes",
        title: "What attributes are working?",
        subtitle: "One section per attribute · index = sales share ÷ stock share, 30 days. The + on a row opens its top 5 SKUs.",
        question: "Which product attributes (category, colour, character, material…) are over- or under-indexing on sales vs stock?",
        vizKind: "prod-attributes",
        action:
          "Over-indexers (>120) set the next drop's buy weights and the occasion plan; under-indexers past 80 shape the clearance list on Inventory & Cash.",
        // No Inventory & Cash = no reliable stock: there is no stock share to
        // index against, so the tile is the sales mix by attribute value and
        // the web drops its Index column (PilotStore, 4-Oct-2026).
        brandCopy: {
          noInventory: {
            subtitle: "One section per attribute · each value's share of units (Count) or sales (Value), yesterday to 30 days. The + on a row opens its top 5 SKUs.",
            action: "Values gaining share from 30 days to 7 set the next buy weights and the occasion plan; values losing share shape the clearance list.",
            legend: [
              "Category and Price band, then the attributes the catalogue carries (product type, tag, option, vendor). Values that sold nothing in 30 days are not listed.",
              "Share = the value's units (Count) or sales (Value) as a share of the window's total — compare across windows to see a value gain or lose ground.",
            ],
          },
        },
        legend: [
          "9 universal attributes plus Category and Price band — category-scoped attributes (animal type, capacity…) are excluded, meaningless outside their category.",
          "Index = the value's sales (or unit) share ÷ its stock-value share, ×100. Above 120 over-indexed, below 80 under-indexed. Toggle Count/Value for the share basis.",
        ],
      },
      {
        key: "product-catalogue:calendar-ahead",
        title: "Demand calendar — ahead",
        subtitle: "Every demand moment in the next ~145 days, vs its last comparable year. Tap a row for the drill-down.",
        question: "What demand moments are coming, when does each ramp start, and what worked last time?",
        // What the tile reads: the occasion registry (dim_occasion) and SKU
        // sales in each occasion window (sales_sku_day). Not the drop calendar
        // — it was declared as drops.days_into_cycle, which hid the festival
        // calendar from every brand without drops (PilotStore, 4-Oct-2026).
        metrics: ["sales_sku_day.sku_net_sales"],
        vizKind: "prod-calendar-ahead",
        action:
          "Each occasion's top mover sets the current stock check before its ramp date; deep-buy signals cross to Inventory & Cash.",
        brandCopy: { noInventory: { action: "Each occasion's top mover sets the current stock check before its ramp date; deep-buy signals set the next order." } },
        legend: [
          "Uplift is measured against the 14 trading days before the window opened, not a calendar average.",
          "Ramp = the T-day bucket where last year's uplift first reached 30% of its peak — a rough read from 5-point buckets, not a fitted changepoint.",
        ],
      },
      {
        key: "product-catalogue:calendar-behind",
        title: "Demand calendar — behind",
        subtitle: "The same calendar backwards — occasions and drops from the last ~3 months, studied after the fact.",
        question: "How did recent demand moments and drops actually perform, and what carries forward?",
        // Occasions are the rows every brand has; drop rows join only where a
        // drop calendar exists, so drops are not a requirement of the tile.
        metrics: ["sales_sku_day.sku_net_sales"],
        vizKind: "prod-calendar-behind",
        action:
          "Each event's read feeds the matching ahead entry; leftover stock lines cross to Inventory & Cash.",
        brandCopy: { noInventory: { action: "Each event's read feeds the matching ahead entry; leftover stock lines go on the clearance list." } },
        legend: [
          "Occasion windows come from the occasion registry's pre/post days; drop windows run launch → range-end, capped at today for live drops.",
          "Units sold ≠ sell-through: drop SKUs also sell through normal channels for the whole window, so network units routinely dwarf the drop's planned buy — both are reported separately.",
        ],
      },
    ],
  },
  "web-flow": {
    slug: "web-flow",
    title: "Web Flow",
    subtitle:
      "How the website is doing right now, what needs a call today, and why net sales moved — sessions, " +
      "conversion, checkout and payment, product and search, decomposed against the same-hour baseline.",
    tiles: [
      {
        key: "web-flow:stat-band",
        title: "",
        subtitle: "",
        question: getBrand()
          ? "How is the website doing so far today — sessions, net sales, orders, conversion and average order value — against the same hours on past same weekdays?"
          : "How is the website doing so far today — sessions, net sales, orders, conversion and average order value — against the same hours on past Saturdays?",
        // Brand mode: the band is read from Shopify's own session counts and the
        // orders (data service metrics/shopify_sessions.py) — no Pixel window
        // metric and no site probe — so it needs only what it shows.
        metrics: getBrand()
          ? ["fact_web_event.sessions", "fact_order_line.online_net_sales", "fact_order_line.orders", "fact_order_line.online_aov", "fact_web_event.website_conversion_rate"]
          : ["fact_web_event.sessions", "fact_order_line.online_net_sales", "fact_order_line.orders", "fact_order_line.online_aov", "fact_order_line.web_conversion_window", "fact_web_event.website_conversion_rate", "fact_site_probe_minute.site_health_now"],
        vizKind: "web-flow-stat-band",
        bare: true,
        action: "",
        legend: [],
        params: { nowHour: NOW_HOUR },
      },
      {
        key: "web-flow:summary",
        title: "What needs you today",
        subtitle: "Ranked by rupee impact — checkout and payment first, then the mobile experience, then product and search.",
        question: "What on the Web Flow board needs a decision today, ranked by rupee impact?",
        vizKind: "actions-today",
        // Brand mode: its items are the Pixel's payment, mobile, product and
        // search exposures, so it shows only when those are fed (tile-gate.ts).
        ...(getBrand()
          ? { metrics: ["fact_web_event.payment_revenue_exposure", "fact_web_event.mobile_conversion_loss", "fact_web_event_item.product_opportunity_score", "fact_web_event.search_revenue_exposure"] }
          : {}),
        params: { boards: "web-flow" },
        action: "",
        legend: [
          "Ranked by estimated rupee impact, not re-derived here — the mobile item has no single ₹ figure to rank by, so its position is a judgement call, not a sort.",
          "Every figure is a counterfactual ESTIMATE against a trailing baseline (28 days for checkout/payment and product/search, weekday-matched for the intraday heartbeat) — comparable with each other, not guaranteed recoverable revenue. Mobile's conversion-loss figure is an association, not a proven cause.",
        ],
      },
      {
        key: "web-flow:rca",
        title: "Why net sales moved",
        subtitle: "The net-sales identity, then the funnel stage it traces to — Yesterday and the last 7 days, side by side.",
        // Brand mode: the identity from Shopify sessions and the orders — sessions ×
        // conversion (orders ÷ sessions) × AOV (metrics/shopify_sessions.py). The L1
        // funnel-stage table is the Pixel's, so it is neither declared nor drawn.
        question: getBrand()
          ? "Why did online net sales move against baseline — which of sessions, conversion or average order value drove it?"
          : "Why did online net sales move against baseline — which of sessions, conversion, orders-per-session or AOV drove it, and which funnel stage explains the conversion move?",
        metrics: getBrand()
          ? ["fact_order_line.net_sales_identity", "fact_web_event.website_conversion_rate"]
          : ["fact_order_line.net_sales_identity", "fact_web_event.funnel_stage_table", "fact_web_event.website_conversion_rate"],
        vizKind: "web-flow-rca",
        brandCopy: {
          brand: {
            subtitle: "Online net sales split into sessions, conversion and order value — the last day and the last 7 days, each against the 28 days before.",
            action:
              "The driver with the largest negative ₹ is where to look first: sessions is a traffic question (campaigns, sources), conversion a site and offer question, order value a pricing and basket question.",
            legend: [
              "Online net sales = sessions × website conversion (orders ÷ sessions) × average order value. Each driver's ₹ impact is a log-mean (Divisia) split that sums exactly to the total gap — never a one-at-a-time swap, which leaves an unexplained residual.",
              "Sessions are Shopify's own session counts; orders and net sales are the store's orders. Baseline = the 28 days immediately before the window, sessions scaled to the window's length, conversion and order value over the whole 28 days. The window ends on the last day the sessions cover.",
            ],
          },
        },
        action: "A funnel stage below baseline for both windows is the one to fix first — its ₹ impact is the estimated recoverable exposure if that stage alone returned to baseline, holding every other stage fixed.",
        legend: [
          "Two tables, same 4 columns (Baseline / Actual / Impact), column widths locked identical between them so the eye tracks straight down from one into the other.",
          "L0 identity: online net sales = sessions × website conversion rate × orders-per-purchasing-session × online AOV. Each term's ₹ impact is a log-mean (Divisia) split that sums EXACTLY to the total gap — never a naive one-at-a-time swap, which leaves an unexplained residual.",
          "L1 funnel stages: session→view, view→cart, cart→checkout, checkout→purchase, each judged against its OWN trailing 28-day baseline rate. Impact is that stage's counterfactual — eligible sessions × the rate gap × every later stage's baseline rate × baseline AOV — negative when the stage is behind, exactly ₹0 when it is at or above baseline. Not additive across stages: each assumes every other stage holds at its own baseline, so summing them double-counts the same eventual purchase.",
          "Baseline = the 28 days immediately before the actual window, for both tables and both windows (Yesterday and Last 7 days) alike.",
        ],
      },
      {
        key: "web-flow:mobile-experience",
        title: "Mobile experience",
        subtitle: "Error rate, load speed and interaction latency, and the conversion they cost — yesterday against the trailing windows.",
        question: "How is the mobile experience trending — error-session rate, page-load speed, interaction latency, and the conversion it's costing us?",
        metrics: ["fact_web_event.mobile_error_session_rate_by_period", "fact_web_event.mobile_page_load_p75_by_period", "fact_web_event.mobile_interaction_latency_median_by_period", "fact_web_event.mobile_conversion_loss_by_period"],
        vizKind: "web-flow-mobile-experience",
        action: "An error-session rate or conversion loss that climbs across the trailing windows — not just yesterday — is a client-side regression worth a release check before the next mobile push, not a one-day blip.",
        legend: [
          "Five rows, one per period, each read against the SAME trailing windows the rest of this board uses.",
          "Error-session rate = sessions with at least one had_error=1 event ÷ sessions × 100, session grain — three failing taps in one visit count once. Page-load p75 and interaction-latency median are the day's own quantile, then averaged across the period's days — never one blended quantile spanning multiple days. Conversion loss = clean-session conversion rate minus errored-session conversion rate, in percentage points, computed per day then averaged; a day with no errored sessions contributes nothing to that average rather than reading as a 0pp loss. It is an ASSOCIATION between a bad experience and not buying, not a proven cause.",
        ],
        gaps: [
          "Interaction latency covers three tap-moments only — add-to-cart, checkout-start, payment-attempt — not general scroll or render responsiveness, which this dataset doesn't record.",
        ],
      },
      {
        key: "web-flow:site-health",
        title: "Site health",
        subtitle: "Uptime and response time from an independent probe, not the Pixel — so a Pixel outage and a real site outage never read the same.",
        question: "Is the site and checkout actually up, and how fast is it responding — independent of whether the Pixel itself is tracking?",
        metrics: ["fact_site_probe_minute.site_probe_percentile", "fact_site_probe_minute.site_probe_uptime", "fact_site_probe_minute.site_uptime_pct", "fact_site_probe_minute.avg_response_time_ms"],
        vizKind: "web-flow-site-health",
        action: "Uptime or response time slipping below target for two windows running is worth an infra check before the next release; one soft window on its own is normal noise in a 90-day probe log.",
        legend: [
          "Every window pulls from the same 90-day probe log (11 May – 8 Aug); uptime and response time are flat across all four — 99.84–99.86%, each window's p75 a single 342–343 ms — a stable reliability story, not a data gap · no single endpoint is consistently slowest by a meaningful margin in any window.",
          "Site uptime = probe-minutes with is_available=1 ÷ all probe-minutes × 100, across all 4 probed pages (home, collection, product, checkout) blended. Checkout uptime is the SAME formula restricted to the checkout probe alone — a real subset of the same log, not a second measurement. Response time · p75 by probe = each probe's own p75 response time for the window; the card shows the single WORST (max) of the 4 probes, rounded, rather than a min–max range — the 4 probes typically differ by only 1-2ms, which is display jitter, not a readable signal, and the max never hides whichever page is genuinely slowest behind a lower min or a blended average. To date = the whole 90-day log; Month to date and Prior month are calendar months; Last 7 days is trailing from the latest probe.",
        ],
      },
      {
        key: "web-flow:search",
        title: "Search",
        subtitle: "Every query with a diagnosed problem AND a real, live ₹ gap against its own baseline — funnel stage first, so the fix targets the right thing.",
        question: "Which search queries have a real, currently-recoverable conversion problem, what funnel stage does it trace to, and how much revenue is at stake?",
        metrics: ["fact_web_event.search_query_sessions", "fact_web_event.search_to_cart_rate", "fact_web_event.search_to_purchase_rate", "fact_web_event.search_revenue_exposure", "fact_web_event.search_suggestion_ctr", "fact_web_event.search_query_diagnosis"],
        vizKind: "web-flow-search",
        action: "Work top-down by ₹ opportunity: assortment/relevance-gap or suggestions-relevance rows are a catalogue/search-config fix; a pricing/proposition row is a listing-page check; a checkout/payment row crosses to the payments board — it isn't a search problem at all.",
        legend: [
          "30-day window throughout. Only queries with BOTH a diagnosed problem and a real ₹ gap against their own trailing 28-day baseline are shown — a query that's structurally slower than the population without an active regression carries a diagnosis but no recoverable exposure, and is left off this ranked list rather than padding it with ₹0 rows.",
          "Yesterday / 7D / 30D are distinct SEARCH-SESSION counts for that query in that window (session grain, deduped) — the volume the rate columns are computed over, not a rate themselves. Suggestion CTR = autocomplete-suggestion clicks ÷ sessions shown a suggestion, same window. Search→cart = % of the query's search sessions that added to cart afterward, same session. Cart→purchase here reads search→purchase — of ALL the query's search sessions, the % that purchased afterward, same session (not a carts-only conditional rate; kept under this header from the signed-off mockup, defined precisely here so it isn't misread as one).",
          "Diagnosis is the FIRST funnel stage that fails relative to the population median in the same window: assortment/relevance gap (zero-result rate ≥ 50%), suggestions relevance (autocomplete CTR well below median), pricing/proposition (search→cart well below median), or checkout/payment (carts fine, but post-search cart→purchase well below median — a checkout problem, not a search one). ₹ opportunity is this query's own search→purchase gap vs its trailing 28-day baseline, × search sessions in the window, × baseline order value — an ESTIMATE, not guaranteed revenue.",
        ],
      },
      {
        key: "web-flow:payment-funnel",
        title: "Payments funnel",
        subtitle: "Checkout start through payment attempt to purchase, seven stages, each read against its own trailing 28-day baseline.",
        question: "Which stage of checkout and payment is furthest behind its own baseline this week, and by how much?",
        metrics: ["fact_web_event.payment_failure_rate_by_period", "fact_web_event.payment_attempt_to_purchase_rate_by_period", "fact_web_event.checkout_to_purchase_rate_by_period", "fact_web_event.payment_funnel_stage_sessions", "fact_web_event.payment_funnel_stage_rate", "fact_web_event.payment_funnel_stage_baseline_rate", "fact_web_event.payment_funnel_stage_gap"],
        vizKind: "web-flow-payment-funnel",
        action:
          "The row with the most negative gap is the one to fix first — sign-flipped for the two failure stages so 'most negative' always means 'worst', whichever direction that stage's healthy reading runs. When every stage sits at or above its own baseline, as this week, there is nothing on this table to chase; check the gateway cut below instead.",
        legend: [
          "7-day window against the trailing 28 days immediately before it, one row per stage. The worst-performing row would be flagged automatically — this week nothing is, a real 'nothing on fire' reading, not a missing one.",
          "Stages: Checkout started → Payment attempted (of checkouts) → the first attempt's outcome — Succeeded, or failed for a Technical reason (gateway timeout, network error) or a Card/auth reason (declined, insufficient funds, OTP timeout), each of the payment attempt — → Recovered via retry (of the first-attempt failures, sessions whose second attempt purchased) → Purchase completed (= Succeeded + Recovered). Not all-additive: never sum every row for a 'total'.",
          "Rate = that stage's own sessions ÷ its own eligible base × 100 (payment_attempted over checkout_started; the three first-attempt outcomes and purchase_completed over payment_attempted; recovered_via_retry over first-attempt failures only). Baseline rate is the identical ratio over the trailing 28 days. Gap (pp) = Rate − Baseline rate, SIGN-FLIPPED for the two failure-bucket rows so + always reads as 'better than baseline' on every row, whichever direction is healthy for that stage.",
          "payment_gateway / payment_method are NOT filterable on this funnel — both are only recorded on payment-event rows, never on checkout_start, so filtering early would silently zero out the checkout-started row. For a per-gateway cut, use payment_failure_rate_by_segment(dimension=['payment_gateway']) instead — CCAvenue is consistently the worst gateway there (~30% failure vs Razorpay/Stripe ~21–22%, PayU ~25%), shown alongside this table as context, not as a column on it.",
        ],
        gaps: [
          "“Reached the gateway page” and “gateway page failed to load” are indistinguishable in this data — both show up as no payment_attempt event at all, same as a shopper who never clicked through. Closing this gap needs a new pixel event (e.g. a gateway-loaded beacon), not a reinterpretation of what's already tracked.",
        ],
      },
      {
        key: "web-flow:product-opportunities",
        title: "Product opportunities",
        subtitle: "SKUs where at least two independent signals agree something is genuinely off (or under-exposed) — ranked by rupee, with the evidence attached.",
        question: "Which SKUs have a real, multi-signal-corroborated conversion problem or opportunity, what does the evidence say is wrong, and how much is it worth?",
        metrics: ["fact_web_event_item.sku_view_sessions", "fact_web_event_item.sku_purchase_sessions", "fact_web_event_item.product_opportunity_score"],
        vizKind: "web-flow-product-opportunities",
        action:
          "Work top-down by ₹. improve_page_price_offer / investigate_checkout_friction rows are a page, price, offer or checkout fix; recover rows converted fine until recently — check what changed; promote rows already convert at or above their category and are simply under-exposed — feature them.",
        legend: [
          "Yesterday / 7D / 30D changes which SKUs are ranked and every number shown, not just what's displayed — each period carries its own trailing 28-day baseline. Most SKUs carry no flag at all; a SKU appears here only when at least 2 of 4 independent signals agree, so one mediocre number alone never qualifies it.",
          "The 4 signals, each an index vs its own benchmark (1.0 = at benchmark, below 1.0 = underperforming, never a raw count): views trend (this SKU's share of total site views vs its own baseline share — a relative-visibility read, not an absolute view count, since total traffic can rise and lift every SKU's raw views regardless of whether one is losing ground), view→cart level (vs its own category's median), cart→purchase level (vs its own category's median), cart→purchase trend (vs this SKU's own baseline rate).",
          "Patterns: replenish = out of stock right now with real demand (a stock fact, not a statistical read). recover = cart→purchase dropped recently but is still at/above category. investigate_checkout_friction = cart→purchase chronically below category. improve_page_price_offer = view→cart below category on real traffic. promote = converts at/above category but gets under-median traffic — the opposite direction from the other four. Every ₹ figure is a counterfactual ESTIMATE, comparable with each other, not guaranteed revenue.",
        ],
      },
      {
        key: "web-flow:journeys",
        title: "Web journeys",
        subtitle: "How sessions walk the funnel this week — freeze it to any event, compare with everyone else.",
        question: "What are the dominant journeys through the website this week, for everyone or for the segment of sessions that contain a chosen event (or combination) — which stages do they reach, where do they leave, what do they add to cart, how does the segment convert against everyone else, and what happens immediately around the event?",
        metrics: ["fact_web_event.journey_path_sessions", "fact_web_event.journey_event_reach", "fact_web_event.journey_stage_transitions", "fact_web_event.journey_event_purchase_rate"],
        vizKind: "web-flow-journeys",
        action:
          "A segment whose purchase rate sits well below everyone else's at the same sample size is the experiment to run next — fix or remove what the event marks and re-read the same window. A window where the share leaving from cart or checkout climbs is a checkout question (read it with the Payments funnel); a window where land → left grows is a traffic-quality question (check utm_source on the RCA tile before touching the site).",
        legend: [
          "Every session's walk through the funnel — frozen to any segment of one to three events, compared with everyone else, with the event's reach, conversion and step funnel.",
          "Sessions in the window, each collapsed to the funnel stages it reached — land, search, product, cart, checkout, purchase — with 'left' where it ended without buying; ribbon width is sessions, the accent is the single most common path. A segment is the sessions containing ALL of the chosen events (up to three); freezing recomputes every number on the tile over that cohort, comparing draws the cohort and everyone else over the same window with both sample sizes.",
          "Stages are the Pixel's own event names: land = session_start, search = search_submitted, product = product_view, cart = add_to_cart / remove_from_cart, checkout = checkout_start / payment_attempt / purchase_failed, purchase = purchase. Dotted-underlined chips are derived from columns on those events, not separate events — search suggestion click (suggestion_clicked = 1), search without suggestions (suggestions_shown = 0), client error (had_error = 1 on any event), payment retry (attempt #2), payment failed technical / card-auth (failure_reason). A stage counts once per session however many times it fired; a ribbon counts distinct sessions on that step; 'left' is a session whose last stage was not purchase. Purchase rate = sessions with a Pixel purchase ÷ sessions. Net sales = those sessions' orders' online net sales from fact_order_line, joined on the purchase event's order_id — so a checkout that completed without the Pixel firing is in neither number.",
          "Event stats: reach = sessions with the event(s) ÷ all sessions; open → event = ÷ sessions that fired session_start; event → purchase = purchase rate of sessions with the event(s); conversion with vs without and its lift ratio are an ASSOCIATION between the event and buying, never a lift the event caused; ₹ per session = online net sales ÷ sessions on each side. The step funnel (open → chosen events → cart → checkout → purchase) counts a session at a step when it contains every earlier step — set containment, not clock order — and folds stages at or before the deepest chosen event into it. Before / after lists count distinct sessions per neighbouring event, over runs (three add-to-carts in a row are one run). Hot SKUs = distinct cart-add sessions per SKU, share of all (session, SKU) cart-adds in scope. Breakdown cuts the scope by device_type or utm_source, both constant within a session.",
        ],
        gaps: [
          "Within a session this dataset's timestamps are not sequenced — checkout_start precedes payment_attempt in only half the sessions and session_start precedes the first product view in a quarter — so stage order is the funnel's logical order, not the clock's, the step funnel reads containment rather than sequence, and 'time from event to purchase' is not measurable (it would be the difference of two random minutes). Which stages a session reached is real; a loop back to browsing after adding to cart cannot be seen until the Pixel stamps events in sequence.",
          "There is no banner, wishlist or results-page-click event in this Pixel stream; the segments on offer are the nine raw events plus what the columns can honestly derive. A homepage-banner journey needs a new Pixel event, not a reinterpretation of what is tracked.",
          "Some sessions reach checkout with no add_to_cart event, and a few purchase with no checkout_start — Pixel firing gaps, drawn as skip-ahead ribbons rather than back-filled.",
        ],
      },
    ],
  },
  wip: {
    slug: "wip",
    title: "Input scorecard",
    subtitle:
      "The output is profit per store; these are the questions a store owner asks every day to get there — " +
      "enough stock of what sells, enough variety and freshness on offer, the same customers coming back, " +
      "and the traffic-to-sale chain in between. Trailing 7 days, each input against its own weekday-matched " +
      "baseline and its target.",
    // The input scorecard is a store owner's view; a brand with no stores
    // sees the WIP board as the scratch board it is (board-store.ts seed).
    brandCopy: {
      noStores: { subtitle: "Scratch cards — anything built for a question or a demo lands here first, then moves to its home board." },
    },
    tiles: [
      {
        key: "wip:input-scorecard",
        title: "Input scorecard",
        subtitle:
          "Every store, every input, one table — the network row on top. Each cell is the current value; " +
          "the line beneath is the move versus that store's own weekday-matched baseline, coloured only " +
          "when it crosses into watch or attention. Click a column header to sort the stores by it.",
        question: "For every store, where does each input stand right now, and how has it moved against its own normal?",
        metrics: ["v4_input_metrics.footfall", "v4_input_metrics.conversion_rate", "v4_input_metrics.avg_bill_value", "v4_input_metrics.items_per_bill", "v4_input_metrics.in_stock_rate", "v4_input_metrics.new_sku_share", "v4_input_metrics.repeat_customer_share"],
        vizKind: "input-scorecard",
        action:
          "A store off on one input is a floor conversation — restock, staffing, or a fresh-drop check. " +
          "A store off on several at once, or the network row itself off, is a wider call before the day ends.",
        legend: [
          "Footfall and conversion come from the door counters; average bill and items per bill are net sales " +
            "and units per bill; in-stock rate is 1 − the stock-out rate on SKUs the store actually ranges and " +
            "sells; new-SKU share is sales from SKUs launched in the last 30 days; repeat share is the share of " +
            "identified sales from returning customers.",
          "Baseline = the median of the trailing 4 same-weekdays at that store — the exact convention the Sales " +
            "board's own baseline uses, never a blended all-days average.",
          "Repeat-customer share is NETWORK ONLY: the visits data has no store_id, so a customer's visit cannot " +
            "be honestly pinned to one physical store — every store cell for that column is blank by design, " +
            "not a zero.",
        ],
        gaps: [
          "Repeat-customer share is a revenue share, not a bills share — the visits table records summed sales " +
            "per customer-day, no bill count.",
          "This dataset stopped minting first-time customers after Nov 2025, so repeat share reads ~100% for " +
            "any recent window — a real property of the data, not a rounding artefact.",
        ],
      },
      {
        key: "wip:inputs-vs-target",
        title: "Inputs vs target",
        subtitle:
          "The network's own read on each input — current, its weekday-matched baseline, its target, and the " +
          "best physical store's current reading — with the rupee gap to target where one is honestly derivable.",
        question: "At the network level, which inputs are within, on watch, or need attention against target — and what is the rupee gap?",
        metrics: ["v4_input_metrics.footfall", "v4_input_metrics.conversion_rate", "v4_input_metrics.avg_bill_value", "v4_input_metrics.items_per_bill", "v4_input_metrics.in_stock_rate", "v4_input_metrics.new_sku_share", "v4_input_metrics.repeat_customer_share"],
        vizKind: "inputs-vs-target",
        action:
          "Attention beats watch beats within: work top-down by ₹ gap. In-stock rate's gap reuses the " +
          "Inventory board's own stockout-lost-sales estimate; every other gap here is shortfall × the " +
          "window's own volume × the window's own margin — an estimate, not guaranteed profit.",
        legend: [
          "Status reuses the Store Scorecard's own within / watch / attention convention: vs baseline, watch " +
            "at −3% and attention at −8% (the board's standard delta bands); vs target, watch below 90% of " +
            "target and attention below 80% (the same split business_targets.csv's mtd_pace watch/attention " +
            "rows already use). The badge shown is the worse of the two reads.",
          "Targets: in-stock rate's is 100% − the Inventory board's own stock-out-rate ceiling (2%) — one " +
            "number, not a second one invented here. New-SKU share reuses the Product Catalogue board's 8–15% " +
            "band. Footfall, conversion, average bill, items per bill and repeat share are demo defaults " +
            "(business_targets.csv, input_* rows) — retune once real per-store norms exist.",
          "Own best = the best physical store's own current-window reading for that input, not the network's.",
        ],
        gaps: [
          "No SKU in this dataset launched in the last 30 days as of the latest date on record, so new-SKU " +
            "share reads 0% network-wide right now — a real reading given the data, not a broken tile.",
        ],
      },
    ],
  },
};
}

/**
 * The specs at nowHour 16 — also what metric-context reads for tile metrics,
 * which do not depend on the hour. Per brand (multi-brand): built for the
 * request's brand on first use (a brand's tile questions and metrics differ).
 */
export const BOARD_SPECS: Record<string, BoardSpec> = brandProxy(() => boardSpecsAt(LEGACY_NOW_HOUR));

/** The current brand's specs by hour. */
const specsByHour = brandState(() => new Map<number, Record<string, BoardSpec>>());

/**
 * The spec as this brand sees it — tiles its data cannot feed are removed
 * (tile-gate.ts, brand contract §1). In legacy mode (no capabilities.json)
 * this is exactly BOARD_SPECS[slug]. Read BOARD_SPECS directly only for the
 * full, ungated declaration.
 */
export function getBoardSpec(slug: string): BoardSpec | undefined {
  let spec: BoardSpec | undefined;
  if (!getBrand()) spec = BOARD_SPECS[slug];
  else {
    const hour = boardNowHour();
    const byHour = specsByHour();
    let specs = byHour.get(hour);
    if (!specs) byHour.set(hour, (specs = boardSpecsAt(hour)));
    spec = specs[slug];
    // Freshness copy goes last, over the brand copy: it describes what the
    // tiles are drawing right now.
    return spec ? withFreshnessCopy(withBrandCopy(gateBoardSpec(spec)), currentFreshness()) : undefined;
  }
  return spec ? withBrandCopy(gateBoardSpec(spec)) : undefined;
}

/**
 * Sales Live's copy once the clock has passed the synced data (brand mode,
 * d2c freshness). Its tiles then draw the last synced day WHOLE, against the
 * whole day before (hourly/today `dayComplete`) — but the board still said
 * "The board stands at 14:00 — this hour is in progress" and the now band
 * "Sold by this hour against the same hours yesterday" (PilotStore, 4-Oct-2026,
 * data through 1 Oct). Unchanged while the data is live, and in legacy mode.
 */
export function withFreshnessCopy(spec: BoardSpec, f: Freshness | null): BoardSpec {
  if (spec.slug !== "sales-hourly" || !f?.notSyncedFrom) return spec;
  const day = dataAsOfShort(f);
  return {
    ...spec,
    subtitle:
      "Where is today going to land, and who needs a call before it does. " +
      `Today is not synced yet, so the board shows the last synced day, ${day}, as a whole day — ` +
      "compared with the whole day before it, never a part day against a whole one.",
    tiles: spec.tiles.map((t) =>
      t.key === "sales-hourly:now-band"
        ? { ...t, subtitle: `${day}, the last synced day, against the whole day before it.` }
        : t,
    ),
  };
}

/**
 * Which brand-copy conditions hold (none in legacy mode): no physical stores,
 * and/or no Inventory & Cash board for this brand.
 */
export function brandCopyConditions(caps: MaybeCapabilities = getCapabilities()): { brand: boolean; noStores: boolean; noInventory: boolean } {
  if (!caps) return { brand: false, noStores: false, noInventory: false };
  const inventory = BOARD_SPECS["inventory-aging"];
  return {
    brand: true,
    noStores: !isFlagSetIn(caps, "has_physical_stores"),
    noInventory: !inventory || !gateBoardSpec(inventory, caps).tiles.some((t) => !isActionsTile(t)),
  };
}

function overlay<T extends object>(base: T, copy: BrandCopy<Partial<T>> | undefined, when: { brand: boolean; noStores: boolean; noInventory: boolean }): T {
  if (!copy) return base;
  let out = base;
  if (when.brand && copy.brand) out = { ...out, ...copy.brand };
  if (when.noStores && copy.noStores) out = { ...out, ...copy.noStores };
  if (when.noInventory && copy.noInventory) out = { ...out, ...copy.noInventory };
  return out;
}

/**
 * The spec with its brand-mode copy laid over (BrandCopy). Unchanged — the
 * same object — in legacy mode, or when no condition holds.
 */
export function withBrandCopy(spec: BoardSpec, caps: MaybeCapabilities = getCapabilities()): BoardSpec {
  const when = brandCopyConditions(caps);
  if (!when.brand && !when.noStores && !when.noInventory) return spec;
  const board = overlay({ subtitle: spec.subtitle }, spec.brandCopy, when);
  return {
    ...spec,
    subtitle: board.subtitle,
    tiles: spec.tiles.map((t) => (t.brandCopy ? overlay(t, t.brandCopy as BrandCopy<Partial<TileSpec>>, when) : t)),
  };
}

/**
 * Tile → dictionary metrics for builtin boards that are NOT in BOARD_SPECS
 * (Sales Deep Dive, slug "network-pulse", is drawn by React from v4 trading
 * endpoints). Same contract as TileSpec.metrics; the key is the tileRef the
 * pulse registry's `sourceTileKey` and the actions ledger already use.
 */
export const LEGACY_TILE_METRICS: Record<string, { title: string; metrics: string[] }> = {
  "network-pulse:snapshot": {
    title: "Sales snapshot",
    // What the tile draws: sales, bills, average bill and "vs expected" (the
    // demand forecast). No profit or margin column, so gross profit is not a
    // requirement — declaring it hid the whole tile from a brand with no unit
    // costs (PilotStore, 4-Oct-2026).
    metrics: ["v4_trading_day.net_sales", "v4_trading_day.bills", "v4_trading_day.avg_bill_value", "v4_trading_day.forecast_net_sales"],
  },
  "network-pulse:store-pace": {
    title: "Store pace",
    metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline", "v4_trading_day.forecast_net_sales"],
  },
  "network-pulse:stores": { title: "Stores", metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline"] },
  "network-pulse:store-day-grid": { title: "Store × day grid", metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline"] },
  "network-pulse:last-7-days": { title: "Last 7 days", metrics: ["v4_trading_day.net_sales", "v4_trading_day.bills"] },
  "network-pulse:weekday-chart": { title: "Weekday shape", metrics: ["v4_trading_day.net_sales", "v4_trading_day.baseline"] },
  "network-pulse:forward-chart": { title: "Forward view", metrics: ["v4_trading_day.net_sales", "v4_trading_day.forecast_net_sales"] },
  "network-pulse:forecast-accuracy": {
    title: "Forecast accuracy",
    metrics: [
      "forecast_accuracy.forecast_wape",
      "forecast_accuracy.forecast_mape",
      "forecast_accuracy.forecast_bias",
      "forecast_accuracy.forecast_band_coverage",
      "forecast_accuracy.naive_forecast_wape",
      "forecast_accuracy.forecast_sku_wape_p25",
      "forecast_accuracy.forecast_sku_wape_median",
      "forecast_accuracy.forecast_sku_wape_p75",
      "forecast_accuracy.forecast_sku_wape_p90",
      // accuracy by days ahead (4-Oct-2026)
      "forecast_lead_accuracy.forecast_horizon_wape",
      "forecast_lead_accuracy.forecast_horizon_bias",
      "forecast_lead_accuracy.forecast_horizon_band_coverage",
      "forecast_lead_accuracy.naive_horizon_wape",
      "forecast_lead_accuracy.forecast_live_wape",
      "forecast_lead_accuracy.forecast_live_band_coverage",
      "forecast_lead_accuracy.forecast_live_scored_days",
    ],
  },
  "network-pulse:forecast-months": {
    title: "Next 12 months",
    metrics: [
      "forecast_outlook.forecast_month_net_sales",
      "forecast_outlook.forecast_month_lower_80",
      "forecast_outlook.forecast_month_upper_80",
      "forecast_outlook.forecast_year_net_sales",
      "forecast_outlook.forecast_month_backtest_wape",
    ],
  },
  "network-pulse:hours-chart": { title: "Hours", metrics: ["hourly_billing.hourly_revenue"] },
  "network-pulse:hourly": { title: "Hourly", metrics: ["hourly_billing.hourly_revenue"] },
  "network-pulse:profit-per-store": {
    title: "Profit per store",
    metrics: ["v4_trading_day.gross_profit", "v4_trading_day.baseline_profit", "v4_trading_day.gross_margin_pct"],
  },
  "network-pulse:customer-types": {
    title: "Customer types",
    metrics: ["v4_customer_day.identified_sales", "v4_customer_day.identified_customers"],
  },
  "network-pulse:top-products": { title: "Top products", metrics: ["sku_weekly_sales.sku_units_sold"] },
  "network-pulse:top-categories": { title: "Top categories", metrics: ["order_lines.category_sales"] },
  "network-pulse:categories": { title: "Categories", metrics: ["order_lines.category_sales"] },
  "network-pulse:areas": { title: "Areas", metrics: ["v4_trading_day.net_sales"] },
  "network-pulse:top-areas": { title: "Top areas", metrics: ["v4_trading_day.net_sales"] },
};
