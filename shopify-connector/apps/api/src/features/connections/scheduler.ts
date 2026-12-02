// Scheduled sync: every connected store's streams are pulled on their own cadence without
// anyone pressing "Sync now".
//
// Design (one API machine, which is how dev and prod run: fly.api-*.toml keeps one machine
// because it owns the volume). An in-process timer ticks every 15 minutes. The cadence of
// each stream is the connector's, not this file's: the data service lists the streams with
// `everyHours` (orders and sessions every 6 hours, catalog, stock, shipping and customers
// daily), so a new source (Meta, a payment gateway, a carrier) plugs in with no change here.
//
// - Slots. A stream with `everyHours = n` has slots at hourLocal:00 shop time + the store's
//   offset, then every n hours. It is due when it has had no success since its latest slot
//   and no attempt in the last min(retryAfter, n/2) hours (a failure retries a few times a
//   day, not every tick).
// - Spreading. Each store gets a stable offset in [0, spreadMinutes) from a hash of its
//   tenant and source, so a thousand stores do not all fire at 02:00.
// - Batching. All of one store's due streams run as ONE job, in the connector's order
//   (orders first), through the same `connectionsService.sync` as the button (same token
//   refresh, same cursor discipline, same sync_runs history). The daily streams' slot is
//   also a 6-hourly slot, so they ride along with orders and sessions.
// - One job per store at a time: a store already in flight is never started again, and
//   `sync` itself refuses (409) while a sync of that store runs (a button press, say). The
//   data service also holds a per-tenant/stream lock.
// - Concurrency across stores: `concurrency` jobs at once (default 1). Shopify's cost
//   bucket is per store and the client waits on it, so the limit that matters here is this
//   machine (each pull's DuckDB may use 1 GB of a 2 GB machine), not Shopify.
// - Fairness: due stores start most-overdue first; a tick never waits for another tick's
//   jobs, it only skips stores that are in flight.
//
// Live (docs/architecture/munim-export.md "Live"): a store in MUNIM_LIVE also gets, once per
// shop-local hour (from HH:05), a light pull of the last ~day of orders and sessions and then
// today's part day on its Munim board (`liveTick`). The light pull moves no cursor and is not an
// attempt of the regular streams, so the 6-hourly pull stays due on its own slots; when a
// regular orders pull already succeeded in this hour, only the board is refreshed. Every pass
// (the timer's tick and the external clock's trigger) runs the regular stores first, then live.
//
// With more than one API machine this needs a database lock; the toml pins one.
import { randomUUID } from "node:crypto";
import { and, connections, connectorState, eq, inArray, jobRuns, syncRuns } from "@workspace/db";
import type { Deps } from "../../deps.js";
import { connectionsService, type StreamInfo } from "./service.js";
import { publishMunimLive, refreshMunimBoard } from "../munim/refresh.js";
import { requestProfilePrefill } from "../profile/index.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Live slots are HH:05 shop time: the hour that just ended is whole by then. */
export const LIVE_OFFSET_MINUTES = 5;
/** The streams the hourly light pull reads (data service sync.LIVE_STREAMS). */
export const LIVE_STREAMS = ["orders", "sessions"];

export interface SchedulerOptions {
  /** Local hour (shop timezone) of each store's first slot of the day. */
  hourLocal?: number;
  /** Stores are spread over this many minutes after each slot. */
  spreadMinutes?: number;
  /** Longest gap between two attempts of a failing stream (capped at half its cadence). */
  retryAfterMs?: number;
  /** How often the timer looks for due stores. */
  intervalMs?: number;
  /** Stores synced at the same time. */
  concurrency?: number;
  log?: (msg: string) => void;
  /**
   * Called every `keepAwakeMs` while a pass runs (index.ts: a request to this app's own private
   * address). Where the machine suspends when no request is in flight, that is what keeps it up
   * until the pass ends, so one poke from a clock, or any visit, is enough to finish a pass.
   */
  keepAwake?: () => Promise<unknown>;
  keepAwakeMs?: number;
}

/** What started a pass (job_runs.trigger). */
export type PassTrigger = "clock" | "timer" | "wake" | "first_connect";

export interface LiveJob {
  tenantId: string;
  /** The live slot this run serves (ms): HH:05 shop time. */
  slot: number;
}

export interface DueJob {
  tenantId: string;
  source: string;
  streams: string[];
  /** ms since the oldest due stream's slot passed without a success (for ordering). */
  overdueMs: number;
  /** The store's address (shop domain), for the pass's report. */
  store?: string;
}

