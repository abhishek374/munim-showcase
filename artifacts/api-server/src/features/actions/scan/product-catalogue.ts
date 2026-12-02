/**
 * Server-side flagging for Product Catalogue (`product-catalogue:exceptions`).
 *
 * Same stance as scan/inventory-aging.ts: the id / severity / impact rules
 * mirror the client provider (web features/actions/providers/
 * product-catalogue.ts) and read the same materialized snapshot.
 *
 * Investigation targets (2-Oct-2026 — until then none was attached and every
 * product item answered "nothing investigable"): the declining SKU
 * investigates its own daily net sales on `sales_sku_day` (`skuTarget`), and a
 * cohort behind the curve investigates its members' net sales together
 * (`cohortTarget`). The occasion note is a calendar read with no entity
 * metric and stays lifecycle-only.
 *
 * The declining SKU still names a real-world entity (§18.3): the data
 * service's additive `skuId` (product.py) keys it, so the same SKU flagged
 * by Inventory & Cash lands on the same ledger row — and that row's
 * investigation, if the other provider's item carries one.
 */
import { cohortTarget, skuTarget } from "../investigation-target.js";
import { changeWords } from "@workspace/board-grammar";
import { inr, pct } from "../format.js";
import type { CardFigure } from "../types.js";
import type { ActionSeverity, FlaggedEntity, InvestigationTarget, ScannedActionItem } from "../types.js";

export const PRODUCT_CATALOGUE = { slug: "product-catalogue", title: "Product Catalogue", tile: "product-catalogue:exceptions" } as const;

type Listing = { name: string; shortName: string; s30: number; s30Prior: number };
export type ExcItem =
  | {
      type: "decliningSku"; name: string; skuId?: string; outside: boolean; s30: number; vel?: number | null; velKey?: string | null; shortName?: string; s30Prior?: number
      contrib?: number; family?: { listings: number; s30: number; s30Prior: number; top: Listing }
    }
  | { type: "behindCohort"; label: string; key: string; skuIds?: string[]; cohortDate?: string; n?: number; val?: number; base?: number; gap?: number }
  | { type: "opportunity"; name: string; fwdTotal: number; daysOut: number; windowDays: number; fwdDays?: number; vsRecent?: number | null; up?: number | null };

/** Only the declining SKU is a thing; a cohort curve and an occasion note are not entities. */
export function entityOf(it: ExcItem): FlaggedEntity | null {
  if (it.type !== "decliningSku") return null;
  return { kind: "sku", id: it.skuId ?? `name:${it.name}`, label: it.name };
}

export function itemIdOf(it: ExcItem): string {
  if (it.type === "decliningSku") return `declining:${it.name}`;
  if (it.type === "behindCohort") return `cohort:${it.key}:${it.label}`;
  return `occasion:${it.name}`;
}

export function severityOf(it: ExcItem): ActionSeverity {
  if (it.type === "decliningSku") return it.outside ? "act_today" : "needs_look";
  if (it.type === "behindCohort") return "needs_look";
  return "worth_knowing";
}

export function impactOf(it: ExcItem): number {
  if (it.type === "decliningSku") return it.s30;
  if (it.type === "opportunity") return it.fwdTotal;
  return 0;
}

/** The headline only — the collapsed copy stays the client provider's. */
export function titleOf(it: ExcItem): string {
  // The card's own headline (web providers/product-catalogue.ts excText),
  // plain-language voice of ACTIONS-RENDERING-GUIDELINES.md §0.
  if (it.type === "decliningSku") {
    const name = it.shortName || it.name;
    const before = it.s30Prior ?? (it.velKey === "d30" && it.vel != null && it.vel > -100 ? it.s30 / (1 + it.vel / 100) : null);
    const words = changeWords(it.s30, before);
    return words ? `${name} is selling ${words}` : `${name}'s sales are falling`;
  }
  if (it.type === "behindCohort") return `Products launched ${it.label} are slow to make their first sale`;
  return `${it.name} is ${it.daysOut} days away`;
}

