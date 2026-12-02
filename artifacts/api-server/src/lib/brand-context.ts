/**
 * Which brand THIS request is for — multi-brand Munim (brand contract §2, P2).
 *
 * One deployment serves the demo (the legacy `data/v3` universe, no
 * capabilities.json — byte-for-byte today's Munim) and any number of brand
 * folders at once. The brand is chosen per request from the signed-in user
 * (users.brand_id, set by d2c sign-in), never from the request body or query,
 * and carried through every await by an AsyncLocalStorage. Every brand read in
 * the API server goes through `getBrand()` (brand-profile.ts), which asks
 * `currentBrandId()` here.
 *
 * Modes (env):
 *   legacy  — neither variable: only the demo exists.
 *   single  — MUNIM_BRAND_DIR=<one brand folder>: the P1 form, unchanged. Every
 *             user and every job is that brand.
 *   multi   — MUNIM_BRANDS_ROOT=<root>: brands are `<root>/<brand_id>/` folders
 *             holding a brand.json whose brand_id is the folder name, plus the
 *             demo. A user's brand is users.brand_id (null = demo). Code that
 *             runs outside a request (startup, schedulers) runs as the demo
 *             unless it wraps itself in `runWithBrand` — so a real brand's data
 *             is only ever read with that brand named explicitly.
 *
 * Per-brand state: anything computed from a brand (its semantic layer, prompts,
 * knowledge graph, caches of data-service answers) lives in `brandScoped(...)`
 * or `brandMap()`, never in a bare module variable. Those are keyed by brand id
 * and dropped together by `resetBrandState(id)` — on POST /api/brand/refresh
 * and when a brand is evicted (LRU, MUNIM_BRAND_CACHE_MAX, default 8 brands
 * besides the default one).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** The demo (legacy data/v3 universe). Never a folder name under MUNIM_BRANDS_ROOT. */
export const DEMO_BRAND_ID = "demo";

/** Header the API server sends the data service with every call (lib/data-service-fetch.ts). */
export const BRAND_HEADER = "x-munim-brand";

const BRAND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Ids no brand folder may take: the demo's own id and the demo's client_id. */
export const RESERVED_BRAND_IDS: ReadonlySet<string> = new Set([DEMO_BRAND_ID, "default"]);

export function isValidBrandId(id: unknown): id is string {
  return typeof id === "string" && BRAND_ID_RE.test(id);
}

export type BrandMode = "legacy" | "single" | "multi";

export function brandMode(env: NodeJS.ProcessEnv = process.env): BrandMode {
  if ((env["MUNIM_BRANDS_ROOT"] ?? "").trim()) return "multi";
  if ((env["MUNIM_BRAND_DIR"] ?? "").trim()) return "single";
  return "legacy";
}

// ── The single-brand folder's id (read from its brand.json once) ──────────────
let singleId: { dir: string; id: string | null } | null = null;

function singleBrandDir(): string | null {
  const d = (process.env["MUNIM_BRAND_DIR"] ?? "").trim();
  return d || null;
}

function idOfFolder(dir: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, "brand.json"), "utf8")) as { brand_id?: unknown };
    return isValidBrandId(raw?.brand_id) ? raw.brand_id : null;
  } catch {
    return null;
  }
}

/** Single-brand mode with a MUNIM_BRAND_DIR whose brand.json is missing or invalid (getBrand fails loud). */
export function singleBrandMisconfigured(): string | null {
  const dir = singleBrandDir();
  return dir && brandMode() === "single" && singleBrandId() === null ? dir : null;
}

function singleBrandId(): string | null {
  const dir = singleBrandDir();
  if (!dir) return null;
  if (!singleId || singleId.dir !== dir) singleId = { dir, id: idOfFolder(dir) };
  return singleId.id;
}

// ── The known brands (multi mode: the root's folders, re-listed every 30 s) ───
let listing: { root: string; at: number; ids: Map<string, string> } | null = null;
const LISTING_TTL_MS = 30_000;

function rootFolders(root: string): Map<string, string> {
  const out = new Map<string, string>();
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (RESERVED_BRAND_IDS.has(name) || !isValidBrandId(name)) continue;
    const dir = path.join(root, name);
    try {
      if (!statSync(dir).isDirectory() || !existsSync(path.join(dir, "brand.json"))) continue;
    } catch {
      continue;
    }
    // A folder is brand <name> only when its own brand.json says so: a copied
    // folder left under a new name must not serve another brand's identity.
    if (idOfFolder(dir) !== name) continue;
    out.set(name, dir);
  }
  return out;
}

function multiFolders(): Map<string, string> {
  const root = (process.env["MUNIM_BRANDS_ROOT"] ?? "").trim();
  if (!root) return new Map();
  const now = Date.now();
  if (!listing || listing.root !== root || now - listing.at > LISTING_TTL_MS) {
    listing = { root, at: now, ids: rootFolders(root) };
  }
  return listing.ids;
}

