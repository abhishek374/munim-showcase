/**
 * POST /api/brand/refresh — d2c delivered a new export of this brand (contract §1).
 *
 * Called by d2c after each sync (d2c services/data/models/munim/deliver.py
 * `reloadUrl`), with `Authorization: Bearer $MUNIM_BRAND_REFRESH_TOKEN`. Public
 * like the schedule ticks — the caller has no session — and closed unless the
 * token is configured AND a brand folder is loaded: 404 otherwise (legacy Munim
 * never answers it).
 *
 * Multi-brand (MUNIM_BRANDS_ROOT): body `{ brandId }` names the brand and is
 * REQUIRED; only that brand is reloaded — its folder (installed into
 * `<root>/<brandId>` from `MUNIM_BRAND_SOURCE_PREFIX/<brandId>` when that is
 * set), its caches here and in the data service — and every other brand is
 * left as it was. A brandId this deployment does not hold is 404. The refresh
 * token is one shared value (d2c holds it), so it can reload any brand but read
 * none: the response carries versions and freshness, never data.
 *
 * 1. MUNIM_BRAND_SOURCE set (an object path `/<bucket>/<prefix>/<brand_id>`):
 *    read d2c's `current.json` there, sign a GET link per file and have the
 *    data service install them into its brand folder (POST /data/brand/install:
 *    only files whose sha256 changed are fetched; v3/ swaps in one rename).
 *    This process may be another machine than the data service, so it also
 *    writes its own copy of brand.json and capabilities.json.
 *    Unset: d2c wrote the folder in place (a shared volume, a local checkout).
 * 2. The data service drops its brand caches and recomputes its data version
 *    (POST /data/brand/reload; done by /data/brand/install itself in case 1).
 * 3. This process drops its brand, capabilities and data-version caches, so
 *    boards, pulses and Ask read the new data and its freshness at once, and
 *    re-checks graph.db in the background (graph-db-runtime.ts).
 * 4. After answering, opens the actions pass's data-version lane in the
 *    background (actions/schedule-hook.ts) — dev has no scheduler tick.
 *
 * Semantic notes (7-Oct-2026): d2c also delivers the brand's semantic_overlay.json and
 * business_context.md (d2c is their source of truth), listed in their own pointer
 * `notes.json` beside current.json (so a Munim that predates notes never sees them); their
 * entries are added to the install's files. The data service validates and installs
 * them (brand_install.py) and hands back their text (`notesDocs`); this process reads both
 * files, so it writes its own copy (writeOwnNotes: unchanged bytes are not rewritten, a copy
 * edited here since the last delivery is first kept in .munim/overlay-backups/), then the
 * cache reset of step 3 makes Ask read them without a restart. A delivery without a note never
 * removes ours.
 *
 * Answers { installed, dataVersion, businessDate, freshness }.
 *
 * A base-only delivery (current.json `"derived": "munim"`: d2c without a Munim
 * checkout, i.e. its prod) is installed AND has its derived tables built by the
 * data service, in the background (brand_build.py; one per brand, 409 while one
 * runs): the answer is 202 `{ runId, status: "running", ... }` at once. When the
 * build is done, this process writes its own copies of brand.json and the
 * reconciled capabilities.json and drops its caches (step 3) — from a
 * background poll here, or from GET /api/brand/refresh/:runId, whichever sees
 * it first. That GET (same bearer) reports the build: d2c polls it, which also
 * keeps both apps' machines awake while the data service builds.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Router, type IRouter, type Request, type Response } from "express";
import { getBrand, resetBrandCache } from "../lib/brand-profile.js";
import { resetCapabilitiesCache } from "../lib/capabilities.js";
import { brandDirFor, brandMode, isValidBrandId, knownBrandIds, resetBrandListing, runWithBrand, DEMO_BRAND_ID } from "../lib/brand-context.js";
import { objectFile, signObjectURL } from "../lib/object-storage.js";
import { logger } from "../lib/logger.js";
import { clearDataVersionCache, fetchDataVersion } from "../features/materializations/data-version.js";
import { refreshGraphDbInBackground } from "../features/ask/graph-db-runtime.js";

const DATA_SVC = process.env["DATA_SERVICE_URL"] ?? "http://localhost:8099";
const LINK_TTL_SEC = 15 * 60;

interface Pointer {
  brand_id: string;
  export_id: string;
  files: Record<string, { sha256: string; bytes?: number }>;
  /** "munim": base tables only, the data service builds the derived ones (d2c deliver.py). */
  derived?: string;
  changed?: string[] | null;
}

