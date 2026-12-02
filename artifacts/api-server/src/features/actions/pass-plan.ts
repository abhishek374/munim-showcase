/**
 * Which flagged rows a background pass investigates, and in what shape — pure.
 *
 * §17 item 2 / §18.1: at most N per board per pass (N = 5), ranked by
 * severity then impact (highest first), never first-found. Rows that already
 * hold a current investigation are skipped unless the caller says otherwise.
 *
 * §18.2: every board's picks go into ONE queue that runs under a single
 * overall concurrency limit — investigation is metric-shaped and
 * board-agnostic, so a Product Catalogue row and an Inventory & Cash row run
 * side by side. Two rows whose investigation is the same target (two SKUs out
 * at the same store both investigate that store's week) share one run; the
 * result is saved to each.
 *
 * §18.3's entity merge happens BEFORE this, in the ledger: by the time rows
 * reach here a SKU flagged by two providers is already one row, listing both
 * boards, and counts against each board's budget once.
 */
import { SEVERITY_ORDER, type ActionSeverity } from "./types.js";

export interface PassCandidate {
  ledgerKey: string;
  severity: ActionSeverity;
  impactRupees: number;
  /** false when the ledger already holds a valid investigation for this key. */
  needsInvestigation: boolean;
  /** false when the row has no metric to investigate (kept for lifecycle only). */
  investigable: boolean;
  /** Boards whose items reference this row — a merged row lists more than one. */
  boards: string[];
  /** The investigation's own identity (ledgerKeyForTarget); "" when not investigable. */
  targetKey: string;
}

/** §18.1 — `ACTIONS_RCA_PER_BOARD` overrides. */
export const DEFAULT_MAX_PER_BOARD = 5;

/**
 * §18.2 — `ACTIONS_RCA_CONCURRENCY` overrides. Measured 4-Sep against the
 * real engine (HANDOFF §18.4): every investigation is ~40 executor calls into
 * the Python data service, which is ONE process on one shared CPU in prod
 * (fly.data-prod.toml) — so concurrency overlaps the Node/HTTP/Neon latency
 * around those calls but not the calls themselves. Six store investigations:
 * 16.5 s at 1 in flight, 14.5 s at 3, 14.0 s at 6, while each investigation's
 * own latency grew from 2.7 s to 13 s. Three takes what there is to take
 * without starving a human's on-demand explain or a board load on the same
 * data service, and holds at most 3 of the shared Neon pool's 10 clients.
 * Give the data service more workers (measured: 3 workers → 6.4 s at 3 in
 * flight) and this is the number to raise with it.
 */
export const DEFAULT_CONCURRENCY = 3;

const rank = <T extends PassCandidate>(a: T, z: T): number =>
  SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[z.severity] || z.impactRupees - a.impactRupees;

/** One board's slice: severity then impact, at most N, each key once. */
export function selectForInvestigation<T extends PassCandidate>(candidates: T[], maxPerBoard: number): T[] {
  const seen = new Set<string>();
  return [...candidates]
    .sort(rank)
    .filter((c) => {
      if (!c.investigable || !c.needsInvestigation) return false;
      if (seen.has(c.ledgerKey)) return false;
      seen.add(c.ledgerKey);
      return true;
    })
    .slice(0, Math.max(0, maxPerBoard));
}

/** One engine run, saved to every row that shares the target. */
export interface QueueEntry<T> {
  targetKey: string;
  candidates: T[];
}

/**
 * Every board's budget-selected rows, as one ranked queue grouped by target.
 * A row on two boards is picked once and counts as served for both;
 * `skippedForBudget` is what each board had pending and did not get.
 */
export function buildQueue<T extends PassCandidate>(
  candidates: T[],
  boards: string[],
  maxPerBoard: number,
): { queue: QueueEntry<T>[]; skippedForBudget: Record<string, number> } {
  const picked = new Map<string, T>();
  for (const board of boards) {
    for (const c of selectForInvestigation(candidates.filter((x) => x.boards.includes(board)), maxPerBoard)) {
      if (!picked.has(c.ledgerKey)) picked.set(c.ledgerKey, c);
    }
  }
  const skippedForBudget: Record<string, number> = {};
  for (const board of boards) {
    const pending = new Set(
      candidates.filter((c) => c.boards.includes(board) && c.investigable && c.needsInvestigation).map((c) => c.ledgerKey),
    );
    skippedForBudget[board] = [...pending].filter((k) => !picked.has(k)).length;
  }
  const byTarget = new Map<string, QueueEntry<T>>();
  for (const c of [...picked.values()].sort(rank)) {
    const entry = byTarget.get(c.targetKey) ?? { targetKey: c.targetKey, candidates: [] };
    entry.candidates.push(c);
    byTarget.set(c.targetKey, entry);
  }
  return { queue: [...byTarget.values()], skippedForBudget };
}

/**
 * `fn` over `items` with at most `limit` in flight, results in input order.
 * A rejection propagates like Promise.all's would — callers that want the
 * rest to finish catch inside `fn`.
 */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}