/** The 30 days before, in rupees — sent by the data service, or plain arithmetic from the 30-day sales-value change. */
function priorSales(it: Extract<ExcItem, { type: "decliningSku" }>): number | null {
  if (it.s30Prior != null) return it.s30Prior;
  return it.velKey === "d30" && it.vel != null && it.vel > -100 ? it.s30 / (1 + it.vel / 100) : null;
}

/** The card's own figures (web providers/product-catalogue.ts excText / excDrivers), for a board read. */
export function figuresOf(it: ExcItem): CardFigure[] {
  const unsigned = (v: number | null | undefined, d = 1) => pct(v ?? null, d).replace("+", "");
  if (it.type === "decliningSku") {
    const before = priorSales(it);
    const out: CardFigure[] = [{ label: "Sales, last 30 days", value: inr(it.s30) }];
    if (before != null) out.push({ label: "Sales, the 30 days before", value: inr(before) });
    if (it.vel != null) out.push({ label: "Change in sales", value: pct(it.vel) });
    if (it.contrib != null) out.push({ label: "Share of all sales, last 30 days", value: unsigned(it.contrib) });
    const top = it.family?.top;
    if (top && top.s30 > top.s30Prior) {
      out.push({ label: `${top.shortName}, last 30 days`, value: `${inr(top.s30)} (the 30 days before: ${inr(top.s30Prior)})` });
      if (before != null) {
        out.push({
          label: `All ${it.family!.listings + 1} listings of this product, last 30 days`,
          value: `${inr(it.s30 + it.family!.s30)} (the 30 days before: ${inr(before + it.family!.s30Prior)})`,
        });
      }
    }
    return out;
  }
  if (it.type === "behindCohort") {
    const days = Number(it.key.replace(/\D/g, ""));
    const out: CardFigure[] = [];
    if (it.n != null) out.push({ label: "Products launched together", value: String(it.n) });
    if (it.val != null) out.push({ label: `Sold at least once within ${days} days of launch`, value: unsigned(it.val, 0) });
    if (it.base != null) out.push({ label: "Usually, for every launch", value: unsigned(it.base, 0) });
    return out;
  }
  const covered = it.fwdDays != null && it.fwdDays < it.windowDays ? it.fwdDays : it.windowDays;
  const out: CardFigure[] = [{ label: `Forecast, ${covered < it.windowDays ? `first ${covered} of ${it.windowDays}` : `all ${it.windowDays}`} days of the occasion`, value: inr(it.fwdTotal) }];
  if (it.vsRecent != null && it.vsRecent > -100) out.push({ label: `Actual sales, the last ${covered} days`, value: inr(it.fwdTotal / (1 + it.vsRecent / 100)) });
  if (it.up != null) out.push({ label: "Last year, sales during the occasion against a normal period", value: pct(it.up) });
  return out;
}

/**
 * What an item investigates. `latest` is the snapshot's own last day (the
 * cohort's age is measured to it, never to the clock). A snapshot from before
 * `skuId` / `skuIds` existed gets no target rather than a name-keyed guess.
 */
export function targetOf(it: ExcItem, latest?: string): InvestigationTarget | null {
  if (it.type === "decliningSku") return it.skuId ? skuTarget(it.skuId, it.name) : null;
  if (it.type === "behindCohort") return latest ? cohortTarget(it.label, it.skuIds, it.cohortDate, latest) : null;
  return null;
}

export function translate(items: ExcItem[], latest?: string): ScannedActionItem[] {
  return items.map((it) => ({
    boardSlug: PRODUCT_CATALOGUE.slug,
    boardTitle: PRODUCT_CATALOGUE.title,
    sourceTileKey: PRODUCT_CATALOGUE.tile,
    itemId: itemIdOf(it),
    severity: severityOf(it),
    impactRupees: impactOf(it),
    title: titleOf(it),
    entity: entityOf(it),
    target: targetOf(it, latest),
    figures: figuresOf(it),
  }));
}

export async function scanProductCatalogue(): Promise<ScannedActionItem[]> {
  // Loaded here, not at module top — see scan/inventory-aging.ts.
  const { boardEndpointJson } = await import("./snapshot.js");
  const data = await boardEndpointJson<{ latest?: string; items?: ExcItem[] }>("product/exceptions", "");
  return translate(data.items ?? [], data.latest);
}
