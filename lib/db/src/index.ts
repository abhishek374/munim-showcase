import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

/**
 * pg emits `error` on the pool when an idle client is terminated by a database
 * restart or failover. The pool has already discarded that client; the listener
 * prevents Node from treating the event as unhandled so a later query can open
 * a fresh connection.
 */
function attachIdleClientErrorHandler(target: InstanceType<typeof Pool>, name: string): void {
  target.on("error", (error) => {
    console.error(`[db] ${name} idle client failed; the pool will reconnect on the next query`, error);
  });
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // 10 connections handles concurrent startup load without exhausting the
  // hosted Postgres limit (~107 on Neon serverless). The previous cap of 5
  // was too low: runStartupSchema holds 1 dedicated client while 6 parallel
  // ensure*() schema guards each need their own pool.query() slots, plus the
  // session store, WhatsApp init, and materialization worker transactions all
  // competing at the same moment — 5 connections couldn't serve them.
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});
attachIdleClientErrorHandler(pool, "shared pool");
export const db = drizzle(pool, { schema });

// A second, smaller pool reserved for auth/session/health/board-metadata —
// the requests that decide whether a user sees a working app at all. On the
// shared `pool`, materialization's waitForPublishedSnapshot polling and the
// /api/v3/snapshot-status endpoint (polled every 3s) could starve it under a
// warming storm, turning /api/boards/:id and /api/auth/me into 503s ("Board
// temporarily unavailable") even though the database itself was healthy.
// Materialization, pulse, digest, and ask stay on the main `pool`.
export const criticalPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  // Client-side cap. Nothing on this pool (auth, session, health, board
  // metadata) legitimately runs 30 s; without it a database that accepts
  // connections but stalls pins all four clients and every sign-in waits.
  // Enforced by pg in-process, so it works through Neon's transaction pooler.
  query_timeout: 30_000,
});
attachIdleClientErrorHandler(criticalPool, "critical pool");
export const criticalDb = drizzle(criticalPool, { schema });

/**
 * A standalone connection, NOT from a pool.
 *
 * For work that must hold ONE connection for its whole lifetime — e.g. a
 * session-level advisory lock representing single-instance ownership, where the
 * lock must live and die with the connection and must never be recycled back
 * into a pool. The caller owns the returned client and is responsible for
 * `connect()` and `end()`.
 */
export function createStandaloneClient(): InstanceType<typeof pg.Client> {
  return new pg.Client({ connectionString: process.env.DATABASE_URL });
}

export * from "./schema";
