/**
 * /api/actions — the ledger's read path and the one-row on-demand fallback.
 *
 *   GET  /api/actions/insights?board=<slug>   → { rows }   (§17 item 3: a
 *        SELECT, nothing computed — the board's read path stays as fast as
 *        it is today)
 *   POST /api/actions/insights/explain        { boardSlug, itemId, force? }
 *        → the row, investigated now if it wasn't (§17 item 4: one item,
 *        on explicit interest, cached in the ledger afterwards). `force`
 *        is the human's "Investigate again" (§17.1's open item): re-run
 *        the one row even though it already holds a result, or is
 *        `resolved` — the background pass never does either on its own.
 *   POST /api/actions/insights/review         { boardSlug, itemId, verdict }
 *        → the row, with the human's verdict on its DIAGNOSIS recorded
 *        (§16 item 5): "correct" | "incorrect" | null (clear). Distinct from
 *        the client's follow-up flag; only a row holding a diagnosis takes one.
 *   POST /api/actions/insights/done           { boardSlug, itemId, done }
 *        → the row, marked done (`resolved`) or taken back. The ledger's
 *        lifecycle brings a done row back if it stays flagged
 *        (insight-ledger.ts nextFlaggedStatus).
 *   GET  /api/actions/done?boards=a,b         → { rows } marked done in the
 *        last DONE_LIST_DAYS (the Actions page's Done list)
 *   POST /api/actions/insights/run            { boards?, maxPerBoard?, concurrency?, holistic?, force? }
 *        → a PassReport — the manual trigger for the background pass, for
 *        the founder to run and read the timings (`force` re-runs rows that
 *        already hold an investigation)
 *
 * All session-gated by the mount in routes/index.ts.
 */
import { brandProxy } from "../../lib/brand-context.js";
import { Router, type Request, type Response } from "express";
import { logger } from "../../lib/logger.js";
import { runActionsInvestigationPass, SCANNABLE_BOARDS } from "./background-pass.js";
import { findByItemRef, findByKey, listRecentlyDone, needsInvestigation, saveInvestigation, setDone, setReviewVerdict } from "./insight-ledger.js";
import { listBoardInsights, listInsightsForBoards, listInvestigations } from "./insight-ledger.js";
import { investigateTarget } from "./investigate.js";
import { listSummaries } from "./board-summary.js";
import { actionsClusterEnabled } from "./config.js";
import { clusterActionRows, clusterStamps, rowLikeOf } from "./cluster.js";
import type { InsightRow, ReviewVerdict } from "./types.js";
import { fetchDataVersion } from "../materializations/data-version.js";
import { filterVisibleItems, isActionBoardVisible } from "./capability-filter.js";

/**
 * Brand gating (capability-filter.ts): a hidden board reads as empty, and a
 * ledger row is dropped when none of its items is one the brand's data can
 * stand behind — e.g. a row written before the brand's capabilities changed.
 * The same rows in legacy mode.
 */
function visibleRows(board: string, rows: InsightRow[]): InsightRow[] {
  if (!isActionBoardVisible(board)) return [];
  return rows.filter((r) => r.itemRefs.length === 0 || filterVisibleItems(r.itemRefs).length > 0);
}

const router = Router();

/**
 * T4 (ACTIONS_CLUSTER=on): the board's rows with `cluster` stamped where a
 * verified shared fact groups them (cluster.ts). Clusters are traversed over
 * EVERY scannable board's live rows — a store-week root on Sales Deep Dive
 * gathers the SKU symptoms on Inventory & Cash — and then filtered back to
 * the requested board, so two boards never disagree about a cluster. No body
 * is changed here: the list that folds a root and its symptoms together adds
 * the line (web `cluster-view.ts`), so a single-board tile never shows "part
 * of: …" for a root that sits on another board.
 * `collapse` drops the children and keeps roots and singles.
 */
