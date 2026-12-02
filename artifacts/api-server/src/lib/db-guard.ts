/**
 * pg-pool attaches its own `error` listener to a client only while the
 * client is IDLE in the pool. A client that is checked out (mid-transaction,
 * mid-snapshot write) and gets its socket reset by the server emits `error`
 * with no listener — Node treats that as an uncaught exception and the
 * whole process dies (seen 3-Sep-2026: Neon ECONNRESET during a v3 snapshot
 * write took the api-server down; on Fly that is a restart with every
 * in-flight request lost, locally it is a dead server).
 *
 * connectGuarded() is pool.connect() with a listener for the checked-out
 * window: the error is logged, the in-flight query still rejects through
 * its own promise, and the listener is removed on release so reused clients
 * do not accumulate listeners.
 */
import type { pool as sharedPool } from "@workspace/db";

type Pool = typeof sharedPool;

// No explicit client type: `await pool.connect()` resolves pg's overload by
// the call (no callback → the Promise form), which is the only way to get
// PoolClient without depending on `pg` directly from this package.
export async function connectGuarded(pool: Pool, site: string) {
  const client = await pool.connect();
  const onError = (err: unknown) => {
    console.error(`[db] ${site}: checked-out client failed — the transaction's own promise will reject`, err);
  };
  client.on("error", onError);
  const release = client.release.bind(client);
  client.release = ((err?: Error | boolean) => {
    client.removeListener("error", onError);
    client.release = release;
    return release(err);
  }) as typeof client.release;
  return client;
}
