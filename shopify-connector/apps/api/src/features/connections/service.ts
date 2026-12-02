// Connections: test → store encrypted → sync. Every query filters on the session tenant.
import { randomUUID } from "node:crypto";
import { and, connections, connectorState, desc, eq, jobRuns, syncRuns } from "@workspace/db";
import type { Deps } from "../../deps.js";
import { HttpError } from "./errors.js";
import { cancelUninstallDeletion } from "../privacy/index.js";
import {
  isBareToken,
  migrateOfflineToken,
  parseOAuthSecret,
  parseStaticSecret,
  REFRESH_MARGIN_MS,
  refreshAccessToken,
  ShopifyTokenError,
  staticSecret,
  storedSecretFor,
} from "./shopify-token.js";
import { subscribeAppUninstalled, webhookUri } from "./shopify-webhooks.js";

export { HttpError };

/** A stream as the data service lists it: its name and how often the scheduler pulls it. */
export interface StreamInfo {
  name: string;
  everyHours: number;
}

type ConnRow = typeof connections.$inferSelect;
type RunRow = typeof syncRuns.$inferSelect;

// The stream whose cursor the connection view shows (the core one: the page reads it).
const STREAM = "orders";
// A sync_runs row covers every stream of one sync.
const ALL_STREAMS = "all";
// The synthetic demo store (data service connectors/shopify/fixture.py): never reaches Shopify.
const FIXTURE_SHOP = "munim-demo.myshopify.com";
// A full-history backfill (bulk export) can take a while; a "running" row older than
// this is taken to be from a process that died.
const STALE_RUN_MS = 60 * 60 * 1000;
export const INTERRUPTED_ERROR = "Interrupted: the server restarted (a release or a crash) before this sync finished";

/**
 * At API startup, close every sync still marked running: the process that ran it is gone (a
 * deploy restarts the machine mid-sync, 18-Nov-2026), and an open row would refuse Sync now and
 * the scheduled pass as "already running" for STALE_RUN_MS. Only safe where this process is the
 * only one that runs syncs, i.e. embedded PGlite (index.ts); never with a shared DATABASE_URL.
 * Returns how many rows were closed.
 */
export async function closeInterruptedRuns(db: Deps["db"]): Promise<number> {
  const closed = await db
    .update(syncRuns)
    .set({ status: "failed", finishedAt: new Date(), error: INTERRUPTED_ERROR })
    .where(eq(syncRuns.status, "running"))
    .returning({ id: syncRuns.id });
  // A scheduled pass cut off the same way (the Job runs list).
  await db.update(jobRuns).set({ status: "interrupted", finishedAt: new Date(), error: INTERRUPTED_ERROR }).where(eq(jobRuns.status, "running"));
  return closed.length;
}

function runView(r: RunRow) {
  return {
    id: r.id,
    source: r.source,
    stream: r.stream,
    status: r.status as "running" | "succeeded" | "failed",
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    recordsPulled: r.recordsPulled,
    error: r.error,
  };
}

// The response shape: explicitly picked fields, so the ciphertext can never leak.
function connView(c: ConnRow, cursor: string | null, lastRun: RunRow | undefined) {
  return {
    id: c.id,
    source: c.source,
    accountRef: c.accountRef,
    accountName: c.accountName,
    status: c.status as "active" | "needs_reauth" | "error" | "disconnected",
    timezone: c.timezone,
    currency: c.currency,
    scopes: c.scopes,
    missingScopes: c.missingScopes,
    cursor,
    lastSync: lastRun ? runView(lastRun) : null,
  };
}

