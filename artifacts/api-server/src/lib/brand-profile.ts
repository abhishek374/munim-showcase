/**
 * The brand this Munim instance serves — one accessor, `getBrand()`.
 *
 * Contract: d2c-analytics-agent `.agents/specs/munim-brand-contract.md` §1-§2.
 * `MUNIM_BRAND_DIR` names ONE brand folder:
 *
 *   brand.json             identity, branding, timezone, stores
 *   semantic_overlay.json  brand gotchas / sample questions / metric overrides / column values
 *   business_context.md    who the business is (framing only, never numbers)
 *   business_targets.json  OPTIONAL — the brand's own thresholds, keyed like
 *                          business-targets.generated.ts (not yet in the contract)
 *   capabilities.json      read by the capability-gating module, not here
 *   v3/                    read by the data service, not here
 *
 * Unset = LEGACY (the live PilotStore POS deployment): `getBrand()` returns null
 * and every caller keeps its old behaviour byte for byte.
 *
 * P2 (multi-brand): the brand is a per-request choice — `getBrand()` returns
 * the folder of the request's brand (lib/brand-context.ts: the signed-in
 * user's brand, carried by an AsyncLocalStorage), null for the demo. Each
 * brand's folder is read once and cached until its state is reset (POST
 * /api/brand/refresh, or LRU eviction in brand-context.ts).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { salesChannelModel, type ChannelStore, type SalesChannelModel } from "@workspace/board-grammar";
import { brandDirFor, currentBrandId, isValidBrandId, noteOutsideContext, singleBrandMisconfigured, DEMO_BRAND_ID, onBrandReset, resetAllBrandState, resetBrandState, RESERVED_BRAND_IDS } from "./brand-context.js";

export interface BrandStore {
  id: string;
  name: string;
  /** "physical" | "online" | … — only "physical" stocks inventory. */
  type: string;
  [extra: string]: unknown;
}

export interface BrandJson {
  version: number;
  brand_id: string;
  display_name: string;
  short_name: string;
  description?: string | null;
  logo_url?: string | null;
  currency?: string;
  timezone?: string;
  source?: string;
  shop_domain?: string | null;
  stores: BrandStore[];
  /**
   * The brand's REVIEWED preset questions (d2c `models/munim/presets.reviewed.json`,
   * written into brand.json by d2c's exporter, so a refresh delivers it): only
   * questions an Ask eval judged EXACT. When present, preset-questions.ts shows
   * these on the data-question surfaces and nothing generated.
   */
  reviewed_questions?: ReviewedQuestion[];
}

/** One reviewed preset (d2c presets.reviewed.json entry). */
export interface ReviewedQuestion {
  question: string;
  /** PresetSurface names it may appear on ("landing", "board", "tour", "whatsapp"). */
  surfaces: string[];
  /** The eval evidence: run id, bank question id, the judge's verdict. */
  eval?: { run?: string; id?: string; verdict?: string; score?: number };
  reviewed_by?: string;
  reviewed_at?: string;
  /** The judged wording, when the shown one was reworded from it. */
  original?: string;
}

export interface MetricOverride {
  /** Contract name for the metric's prose; lands on MetricDef.formulaDescription. */
  description?: string;
  displayName?: string;
  formulaDescription?: string;
  baselineRule?: string;
  gotchas?: string[];
}

export interface SemanticOverlay {
  version: number;
  gotchas?: string[];
  sample_questions?: string[];
  /** Reviewed presets placed by hand in the overlay; brand.json's list wins (see BrandJson). */
  reviewed_questions?: ReviewedQuestion[];
  /** Keyed "<semantic table>.<metric>"; never adds a metric that is not in the base. */
  metric_overrides?: Record<string, MetricOverride>;
  /** Keyed "<real table>.<column>", the same keys as column-values.generated.ts. */
  column_values?: Record<string, string[]>;
  /**
   * Keyed "<real table>.<column>": what people say → the value(s) the column
   * stores ({"instagram": ["ig"]}). Merged with value-aliases.ts's base groups
   * when value discovery finds no confident match.
   */
  value_aliases?: Record<string, Record<string, string[]>>;
  /**
   * Keyed "<real table>.<column>": stored value → row count, written with
   * column_values by the value dictionary (d2c exporter
   * munim_context/value_dictionary.py, or Munim scripts/build_value_dictionary.py).
   */
  column_value_counts?: Record<string, Record<string, number>>;
  /**
   * The brand's own synonyms, never rewritten by a refresh; value_aliases is
   * regenerated as the spelling clusters + curated synonyms + these.
   */
  value_aliases_curated?: Record<string, Record<string, string[]>>;
  /**
   * The brand's own overrides of a standard column (4-Oct-2026): keyed
   * "<real table>.<column>" (dim_sku.category_std, dim_sku.sku_family); `by`
   * names the source column the mapping reads and `map` its value → the
   * standard value. Written only by a person approving a request
   * (docs/features/ask.md), never by a refresh; read by the data service's
   * derived build (derived_facts.build_dim_sku).
   */
  dimension_mappings?: Record<string, { by: string; map: Record<string, string>; note?: string }>;
}

