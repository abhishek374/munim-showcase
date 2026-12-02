/**
 * The visitor demo's limits — how many live Ask questions a guest gets, and how
 * many guest visits a day may start — counted in Postgres so they hold across
 * restarts and across every API machine.
 *
 * Settings (env, read on each call so a Fly secret change needs no code):
 *   DEMO_ASK              on | off   live Ask for guests (default on). Off: the
 *                                    guest sees the saved sample answers only.
 *   DEMO_ASK_PER_VISITOR  5          questions per visitor per day (signed cookie id)
 *   DEMO_ASK_PER_IP       3 × above  questions per address per day — the fallback
 *                                    for a visitor who clears the cookie; looser
 *                                    than per-visitor because offices share one
 *   DEMO_ASK_DAILY_TOTAL  20         guest questions per day, all visitors (founder, 5-Oct)
 *   DEMO_GUEST            on | off   the guest entry itself (default on)
 *   DEMO_GUEST_TTL_HOURS  24         how long a guest visit lasts
 *   DEMO_GUESTS_PER_DAY   500        new guest visitors per day, all addresses
 *   DEMO_GUESTS_PER_IP    20         new guest visitors per address per day
 *   DEMO_CONTACT_URL      "Ask Abhishek for your own store": the website's check-up form
 * A "day" is the calendar day in India (Asia/Kolkata).
 *
 * WHERE the counters live: rows of the existing `user_sessions` table (the
 * express-session store), sid `demo:<what>:<day>:<who>`, so no schema change
 * was needed. The table is a plain sid → JSON-text → expiry store, its expired
 * rows are pruned by connect-pg-simple already, and a counter sid can never be
 * loaded as a session: a session id reaches the store only from a cookie
 * signed with SESSION_SECRET, and these ids are never issued as one. Each
 * increment is ONE atomic upsert that refuses past the cap, so two machines
 * cannot both take the last question. Addresses are stored hashed, never raw.
 * (If a dedicated table is wanted later: `demo_counter(key text primary key,
 * count int, expires_at timestamptz)` with the same upsert.)
 */
import { createHash } from "node:crypto";

export interface DemoConfig {
  askOn: boolean;
  perVisitor: number;
  perIp: number;
  dailyTotal: number;
  guestOn: boolean;
  ttlMs: number;
  guestsPerDay: number;
  guestsPerIp: number;
  contactUrl: string;
}

// The check-up request form on the Munim Intelligence website (founder, 5-Oct): no wa.me link
// and no phone number of Abhishek's anywhere a visitor or guest can see. Opened in the same tab.
export const DEFAULT_CONTACT_URL = "https://munim-d2c-web-prod.fly.dev/?utm_source=demo#request";

function num(raw: string | undefined, dflt: number): number {
  const n = Number((raw ?? "").trim());
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

function off(raw: string | undefined): boolean {
  return /^(off|false|0|no)$/i.test((raw ?? "").trim());
}

export function demoConfig(env: NodeJS.ProcessEnv = process.env): DemoConfig {
  const perVisitor = num(env["DEMO_ASK_PER_VISITOR"], 5);
  return {
    askOn: !off(env["DEMO_ASK"]),
    perVisitor,
    perIp: num(env["DEMO_ASK_PER_IP"], perVisitor * 3),
    dailyTotal: num(env["DEMO_ASK_DAILY_TOTAL"], 20),
    guestOn: !off(env["DEMO_GUEST"]),
    ttlMs: Math.max(1, num(env["DEMO_GUEST_TTL_HOURS"], 24)) * 3_600_000,
    guestsPerDay: num(env["DEMO_GUESTS_PER_DAY"], 500),
    guestsPerIp: num(env["DEMO_GUESTS_PER_IP"], 20),
    contactUrl: (env["DEMO_CONTACT_URL"] ?? "").trim() || DEFAULT_CONTACT_URL,
  };
}

/** The calendar day in India, YYYY-MM-DD. */
export function demoDay(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** An address, hashed (counters never store a raw IP). */
export function ipKey(ip: string | undefined): string {
  return createHash("sha256").update(`munim-demo:${ip ?? "unknown"}`).digest("base64url").slice(0, 22);
}

// ── The counter store ─────────────────────────────────────────────────────────

export interface CounterStore {
  /** Add one to `key` unless it already holds `cap`; true when the one was taken. Atomic. */
  take(key: string, cap: number, expiresAt: Date): Promise<boolean>;
  /** Give one back (a later limit refused the same request). */
  give(key: string): Promise<void>;
  /** The current count (0 when absent or expired). */
  peek(key: string): Promise<number>;
}

/** Counters as rows of `user_sessions` (see the module doc). */
export function dbCounterStore(): CounterStore {
  const pool = async () => (await import("@workspace/db")).criticalPool;
  // The value is built as json and assigned to `sess`, which works whether the
  // column is text (this repo's schema) or json (connect-pg-simple's own DDL).
  const count = `coalesce(((user_sessions.sess::text)::json->>'demoCount')::int, 0)`;
  return {
    async take(key, cap, expiresAt) {
      if (cap <= 0) return false;
      const { rows } = await (await pool()).query(
        `INSERT INTO user_sessions (sid, sess, expire)
         VALUES ($1, json_build_object('cookie', json_build_object('originalMaxAge', null), 'demoCount', 1), $2)
         ON CONFLICT (sid) DO UPDATE
           SET sess = json_build_object('cookie', json_build_object('originalMaxAge', null), 'demoCount',
                        CASE WHEN user_sessions.expire < now() THEN 1 ELSE ${count} + 1 END),
               expire = CASE WHEN user_sessions.expire < now() THEN EXCLUDED.expire ELSE user_sessions.expire END
           WHERE user_sessions.expire < now() OR ${count} < $3
         RETURNING sid`,
        [key, expiresAt, cap],
      );
      return rows.length === 1;
    },
    async give(key) {
      await (await pool()).query(
        `UPDATE user_sessions
            SET sess = json_build_object('cookie', json_build_object('originalMaxAge', null), 'demoCount', greatest(${count} - 1, 0))
          WHERE sid = $1`,
        [key],
      );
    },
    async peek(key) {
      const { rows } = await (await pool()).query(
        `SELECT ${count} AS n FROM user_sessions WHERE sid = $1 AND expire >= now()`,
        [key],
      );
      return rows[0] ? Number(rows[0].n) : 0;
    },
  };
}

/** In-process counters, for tests. */
export function memoryCounterStore(): CounterStore & { counts: Map<string, number> } {
  const counts = new Map<string, number>();
  return {
    counts,
    async take(key, cap) {
      const n = counts.get(key) ?? 0;
      if (n >= cap) return false;
      counts.set(key, n + 1);
      return true;
    },
    async give(key) {
      counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1));
    },
    async peek(key) {
      return counts.get(key) ?? 0;
    },
  };
}