async function clusteredBoardInsights(board: string, collapse: boolean): Promise<InsightRow[]> {
  const slugs = [...new Set([...SCANNABLE_BOARDS.map((b) => b.slug), board])];
  const all = await listInsightsForBoards(slugs);
  const investigated = all.filter((r) => r.why != null && r.target).map((r) => r.ledgerKey);
  const investigations = await listInvestigations(investigated);
  const { clusters } = clusterActionRows(all.map((r) => rowLikeOf(r, investigations.get(r.ledgerKey) ?? null)));
  const stamps = clusterStamps(clusters);
  const out: InsightRow[] = [];
  for (const r of all) {
    if (!r.itemRefs.some((ref) => ref.boardSlug === board)) continue;
    const cluster = stamps.get(r.ledgerKey);
    if (!cluster) {
      out.push(r);
      continue;
    }
    if (collapse && cluster.role === "child") continue;
    out.push({ ...r, cluster });
  }
  return out;
}

/**
 * The board summaries and the summary across boards (board-summary.ts), as the
 * last pass wrote them. Empty until ACTIONS_BOARD_SUMMARY has run once.
 */
router.get("/summary", async (_req: Request, res: Response) => {
  try {
    const { overall, boards } = await listSummaries();
    res.json({ overall, boards: boards.filter((b) => isActionBoardVisible(b.slug)) });
  } catch (err) {
    logger.warn({ err }, "actions: summary read failed");
    res.status(500).json({ error: "Could not read the actions summary" });
  }
});

router.get("/insights", async (req: Request, res: Response) => {
  const board = typeof req.query["board"] === "string" ? req.query["board"] : null;
  if (!board) {
    res.status(400).json({ error: "board query parameter is required" });
    return;
  }
  // `collapse=1` (T4) — roots and singles only. Meaningless with the flag off,
  // where no row is a child, so the read is exactly what it always was.
  const collapse = req.query["collapse"] === "1" || req.query["collapse"] === "true";
  try {
    const rows = visibleRows(board, actionsClusterEnabled() ? await clusteredBoardInsights(board, collapse) : await listBoardInsights(board));
    res.json({ board, rows, scannable: SCANNABLE_BOARDS.some((b) => b.slug === board) });
  } catch (err) {
    logger.warn({ err, board }, "actions: insights read failed");
    res.status(500).json({ error: "Could not read the insight ledger" });
  }
});

/** In-flight on-demand investigations, so a double-click runs one, not two. */
const _inflight = brandProxy(() => new Map<string, Promise<void>>(), new Map<string, Promise<void>>()); // per brand (multi-brand)

router.post("/insights/explain", async (req: Request, res: Response) => {
  const { boardSlug, itemId, force } = (req.body ?? {}) as { boardSlug?: unknown; itemId?: unknown; force?: unknown };
  if (typeof boardSlug !== "string" || typeof itemId !== "string") {
    res.status(400).json({ error: "boardSlug and itemId are required" });
    return;
  }
  try {
    const row = await findByItemRef(boardSlug, itemId);
    if (!row) {
      res.status(404).json({ error: "This item is not in the insight ledger yet — the next background pass will add it" });
      return;
    }
    if (!row.target) {
      res.status(422).json({ error: "This item has nothing investigable behind it", row });
      return;
    }
    // `force` is a person asking for a fresh read of THIS row: it overrides
    // both "already investigated" and "resolved" — the two states the
    // background pass honours (needsInvestigation) and never re-runs. The
    // in-flight map below still collapses a double-click into one run.
    if (force !== true && !needsInvestigation(row)) {
      res.json({ row, ran: false });
      return;
    }
    let job = _inflight.get(row.ledgerKey);
    if (!job) {
      job = (async () => {
        const run = await investigateTarget(row.target!);
        if (run.investigation && run.rendered) {
          let dataVersion: string | null = null;
          try {
            dataVersion = (await fetchDataVersion()).dataVersion;
          } catch {
            /* rows carry null */
          }
          await saveInvestigation(row.ledgerKey, { source: "on-demand", rendered: run.rendered, investigation: run.investigation, ms: run.ms, dataVersion });
        }
      })().finally(() => _inflight.delete(row.ledgerKey));
      _inflight.set(row.ledgerKey, job);
    }
    await job;
    const fresh = await findByKey(row.ledgerKey);
    // A forced re-run that failed leaves the previous diagnosis in place
    // (saveInvestigation only runs on a result), so "no why" here means the
    // row never had one — the same 502 either way, with whatever stands.
    if (!fresh?.why || (force === true && fresh.investigatedAt === row.investigatedAt)) {
      res.status(502).json({ error: "The investigation could not run right now", row: fresh ?? row });
      return;
    }
    res.json({ row: fresh, ran: true });
  } catch (err) {
    logger.warn({ err, boardSlug, itemId }, "actions: on-demand explain failed");
    res.status(500).json({ error: "The investigation failed" });
  }
});