export interface LoadedBrand {
  dir: string;
  brand: BrandJson;
  overlay: SemanticOverlay | null;
  /** ISO date the overlay file was written — the column values' staleness marker. */
  overlayAsOf: string;
  businessContext: string | null;
  /** Raw business_targets.json entries, or null when the brand ships none. */
  targets: Record<string, Record<string, unknown>> | null;
  /** For the capability-gating module (owned elsewhere). May not exist. */
  capabilitiesPath: string;
}

/** brand id → its loaded folder. */
const cache = new Map<string, LoadedBrand>();
onBrandReset((id) => cache.delete(id));

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`MUNIM_BRAND_DIR: ${file} is not valid JSON (${(e as Error).message})`);
  }
}

function loadBrand(dir: string): LoadedBrand {
  const brandFile = path.join(dir, "brand.json");
  if (!existsSync(brandFile)) throw new Error(`MUNIM_BRAND_DIR=${dir} has no brand.json`);
  const brand = readJson(brandFile) as BrandJson;
  if (!brand || typeof brand !== "object" || !brand.brand_id || !brand.display_name) {
    throw new Error(`${brandFile} must carry brand_id and display_name`);
  }
  if (!isUsableBrandId(brand.brand_id)) {
    throw new Error(`${brandFile}: brand_id ${JSON.stringify(brand.brand_id)} is not usable (letters, digits, _ and -; not "default" or "demo")`);
  }
  if (!Array.isArray(brand.stores) || !brand.stores.every((s) => s && typeof s.id === "string")) {
    throw new Error(`${brandFile}: stores must be a list of objects with an id`);
  }
  brand.short_name ||= brand.display_name;

  const overlayFile = path.join(dir, "semantic_overlay.json");
  const overlay = existsSync(overlayFile) ? (readJson(overlayFile) as SemanticOverlay) : null;
  const overlayAsOf = overlay ? statSync(overlayFile).mtime.toISOString().slice(0, 10) : "";

  const contextFile = path.join(dir, "business_context.md");
  const businessContext = existsSync(contextFile) ? readFileSync(contextFile, "utf8").trim() || null : null;

  const targetsFile = path.join(dir, "business_targets.json");
  const targets = existsSync(targetsFile) ? (readJson(targetsFile) as Record<string, Record<string, unknown>>) : null;

  return {
    dir,
    brand,
    overlay,
    overlayAsOf,
    businessContext,
    targets,
    capabilitiesPath: path.join(dir, "capabilities.json"),
  };
}

/** The current request's brand folder, or null for the demo (legacy). */
export function getBrand(): LoadedBrand | null {
  noteOutsideContext();
  // A misconfigured MUNIM_BRAND_DIR fails loud (P1 behaviour), never the demo.
  const bad = singleBrandMisconfigured();
  if (bad) return loadBrand(bad);
  return getBrandById(currentBrandId());
}

/** A named brand's folder, or null for the demo. Throws for an id this deployment does not hold. */
export function getBrandById(id: string): LoadedBrand | null {
  if (id === DEMO_BRAND_ID) return null;
  let b = cache.get(id);
  if (!b) {
    const dir = brandDirFor(id);
    if (!dir) throw new Error(`unknown brand ${JSON.stringify(id)}: no folder for it on this deployment`);
    b = loadBrand(dir);
    if (b.brand.brand_id !== id) throw new Error(`${dir}/brand.json names ${b.brand.brand_id}, not ${id}`);
    cache.set(id, b);
  }
  return b;
}

/**
 * Forget a brand's folder AND every per-brand value derived from it (its
 * semantic layer, prompts, graphs, caches — brand-context.ts), so changed
 * files are re-read. No id: every brand (tests, a changed env var).
 */
export function resetBrandCache(id?: string): void {
  if (id) {
    resetBrandState(id);
    cache.delete(id);
  } else {
    resetAllBrandState();
    cache.clear();
  }
}