let store: CounterStore | undefined;
function counters(): CounterStore {
  return (store ??= dbCounterStore());
}

/** Tests: replace the counter store (undefined restores the database one). */
export function _setCounterStoreForTest(s: CounterStore | undefined): void {
  store = s;
}

/** Counters live two days: a day's counter is never read after its day ends. */
function expiry(now: Date): Date {
  return new Date(now.getTime() + 48 * 3_600_000);
}

type Limit = { key: string; cap: number; which: "visitor" | "address" | "daily" };

/** Take each limit in order; on the first refusal give back what was taken. */
async function takeAll(limits: Limit[], now: Date): Promise<{ ok: true } | { ok: false; which: Limit["which"] }> {
  const taken: string[] = [];
  for (const l of limits) {
    if (await counters().take(l.key, l.cap, expiry(now))) {
      taken.push(l.key);
      continue;
    }
    await Promise.all(taken.map((k) => counters().give(k).catch(() => {})));
    return { ok: false, which: l.which };
  }
  return { ok: true };
}

function askLimits(vid: string, ip: string | undefined, cfg: DemoConfig, now: Date): Limit[] {
  const day = demoDay(now);
  return [
    { key: `demo:ask:${day}:v:${vid}`, cap: cfg.perVisitor, which: "visitor" },
    { key: `demo:ask:${day}:ip:${ipKey(ip)}`, cap: cfg.perIp, which: "address" },
    { key: `demo:ask:${day}:all`, cap: cfg.dailyTotal, which: "daily" },
  ];
}

/** Reserve one live question for this guest; refused past any of the three limits. */
export async function reserveDemoQuestion(
  vid: string,
  ip: string | undefined,
  cfg: DemoConfig = demoConfig(),
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; which: "visitor" | "address" | "daily" }> {
  return takeAll(askLimits(vid, ip, cfg, now), now);
}

/** Questions this guest can still ask today (the tightest of the three limits). */
export async function demoQuestionsLeft(
  vid: string,
  ip: string | undefined,
  cfg: DemoConfig = demoConfig(),
  now: Date = new Date(),
): Promise<number> {
  const left = await Promise.all(askLimits(vid, ip, cfg, now).map(async (l) => l.cap - (await counters().peek(l.key))));
  return Math.max(0, Math.min(...left));
}

/** Admit one NEW guest visitor (a new throwaway user row); refused past the daily caps. */
export async function admitNewGuest(
  ip: string | undefined,
  cfg: DemoConfig = demoConfig(),
  now: Date = new Date(),
): Promise<boolean> {
  const day = demoDay(now);
  const r = await takeAll(
    [
      { key: `demo:enter:${day}:ip:${ipKey(ip)}`, cap: cfg.guestsPerIp, which: "address" },
      { key: `demo:enter:${day}:all`, cap: cfg.guestsPerDay, which: "daily" },
    ],
    now,
  );
  return r.ok;
}