export interface BrandRefreshDeps {
  token: () => string | undefined;
  source: () => string | undefined;
  /** The brand to reload: the requested one in multi mode (null when not held), else the instance's. */
  brandId: (requested: string | null) => string | null;
  brandDir: () => string | null;
  readObject: (objectPath: string) => Promise<Buffer>;
  signGet: (objectPath: string) => Promise<string>;
  dataPost: (p: string, body: unknown) => Promise<{ status: number; body: any }>;
  /** GET on the data service (the build status); defaults to a plain fetch. */
  dataGet?: (p: string, headers?: Record<string, string>) => Promise<{ status: number; body: any }>;
  resetCaches: () => void;
  /** After a successful refresh, in the background: the actions pass's
   *  data-version lane. Must not block or throw into the request. */
  afterRefresh?: (dataVersion: string | null) => void;
  /** Background poll interval for a data-service build (ms). */
  buildPollMs?: number;
}

async function dataPost(p: string, body: unknown) {
  const r = await fetch(`${DATA_SVC}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10 * 60_000),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function dataGet(p: string, headers: Record<string, string> = {}) {
  const r = await fetch(`${DATA_SVC}${p}`, { headers, signal: AbortSignal.timeout(30_000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

export const defaultBrandRefreshDeps: BrandRefreshDeps = {
  token: () => process.env["MUNIM_BRAND_REFRESH_TOKEN"] || undefined,
  source: () => {
    // Multi-brand: one bucket prefix for every brand (`<prefix>/<brandId>`).
    const prefix = process.env["MUNIM_BRAND_SOURCE_PREFIX"]?.replace(/\/+$/, "");
    if (prefix && brandMode() === "multi") return `${prefix}/${getBrand()?.brand.brand_id}`;
    return process.env["MUNIM_BRAND_SOURCE"]?.replace(/\/+$/, "") || undefined;
  },
  brandId: (requested) => {
    if (brandMode() !== "multi") return getBrand()?.brand.brand_id ?? null;
    if (!requested || !isValidBrandId(requested) || requested === DEMO_BRAND_ID) return null;
    resetBrandListing(); // a brand delivered for the first time is a new folder
    return knownBrandIds().includes(requested) && brandDirFor(requested) ? requested : null;
  },
  brandDir: () => getBrand()?.dir ?? null,
  readObject: async (p) => (await objectFile(p).download())[0],
  signGet: (p) => signObjectURL({ objectPath: p, method: "GET", ttlSec: LINK_TTL_SEC }),
  dataPost,
  resetCaches: () => {
    // Only the current brand (the one being refreshed): every other brand's
    // state stays as it was.
    const id = getBrand()?.brand.brand_id;
    resetBrandCache(id);
    resetCapabilitiesCache(id);
    clearDataVersionCache(id);
    // The overlay may have changed: re-check graph.db (re-embeds changed nodes) in the background.
    void refreshGraphDbInBackground("brand-refresh");
    // A brand delivered for the first time has no built-in boards or pulses yet.
    // (Loaded on use: the seeders pull in the whole app.)
    void import("../brand-startup.js").then((m) => m.seedBrandRows()).catch((err) => logger.warn({ err }, "brand refresh: seeding failed"));
  },
  afterRefresh: (dataVersion) => {
    // Dynamic import: the actions feature sits above this route in the import graph.
    void import("../features/actions/schedule-hook.js")
      .then((m) => m.runActionsAfterBrandRefresh(dataVersion))
      .catch((err) => logger.warn({ err }, "brand refresh: actions pass could not be started"));
  },
};

function bearerOk(req: Request, token: string): boolean {
  const got = Buffer.from(String(req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** brand.json / capabilities.json into this process's brand folder, atomically, when changed. */
function writeOwnCopy(dir: string, name: string, body: Buffer): void {
  const target = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.tmp-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(tmp, body);
  renameSync(tmp, target);
}

const NOTE_FILES = ["semantic_overlay.json", "business_context.md"] as const;
/** d2c's data incident register, delivered in notes.json like the notes (data-service data_incidents.py reads it). */
export const INCIDENTS_FILE = "data_incidents.json";
const NOTE_MAX_BYTES: Record<string, number> = { "semantic_overlay.json": 4 * 1024 * 1024, "business_context.md": 256 * 1024 };

/**
 * The data service's installed notes into this process's brand folder (see the header).
 * Same rules as brand_install.py: only the notes named, an overlay that is no JSON object or a
 * note over its cap is skipped, equal bytes are left alone, and a copy whose sha256 is not
 * the one we last wrote (.munim/notes.json) is backed up before it is replaced.
 */
export function writeOwnNotes(dir: string, docs: unknown): string[] {
  if (!docs || typeof docs !== "object") return [];
  const written: string[] = [];
  const recordFile = path.join(dir, ".munim", "notes.json");
  let record: Record<string, string> = {};
  try {
    if (existsSync(recordFile)) record = JSON.parse(readFileSync(recordFile, "utf8")) ?? {};
  } catch {
    record = {};
  }
  let changed = false;
  for (const name of NOTE_FILES) {
    const text = (docs as Record<string, unknown>)[name];
    if (typeof text !== "string") continue;
    const body = Buffer.from(text, "utf8");
    if (body.length > NOTE_MAX_BYTES[name]! || (name === "business_context.md" && !text.trim())) {
      logger.warn({ name }, "brand refresh: delivered note refused (size or empty); ours is kept");
      continue;
    }
    if (name === "semantic_overlay.json") {
      try {
        const doc = JSON.parse(text);
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not an object");
      } catch {
        logger.warn({ name }, "brand refresh: delivered overlay is not a JSON object; ours is kept");
        continue;
      }
    }
    const want = createHash("sha256").update(body).digest("hex");
    const target = path.join(dir, name);
    if (existsSync(target)) {
      const cur = createHash("sha256").update(readFileSync(target)).digest("hex");
      if (cur === want) {
        if (record[name] !== want) {
          record[name] = want;
          changed = true;
        }
        continue;
      }
      if (cur !== record[name]) {
        const stamp = new Date().toISOString().replace(/[-:.]/g, "");
        const backup = path.join(dir, ".munim", "overlay-backups", name === "semantic_overlay.json" ? `${stamp}.json` : `${stamp}-${name}`);
        mkdirSync(path.dirname(backup), { recursive: true });
        copyFileSync(target, backup);
        logger.warn({ name, backup }, "brand refresh: note edited here since the last delivery replaced by d2c's (d2c is the source of truth); the edited copy is kept");
      }
    }
    writeOwnCopy(dir, name, body);
    record[name] = want;
    changed = true;
    written.push(name);
  }
  if (changed) {
    mkdirSync(path.dirname(recordFile), { recursive: true });
    writeOwnCopy(path.dirname(recordFile), "notes.json", Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
  }
  return written;
}

/** A build status as d2c sees it: no document bodies. */
function publicStatus(s: any): Record<string, unknown> {
  if (!s || typeof s !== "object") return {};
  const { capabilitiesDoc: _c, brandDoc: _b, notesDocs: _n, ...rest } = s;
  if (rest.install && typeof rest.install === "object") {
    const { notesDocs: _d, ...install } = rest.install;
    rest.install = install;
  }
  return rest;
}

/** Data-service builds this process still has to finish (own copies + cache reset), once each. */
function buildTracker(deps: BrandRefreshDeps) {
  const done = new Set<string>();
  // run id -> the data machine building it: a build lives in that machine's memory and folder
  // (each data machine holds its own copy of the brand), so its status is asked of it alone
  const machines = new Map<string, string>();
  const get = deps.dataGet ?? dataGet;

  async function status(runId: string): Promise<{ status: number; body: any }> {
    const machine = machines.get(runId);
    return get(
      `/data/brand/build/${encodeURIComponent(runId)}?docs=true`,
      machine ? { "fly-force-instance-id": machine } : {},
    );
  }

  /** brand.json and the reconciled capabilities.json into this process's folder, then the caches. */
  async function finish(runId: string, body: any): Promise<void> {
    if (done.has(runId) || body?.status !== "ok") return;
    done.add(runId);
    const dir = deps.brandDir();
    if (dir) {
      for (const [key, name] of [["brandDoc", "brand.json"], ["capabilitiesDoc", "capabilities.json"]] as const) {
        if (body[key]) writeOwnCopy(dir, name, Buffer.from(`${JSON.stringify(body[key], null, 2)}\n`));
      }
      writeOwnNotes(dir, body.notesDocs);
    }
    deps.resetCaches();
    const v = await fetchDataVersion(true).catch(() => null);
    logger.info({ runId, dataVersion: v?.dataVersion }, "brand refresh: build installed, reloaded");
    try {
      deps.afterRefresh?.(v?.dataVersion ?? null);
    } catch (err) {
      logger.warn({ err }, "brand refresh: actions pass could not be started");
    }
  }

  function watch(runId: string, machine?: string | null): void {
    if (!runId) return;
    if (machine) machines.set(runId, machine);
    const every = deps.buildPollMs ?? 5_000;
    void (async () => {
      for (let i = 0; i < Math.ceil((40 * 60_000) / every); i++) {
        await new Promise((r) => setTimeout(r, every));
        const s = await status(runId).catch(() => null);
        if (!s || s.status !== 200) continue;
        if (s.body?.status === "ok") return finish(runId, s.body);
        if (s.body?.status === "failed") {
          logger.error({ runId, error: s.body?.error }, "brand refresh: data service build failed");
          return;
        }
      }
    })().catch((err) => logger.warn({ err, runId }, "brand refresh: build watch failed"));
  }

  return { status, finish, watch };
}

export function createBrandRefreshRouter(deps: BrandRefreshDeps = defaultBrandRefreshDeps): IRouter {
  const router: IRouter = Router();
  const builds = buildTracker(deps);

  // A data-service build of a base-only delivery (see the header). Static path before any
  // param route; same bearer as the POST.
  // Multi-brand: `?brandId=` names the brand (d2c sends it), and the status call, the own
  // copies and the cache reset run as that brand.
  router.get("/brand/refresh/:runId", async (req: Request, res: Response) => {
    const token = deps.token();
    if (!token) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!bearerOk(req, token)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const requested = typeof req.query["brandId"] === "string" ? (req.query["brandId"] as string) : null;
    const brandId = deps.brandId(requested);
    if (!brandId) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    await runWithBrand(brandId, async () => {
      try {
        const runId = String(req.params["runId"] ?? "");
        const s = await builds.status(runId);
        if (s.status !== 200) {
          res.status(s.status === 404 ? 404 : 502).json({ error: s.status === 404 ? "no such build" : `data service: HTTP ${s.status}` });
          return;
        }
        await builds.finish(runId, s.body);
        res.json(publicStatus(s.body));
      } catch (err) {
        logger.error({ err, brandId }, "brand refresh status failed");
        res.status(502).json({ error: "brand refresh status failed" });
      }
    });
  });
  router.post("/brand/refresh", async (req: Request, res: Response) => {
    const token = deps.token();
    // Token first: an unauthenticated caller learns nothing about which brands exist.
    if (!token) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (!bearerOk(req, token)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const requested = typeof req.body?.brandId === "string" ? req.body.brandId : null;
    const brandId = deps.brandId(requested);
    if (!brandId) {
      const why = !requested ? "Not found" : requested === DEMO_BRAND_ID ? "the demo has no brand folder to refresh" : `brand ${requested} is not on this deployment`;
      res.status(404).json({ error: why });
      return;
    }
    if (requested && requested !== brandId) {
      res.status(400).json({ error: `this instance serves ${brandId}` });
      return;
    }
    // Everything below — the install, the data service's reload, the cache
    // resets, the version read — runs as THIS brand (multi-brand).
    await runWithBrand(brandId, () => refreshOne(req, res, brandId));
  });
  async function refreshOne(_req: Request, res: Response, brandId: string): Promise<void> {
    try {
      let installed: unknown = null;
      const source = deps.source();
      if (source) {
        const doc = JSON.parse((await deps.readObject(`${source}/current.json`)).toString("utf8")) as Pointer;
        if (doc.brand_id !== brandId) {
          res.status(409).json({ error: `the published export is for ${doc.brand_id}, not ${brandId}` });
          return;
        }
        // The semantic notes' own pointer (d2c deliver.py): optional, never in current.json, so
        // a missing or unreadable one only means no notes this time.
        const noteEntries: Array<[string, { sha256: string }]> = [];
        try {
          const notes = JSON.parse((await deps.readObject(`${source}/notes.json`)).toString("utf8")) as Partial<Pointer>;
          if (notes?.brand_id === brandId && notes.files && typeof notes.files === "object") {
            // + d2c's data incident register (9-Oct-2026): installed by the data service, which serves it
            for (const name of [...NOTE_FILES, INCIDENTS_FILE]) {
              const m = notes.files[name];
              if (m && typeof m.sha256 === "string" && !(name in doc.files)) noteEntries.push([name, m]);
            }
          }
        } catch {
          // no notes.json (d2c before notes, or a brand without any): nothing to add
        }
        const files = await Promise.all(
          [...Object.entries(doc.files), ...noteEntries].map(async ([p, m]) => ({
            path: p,
            sha256: m.sha256,
            url: await deps.signGet(`${source}/objects/${m.sha256}`),
          })),
        );
        const r = await deps.dataPost("/data/brand/install", {
          brandId,
          exportId: doc.export_id,
          files,
          derived: doc.derived ?? null,
          changed: doc.changed ?? null,
        });
        if (r.status === 202) {
          // a base-only delivery: the data service builds our derived tables in the background
          builds.watch(String(r.body?.runId ?? ""), r.body?.machineId ?? null);
          res.status(202).json({ ...publicStatus(r.body), installed: { exportId: doc.export_id } });
          return;
        }
        if (r.status !== 200) {
          res.status(502).json({ error: `data service install: HTTP ${r.status}`, detail: r.body?.detail ?? null });
          return;
        }
        installed = { exportId: doc.export_id, fetched: r.body?.fetched, kept: r.body?.kept };
        // this process's own copy of the two files it reads (it may not share the data service's disk)
        const dir = deps.brandDir();
        if (dir) {
          for (const name of ["brand.json", "capabilities.json"]) {
            const m = doc.files[name];
            if (!m) continue;
            const body = await deps.readObject(`${source}/objects/${m.sha256}`);
            if (createHash("sha256").update(body).digest("hex") !== m.sha256) throw new Error(`${name}: sha256 mismatch`);
            writeOwnCopy(dir, name, body);
          }
          writeOwnNotes(dir, r.body?.notesDocs);
        }
      } else {
        const r = await deps.dataPost("/data/brand/reload", {});
        if (r.status !== 200) {
          res.status(502).json({ error: `data service reload: HTTP ${r.status}` });
          return;
        }
      }
      deps.resetCaches();
      const v = await fetchDataVersion(true).catch(() => null);
      logger.info({ brandId, installed, dataVersion: v?.dataVersion }, "brand refresh: reloaded");
      res.json({
        installed,
        dataVersion: v?.dataVersion ?? null,
        businessDate: v?.businessDate ?? null,
        freshness: v?.freshness ?? null,
      });
      // 4. The actions pass for the new data, after the answer has gone (step 3 of the header).
      try {
        deps.afterRefresh?.(v?.dataVersion ?? null);
      } catch (err) {
        logger.warn({ err }, "brand refresh: actions pass could not be started");
      }
    } catch (err) {
      logger.error({ err, brandId }, "brand refresh failed");
      res.status(502).json({ error: "brand refresh failed" });
    }
  }
  return router;
}

export default createBrandRefreshRouter();