router.get("/done", async (req: Request, res: Response) => {
  const raw = typeof req.query["boards"] === "string" ? req.query["boards"] : "";
  const slugs = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))].filter(isActionBoardVisible);
  try {
    const rows = await listRecentlyDone(slugs);
    res.json({ rows: rows.filter((r) => r.itemRefs.length === 0 || filterVisibleItems(r.itemRefs).length > 0) });
  } catch (err) {
    logger.warn({ err }, "actions: done read failed");
    res.status(500).json({ error: "Could not read the done list" });
  }
});

router.post("/insights/done", async (req: Request, res: Response) => {
  const { boardSlug, itemId, done } = (req.body ?? {}) as { boardSlug?: unknown; itemId?: unknown; done?: unknown };
  if (typeof boardSlug !== "string" || typeof itemId !== "string" || typeof done !== "boolean") {
    res.status(400).json({ error: "boardSlug, itemId and done (true or false) are required" });
    return;
  }
  try {
    const row = await findByItemRef(boardSlug, itemId);
    if (!row) {
      res.status(404).json({ error: "This item is not in the insight ledger yet — the next background pass will add it" });
      return;
    }
    const fresh = await setDone(row.ledgerKey, done);
    res.json({ row: fresh ?? row });
  } catch (err) {
    logger.warn({ err, boardSlug, itemId }, "actions: mark done failed");
    res.status(500).json({ error: "Could not save that" });
  }
});

const REVIEW_VERDICTS: ReviewVerdict[] = ["correct", "incorrect"];

router.post("/insights/review", async (req: Request, res: Response) => {
  const { boardSlug, itemId, verdict } = (req.body ?? {}) as { boardSlug?: unknown; itemId?: unknown; verdict?: unknown };
  if (typeof boardSlug !== "string" || typeof itemId !== "string") {
    res.status(400).json({ error: "boardSlug and itemId are required" });
    return;
  }
  const chosen = verdict === null ? null : REVIEW_VERDICTS.find((v) => v === verdict);
  if (chosen === undefined) {
    res.status(400).json({ error: 'verdict must be "correct", "incorrect" or null' });
    return;
  }
  try {
    const row = await findByItemRef(boardSlug, itemId);
    if (!row) {
      res.status(404).json({ error: "This item is not in the insight ledger yet — the next background pass will add it" });
      return;
    }
    // A verdict is on a diagnosis; a row with none has nothing to be right or
    // wrong about. Clearing (null) is always allowed.
    if (chosen !== null && row.why == null) {
      res.status(422).json({ error: "This item has no diagnosis to review yet", row });
      return;
    }
    const fresh = await setReviewVerdict(row.ledgerKey, chosen, req.session.userId ?? null);
    res.json({ row: fresh ?? row });
  } catch (err) {
    logger.warn({ err, boardSlug, itemId }, "actions: review verdict failed");
    res.status(500).json({ error: "Could not save the review" });
  }
});

router.post("/insights/run", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { boards?: unknown; maxPerBoard?: unknown; concurrency?: unknown; holistic?: unknown; force?: unknown };
  const boards = Array.isArray(body.boards) ? body.boards.filter((b): b is string => typeof b === "string") : undefined;
  const maxPerBoard = typeof body.maxPerBoard === "number" ? body.maxPerBoard : undefined;
  const concurrency = typeof body.concurrency === "number" && body.concurrency >= 1 ? Math.floor(body.concurrency) : undefined;
  const holistic = typeof body.holistic === "boolean" ? body.holistic : undefined;
  const force = body.force === true;
  try {
    const report = await runActionsInvestigationPass({ boards, maxPerBoard, concurrency, holistic, force });
    res.json(report);
  } catch (err) {
    logger.warn({ err }, "actions: manual pass failed");
    res.status(500).json({ error: "The investigation pass failed" });
  }
});

export default router;
