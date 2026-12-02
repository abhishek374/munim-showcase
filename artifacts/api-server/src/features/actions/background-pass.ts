/**
 * The background investigation pass — HANDOFF-actions-across-boards.md §17
 * item 2, reshaped by §18. Never on a request path.
 *
 * In order:
 *   1. every board's server-side severity scan (snapshot reads, in parallel);
 *   2. ONE ledger reconcile over every provider's flagged items together —
 *      this is where §18.3's entity merge happens: the same SKU flagged by
 *      two providers becomes one row before anything is ranked;
 *   3. rank each board's rows by severity then impact, take at most
 *      `maxPerBoard` per board, and put every board's picks into ONE queue
 *      (§18.2) — investigation is metric-shaped and board-agnostic, so rows
 *      from different boards run side by side; rows whose target coincides
 *      share one engine run;
 *   4. run the queue under a single overall concurrency limit, with the
 *      holistic scan (Phase 3, an LLM call — a different resource) alongside;
 *   5. cross-reference rows whose investigations verified the same slice.
 * Every step is timed so the pass can report real numbers.
 *
 * Budget discipline: `maxPerBoard` bounds HOW MANY investigations a board
 * gets per pass; `concurrency` bounds how many are in flight at once;
 * RCA_BUDGETS inside each call bounds how deep one goes. None is a second
 * copy of another.
 */
import { brandState } from "../../lib/brand-context.js";
import { logger } from "../../lib/logger.js";
import { fetchDataVersion } from "../materializations/data-version.js";
import { ACTIONS_BOARD_SUMMARY, runBoardSummaries } from "./board-summary.js";
import { dropRepeatedPatterns, holisticScanInventory, holisticScanProductCatalogue } from "./holistic-scan.js";
import { registryLookbackScan } from "./scan/registry.js";
import { scanWebFlow, WEB_FLOW } from "./scan/web-flow.js";
import { listBoardInsights, needsInvestigation, saveInvestigation, setRelatedKeys, syncFlaggedItems, syncHolisticItems, type HolisticItem, syncAuthoredItems, listInsightsForBoards } from "./insight-ledger.js";
import { investigateTarget } from "./investigate.js";
import { ledgerKeyForTarget } from "./investigation-target.js";
import { buildQueue, DEFAULT_CONCURRENCY, DEFAULT_MAX_PER_BOARD, mapWithConcurrency, type PassCandidate } from "./pass-plan.js";
import { INVENTORY_AGING, scanInventoryAging } from "./scan/inventory-aging.js";
import { NETWORK_PULSE, scanNetworkPulse } from "./scan/network-pulse.js";
import { PRODUCT_CATALOGUE, scanProductCatalogue } from "./scan/product-catalogue.js";
import type { InsightRow, ScannedActionItem } from "./types.js";
import { filterVisibleItems, isActionBoardVisible } from "./capability-filter.js";

export interface BoardScan {
  slug: string;
  title: string;
  tile: string;
  scan: () => Promise<ScannedActionItem[]>;
  holistic?: () => Promise<{ items: HolisticItem[]; ms: number; digestBytes: number }>;
}

/** The boards with a server-callable scan. Phase 1b's generic scanner replaces this list. */
export const SCANNABLE_BOARDS: BoardScan[] = [
  { ...INVENTORY_AGING, scan: scanInventoryAging, holistic: holisticScanInventory },
  { ...PRODUCT_CATALOGUE, scan: scanProductCatalogue, holistic: holisticScanProductCatalogue },
  { ...NETWORK_PULSE, scan: scanNetworkPulse },
  { ...WEB_FLOW, scan: scanWebFlow },
];

export interface InvestigatedEntry {
  ledgerKey: string;
  /** The engine run's identity — rows listing the same one shared a single run this pass. */
  targetKey: string;
  entityLabel: string;
  /** Every board with an item on this row — more than one is a §18.3 merge. */
  boards: string[];
  verdict: string | null;
  ms: number;
  itemTitles: string[];
}

export interface BoardPassReport {
  slug: string;
  flagged: number;
  ledgerRows: number;
  candidates: number;
  scanMs: number;
  investigated: InvestigatedEntry[];
  skippedForBudget: number;
  holistic: { items: number; ms: number; digestBytes: number; titles: string[] } | null;
  lookback: { items: number; ms: number; titles: string[] } | null;
  error?: string;
}