/** One store's result in a pass (the external clock's report). */
export interface StoreOutcome {
  store: string;
  sync: "succeeded" | "failed" | "not run";
  /** A failed sync's reason, or what a succeeded sync could not refresh (a later stream). */
  syncError?: string;
  munim?: "refreshed" | "skipped" | "busy" | "failed" | "unknown";
  munimError?: string;
}

/** Orders older than this after a pass means the store is not kept fresh (one daily pass + 6 h). */
export const STALE_HOURS = 30;

/** A connected store's orders age after a pass. */
export interface StoreFreshness {
  store: string;
  status: string;
  ordersSyncedAt: string | null;
  ageHours: number | null;
}

/** The latest `hour`:00 in `timeZone` at or before `now`. Unknown zones count as UTC. */
export function lastDailySlot(now: Date, timeZone: string | null | undefined, hour: number): Date {
  let tz = timeZone || "UTC";
  let parts: Record<string, number>;
  try {
    parts = localParts(now, tz);
  } catch {
    tz = "UTC";
    parts = localParts(now, tz);
  }
  const localNow = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  const offset = localNow - Math.floor(now.getTime() / 1000) * 1000;
  let slot = Date.UTC(parts.year!, parts.month! - 1, parts.day!, hour, 0, 0);
  if (parts.hour! < hour) slot -= DAY_MS;
  return new Date(slot - offset);
}

/**
 * The latest slot at or before `now` for a stream pulled every `everyHours`: the day's first
 * slot is `hour`:00 shop time + `offsetMinutes`, then one every `everyHours` until the next
 * day's first slot.
 */
export function lastSlot(
  now: Date,
  timeZone: string | null | undefined,
  opts: { hour: number; everyHours: number; offsetMinutes?: number },
): Date {
  const offsetMs = Math.round((opts.offsetMinutes ?? 0) * 60 * 1000);
  const dayStart = lastDailySlot(new Date(now.getTime() - offsetMs), timeZone, opts.hour).getTime() + offsetMs;
  const every = Math.max(1, Math.min(24, opts.everyHours || 24)) * HOUR_MS;
  return new Date(dayStart + Math.floor((now.getTime() - dayStart) / every) * every);
}

/** A stable offset in [0, spreadMinutes) for a store: FNV-1a of its key. */
export function spreadOffsetMinutes(key: string, spreadMinutes: number): number {
  if (spreadMinutes <= 0) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % Math.floor(spreadMinutes);
}

function localParts(d: Date, timeZone: string): Record<string, number> {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(d)) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/** Does a sync_runs row (stream "all" or "a,b,c") cover `stream`? A live run ("live:a,b")
 *  read only the last day: it is never an attempt of the regular stream. */
export function covers(runStream: string, stream: string): boolean {
  if (runStream.startsWith("live:")) return false;
  return runStream === "all" || runStream.split(",").includes(stream);
}