/** Forget the folder listing (a refresh may have added a brand). */
export function resetBrandListing(): void {
  listing = null;
  singleId = null;
}

/** Every brand this deployment can serve, demo first. */
export function knownBrandIds(): string[] {
  const mode = brandMode();
  if (mode === "legacy") return [DEMO_BRAND_ID];
  if (mode === "single") {
    const id = singleBrandId();
    return id ? [id] : [];
  }
  const ids = new Set<string>([DEMO_BRAND_ID, ...multiFolders().keys()]);
  const single = singleBrandId();
  if (single) ids.add(single);
  return [...ids];
}

export function isKnownBrand(id: string): boolean {
  return knownBrandIds().includes(id);
}

/** The folder of a brand, or null for the demo / an unknown id. */
export function brandDirFor(id: string): string | null {
  if (id === DEMO_BRAND_ID || !isValidBrandId(id)) return null;
  const mode = brandMode();
  const single = singleBrandId();
  if (single === id) return singleBrandDir();
  if (mode !== "multi") return null;
  const hit = multiFolders().get(id);
  if (hit) return hit;
  // A brand delivered since the last listing: look once more, now.
  listing = null;
  return multiFolders().get(id) ?? null;
}

/**
 * What code outside any request runs as: the single brand in single mode, the
 * demo otherwise. It is NOT what an unbranded user or a 'default' row means —
 * 'default' is only ever the demo (brandForUser, brandForClientId), so a
 * brand's data is never reached by falling back to a default.
 */
export function defaultBrandId(): string {
  if (brandMode() === "single") return singleBrandId() ?? DEMO_BRAND_ID;
  return DEMO_BRAND_ID;
}

// ── The request's brand ───────────────────────────────────────────────────────
interface BrandCtx {
  brandId: string;
}
const als = new AsyncLocalStorage<BrandCtx>();

/** The brand of the running request / job; the default brand outside one. */
export function currentBrandId(): string {
  return als.getStore()?.brandId ?? defaultBrandId();
}

/** True inside runWithBrand (a request or a job that named its brand). */
export function hasBrandContext(): boolean {
  return als.getStore() !== undefined;
}

/** Run `fn` (and everything it awaits) as brand `id`. */
export function runWithBrand<T>(id: string, fn: () => T): T {
  if (!isValidBrandId(id)) throw new Error(`runWithBrand: invalid brand id ${JSON.stringify(id)}`);
  touch(id);
  return als.run({ brandId: id }, fn);
}

/**
 * The brand a user's requests run as: their stored brand (users.brand_id ??
 * users.default_brand_id), and a user with neither is the DEMO's — never a
 * brand's. Null when this deployment does not hold that brand (a brand
 * deployment refuses an unbranded user; the demo refuses a brand's user) —
 * the caller refuses the request rather than guessing.
 */
export function brandForUser(userBrandId: string | null | undefined): string | null {
  const id = userBrandId?.trim() || DEMO_BRAND_ID;
  return isKnownBrand(id) ? id : null;
}

// ── Audit: brand state read outside any request (MUNIM_BRAND_AUDIT=1) ─────────
// A module that reads brand state at IMPORT (a top-level const built from
// SEMANTIC_LAYER, a prompt string with legacyOr()) freezes the default brand's
// answer for every brand. scripts/brand-import-audit.ts imports the app with
// this on and prints every such read with its stack.
const auditStacks: string[] = [];
export function noteOutsideContext(): void {
  if (process.env["MUNIM_BRAND_AUDIT"] !== "1" || als.getStore() !== undefined) return;
  auditStacks.push(new Error("brand state read outside a brand context").stack ?? "");
}
export function brandAuditStacks(): string[] {
  return auditStacks;
}

// ── Per-brand state ───────────────────────────────────────────────────────────
const scopedMaps = new Set<Map<string, unknown>>();
const resetHooks = new Set<(id: string) => void>();
const lastUsed = new Map<string, number>();

function cacheMax(): number {
  const n = Number(process.env["MUNIM_BRAND_CACHE_MAX"] ?? "");
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 8;
}

/** Mark a brand used; evict the least recently used one past the cap. */
function touch(id: string): void {
  lastUsed.delete(id);
  lastUsed.set(id, Date.now());
  const keep = defaultBrandId();
  const max = cacheMax();
  const candidates = [...lastUsed.keys()].filter((b) => b !== keep && b !== DEMO_BRAND_ID);
  while (candidates.length > max) {
    const victim = candidates.shift()!;
    if (victim === id) continue;
    lastUsed.delete(victim);
    resetBrandState(victim);
  }
}

/**
 * A value computed once per brand (lazily, on first use inside that brand) —
 * a semantic layer, a prompt block, a graph. `scoped()` returns the current
 * brand's value.
 */