export interface PassReport {
  dataVersion: string | null;
  maxPerBoard: number;
  concurrency: number;
  /** The one queue: rows picked across every board, distinct engine runs, and the wall-clock for all of them together. */
  queue: { rows: number; runs: number; ms: number };
  boards: BoardPassReport[];
  totalMs: number;
}

export interface PassOptions {
  boards?: string[];
  maxPerBoard?: number;
  concurrency?: number;
  holistic?: boolean;
  /** false = skip the board summaries even with ACTIONS_BOARD_SUMMARY on (tests, single-board runs). */
  summaries?: boolean;
  /** Re-run rows that already hold an investigation (a manual "investigate again"). */
  force?: boolean;
  /** Replace SCANNABLE_BOARDS — tests and demonstrations feed real payloads through the real pipeline. */
  scans?: BoardScan[];
  onEvent?: (stage: string, detail?: string) => void;
}

function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(raw) && raw >= min ? raw : fallback;
}

const _running_st = brandState(() => ({ v: null as Promise<PassReport> | null })); // per brand (multi-brand)

/** One pass at a time per process; a concurrent caller shares the in-flight one. */
export function runActionsInvestigationPass(opts: PassOptions = {}): Promise<PassReport> {
  const st = _running_st();
  if (st.v) return st.v;
  const p = runPass(opts).finally(() => {
    st.v = null;
  });
  st.v = p;
  return p;
}

type Candidate = PassCandidate & { row: InsightRow };

const boardsOf = (row: InsightRow): string[] => [...new Set(row.itemRefs.map((r) => r.boardSlug))];

