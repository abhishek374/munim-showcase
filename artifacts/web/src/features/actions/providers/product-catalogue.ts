/**
 * Board-action provider — Product Catalogue (`product-catalogue:exceptions`).
 *
 * `excText` moved here from ProductTiles: it is the board's statement of the
 * exception, and both the board tile and the Actions pane must read the same
 * words. The tile now renders through this provider rather than owning the
 * prose.
 */
import { inr, pct } from "@/features/boards/components/BoardChrome"
import { useV3ProductExceptions, type V3ExcItem } from "@/features/analytics/api-v3"
import { useBrandCopyConditions } from "@/features/boards/capabilities"
import { useActionInsights } from "../ledger-api"
import type { ActionDriver, ActionSeverity, BoardActionItem } from "../types"
import { applyInsights } from "./with-insights"
import { changeWords, compareWords, upliftWords } from "@workspace/board-grammar"

const SLUG = "product-catalogue"
const TITLE = "Product Catalogue"
const TILE = `${SLUG}:exceptions`

/** The windows a sales change can be measured over, in plain words (§0.3: never "velocity"). */
const WINDOW_WORDS: Record<string, { now: string; before: string }> = {
  d30: { now: "last 30 days", before: "the 30 days before" },
  d7: { now: "last 7 days", before: "the 7 days before" },
  yday: { now: "yesterday", before: "a normal day last week" },
}

/** Signed % with a leading sign, matching the tile's own formatting. */
function signed(v: number | null): string {
  return v == null ? "—" : pct(v)
}

/** A gap between two percentages is in percentage POINTS, not percent: 12% vs 15% is "3.2 points", never "−3.2%". */
export function points(gap: number | null | undefined): string {
  return gap == null ? "—" : `${Math.abs(gap).toFixed(1)} points`
}

type Decliner = Extract<V3ExcItem, { type: "decliningSku" }>

/**
 * The 30 days before, in rupees: the data service sends it (`s30Prior`); an
 * older payload has only the 30-day sales-value change, from which it is plain
 * arithmetic (that change IS now ÷ before − 1, on sales value — product.py).
 */
function priorSales(it: Decliner): number | null {
  if (it.s30Prior != null) return it.s30Prior
  if (it.velKey === "d30" && it.vel != null && it.vel > -100) return it.s30 / (1 + it.vel / 100)
  return null
}

/** The other listing that gained, when the same product moved to it (the Batman #4380 → #8668 case). */
function movedTo(it: Decliner): NonNullable<Decliner["family"]>["top"] | null {
  const t = it.family?.top
  return t && t.s30 > t.s30Prior ? t : null
}

/** A cohort milestone key ("d5") as days ("5 days"). */
function milestoneDays(key: string): string {
  const n = Number(key.replace(/\D/g, ""))
  return Number.isFinite(n) && n > 0 ? `${n} days` : key
}

/** The leading category of a "Soft Toy +32%, DIY kit +20%" list, without its figure. */
function leadCategory(worked: string): string {
  return worked.split(",")[0].replace(/\s[+−-][\d.]+%$/, "").trim()
}

/**
 * The board's words for an exception, in the plain-language voice of
 * docs/ACTIONS-RENDERING-GUIDELINES.md §0 (founder, 24-Nov-2026): what
 * happened → the numbers, now then before → what it likely means → one step.
 * A brand without stores or without Inventory & Cash gets steps that point at
 * neither (`copy`, from useBrandCopyConditions).
 */
