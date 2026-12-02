/**
 * Read a board endpoint the way the board does — the materialized snapshot
 * (read-through, same canonical key) — and fall back to the data service
 * directly when the snapshot's payload cannot be loaded from this process.
 *
 * The fallback matters in two real cases: local dev without object storage
 * (the payload store is per-process memory, so a pass running outside the
 * api-server process sees the snapshot ROW but not its bytes), and a replica
 * that lost the race to materialize. Either way the pass must still scan;
 * a wrong read is worse than a slower one, so the fallback is logged, never
 * silent. This is the same fetch the worker's own v3-endpoint handler makes.
 */
import { DATA_SVC } from "../../ask/config.js";
import { logger } from "../../../lib/logger.js";
import { readThrough } from "../../materializations/read-through.js";

export async function boardEndpointJson<T>(path: string, query = ""): Promise<T> {
  try {
    const { payload } = await readThrough(path, query);
    return JSON.parse(payload.toString("utf8")) as T;
  } catch (err) {
    logger.info({ err: err instanceof Error ? err.message : String(err), path, query }, "actions-scan: snapshot unavailable — reading the data service directly");
  }
  const url = `${DATA_SVC}/data/v3/${path}${query ? `?${query}` : ""}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`Data service ${r.status} for ${url}`);
  return (await r.json()) as T;
}