export function brandScoped<T>(init: (brandId: string) => T): () => T {
  const values = new Map<string, T>();
  scopedMaps.add(values as Map<string, unknown>);
  return () => {
    noteOutsideContext();
    const id = currentBrandId();
    if (values.has(id)) return values.get(id)!;
    const v = init(id);
    values.set(id, v);
    return v;
  };
}

/**
 * Mutable per-brand state: `state()` returns the current brand's own object,
 * created by `init` on first use. For module caches (`let cache = …`) that
 * must not be shared between brands.
 */
export const brandState = brandScoped;

/**
 * An object whose every property read goes to the current brand's own
 * instance — for exported objects many modules import by name
 * (SEMANTIC_LAYER, COLUMN_VALUES). Reads, `in`, keys, iteration and writes all
 * forward. `init` runs once per brand.
 */
export function brandProxy<T extends object>(init: (brandId: string) => T, shape: T = {} as T): T {
  const get = brandScoped(init);
  return new Proxy(shape, {
    get: (_t, k) => {
      const real = get() as Record<PropertyKey, unknown>;
      const v = Reflect.get(real, k, real);
      // Methods run on the real instance (Map/Set/Array internals do not work through a Proxy).
      return typeof v === "function" ? (v as Function).bind(real) : v;
    },
    set: (_t, k, v) => Reflect.set(get(), k, v),
    has: (_t, k) => Reflect.has(get(), k),
    ownKeys: () => Reflect.ownKeys(get()),
    getOwnPropertyDescriptor: (_t, k) => {
      const d = Reflect.getOwnPropertyDescriptor(get(), k);
      return d ? { ...d, configurable: true } : d;
    },
    deleteProperty: (_t, k) => Reflect.deleteProperty(get(), k),
  });
}

/** Called with a brand id when that brand's state is dropped (refresh, eviction). */
export function onBrandReset(hook: (brandId: string) => void): void {
  resetHooks.add(hook);
}

/** Drop everything held for one brand — its scoped values and every hook's cache. */
export function resetBrandState(id: string): void {
  for (const m of scopedMaps) m.delete(id);
  for (const h of resetHooks) {
    try {
      h(id);
    } catch {
      /* a hook must not stop the others */
    }
  }
}

/** Tests: drop every brand's state and the folder listing. */
export function resetAllBrandState(): void {
  for (const m of scopedMaps) m.clear();
  for (const id of [...lastUsed.keys()]) for (const h of resetHooks) h(id);
  lastUsed.clear();
  resetBrandListing();
}

/** Brands holding state in this process now (GET /api/healthz diagnostics, tests). */
export function loadedBrandIds(): string[] {
  const ids = new Set<string>();
  for (const m of scopedMaps) for (const k of m.keys()) ids.add(k);
  return [...ids].sort();
}

// ── Every call to the data service names the brand ────────────────────────────
// The data service serves every brand from one process and picks the folder by
// this header (artifacts/data-service/brand.py). Rather than trust ~40 call
// sites to remember it, the API server's fetch is wrapped once: any request to
// DATA_SERVICE_URL carries the CURRENT brand (overwriting whatever header the
// caller set — a value that came from a browser can never reach the data
// service), plus MUNIM_INTERNAL_TOKEN when configured, and refuses (502) any
// response that does not echo the same brand. Other URLs pass through untouched.
export const INTERNAL_TOKEN_HEADER = "x-munim-internal-token";
const PATCHED = Symbol.for("munim.dataServiceBrandFetch");

function dataServiceBase(): string {
  return (process.env["DATA_SERVICE_URL"] ?? "http://localhost:8099").replace(/\/+$/, "");
}

/** Is `url` a call to the data service? */
export function isDataServiceUrl(url: string): boolean {
  const base = dataServiceBase();
  return url === base || url.startsWith(base + "/") || url.startsWith(base + "?");
}

/** The headers every data-service call carries for the current brand. */
export function dataServiceBrandHeaders(): Record<string, string> {
  const h: Record<string, string> = { [BRAND_HEADER]: currentBrandId() };
  const token = process.env["MUNIM_INTERNAL_TOKEN"];
  if (token) h[INTERNAL_TOKEN_HEADER] = token;
  return h;
}

// ── A sleeping data service is waited for, not failed ─────────────────────────
// munim-data suspends when idle (fly.data-prod.toml). While Fly resumes it, the
// proxy answers 502/503/504 or the connection is refused, for about 10-15 s
// (prod, 24-Nov-2026: the first Ask after a wake came back thin, the digest
// catch-up failed). Only those answers are retried, with these waits between
// attempts (~15 s in all); a success, a 4xx or the service's own 500 returns at
// once, unchanged. A streamed body cannot be replayed, so it is never retried.
const WAKE_RETRY_STATUSES = new Set([502, 503, 504]);
let wakeRetryDelaysMs: number[] = [1000, 2000, 4000, 8000];

