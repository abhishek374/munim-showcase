/**
 * Boot readiness — the honest answer to "can this process serve traffic yet?"
 *
 * The deployment's startup probe points at /api/healthz, so the platform
 * holds traffic off a new container until that probe passes.
 * The probe is therefore the ONE lever deciding whether a cold start's first
 * user lands on a ready process or a booting one.
 *
 * Until now the probe only asked "is the database reachable", which is true
 * within milliseconds of listen() — while the seed group, the materialization
 * worker and both schedulers are still competing for the 10-connection pool.
 * That is the contention window behind the intermittent first-click
 * "Couldn't start a new conversation" failures: a request arrives, waits on
 * `connectionTimeoutMillis`, and fails with a retryable 503 that the user
 * reads as the app being broken.
 *
 * Two deliberate escape hatches keep a latency bug from becoming an outage:
 *
 *   - A FAILED bootstrap reports ready. The chain's `.catch` only logs today,
 *     so refusing readiness forever would turn one bad seed into a container
 *     that never serves. Failing open leaves the process exactly as capable as
 *     it is now.
 *   - A bootstrap that outruns BOOT_READY_DEADLINE_MS reports ready anyway.
 *     Without this, a hung boot would fail the platform's startup probe and
 *     take down the deploy rather than slow one request.
 *
 * WhatsApp restore deliberately does NOT gate readiness: initWhatsApp() runs
 * outside this chain, it is not required to serve an API request, and gating
 * on it would couple every cold start to WhatsApp's availability.
 */
import { logger } from "./logger.js";

/**
 * Report ready regardless once boot has run this long.
 *
 * 10s, sized against production measurements rather than guessed. A real
 * deploy took 3.763s from API launch to both schedulers up, so this leaves
 * ~2.6x headroom for a genuinely cold container while staying under the
 * ~15s of failing health checks the platform was observed to tolerate.
 * The platform did not expose the cumulative non-200 probe budget — only a ~5s
 * PER-REQUEST timeout, which this endpoint cannot trip because it answers
 * from memory while booting — so a longer deadline risks failing the deploy.
 *
 * Deliberately not longer: this is a failsafe, not the mechanism. When boot
 * is pathologically slow, the gate opening early merely restores the
 * previous un-gated behaviour, whereas an exhausted probe budget takes the
 * whole deployment down. Raise via BOOT_READY_DEADLINE_MS only with
 * evidence of the real budget.
 */
const DEFAULT_BOOT_READY_DEADLINE_MS = 10_000;

export type BootPhase =
  /** markBootStarted() was never called — nothing to wait for (tests, scripts). */
  | "not-started"
  | "in-progress"
  | "complete"
  | "failed"
  /** Still running, but past the deadline — reported ready to protect the deploy. */
  | "timed-out";

export interface BootDiagnostics {
  phase: BootPhase;
  ready: boolean;
  /** Whole seconds since the process started, for correlating cold starts. */
  uptimeSec: number;
  /** Milliseconds spent in bootstrap: elapsed so far, or the final duration. */
  bootMs: number | null;
}

interface BootRecord {
  startedAt: number | null;
  settledAt: number | null;
  failed: boolean;
}

const record: BootRecord = { startedAt: null, settledAt: null, failed: false };
let readyLogged = false;
/** End of the last completed bootstrap stage, for per-stage timing. */
let lastPhaseAt: number | null = null;

function deadlineMs(): number {
  const parsed = Number(process.env["BOOT_READY_DEADLINE_MS"]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BOOT_READY_DEADLINE_MS;
}

/** Called immediately before the bootstrap chain is kicked off. */
export function markBootStarted(): void {
  record.startedAt = Date.now();
  record.settledAt = null;
  record.failed = false;
  readyLogged = false;
  lastPhaseAt = null;
}

/** Called when every schema guard, seed and scheduler has settled. */
export function markBootComplete(): void {
  if (record.settledAt !== null) return;
  record.settledAt = Date.now();
  logger.info(
    { bootMs: record.settledAt - (record.startedAt ?? record.settledAt) },
    "Bootstrap complete — readiness probe will now pass",
  );
}

/**
 * Called from the bootstrap chain's `.catch`. Marks boot settled-but-failed so
 * the probe stops holding traffic; the process is no less capable than it was
 * before this gate existed.
 */
export function markBootFailed(err: unknown): void {
  if (record.settledAt !== null) return;
  record.settledAt = Date.now();
  record.failed = true;
  logger.error(
    { err, bootMs: record.settledAt - (record.startedAt ?? record.settledAt) },
    "Bootstrap failed — reporting ready anyway so the deploy is not held down",
  );
}

/**
 * Record how long one stage of the bootstrap chain took.
 *
 * Exists to answer a question the aggregate bootMs cannot: WHICH stage owns
 * the cold-start window. The seed group runs unconditionally on every boot
 * while the schema guards short-circuit on a version marker, so before adding
 * a version gate to the seeds — and its attendant "forgot to bump the version,
 * new board never seeds" footgun — measure whether the seeds actually cost
 * anything worth gating.
 */
export function bootPhaseDone(stage: "schema" | "seeds"): void {
  const now = Date.now();
  const stageMs = now - (lastPhaseAt ?? record.startedAt ?? now);
  lastPhaseAt = now;
  logger.info(
    { stage, stageMs, sinceBootStartMs: now - (record.startedAt ?? now) },
    "Bootstrap stage complete",
  );
}

export function bootPhase(): BootPhase {
  if (record.startedAt === null) return "not-started";
  if (record.settledAt !== null) return record.failed ? "failed" : "complete";
  return Date.now() - record.startedAt > deadlineMs() ? "timed-out" : "in-progress";
}

/**
 * Ready unless bootstrap is actively still running inside its deadline.
 * "not-started" counts as ready so unit tests and one-off scripts that never
 * register a bootstrap are not gated.
 */
export function isBootReady(): boolean {
  return bootPhase() !== "in-progress";
}

export function bootDiagnostics(): BootDiagnostics {
  const phase = bootPhase();
  const bootMs =
    record.startedAt === null ? null : (record.settledAt ?? Date.now()) - record.startedAt;

  if (phase === "timed-out" && !readyLogged) {
    readyLogged = true;
    logger.warn(
      { bootMs, deadlineMs: deadlineMs() },
      "Bootstrap outran its readiness deadline — serving traffic while it finishes",
    );
  }

  return { phase, ready: isBootReady(), uptimeSec: Math.round(process.uptime()), bootMs };
}

/** Test-only: return the module to its pristine "never booted" state. */
export function _resetBootStateForTests(): void {
  record.startedAt = null;
  record.settledAt = null;
  record.failed = false;
  readyLogged = false;
  lastPhaseAt = null;
}
