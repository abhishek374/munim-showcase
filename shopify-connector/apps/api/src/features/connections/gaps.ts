import type { DataService } from "../../lib/data-service.js";

export interface StoreGap {
  kind: "scope" | "stream";
  key: string;
  note: string | null;
}

// /me waits on this; a slow or absent data service must not hold the page.
const COVERAGE_TIMEOUT_MS = 1500;

/**
 * What a connected store has not shared, behind "Needs attention": the recommended scopes
 * the app was not granted (stored on the connection at connect time, minus any the last
 * sync saw granted) and the streams the last sync skipped (the data service's manifest, for
 * this tenant only; a skipped stream's `notes.access` says in plain words what is missing). The data service
 * being unreachable leaves the stream part empty rather than failing.
 */
export async function storeGaps(data: DataService, tenantId: string, source: string, missingScopes: string[]): Promise<StoreGap[]> {
  let scopeGaps: StoreGap[] = missingScopes.map((key) => ({ kind: "scope", key, note: null }));
  const gaps: StoreGap[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([
      data.post(`/connectors/${source}/coverage`, { tenantId }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("coverage timed out")), COVERAGE_TIMEOUT_MS);
      }),
    ]);
    // A scope missing at connect time but granted since (the merchant approved an updated
    // app version) is no longer a gap: the last sync's own scope list says so.
    const granted: unknown = r.status === 200 ? r.body?.scopes : undefined;
    if (Array.isArray(granted)) scopeGaps = scopeGaps.filter((g) => !granted.includes(g.key));
    const streams: { name?: unknown; status?: unknown; notes?: unknown }[] = r.status === 200 && Array.isArray(r.body?.streams) ? r.body.streams : [];
    for (const s of streams) {
      if (s.status !== "skipped" || typeof s.name !== "string") continue;
      const notes = s.notes && typeof s.notes === "object" ? (s.notes as Record<string, unknown>) : {};
      const note = [notes.access, notes.scopes].find((n): n is string => typeof n === "string") ?? null;
      gaps.push({ kind: "stream", key: s.name, note: note?.slice(0, 600) ?? null });
    }
  } catch {
    // Not reachable just now: show what the connection itself knows.
  } finally {
    clearTimeout(timer);
  }
  return [...scopeGaps, ...gaps];
}
