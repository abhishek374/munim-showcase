/**
 * The brand's capabilities — what its data can feed.
 *
 * Reads `$MUNIM_BRAND_DIR/capabilities.json` (d2c brand contract §1, written
 * by d2c's exporter). Unset env, or no file in the folder, means LEGACY: this
 * returns null and every gate in the app lets everything through, exactly as
 * before brand folders existed. Live Munim runs this way.
 *
 * Kept in its own file so the brand loader (`getBrand()`, owned by the
 * munim-brand workstream) can later expose it as `getBrand().capabilities`
 * without this module or its callers changing: callers only ever use
 * `getCapabilities()` / `isMetricAvailable()`.
 *
 * Cached per BRAND (multi-brand, lib/brand-context.ts: the request's brand)
 * and re-read when the file changes (size or mtime): a d2c refresh replaces
 * capabilities.json (its `freshness` above all), and POST /api/brand/refresh
 * also drops that brand's entry outright. The demo has no folder, so null.
 *
 * A file that exists but cannot be read or parsed is logged as an error and
 * treated as legacy. Treating it as "nothing available" would hide every
 * board; a loud log plus today's behaviour is the safer failure for a live
 * deployment, and the exporter's contract test is where a bad file is caught.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getBrand } from "./brand-profile.js";
import {
  isMetricAvailableIn,
  metricUnblockerIn,
  type BrandCapabilities,
  type MetricCapability,
} from "@workspace/board-grammar";
import { logger } from "./logger.js";
import { plainUnblocker } from "./unblocker-words.js";
import { currentBrandId, noteOutsideContext, onBrandReset } from "./brand-context.js";

export type { BrandCapabilities } from "@workspace/board-grammar";

/** brand id → its capabilities as last read. */
const cached = new Map<string, { caps: BrandCapabilities | null; sig: string | null }>();
/** Tests: one value for every brand. */
let pinned: { caps: BrandCapabilities | null } | null = null;
onBrandReset((id) => cached.delete(id));

/** size:mtime of the file, or null when absent — what "the file changed" means. */
function fileSig(): string | null {
  const path = capabilitiesPath();
  if (!path) return null;
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

function isStatus(v: unknown): v is MetricCapability["status"] {
  return v === "yes" || v === "partial" || v === "no";
}

/** Parse and minimally validate a capabilities.json body. Throws on a shape that is not the contract's. */
export function parseCapabilities(raw: unknown): BrandCapabilities {
  if (!raw || typeof raw !== "object") throw new Error("capabilities.json is not an object");
  const o = raw as Record<string, unknown>;
  const metricsIn = o["metrics"];
  if (!metricsIn || typeof metricsIn !== "object") throw new Error("capabilities.json has no `metrics` object");
  const metrics: Record<string, MetricCapability> = {};
  for (const [key, v] of Object.entries(metricsIn as Record<string, unknown>)) {
    const status = (v as { status?: unknown } | null)?.status;
    if (!isStatus(status)) throw new Error(`capabilities.json: metric ${key} has status ${String(status)}`);
    const unblocker = (v as { unblocker?: unknown }).unblocker;
    // plainUnblocker: the exporter's source codes ("[PIX]") never reach an owner.
    metrics[key] = typeof unblocker === "string" && unblocker.trim() ? { status, unblocker: plainUnblocker(unblocker.trim()) } : { status };
    // the exporter's caveat (batch-2: GoKwik-refunded orders) — kept for the answer's returns line
    const note = (v as { note?: unknown }).note;
    if (typeof note === "string" && note.trim()) metrics[key]!.note = note.trim();
    // batch-3: the day the note starts to hold (d2c exporter: the first GoKwik-gateway order / GoKwik-tagged return)
    const since = (v as { since?: unknown }).since;
    if (typeof since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(since)) metrics[key]!.since = since;
  }
  const flagsIn = (o["flags"] && typeof o["flags"] === "object" ? o["flags"] : {}) as Record<string, unknown>;
  const flags = Object.fromEntries(Object.entries(flagsIn).filter(([, v]) => typeof v === "boolean")) as BrandCapabilities["flags"];
  const tablesIn = (o["tables"] && typeof o["tables"] === "object" ? o["tables"] : {}) as Record<string, unknown>;
  const tables = Object.fromEntries(Object.entries(tablesIn).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>;
  return {
    version: typeof o["version"] === "number" ? o["version"] : 1,
    brand_id: typeof o["brand_id"] === "string" ? o["brand_id"] : "",
    generated_at: typeof o["generated_at"] === "string" ? o["generated_at"] : undefined,
    flags,
    cost_coverage: typeof o["cost_coverage"] === "number" ? o["cost_coverage"] : undefined,
    history_days: typeof o["history_days"] === "number" ? o["history_days"] : undefined,
    tables,
    metrics,
  };
}

/**
 * Where the file would be, or null when no brand folder is configured. For
 * this process it is the brand loader's own `getBrand().capabilitiesPath`
 * (lib/brand-profile.ts), so there is one reader of MUNIM_BRAND_DIR; an
 * explicit `env` (tests) resolves the folder directly.
 */
export function capabilitiesPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env === process.env) return getBrand()?.capabilitiesPath ?? null;
  const dir = env["MUNIM_BRAND_DIR"]?.trim();
  return dir ? join(dir, "capabilities.json") : null;
}

/** Load from disk, uncached. Null = legacy. */
export function loadCapabilitiesFromDisk(env: NodeJS.ProcessEnv = process.env): BrandCapabilities | null {
  const path = capabilitiesPath(env);
  if (!path || !existsSync(path)) return null;
  try {
    const caps = parseCapabilities(JSON.parse(readFileSync(path, "utf8")));
    const counts = { yes: 0, partial: 0, no: 0 };
    for (const m of Object.values(caps.metrics)) counts[m.status] += 1;
    logger.info({ path, brandId: caps.brand_id, ...counts }, "capabilities: brand capabilities loaded — gating on");
    return caps;
  } catch (err) {
    logger.error({ err, path }, "capabilities: capabilities.json unreadable — running in legacy mode (nothing hidden)");
    return null;
  }
}

/** The brand's capabilities, or null in legacy mode (no MUNIM_BRAND_DIR / no file). */
export function getCapabilities(): BrandCapabilities | null {
  if (pinned) return pinned.caps;
  noteOutsideContext();
  const id = currentBrandId();
  const sig = fileSig();
  let hit = cached.get(id);
  if (!hit || hit.sig !== sig) {
    hit = { caps: loadCapabilitiesFromDisk(), sig };
    cached.set(id, hit);
  }
  return hit.caps;
}

/** Drop the cache (one brand, or all): the next read goes to disk (POST /api/brand/refresh). */
export function resetCapabilitiesCache(brandId?: string): void {
  if (brandId) cached.delete(brandId);
  else cached.clear();
}

/** True when the brand's data feeds this `table.metric` (yes / partial). Always true in legacy mode. */
export function isMetricAvailable(key: string): boolean {
  return isMetricAvailableIn(getCapabilities(), key);
}

/** The contract's unblocker for an unavailable metric ("Stock counts are not reliable"), else null. */
export function metricUnblocker(key: string): string | null {
  return metricUnblockerIn(getCapabilities(), key);
}

/**
 * Tests only: pin the capabilities (an object, or null for legacy), or pass
 * `undefined` to drop the pin and re-read from the environment on next use.
 */
export function _setCapabilitiesForTest(caps: BrandCapabilities | null | undefined): void {
  pinned = caps === undefined ? null : { caps };
  cached.clear();
}