/** Tests: shorten (or remove) the waits between retries. */
export function setDataServiceRetryDelays(delays: number[]): void {
  wakeRetryDelaysMs = delays;
}

function replayable(input: string | URL | Request, init: RequestInit): boolean {
  if (input instanceof Request && input.body) return false;
  const b = init.body;
  return b == null || typeof b === "string" || b instanceof URLSearchParams || b instanceof ArrayBuffer || ArrayBuffer.isView(b) || b instanceof Blob || b instanceof FormData;
}

export async function fetchWakingDataService(
  doFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  input: string | URL | Request,
  init: RequestInit,
): Promise<Response> {
  const delays = replayable(input, init) ? wakeRetryDelaysMs : [];
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= delays.length || init.signal?.aborted;
    try {
      const res = await doFetch(input, init);
      if (last || !WAKE_RETRY_STATUSES.has(res.status)) return res;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      // An abort (the caller's timeout) is the caller's decision: never retried.
      if (last || (err instanceof Error && err.name === "AbortError") || init.signal?.aborted) throw err;
    }
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
}

export function installDataServiceBrandHeader(): void {
  const g = globalThis as typeof globalThis & { [PATCHED]?: boolean };
  if (g[PATCHED] || typeof g.fetch !== "function") return;
  const original = g.fetch.bind(g);
  const wrapped = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!isDataServiceUrl(url)) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const sent = dataServiceBrandHeaders();
    for (const [k, v] of Object.entries(sent)) headers.set(k, v);
    return fetchWakingDataService(original, input, { ...init, headers }).then((res) => {
      // The data service echoes the brand it computed for. A response without
      // the echo (a data service that ignores the header — an older build
      // mid-rollout) or naming another brand is refused, never shown.
      const echoed = res.headers.get(BRAND_HEADER);
      if (echoed === sent[BRAND_HEADER]) return res;
      return new Response(JSON.stringify({ detail: "data service did not confirm the brand — response refused" }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    });
  }) as typeof fetch;
  g.fetch = wrapped;
  g[PATCHED] = true;
}

installDataServiceBrandHeader();

// ── Postgres rows: client_id is the brand ─────────────────────────────────────
// Boards, pulses, subscriptions, channels, digests and targets already carry a
// `client_id` (default 'default'). It is the brand: 'default' is ONLY ever the
// demo; a real brand always writes and reads its own id, in every mode.
export const DEMO_CLIENT_ID = "default";

/** The brand a canonical key's namespace names (`brand:<id>:…`, materializations), or null for an un-namespaced (demo) key. */
export function brandOfKey(canonicalKey: string): string | null {
  const m = /^brand:([^:]+):/.exec(canonicalKey);
  return m ? m[1]! : null;
}

/** The client_id rows of a brand carry: 'default' for the demo, else the brand's own id. */
export function brandClientId(id: string = currentBrandId()): string {
  return id === DEMO_BRAND_ID ? DEMO_CLIENT_ID : id;
}

/** The brand a row's client_id belongs to ('default' = the demo), or null when this deployment does not hold it. */
export function brandForClientId(clientId: string | null | undefined): string | null {
  const id = !clientId || clientId === DEMO_CLIENT_ID ? DEMO_BRAND_ID : clientId;
  if (id === DEMO_BRAND_ID && clientId && clientId !== DEMO_CLIENT_ID) return null; // a row named 'demo' is no one's
  return isKnownBrand(id) ? id : null;
}

/**
 * A SQL predicate limiting a key column to the namespaces of the brands this
 * deployment holds: `brand:<id>:` for each brand, un-namespaced for the demo.
 * Brand ids are [A-Za-z0-9_-], so the literals are safe to inline.
 */
export function heldNamespacesSql(column: string): string {
  const parts: string[] = [];
  for (const id of knownBrandIds()) {
    if (id === DEMO_BRAND_ID) parts.push(`${column} NOT LIKE 'brand:%'`);
    else if (isValidBrandId(id)) parts.push(`left(${column}, ${`brand:${id}:`.length}) = 'brand:${id}:'`);
  }
  return parts.length ? `(${parts.join(" OR ")})` : "FALSE";
}

/**
 * Run a background job for a row (a pulse, a subscription, a digest) as the
 * brand its client_id names. A row whose brand is not on this deployment is
 * skipped (`onUnknown`), never run as another brand.
 */
export async function runAsClient<T>(
  clientId: string | null | undefined,
  fn: () => Promise<T>,
  onUnknown: () => T | Promise<T>,
): Promise<T> {
  const id = brandForClientId(clientId);
  if (!id) return onUnknown();
  return runWithBrand(id, fn);
}