export function excText(
  it: V3ExcItem,
  copy: { noStores: boolean; noInventory: boolean } = { noStores: false, noInventory: false },
): { headline: string; detail: string; action: string } {
  if (it.type === "decliningSku") {
    const name = it.shortName || it.name
    const w = (it.velKey && WINDOW_WORDS[it.velKey]) || WINDOW_WORDS.d30
    const before = priorSales(it)
    const words = changeWords(it.s30, before)
    const headline = words ? `${name} is selling ${words}` : `${name}'s sales are falling`
    const numbers =
      before != null
        ? `${inr(it.s30)} in the last 30 days, down from ${inr(before)} the 30 days before.`
        : `${inr(it.s30)} in the last 30 days; sales ${w.now} were ${signed(it.vel)} against ${w.before}.`
    const top = movedTo(it)
    let meaning: string
    if (top) {
      const famNow = it.s30 + (it.family?.s30 ?? 0)
      const famBefore = (before ?? 0) + (it.family?.s30Prior ?? 0)
      const together =
        before != null && famBefore > 0
          ? ` ${(it.family?.listings ?? 1) + 1 === 2 ? "Both listings" : `All ${(it.family?.listings ?? 1) + 1} listings`} together sold ${inr(famNow)}, ${famNow >= famBefore ? "up" : "down"} from ${inr(famBefore)}.`
          : ""
      meaning = `The same product also sells as ${top.shortName}, which went from ${inr(top.s30Prior)} to ${inr(top.s30)}, so buyers may have moved to it.${together}`
    } else if (it.outside) {
      meaning = "That is lower than we forecast for it, more than its usual ups and downs."
    } else {
      meaning = "No other product lost as much sales value, though the fall is still within its usual ups and downs."
    }
    const action = top
      ? `Check ${name} is in stock and priced like ${top.shortName}. If the move to the new listing is deliberate, close this.`
      : copy.noInventory
        ? `Check ${name}'s stock, price and photos on the site.`
        : `Check stock cover for ${name} on Inventory & Cash.`
    return { headline, detail: `${numbers} ${meaning}`, action }
  }
  if (it.type === "behindCohort") {
    const days = milestoneDays(it.key)
    return {
      headline: `Products launched ${it.label} are slow to make their first sale`,
      detail: `${pct(it.val, 0).replace("+", "")} of these ${it.n} products sold at least once within ${days} of launch. Usually ${pct(it.base, 0).replace("+", "")} do, so they are ${points(it.gap)} behind.`,
      action: copy.noStores ? "Check these products' listing and placement on the site." : "Check where these products sit on the shelf and in the range.",
    }
  }
  const days = coveredDays(it)
  const partial = days < it.windowDays
  const recent = it.vsRecent != null && it.vsRecent > -100 ? it.fwdTotal / (1 + it.vsRecent / 100) : null
  const lastYear = upliftWords(it.up)
  const leads = it.worked === "no clear signal" ? "" : `, led by ${it.worked}`
  return {
    headline: `${it.name} is ${it.daysOut} days away`,
    detail:
      `We forecast ${inr(it.fwdTotal)} for ${partial ? `its first ${days} days` : `its ${it.windowDays} days`}, ${compareWords(it.vsRecent)} the last ${days} days${recent != null ? ` (${inr(recent)})` : ""}.` +
      (lastYear ? ` Last year, sales during this occasion were ${lastYear}${leads}.` : ""),
    action: copy.noStores ? "Check stock and range depth for it this week." : "Check range depth and store stock for it this week.",
  }
}

/** Days of an occasion's window the forecast reaches — the whole window on a payload that predates `fwdDays`. */
function coveredDays(it: Extract<V3ExcItem, { type: "opportunity" }>): number {
  return it.fwdDays != null && it.fwdDays < it.windowDays ? it.fwdDays : it.windowDays
}

/**
 * Stable per-item id. Derived from what the item is about — the SKU name, the
 * cohort key, the occasion — never the array index, so a follow-up flag stays
 * on its item when the list reorders overnight.
 */
function excId(it: V3ExcItem): string {
  if (it.type === "decliningSku") return `declining:${it.name}`
  if (it.type === "behindCohort") return `cohort:${it.key}:${it.label}`
  return `occasion:${it.name}`
}

function excSeverity(it: V3ExcItem): ActionSeverity {
  // Below what the forecast allows is more than ordinary ups and downs; the
  // biggest fall that is still inside them is worth a look.
  if (it.type === "decliningSku") return it.outside ? "act_today" : "needs_look"
  if (it.type === "behindCohort") return "needs_look"
  return "worth_knowing"
}

function excImpact(it: V3ExcItem): number {
  if (it.type === "decliningSku") return it.s30
  if (it.type === "opportunity") return it.fwdTotal
  // A cohort curve has no rupee dimension on this board; it sorts last in its
  // band rather than being given an invented one.
  return 0
}