async function runPass(opts: PassOptions): Promise<PassReport> {
  const started = performance.now();
  const maxPerBoard = opts.maxPerBoard ?? intFromEnv("ACTIONS_RCA_PER_BOARD", DEFAULT_MAX_PER_BOARD, 0);
  const concurrency = opts.concurrency ?? intFromEnv("ACTIONS_RCA_CONCURRENCY", DEFAULT_CONCURRENCY, 1);
  const emit = opts.onEvent ?? (() => {});
  let dataVersion: string | null = null;
  try {
    dataVersion = (await fetchDataVersion()).dataVersion;
  } catch (err) {
    logger.warn({ err }, "actions-pass: data version unavailable — rows will carry null");
  }

  // A board this brand's data cannot feed is not scanned (capability-filter.ts;
  // every board passes in legacy mode).
  const boards = (opts.scans ?? SCANNABLE_BOARDS).filter(
    (b) => (!opts.boards || opts.boards.includes(b.slug)) && isActionBoardVisible(b.slug),
  );
  const reports = new Map<string, BoardPassReport>(
    boards.map((b) => [b.slug, { slug: b.slug, flagged: 0, ledgerRows: 0, candidates: 0, scanMs: 0, investigated: [], skippedForBudget: 0, holistic: null, lookback: null }]),
  );
  const reportOf = (slug: string): BoardPassReport => reports.get(slug)!;

  // 1. Scan every board — snapshot reads, independent of each other.
  const scanned = await Promise.all(
    boards.map(async (board) => {
      const report = reportOf(board.slug);
      try {
        const t0 = performance.now();
        // Items whose tile or metrics this brand cannot feed are dropped before
        // the ledger sees them — hidden, never a row about a zero.
        const items = filterVisibleItems(await board.scan());
        report.scanMs = performance.now() - t0;
        report.flagged = items.length;
        return { board, items };
      } catch (err) {
        logger.warn({ err, board: board.slug }, "actions-pass: scan failed — board skipped this pass");
        report.error = err instanceof Error ? err.message : String(err);
        return { board, items: null };
      }
    }),
  );
  const ok = scanned.filter((s): s is { board: BoardScan; items: ScannedActionItem[] } => s.items !== null);
  const okSlugs = ok.map((s) => s.board.slug);

  // 2. One reconcile across every provider — the §18.3 merge.
  let rows: InsightRow[] = [];
  if (ok.length) {
    try {
      const t0 = performance.now();
      rows = await syncFlaggedItems(
        ok.flatMap((s) => s.items),
        { boards: okSlugs, dataVersion },
      );
      const ms = performance.now() - t0;
      for (const s of ok) {
        const report = reportOf(s.board.slug);
        report.scanMs += ms;
        report.ledgerRows = rows.filter((r) => r.itemRefs.some((ref) => ref.boardSlug === s.board.slug)).length;
      }
    } catch (err) {
      logger.warn({ err }, "actions-pass: ledger reconcile failed — nothing investigated this pass");
      for (const s of ok) reportOf(s.board.slug).error = err instanceof Error ? err.message : String(err);
      rows = [];
    }
  }

  // 2b. Look-back rows (§21 / §10.2): the registry scanner evaluates every
  // metric with a look-back policy, whichever board owns it, and writes the
  // rows like holistic rows but WITH a target — so they join the candidates
  // below and the pass investigates the very window each one names. A board
  // in this pass with no row this time still syncs an empty list, so its
  // stale look-back rows recover.
  if (ok.length && process.env.ACTIONS_LOOKBACK_SCAN !== "off") {
    try {
      emit("actions-lookback");
      const reg = await registryLookbackScan();
      for (const { board } of ok) {
        const items = reg.byBoard.get(board.slug) ?? [];
        try {
          await syncAuthoredItems(board, items, { dataVersion, ms: reg.ms }, "lookback-scan");
          reportOf(board.slug).lookback = { items: items.length, ms: reg.ms, titles: items.map((i) => i.title) };
        } catch (err) {
          logger.warn({ err, board: board.slug }, "actions-pass: look-back rows could not be written — board's look-back rows untouched");
        }
      }
      try {
        rows = await listInsightsForBoards(okSlugs);
      } catch (err) {
        logger.warn({ err }, "actions-pass: could not re-read the ledger after the look-back scan — its rows wait for the next pass");
      }
    } catch (err) {
      logger.warn({ err }, "actions-pass: registry look-back scan failed — no look-back rows this pass");
    }
  }

  // 3. Rank, budget per board, one queue.
  const candidates: Candidate[] = rows
    .filter((r) => r.source !== "holistic-scan")
    .map((r) => {
      const lead = [...r.itemRefs].sort((a, z) => z.impactRupees - a.impactRupees)[0];
      return {
        row: r,
        ledgerKey: r.ledgerKey,
        severity: lead?.severity ?? "worth_knowing",
        impactRupees: lead?.impactRupees ?? 0,
        needsInvestigation: opts.force ? Boolean(r.target) && r.status !== "resolved" : needsInvestigation(r),
        investigable: Boolean(r.target),
        boards: boardsOf(r),
        targetKey: r.target ? ledgerKeyForTarget(r.target) : "",
      };
    });
  for (const slug of okSlugs) {
    reportOf(slug).candidates = candidates.filter((c) => c.boards.includes(slug) && c.investigable && c.needsInvestigation).length;
  }
  const { queue, skippedForBudget } = buildQueue(candidates, okSlugs, maxPerBoard);
  for (const slug of okSlugs) reportOf(slug).skippedForBudget = skippedForBudget[slug] ?? 0;

  // 4. The queue, bounded; the holistic scans alongside it.
  const queueStart = performance.now();
  const runQueue = mapWithConcurrency(queue, concurrency, async (entry) => {
    const target = entry.candidates[0]!.row.target!;
    const labels = entry.candidates.map((c) => c.ledgerKey).join(" + ");
    emit("actions-investigate", `${target.entityLabel} (${labels})`);
    const run = await investigateTarget(target);
    for (const c of entry.candidates) {
      if (run.investigation && run.rendered) {
        try {
          await saveInvestigation(c.ledgerKey, {
            source: "declarative-scan",
            rendered: run.rendered,
            investigation: run.investigation,
            ms: run.ms,
            dataVersion,
          });
        } catch (err) {
          logger.warn({ err, ledgerKey: c.ledgerKey }, "actions-pass: could not persist the investigation");
        }
      }
      const investigated: InvestigatedEntry = {
        ledgerKey: c.ledgerKey,
        targetKey: c.targetKey,
        entityLabel: target.entityLabel,
        boards: c.boards,
        verdict: run.rendered?.verdict ?? null,
        ms: run.ms,
        itemTitles: c.row.itemRefs.map((r) => r.title),
      };
      for (const slug of c.boards) reports.get(slug)?.investigated.push(investigated);
    }
    logger.info(
      { rows: entry.candidates.map((c) => c.ledgerKey), entity: target.entityLabel, verdict: run.rendered?.verdict ?? null, ms: Math.round(run.ms) },
      "actions-pass: investigated",
    );
  });
  const runHolistic = Promise.all(
    ok
      .filter((s) => (opts.holistic ?? true) && s.board.holistic && process.env.ACTIONS_HOLISTIC_SCAN !== "off")
      .map(async ({ board, items: ruleItems }) => {
        const report = reportOf(board.slug);
        try {
          emit("actions-holistic", board.slug);
          const h = await board.holistic!();
          // A pattern that repeats one of this board's rule items is dropped (holistic-scan.ts dropRepeatedPatterns).
          const { kept, dropped } = dropRepeatedPatterns(h.items, ruleItems);
          if (dropped.length) logger.info({ board: board.slug, dropped }, "actions-pass: holistic patterns that repeat a rule item — dropped");
          await syncHolisticItems({ slug: board.slug, title: board.title, tile: board.tile }, kept, { dataVersion, ms: h.ms });
          report.holistic = { items: kept.length, ms: h.ms, digestBytes: h.digestBytes, titles: kept.map((i) => i.title) };
        } catch (err) {
          logger.warn({ err, board: board.slug }, "actions-pass: holistic scan failed — board's holistic rows untouched");
          report.error = report.error ?? (err instanceof Error ? err.message : String(err));
        }
      }),
  );
  await Promise.all([runQueue, runHolistic]);
  const queueMs = performance.now() - queueStart;

  // 5. Cross-metric cross-reference (§16 item 3, the fuzzier half): two rows
  // whose investigations verified the SAME slice (dimension + contributor)
  // point at each other. A shared measured slice is a fact; it is surfaced
  // as a cross-reference, never merged and never narrated as a shared cause.
  // Distinct from §18.3: those are different entities, and stay so.
  try {
    await crossReference(okSlugs);
  } catch (err) {
    logger.warn({ err }, "actions-pass: cross-reference step failed — rows stand without related_keys");
  }

  const report: PassReport = {
    dataVersion,
    maxPerBoard,
    concurrency,
    queue: { rows: queue.reduce((n, e) => n + e.candidates.length, 0), runs: queue.length, ms: queueMs },
    boards: boards.map((b) => reportOf(b.slug)),
    totalMs: performance.now() - started,
  };
  logger.info(
    {
      dataVersion,
      totalMs: Math.round(report.totalMs),
      concurrency,
      queue: { ...report.queue, ms: Math.round(queueMs) },
      boards: report.boards.map((r) => ({ slug: r.slug, flagged: r.flagged, investigated: r.investigated.length, skipped: r.skippedForBudget, holistic: r.holistic?.items ?? null })),
    },
    "actions-pass: complete",
  );
  // ACTIONS_BOARD_SUMMARY: every board's summary from all its tiles, then the
  // summary across boards — after the ledger is current, so each board's open
  // items are this pass's (board-summary.ts). Never fails the pass.
  if (ACTIONS_BOARD_SUMMARY && opts.summaries !== false) {
    emit("actions-summary", "all");
    await runBoardSummaries(dataVersion);
  }
  return report;
}

/** Group live investigated rows by their top supported slice and link the groups. */
async function crossReference(slugs: string[]): Promise<void> {
  const seen = new Map<string, InsightRow>();
  for (const slug of slugs) for (const r of await listBoardInsights(slug)) seen.set(r.ledgerKey, r);
  const bySlice = new Map<string, string[]>();
  for (const r of seen.values()) {
    const slice = topSupportedSlice(r);
    if (!slice) continue;
    bySlice.set(slice, [...(bySlice.get(slice) ?? []), r.ledgerKey]);
  }
  for (const keys of bySlice.values()) {
    if (keys.length < 2) continue;
    for (const k of keys) await setRelatedKeys(k, keys.filter((o) => o !== k));
  }
}

function topSupportedSlice(r: InsightRow): string | null {
  // The rendered driver rows carry the verified slices as "<dimension>: <key>" with "— supported".
  const row = (r.drivers ?? []).find((d) => d.unit?.endsWith("— supported") && d.label.includes(": "));
  return row ? row.label : null;
}
