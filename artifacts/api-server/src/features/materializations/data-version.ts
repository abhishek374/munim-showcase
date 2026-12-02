/**
 * Data-version metadata from the Python Data Service.
 *
 * GET /data/version returns { dataVersion, businessDate, computedAt } where
 * dataVersion is a deterministic hash of source file sizes + nanosecond mtimes
 * (computed without loading frames). This module caches the response briefly
 * and exposes it for the proxy and worker.
 */
import { logger } from "../../lib/logger.js";
import { freshnessFrom, setFreshness, type Freshness } from "../../lib/freshness.js";
import { currentBrandId, onBrandReset } from "../../lib/brand-context.js";

const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";

export interface DataVersionInfo {
  dataVersion: string;
  businessDate: string | null;
  computedAt: string;
  /** Brand freshness (d2c contract §1); absent/null in legacy mode. Recorded in lib/freshness.ts. */
  freshness?: Freshness | null;
}

// In-process cache with stale-while-revalidate.
//
// Fresh for FRESH_MS: every caller gets the cached value, no network. Between
// FRESH_MS and STALE_MAX_MS: callers still get the cached value immediately,
// and ONE background refresh runs (coalesced across concurrent callers). Only
// a cold process, or a value older than STALE_MAX_MS, waits on the data
// service. Before this, every board tab's status poll after 10 s of quiet
// waited up to 20 s on /data/version — with five tabs open that was the
// slowest request on the site (5-Sep-2026 readout).
//
// Per brand (multi-brand): each brand's data has its own version.
interface VersionState {
  cached: DataVersionInfo | null;
  cachedAt: number;
  inflight: Promise<DataVersionInfo> | null;
}
const states = new Map<string, VersionState>();
onBrandReset((id) => states.delete(id));
function st(): VersionState {
  const id = currentBrandId();
  let s = states.get(id);
  if (!s) states.set(id, (s = { cached: null, cachedAt: 0, inflight: null }));
  return s;
}
const FRESH_MS = 30_000;
const STALE_MAX_MS = 10 * 60_000;

async function fetchFromService(force: boolean): Promise<DataVersionInfo> {
  // 20 s timeout — production Data Service can be slow on cold start while
  // loading Parquet files for the first time after a fresh deployment.
  const r = await fetch(`${DATA_SVC}/data/version${force ? "?force=true" : ""}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) {
    throw new Error(`Data service returned ${r.status} for /data/version`);
  }
  const data = (await r.json()) as DataVersionInfo;
  data.freshness = freshnessFrom(data.freshness);
  setFreshness(data.freshness);
  const s = st();
  s.cached = data;
  s.cachedAt = Date.now();
  return data;
}

function refresh(force: boolean): Promise<DataVersionInfo> {
  const s = st();
  if (s.inflight) return s.inflight;
  s.inflight = fetchFromService(force).finally(() => {
    s.inflight = null;
  });
  return s.inflight;
}

export async function fetchDataVersion(force = false): Promise<DataVersionInfo> {
  const s = st();
  const age = Date.now() - s.cachedAt;
  if (!force && s.cached && age < FRESH_MS) return s.cached;
  if (!force && s.cached && age < STALE_MAX_MS) {
    // Serve stale, refresh once in the background.
    refresh(false).catch((err) => logger.warn({ err }, "Background data-version refresh failed"));
    return s.cached;
  }
  try {
    return await refresh(force);
  } catch (err) {
    logger.warn({ err }, "Failed to fetch data version");
    if (s.cached) return s.cached;
    throw err;
  }
}

/** Clear the in-process cache: one brand's (brand refresh), or every brand's (tests). */
export function clearDataVersionCache(brandId?: string): void {
  if (brandId) states.delete(brandId);
  else states.clear();
}
