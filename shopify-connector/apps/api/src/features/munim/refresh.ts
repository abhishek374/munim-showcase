// After a successful sync, a store with a Munim board (MUNIM_BOARDS) gets its brand folder
// re-exported and delivered (data service POST /internal/munim/refresh: incremental export,
// then MUNIM_DELIVERY, then Munim's reload). docs/architecture/munim-export.md "Refresh".
//
// The scheduler awaits it, so a pass (and the sync-prod workflow polling it) lasts until
// Munim has the new data; "Sync now" starts it without waiting. A failure is logged and never
// fails the sync: the board keeps the previous export, and says how old it is (freshness).
//
// A data service error (HTTP 5xx, or no response) is tried once more after 30 s, inside the
// same call: otherwise the board stays stale until the store's next due sync, up to 6 h later
// (9-Oct-2026: one 500 at 02:41 IST was only repaired by the 08:41 pass). 409 (busy) and a
// Munim build that failed are not retried.
import type { Deps } from "../../deps.js";
import type { DataResponse } from "../../lib/data-service.js";

export interface MunimRefreshResult {
  status: "refreshed" | "skipped" | "busy" | "failed" | "unknown";
  detail?: string;
}

export interface MunimRetryOptions {
  /** Wait before the one retry of a data service error. Default 30 s. */
  retryDelayMs?: number;
}

const RETRY_DELAY_MS = 30_000;

/** POST to the data service; an HTTP 5xx or a thrown error is tried once more after the delay. */
async function postWithRetry(
  deps: Deps,
  path: string,
  body: unknown,
  label: string,
  log: (msg: string) => void,
  opts: MunimRetryOptions,
): Promise<DataResponse> {
  const delay = opts.retryDelayMs ?? RETRY_DELAY_MS;
  try {
    const res = await deps.data.post(path, body);
    if (res.status < 500) return res;
    log(`${label} failed (HTTP ${res.status}: ${res.body?.error ?? "no detail"}), retrying in ${Math.round(delay / 1000)}s`);
  } catch (e) {
    log(`${label} failed (${e instanceof Error ? e.message : String(e)}), retrying in ${Math.round(delay / 1000)}s`);
  }
  await new Promise((r) => setTimeout(r, delay));
  return deps.data.post(path, body);
}

export function hasMunimBoard(deps: Deps, tenantId: string): boolean {
  return Boolean(deps.munim?.boards?.[tenantId]);
}

/**
 * The hourly live refresh (data service POST /internal/munim/live): today's part day, up to the
 * last orders pull rounded down to the hour, written beside the settled export and delivered.
 * Nothing settled is rebuilt. Never throws.
 */
export async function publishMunimLive(
  deps: Deps,
  tenantId: string,
  log: (msg: string) => void = (m) => console.log(`[munim-live] ${m}`),
  opts: MunimRetryOptions = {},
): Promise<MunimRefreshResult> {
  if (!hasMunimBoard(deps, tenantId)) return { status: "skipped" };
  const t0 = Date.now();
  try {
    const res = await postWithRetry(deps, "/internal/munim/live", { tenantId }, `${tenantId}: live refresh`, log, opts);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (res.status === 200) {
      const through = res.body?.live?.through ?? null;
      log(`${tenantId}: live ${through ? `through ${through}` : "has no hour after the settled export"} in ${secs}s, delivered ${res.body?.delivered?.kind ?? "no"}`);
      return { status: "refreshed", detail: through ?? undefined };
    }
    if (res.status === 409) {
      log(`${tenantId}: a refresh is already running`);
      return { status: "busy" };
    }
    log(`${tenantId}: live refresh failed (HTTP ${res.status}: ${res.body?.error ?? "no detail"})`);
    return { status: "failed", detail: String(res.body?.error ?? res.status) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`${tenantId}: live refresh failed (${msg})`);
    return { status: "failed", detail: msg };
  }
}

export async function refreshMunimBoard(
  deps: Deps,
  tenantId: string,
  log: (msg: string) => void = (m) => console.log(`[munim-refresh] ${m}`),
  opts: MunimRetryOptions = {},
): Promise<MunimRefreshResult> {
  if (!hasMunimBoard(deps, tenantId)) return { status: "skipped" };
  const t0 = Date.now();
  try {
    const res = await postWithRetry(deps, "/internal/munim/refresh", { tenantId }, `${tenantId}: refresh`, log, opts);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (res.status === 200) {
      const b = res.body ?? {};
      const changed = Array.isArray(b.changed) && b.changed.length ? b.changed.join(",") : "nothing";
      // Munim builds the delivery itself; the data service waits and reports its result.
      const build = b.delivered?.reload?.build as { status?: string; error?: string; stage?: string } | undefined;
      const built = build ? `, Munim build ${build.status ?? "?"}` : "";
      log(`${tenantId}: ${b.mode ?? "?"} export in ${secs}s, changed ${changed}, delivered ${b.delivered?.kind ?? "no"}${built}`);
      if (build?.status === "failed") return { status: "failed", detail: `Munim build failed: ${build.error ?? build.stage ?? "no detail"}` };
      if (build?.status === "unknown") return { status: "unknown", detail: `Munim build result unknown${build.error ? ` (${build.error})` : ""}` };
      return { status: "refreshed", detail: b.mode };
    }
    if (res.status === 409) {
      log(`${tenantId}: a refresh is already running`);
      return { status: "busy" };
    }
    log(`${tenantId}: refresh failed (HTTP ${res.status}: ${res.body?.error ?? "no detail"})`);
    return { status: "failed", detail: String(res.body?.error ?? res.status) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`${tenantId}: refresh failed (${msg})`);
    return { status: "failed", detail: msg };
  }
}