export function connectionsService(deps: Deps) {
  const { db, box, data } = deps;

  // The streams one sync runs, in order, with their cadence, as the data service lists
  // them (it owns the connector). An older data service without the listing syncs orders
  // only; one without `everyHours` gets a daily cadence.
  async function streamsFor(source: string): Promise<StreamInfo[]> {
    try {
      const r = await data.post(`/connectors/${source}/streams`, {});
      const list: { name?: unknown; everyHours?: unknown }[] = Array.isArray(r.body?.streams) ? r.body.streams : [];
      if (r.status === 200 && list.length && list.every((s) => typeof s?.name === "string")) {
        return list.map((s) => ({
          name: s.name as string,
          everyHours: typeof s.everyHours === "number" && s.everyHours > 0 ? s.everyHours : 24,
        }));
      }
    } catch {
      // fall through
    }
    return [{ name: STREAM, everyHours: 24 }];
  }

  async function view(tenantId: string, c: ConnRow) {
    const [state] = await db
      .select()
      .from(connectorState)
      .where(and(eq(connectorState.tenantId, tenantId), eq(connectorState.source, c.source), eq(connectorState.stream, STREAM)));
    const [run] = await db
      .select()
      .from(syncRuns)
      .where(and(eq(syncRuns.tenantId, tenantId), eq(syncRuns.source, c.source)))
      .orderBy(desc(syncRuns.startedAt))
      .limit(1);
    return connView(c, state?.cursor ?? null, run);
  }

  const sealInto = (tenantId: string, conn: ConnRow, patch: Partial<ConnRow> & { stored: string }) => {
    const { stored, ...rest } = patch;
    return db
      .update(connections)
      .set({ secretCiphertext: box.seal(stored, tenantId, conn.source), updatedAt: new Date(), ...rest })
      .where(and(eq(connections.id, conn.id), eq(connections.tenantId, tenantId)));
  };

  // A bare Shopify token from before expiring tokens: exchanged once for an expiring pair,
  // which replaces it (Shopify revokes the old one). Not our app's token (a pasted one):
  // marked, kept and used as-is. Anything else going wrong (network, Shopify down): the old
  // token this time, migration retried on the next use. Tokens are never logged.
  async function migrated(tenantId: string, conn: ConnRow, token: string): Promise<string> {
    const app = deps.shopifyApp;
    if (conn.source !== "shopify" || !app || conn.accountRef === FIXTURE_SHOP) return token;
    const migrate = deps.migrateShopifyToken ?? ((shop: string, t: string) => migrateOfflineToken(shop, t, app.apiKey, app.apiSecret));
    try {
      const next = await migrate(conn.accountRef, token);
      // A new token has no webhook subscription yet (as on a reinstall).
      await sealInto(tenantId, conn, { stored: storedSecretFor(next), webhooksSubscribedAt: null });
      console.log(`[connections] ${tenantId}: Shopify offline token migrated to an expiring one`);
      return next.access_token;
    } catch (e) {
      if (!(e instanceof ShopifyTokenError && e.oauthError === "invalid_subject_token")) {
        console.error(`[connections] ${tenantId}: Shopify token migration failed, old token used:`, e instanceof Error ? e.message : e);
        return token;
      }
      // Another caller may have just migrated it (which revoked it): use the stored pair.
      const [now] = await db.select().from(connections).where(and(eq(connections.id, conn.id), eq(connections.tenantId, tenantId)));
      if (now && !isBareToken(box.open(now.secretCiphertext, tenantId, now.source))) return liveSecret(tenantId, now);
      await sealInto(tenantId, conn, { stored: staticSecret(token) });
      return token;
    }
  }

  // The secret the data service gets: a stored token as-is (a bare legacy one migrated
  // first), or for an OAuth envelope its access token, refreshed first (and the new pair
  // stored) when it is about to lapse.
  async function liveSecret(tenantId: string, conn: ConnRow): Promise<string> {
    const stored = box.open(conn.secretCiphertext, tenantId, conn.source);
    if (isBareToken(stored)) return migrated(tenantId, conn, stored);
    const kept = parseStaticSecret(stored);
    if (kept) return kept.accessToken;
    const oauth = parseOAuthSecret(stored);
    if (!oauth) return stored;
    if (oauth.expiresAt - Date.now() > REFRESH_MARGIN_MS) return oauth.accessToken;
    const app = deps.shopifyApp;
    if (!app) throw new HttpError(500, "Shopify app credentials are not configured", "not_configured");
    const refresh = deps.refreshShopifyToken ?? ((shop: string, token: string) => refreshAccessToken(shop, token, app.apiKey, app.apiSecret));
    const next = await refresh(conn.accountRef, oauth.refreshToken);
    await sealInto(tenantId, conn, { stored: storedSecretFor(next) });
    return next.access_token;
  }

  /**
   * Subscribe our app's app/uninstalled webhook on this store, once (post-install, and on
   * the next sync of a store installed before this existed). Only for our own OAuth app's
   * token: a merchant's own Dev Dashboard app or a pasted token would sign with a secret we
   * do not hold. Never fails the caller: a miss is logged and retried on the next sync.
   */
  async function ensureUninstallWebhook(tenantId: string): Promise<boolean> {
    const origin = deps.shopifyApp?.publicOrigin;
    if (!origin) return false;
    const [conn] = await db
      .select()
      .from(connections)
      .where(and(eq(connections.tenantId, tenantId), eq(connections.source, "shopify")));
    if (!conn || conn.status !== "active" || conn.webhooksSubscribedAt) return false;
    try {
      if (!parseOAuthSecret(box.open(conn.secretCiphertext, tenantId, conn.source))) return false;
      const token = await liveSecret(tenantId, conn);
      await (deps.subscribeShopifyWebhooks ?? subscribeAppUninstalled)(conn.accountRef, token, webhookUri(origin));
      await db
        .update(connections)
        .set({ webhooksSubscribedAt: new Date() })
        .where(and(eq(connections.id, conn.id), eq(connections.tenantId, tenantId)));
      return true;
    } catch (e) {
      console.error(`[connections] app/uninstalled subscription for ${tenantId} failed:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  return {
    streamsFor,
    ensureUninstallWebhook,

    async list(tenantId: string) {
      const rows = await db.select().from(connections).where(eq(connections.tenantId, tenantId));
      return Promise.all(rows.map((c) => view(tenantId, c)));
    },

    /** `secret` is what the data service tests with; `stored` is what is kept (the OAuth envelope).
     *  `granted`: the scopes Shopify named with an OAuth token, kept when the test (which reads
     *  the token's access scopes from Shopify) returns none. */
    async connectShopify(tenantId: string, shopDomain: string, secret: string, stored: string = secret, granted: string[] = []) {
      const test = await data.post("/connectors/shopify/test", { accountRef: shopDomain, secret });
      if (test.status === 401) throw new HttpError(422, test.body?.error ?? "Shopify rejected the credentials", "bad_credentials");
      if (test.status !== 200) throw new HttpError(422, test.body?.error ?? "Could not connect to Shopify", test.body?.code);
      const t = test.body;
      if (!t.ok) throw new HttpError(422, t.error ?? "The token is missing required scopes", "missing_scopes");
      // One store per tenant in v1: raw data is keyed by tenant + source, so a second
      // store would be mixed into the first one's numbers. Same store = token refresh.
      const [existing] = await db
        .select()
        .from(connections)
        .where(and(eq(connections.tenantId, tenantId), eq(connections.source, "shopify")));
      if (existing && existing.accountRef !== t.accountRef) {
        throw new HttpError(409, `This account is already connected to ${existing.accountRef}`, "different_store");
      }
      const values = {
        accountRef: t.accountRef as string,
        accountName: t.accountName as string | null,
        secretCiphertext: box.seal(stored, tenantId, "shopify"),
        scopes: Array.isArray(t.scopes) && t.scopes.length ? (t.scopes as string[]) : granted,
        missingScopes: t.missingScopes as string[],
        status: "active",
        timezone: t.timezone as string | null,
        currency: t.currency as string | null,
        updatedAt: new Date(),
        // A new token (a reinstall above all) has no webhook subscription yet.
        webhooksSubscribedAt: null,
      };
      const [row] = await db
        .insert(connections)
        .values({ id: randomUUID(), tenantId, source: "shopify", ...values })
        .onConflictDoUpdate({ target: [connections.tenantId, connections.source], set: values })
        .returning();
      // Installed again before the uninstall deadline: keep the data (shop/redact still wins).
      await cancelUninstallDeletion(db, tenantId);
      // A brand just onboarded: its first sync starts now, not at the next scheduled pass, so
      // the board and the business profile's draft follow it within minutes (founder, 4-Oct).
      if (!existing) deps.kickSync?.();
      return view(tenantId, row!);
    },

    /**
     * One sync = the streams asked for (default: every stream the data service lists for
     * the source), in the source's order (orders first), each with its own cursor. A later
     * stream failing does not undo an earlier one: each cursor advances only after its own
     * pull has landed. The run fails when the core stream (the source's first) is in it and
     * fails, or when every stream in it fails; otherwise it succeeds and `error` names any
     * stream that could not be refreshed. The run's `stream` is "all" or the names synced.
     *
     * `live`: the hourly light pull (data service sync.py "Live pulls", scheduler.ts liveTick):
     * the last ~day of the streams asked for, recorded as `live:<names>` so the scheduler never
     * counts it as an attempt of the regular streams, and NO connector_state change (cursor,
     * lastSuccessAt): the regular 6-hourly pull stays due on its own slots.
     */
    async sync(tenantId: string, source: string, only?: string[], opts: { live?: boolean } = {}) {
      const live = Boolean(opts.live);
      const [conn] = await db
        .select()
        .from(connections)
        .where(and(eq(connections.tenantId, tenantId), eq(connections.source, source)));
      if (!conn) throw new HttpError(404, `No ${source} connection for this account`, "not_connected");
      if (conn.status === "disconnected") {
        throw new HttpError(409, "The Shopify app was uninstalled from this store. Install it again to sync.", "disconnected");
      }

      const [running] = await db
        .select()
        .from(syncRuns)
        .where(and(eq(syncRuns.tenantId, tenantId), eq(syncRuns.source, source), eq(syncRuns.status, "running")))
        .orderBy(desc(syncRuns.startedAt))
        .limit(1);
      if (running && Date.now() - running.startedAt.getTime() < STALE_RUN_MS) {
        throw new HttpError(409, "A sync is already running", "busy");
      }

      const all = (await streamsFor(source)).map((s) => s.name);
      const streams = only ? all.filter((s) => only.includes(s)) : all;
      if (!streams.length) throw new HttpError(400, "No such stream for this source", "bad_request");
      const core = all[0];

      const [run] = await db
        .insert(syncRuns)
        .values({
          id: randomUUID(),
          tenantId,
          source,
          stream: live ? `live:${streams.join(",")}` : streams.length === all.length ? ALL_STREAMS : streams.join(","),
          status: "running",
        })
        .returning();

      const finish = async (patch: Partial<RunRow>) => {
        const [done] = await db
          .update(syncRuns)
          .set({ finishedAt: new Date(), ...patch })
          .where(and(eq(syncRuns.id, run!.id), eq(syncRuns.tenantId, tenantId)))
          .returning();
        return runView(done!);
      };
      const needsReauth = () =>
        db.update(connections).set({ status: "needs_reauth", updatedAt: new Date() }).where(eq(connections.id, conn.id));

      const failures: string[] = [];
      let recordsPulled = 0;
      let firstRunId: string | null = null;
      for (const stream of streams) {
        let secret: string;
        try {
          // Per stream: a long backfill must not outlive an expiring access token.
          secret = await liveSecret(tenantId, conn);
        } catch {
          // The refresh token is spent, expired or revoked (app uninstalled): only a new
          // approval brings the store back.
          await needsReauth();
          return finish({ status: "failed", recordsPulled, error: "Shopify would not renew the access — reconnect the store" });
        }
        const [state] = await db
          .select()
          .from(connectorState)
          .where(and(eq(connectorState.tenantId, tenantId), eq(connectorState.source, source), eq(connectorState.stream, stream)));

        let res;
        try {
          res = await data.post(`/connectors/${source}/pull`, {
            tenantId,
            stream,
            accountRef: conn.accountRef,
            secret,
            cursor: state?.cursor ?? null,
            ...(live ? { live: true } : {}),
          });
        } catch {
          res = { status: 0, body: { error: "The data service did not respond" } };
        }

        if (res.status === 401) {
          await needsReauth();
          return finish({ status: "failed", recordsPulled, error: "Shopify rejected the stored token — reconnect the store" });
        }
        if (res.status !== 200) {
          const error = res.body?.error ?? `Sync failed (HTTP ${res.status})`;
          if (stream === core) return finish({ status: "failed", recordsPulled, error });
          failures.push(`${stream}: ${error}`);
          continue;
        }

        // Advance this stream's cursor only now: its batch has landed and the manifest is written.
        // A live pull never moves it (nor lastSuccessAt): it read only the last day.
        const out = res.body;
        recordsPulled += Number(out.recordsPulled) || 0;
        firstRunId = firstRunId ?? out.runId;
        if (live) continue;
        await db
          .insert(connectorState)
          .values({ tenantId, source, stream, cursor: out.newCursor, lastRunId: out.runId, lastSuccessAt: new Date() })
          .onConflictDoUpdate({
            target: [connectorState.tenantId, connectorState.source, connectorState.stream],
            set: { cursor: out.newCursor, lastRunId: out.runId, lastSuccessAt: new Date() },
          });
      }
      if (failures.length === streams.length) {
        return finish({ status: "failed", recordsPulled, error: `Not refreshed: ${failures.join("; ")}`.slice(0, 500) });
      }
      if (conn.status !== "active" && !live) {
        await db.update(connections).set({ status: "active", updatedAt: new Date() }).where(eq(connections.id, conn.id));
      }
      if (source === "shopify" && !live) await ensureUninstallWebhook(tenantId);
      return finish({
        status: "succeeded",
        recordsPulled,
        dataRunId: firstRunId,
        error: failures.length ? `Not refreshed: ${failures.join("; ")}`.slice(0, 500) : null,
      });
    },
  };
}
