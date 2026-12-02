/**
 * The sign-in session: express-session with its rows in Postgres (user_sessions)
 * and its cookie signed with SESSION_SECRET.
 *
 * Both halves must outlive a process. Fly stops, suspends and redeploys this
 * app (auto_stop_machines, `fly secrets set` releases), and a session that
 * lived in process memory, or a cookie signed with a secret made at boot,
 * would sign every board user out on each restart. So the store is the shared
 * Postgres (never MemoryStore) and the secret is a Fly secret (never generated
 * here). lib/session.db.test.ts signs in, builds a second app with a fresh
 * pool and store, and checks the same cookie still authenticates.
 *
 * The secret's fingerprint is logged at boot: if sign-ins stop surviving a
 * restart, compare the fingerprint before and after it. A change means
 * SESSION_SECRET was re-set, which ends every session by design.
 */
import { createHash } from "node:crypto";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import type { RequestHandler } from "express";

export const SESSION_TABLE = "user_sessions";
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type PgPool = NonNullable<connectPgSimple.PGStoreOptions["pool"]>;

/** A short, non-reversible id for the secret, safe to log. */
export function sessionSecretFingerprint(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}

export function sessionMiddleware(opts: {
  pool: PgPool;
  secret: string;
  secure: boolean;
  /** false: no 15-minute prune of expired rows (it wakes Neon from suspend). */
  prune: boolean;
}): RequestHandler {
  const PgSession = connectPgSimple(session);
  return session({
    store: new PgSession({
      pool: opts.pool,
      tableName: SESSION_TABLE,
      pruneSessionInterval: opts.prune ? undefined : false,
      // Table is created via lib/db migration — do not use createTableIfMissing
      // because connect-pg-simple reads a table.sql file that esbuild doesn't bundle.
    }),
    secret: opts.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: opts.secure,
      maxAge: SESSION_MAX_AGE_MS,
    },
  });
}