/** "How we measured" — one plain line (§0.2). */
function excContext(it: V3ExcItem): string | undefined {
  if (it.type === "decliningSku") {
    const w = (it.velKey && WINDOW_WORDS[it.velKey]) || WINDOW_WORDS.d30
    return it.outside
      ? `How we measured: ${w.now} against ${w.before} · on the list because sales are below what we forecast for it`
      : `How we measured: ${w.now} against ${w.before} · on the list as the biggest fall in sales value in the catalogue`
  }
  if (it.type === "behindCohort") {
    return `How we measured: ${it.n} products launched ${it.label} · share with a first sale within ${milestoneDays(it.key)}, against every launch in the catalogue`
  }
  return coveredDays(it) < it.windowDays
    ? `How we measured: the forecast reaches ${coveredDays(it)} of the occasion's ${it.windowDays} days`
    : `How we measured: the forecast for the occasion's ${it.windowDays} days`
}

export function excDrivers(it: V3ExcItem, copy: { noStores: boolean } = { noStores: false }): ActionDriver[] {
  if (it.type === "decliningSku") {
    const before = priorSales(it)
    const rows: ActionDriver[] = [
      { label: "Sales, last 30 days", value: inr(it.s30), unit: "now" },
      ...(before != null ? [{ label: "Sales, the 30 days before", value: inr(before), unit: "before" }] : []),
      { label: "Change", value: signed(it.vel), unit: it.velKey ? WINDOW_WORDS[it.velKey].now : "recent" },
      { label: copy.noStores ? "Share of all sales" : "Share of all store sales", value: pct(it.contrib, 1).replace("+", ""), unit: "last 30 days" },
    ]
    const top = movedTo(it)
    if (top) rows.push({ label: `${top.shortName}, last 30 days`, value: inr(top.s30), unit: `was ${inr(top.s30Prior)}` })
    return rows
  }
  if (it.type === "behindCohort") {
    const days = milestoneDays(it.key)
    return [
      { label: `First sale within ${days}`, value: pct(it.val, 0).replace("+", ""), unit: "these products" },
      { label: "Usually", value: pct(it.base, 0).replace("+", ""), unit: "every launch" },
      { label: "Behind by", value: points(it.gap) },
      { label: "Products", value: String(it.n), unit: "launched together" },
    ]
  }
  return [
    {
      label: coveredDays(it) < it.windowDays ? `Forecast, first ${coveredDays(it)} of ${it.windowDays} days` : `Forecast, ${it.windowDays} days`,
      value: inr(it.fwdTotal),
    },
    { label: `Against the last ${coveredDays(it)} days`, value: signed(it.vsRecent) },
    { label: "Last year, against a normal period", value: signed(it.up) },
  ]
}

/**
 * The "why" paragraph — why the card is here, in plain words (§0, §5.1: the
 * basis, never a cause).
 */
function excWhy(it: V3ExcItem): string {
  if (it.type === "decliningSku") {
    return it.outside
      ? `Sales over the last 30 days are below the range our forecast allows for this product, so this is more than its usual ups and downs.`
      : `Sales are still within the range our forecast allows for this product. It is on this list because no other product lost as much sales value.`
  }
  if (it.type === "behindCohort") {
    return `Each product is measured from its own launch day, so products launched on different dates are compared fairly. A late first sale often means a product is hard to find or not yet in stock.`
  }
  const lead = it.worked === "no clear signal" ? "Last year no single category led this occasion." : `Last year ${leadCategory(it.worked)} led this occasion.`
  return `${lead} The occasion moves each year, so we compare the forecast with the days just gone, not with the same dates last year.`
}

export function useProductCatalogueActions(enabled = true): { items: BoardActionItem[]; isLoading: boolean; isError: boolean; error?: unknown } {
  const q = useV3ProductExceptions(enabled)
  const copy = useBrandCopyConditions()
  // Insight ledger (HANDOFF §17) — see inventory-aging.ts for the stance.
  const insights = useActionInsights(SLUG)
  const items = (q.data?.items ?? []).map((it): BoardActionItem => {
    const { headline, detail, action } = excText(it, copy)
    return {
      id: excId(it),
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: TILE,
      severity: excSeverity(it),
      impactRupees: excImpact(it),
      title: headline,
      body: detail,
      action,
      contextLine: excContext(it),
      why: excWhy(it),
      drivers: excDrivers(it, copy),
    }
  })
  return {
    items: applyInsights(items, insights.data?.rows, { slug: SLUG, title: TITLE }),
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
  }
}