export function syncScheduler(deps: Deps, opts: SchedulerOptions = {}) {
  const hourLocal = opts.hourLocal ?? 2;
  const spreadMinutes = opts.spreadMinutes ?? 120;
  const retryAfterMs = opts.retryAfterMs ?? 3 * HOUR_MS;
  const intervalMs = opts.intervalMs ?? 15 * 60 * 1000;
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const log = opts.log ?? ((m: string) => console.log(`[sync-scheduler] ${m}`));
  const svc = connectionsService(deps);
  const inFlight = new Map<string, Promise<void>>();
  const keepAwake = opts.keepAwake;
  const keepAwakeMs = opts.keepAwakeMs ?? 30_000;

  /** Stores with at least one due stream at `now`, most overdue first. Re-auth-needed stores wait for the merchant. */
  async function due(now: Date): Promise<DueJob[]> {
    const conns = await deps.db.select().from(connections).where(inArray(connections.status, ["active", "error"]));
    const catalog = new Map<string, StreamInfo[]>();
    const out: DueJob[] = [];
    for (const c of conns) {
      if (c.syncPaused) continue; // paused on the refresh control page
      if (!catalog.has(c.source)) catalog.set(c.source, await svc.streamsFor(c.source));
      const streams = catalog.get(c.source)!;
      // System job: it reads every tenant's state, then syncs each as that tenant only.
      const states = await deps.db
        .select()
        .from(connectorState)
        .where(and(eq(connectorState.tenantId, c.tenantId), eq(connectorState.source, c.source)));
      const runs = await deps.db
        .select()
        .from(syncRuns)
        .where(and(eq(syncRuns.tenantId, c.tenantId), eq(syncRuns.source, c.source)));
      const offset = spreadOffsetMinutes(`${c.tenantId}/${c.source}`, spreadMinutes);
      const names: string[] = [];
      let overdueMs = 0;
      for (const s of streams) {
        const lastSuccess = states.find((x) => x.stream === s.name)?.lastSuccessAt?.getTime() ?? 0;
        const lastAttempt = Math.max(0, ...runs.filter((r) => covers(r.stream, s.name)).map((r) => r.startedAt.getTime()));
        const slot = lastSlot(now, c.timezone, { hour: hourLocal, everyHours: s.everyHours, offsetMinutes: offset }).getTime();
        const gap = Math.min(retryAfterMs, (s.everyHours * HOUR_MS) / 2);
        if (lastSuccess < slot && now.getTime() - lastAttempt >= gap) {
          names.push(s.name);
          overdueMs = Math.max(overdueMs, now.getTime() - Math.max(slot, lastSuccess));
        }
      }
      if (names.length) out.push({ tenantId: c.tenantId, source: c.source, streams: names, overdueMs, store: c.accountRef });
    }
    return out.sort((a, b) => b.overdueMs - a.overdueMs);
  }

  async function runJob(job: DueJob): Promise<StoreOutcome> {
    const t0 = Date.now();
    const out: StoreOutcome = { store: job.store ?? job.tenantId, sync: "not run" };
    try {
      const run = await svc.sync(job.tenantId, job.source, job.streams);
      const secs = Math.round((Date.now() - t0) / 1000);
      log(`${job.tenantId}/${job.source} [${job.streams.join(",")}]: ${run.status} in ${secs}s${run.error ? ` (${run.error})` : ""}`);
      out.sync = run.status === "succeeded" ? "succeeded" : "failed";
      if (run.error) out.syncError = run.error;
      // A store with a Munim board: re-export and deliver it now, inside the pass (awaited),
      // so the pass is not "done" until Munim has the data. Never fails the job.
      if (run.status === "succeeded") {
        // No profile_prefill.json yet (the first full read): draft one in the background.
        void requestProfilePrefill(deps, job.tenantId, job.source, log);
        const r = await refreshMunimBoard(deps, job.tenantId, log);
        out.munim = r.status;
        if (r.status === "failed" || r.status === "unknown") out.munimError = r.detail;
      }
    } catch (e) {
      out.syncError = e instanceof Error ? e.message : String(e);
      log(`${job.tenantId}/${job.source}: not run (${out.syncError})`);
    }
    return out;
  }

  /**
   * One pass: start the due stores that are not already syncing, `concurrency` at a time,
   * and resolve when the jobs this tick started have finished.
   */
  async function tick(now: Date = new Date()) {
    const queue = (await due(now)).filter((j) => !inFlight.has(`${j.tenantId}/${j.source}`));
    const started: string[] = [];
    const outcomes: StoreOutcome[] = [];
    const worker = async () => {
      while (queue.length && inFlight.size < concurrency) {
        const job = queue.shift()!;
        const key = `${job.tenantId}/${job.source}`;
        if (inFlight.has(key)) continue;
        started.push(key);
        const p = runJob(job)
          .then((o) => void outcomes.push(o))
          .finally(() => inFlight.delete(key));
        inFlight.set(key, p);
        await p;
      }
    };
    await Promise.all(Array.from({ length: Math.max(0, concurrency - inFlight.size) }, worker));
    return { synced: started, outcomes };
  }

  /**
   * Every connected store's orders age after a pass, and stores waiting on the merchant. A store
   * that stays stale was not synced (failed, skipped, or the clock did not run): the alert.
   */
  async function freshness(now: Date): Promise<StoreFreshness[]> {
    const conns = await deps.db.select().from(connections).where(inArray(connections.status, ["active", "error", "needs_reauth"]));
    const out: StoreFreshness[] = [];
    for (const c of conns) {
      const [orders] = await deps.db
        .select()
        .from(connectorState)
        .where(and(eq(connectorState.tenantId, c.tenantId), eq(connectorState.source, c.source), eq(connectorState.stream, "orders")));
      const at = orders?.lastSuccessAt ?? null;
      out.push({
        store: c.accountRef,
        status: c.syncPaused ? "paused" : c.status,
        ordersSyncedAt: at ? at.toISOString() : null,
        ageHours: at ? Math.round(((now.getTime() - at.getTime()) / HOUR_MS) * 10) / 10 : null,
      });
    }
    return out;
  }

  // -- live ------------------------------------------------------------------------------
  // The slot each live store was last refreshed for. In memory: after a restart a store is
  // refreshed once more in the current hour, which is harmless.
  const liveDone = new Map<string, number>();

  /** Live stores whose current hourly slot has not been served yet. */
  async function liveDue(now: Date): Promise<LiveJob[]> {
    const tenants = deps.munim?.live ?? [];
    if (!tenants.length) return [];
    const conns = await deps.db
      .select()
      .from(connections)
      .where(and(inArray(connections.tenantId, tenants), eq(connections.source, "shopify"), eq(connections.status, "active")));
    const out: LiveJob[] = [];
    for (const c of conns) {
      const slot = lastSlot(now, c.timezone, { hour: 0, everyHours: 1, offsetMinutes: LIVE_OFFSET_MINUTES }).getTime();
      if ((liveDone.get(c.tenantId) ?? 0) < slot) out.push({ tenantId: c.tenantId, slot });
    }
    return out.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  }

  async function runLive(job: LiveJob): Promise<boolean> {
    const t0 = Date.now();
    try {
      const [orders] = await deps.db
        .select()
        .from(connectorState)
        .where(and(eq(connectorState.tenantId, job.tenantId), eq(connectorState.source, "shopify"), eq(connectorState.stream, "orders")));
      // A regular orders pull already succeeded in this hour: it brought the last hour too.
      if ((orders?.lastSuccessAt?.getTime() ?? 0) < job.slot) {
        const run = await svc.sync(job.tenantId, "shopify", LIVE_STREAMS, { live: true });
        log(`${job.tenantId}/shopify live [${LIVE_STREAMS.join(",")}]: ${run.status} in ${Math.round((Date.now() - t0) / 1000)}s${run.error ? ` (${run.error})` : ""}`);
        if (run.status !== "succeeded") return false;
        // Hourly, so a store without a business profile draft gets one within the hour
        // (the data service does nothing when the draft exists).
        void requestProfilePrefill(deps, job.tenantId, "shopify", log);
      }
      const r = await publishMunimLive(deps, job.tenantId, log);
      return r.status === "refreshed" || r.status === "skipped";
    } catch (e) {
      log(`${job.tenantId}/shopify live: not run (${e instanceof Error ? e.message : String(e)})`);
      return false;
    }
  }

  /** The live stores due at `now`, one at a time (each holds its store like a sync job). */
  async function liveTick(now: Date = new Date()) {
    const done: string[] = [];
    for (const job of await liveDue(now)) {
      const key = `${job.tenantId}/shopify`;
      if (inFlight.has(key)) continue;
      const p = runLive(job).then((ok) => {
        if (ok) {
          liveDone.set(job.tenantId, job.slot);
          done.push(job.tenantId);
        }
      });
      inFlight.set(key, p);
      try {
        await p;
      } finally {
        inFlight.delete(key);
      }
    }
    return { live: done };
  }

  /** Resolves when every job in flight has finished (tests, shutdown). */
  async function idle() {
    while (inFlight.size) await Promise.all([...inFlight.values()]);
  }

  // The external clock (sync-trigger.ts): one pass at a time, started without waiting for it,
  // and a status the caller polls until it is done. Polling is also what keeps a machine that
  // sleeps when idle awake for the length of the pass.
  let pass: Promise<void> | null = null;
  let last: {
    startedAt: string;
    finishedAt?: string;
    synced: number;
    live?: number;
    error?: string;
    stores?: StoreOutcome[];
    freshness?: StoreFreshness[];
    /** The verdict: empty when every store synced, reached Munim and is fresh. The clock alerts on any. */
    problems?: string[];
  } | null = null;

  function status() {
    return { running: pass !== null || inFlight.size > 0, syncing: inFlight.size, last };
  }

  /**
   * Start a pass unless one is running; returns the status right after. `before` runs first,
   * inside the pass (other due work that a sleeping machine's timer would miss); its failure
   * is logged and does not stop the sync.
   */
  function trigger(now: Date = new Date(), before?: () => Promise<unknown>, by: PassTrigger = "clock") {
    if (!pass) {
      const entry: NonNullable<typeof last> = { startedAt: now.toISOString(), synced: 0, live: 0 };
      last = entry;
      const id = `jr_${randomUUID()}`;
      // A wake catch-up that finds nothing due leaves no row; every clock poke does.
      const recordStart = by === "wake" ? Promise.resolve(false) : startRun(id, by, now);
      const awake = keepAwake ? setInterval(() => void keepAwake().catch(() => {}), keepAwakeMs) : null;
      awake?.unref?.();
      const first = before ? before().catch((e) => log(`before the pass: ${e instanceof Error ? e.message : String(e)}`)) : Promise.resolve();
      pass = first
        .then(() => tick(now))
        .then(async (r) => {
          entry.synced = r.synced.length;
          entry.stores = r.outcomes;
          entry.live = (await liveTick(now)).live.length;
          entry.freshness = await freshness(new Date());
          entry.problems = problemsOf(entry.stores, entry.freshness);
        })
        .catch((e) => {
          entry.error = e instanceof Error ? e.message : String(e);
          entry.problems = [...(entry.problems ?? []), `the pass failed: ${entry.error}`];
          log(`pass failed: ${entry.error}`);
        })
        .finally(async () => {
          if (awake) clearInterval(awake);
          entry.finishedAt = new Date().toISOString();
          const started = await recordStart;
          if (started || entry.synced || entry.live || entry.error) await finishRun(id, by, entry, started);
          pass = null;
        });
    }
    return status();
  }

  // -- job runs (job_runs: the Job runs list in Settings) ---------------------------------
  async function startRun(id: string, by: PassTrigger, now: Date): Promise<boolean> {
    try {
      await deps.db.insert(jobRuns).values({ id, kind: "sync_pass", trigger: by, status: "running", startedAt: now });
      return true;
    } catch (e) {
      log(`could not record the pass: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  async function finishRun(id: string, by: PassTrigger, entry: NonNullable<typeof last>, started: boolean) {
    const status = entry.error ? "failed" : entry.problems?.length ? "problems" : "ok";
    const row = {
      status,
      finishedAt: new Date(entry.finishedAt!),
      synced: entry.synced,
      live: entry.live ?? 0,
      detail: { stores: entry.stores ?? [], freshness: entry.freshness ?? [] } as Record<string, unknown>,
      problems: entry.problems ?? [],
      error: entry.error ?? null,
    };
    try {
      if (started) await deps.db.update(jobRuns).set(row).where(eq(jobRuns.id, id));
      else await deps.db.insert(jobRuns).values({ id, kind: "sync_pass", trigger: by, startedAt: new Date(entry.startedAt), ...row });
    } catch (e) {
      log(`could not record the pass: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function start() {
    // The in-process timer: through trigger(), so a timer pass is one at a time with the clock's
    // and is recorded when it did something.
    const run = () => void trigger(new Date(), undefined, "timer");
    const first = setTimeout(run, 60_000); // let the data service finish starting
    const timer = setInterval(run, intervalMs);
    first.unref();
    timer.unref();
    log(
      `per-stream cadence from the data service; first slot ${String(hourLocal).padStart(2, "0")}:00 shop time, ` +
        `stores spread over ${spreadMinutes} min, ${concurrency} at a time, checked every ${Math.round(intervalMs / 60000)} min`,
    );
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }

  // Catch-up on wake (founder, 25-Nov: no always-on machine). Any request to the API calls
  // this; at most once per `everyMs` it starts a pass, which syncs only what is due. So a
  // machine that slept through a slot catches up the moment anyone or anything wakes it.
  let lastWakeCheck = 0;
  function onActivity(now: Date = new Date(), everyMs = 15 * 60_000, before?: () => Promise<unknown>) {
    if (pass || now.getTime() - lastWakeCheck < everyMs) return false;
    lastWakeCheck = now.getTime();
    trigger(now, before, "wake");
    return true;
  }

  return { due, tick, liveDue, liveTick, idle, start, trigger, status, onActivity };
}

export type SyncScheduler = ReturnType<typeof syncScheduler>;

/** Plain sentences, one per thing that needs attention after a pass (empty = all good). */
export function problemsOf(stores: StoreOutcome[], fresh: StoreFreshness[]): string[] {
  const out: string[] = [];
  for (const s of stores) {
    if (s.sync !== "succeeded") out.push(`${s.store}: sync ${s.sync}${s.syncError ? ` (${s.syncError})` : ""}`);
    else if (s.syncError) out.push(`${s.store}: synced, but ${s.syncError}`);
    if (s.munim === "failed" || s.munim === "unknown") out.push(`${s.store}: ${s.munimError ?? `Munim refresh ${s.munim}`}`);
  }
  for (const f of fresh) {
    if (f.status === "paused") continue; // paused on purpose: not an alert
    if (f.status === "needs_reauth") out.push(`${f.store}: Shopify access lapsed; the merchant must reconnect`);
    else if (f.ageHours === null) out.push(`${f.store}: orders never synced`);
    else if (f.ageHours > STALE_HOURS) out.push(`${f.store}: orders last synced ${f.ageHours} h ago (over ${STALE_HOURS} h)`);
  }
  return out;
}