/**
 * "Acme Gifts (online gifting brand)" — how prompts name the business for a
 * loaded brand. Callers keep their legacy literal when getBrand() is null.
 */
export function describeBrand(b: LoadedBrand): string {
  const d = b.brand.description?.trim();
  return d ? `${b.brand.display_name} (${d})` : b.brand.display_name;
}

/** The legacy board clock: PilotStore's synthetic latest day is played back as "today", cut at 16:00. */
export const LEGACY_NOW_HOUR = 16;

/**
 * The hourly boards' "as of" hour: the fixed 16 in legacy mode (the demo
 * fixtures and the materialization warm-list are keyed on it), the brand's
 * REAL wall-clock hour (0–23, its timezone) otherwise. It used to be clamped to
 * the retail trading hours 10–21, so a brand selling round the clock read
 * "by 21:00" all night (PilotStore board test, 2-Oct-2026). The data service's
 * `brand.now_hour` makes the same call.
 */
export function boardNowHour(now: Date = new Date()): number {
  const b = getBrand();
  if (!b) return LEGACY_NOW_HOUR;
  const h = Number(
    new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: b.brand.timezone || "Asia/Kolkata" }).format(now),
  );
  return Number.isFinite(h) ? h % 24 : LEGACY_NOW_HOUR;
}

/** What `GET /api/brand` serves: null in legacy mode. */
export interface PublicBrand {
  brandId: string;
  displayName: string;
  shortName: string;
  description: string | null;
  logoUrl: string | null;
  storeCount: number;
  /** brand.json `source` ("shopify" …) — names the only channel in the single-channel note. */
  source: string | null;
}

export function publicBrand(): PublicBrand | null {
  const b = getBrand();
  if (!b) return null;
  return {
    brandId: b.brand.brand_id,
    displayName: b.brand.display_name,
    shortName: b.brand.short_name,
    description: b.brand.description ?? null,
    logoUrl: b.brand.logo_url ?? null,
    storeCount: b.brand.stores.length,
    source: b.brand.source ?? null,
  };
}

/**
 * The origin of the d2c control plane — where a brand user's Settings,
 * Business profile, Sources and People live — or null when none is set.
 * `CONTROL_PLANE_URL` first; else the origin of `MUNIM_D2C_URL` (the SSO
 * failure page's "back to d2c" link). The SSO token's `iss` is the fixed
 * string "munim-d2c" (brand contract §3), not a URL, so it cannot name the
 * origin. Only http(s) URLs count; anything else is ignored.
 */
export function controlPlaneOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of ["CONTROL_PLANE_URL", "MUNIM_D2C_URL"]) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch {
      /* not a URL: try the next */
    }
  }
  return null;
}

/**
 * The brand's channel model (docs/features/boards.md, "Channels"): from the
 * stores a payload says carry sales when it has them, else from brand.json's
 * `stores`. Null in legacy mode — callers keep their legacy channels.
 */
export function brandChannelModel(stores?: ChannelStore[] | null): SalesChannelModel | null {
  const b = getBrand();
  if (!b) return null;
  const list: ChannelStore[] =
    stores && stores.length
      ? stores
      : b.brand.stores.map((s) => ({ storeId: s.id, storeName: s.name, storeType: s.type }));
  return salesChannelModel(list, { source: b.brand.source ?? null });
}


// ── Tenant keys (brand isolation) ─────────────────────────────────────────────
// Dev and prod share one database. The demo's rows are client_id 'default' and
// its keys are un-namespaced; a REAL brand always writes and reads its own id
// ('default' is only ever the demo), and its snapshot / job / ledger keys carry
// `brand:<id>:`. A brand id is restricted to [A-Za-z0-9_-] and may not be
// "default" or "demo", so it is safe to inline as a SQL literal.

// The brand-id rules and the client_id live in ONE place, lib/brand-context.ts
// (isValidBrandId, RESERVED_BRAND_IDS, brandClientId): this file used to carry
// its own copies, which could drift (parity review, 6-Oct-2026).

export function isUsableBrandId(id: unknown): id is string {
  return isValidBrandId(id) && !RESERVED_BRAND_IDS.has(id);
}

/** `brand:<id>:` for a brand, "" for the demo — every snapshot, job and ledger key starts with it. */
export function brandKeyPrefix(): string {
  const b = getBrand();
  return b ? `brand:${b.brand.brand_id}:` : "";
}
