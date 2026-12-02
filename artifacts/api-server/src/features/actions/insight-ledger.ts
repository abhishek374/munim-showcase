/**
 * The insight ledger — HANDOFF-actions-across-boards.md §16 item 3, §17.
 *
 * Sibling of rca-patterns.ts, same stance: raw pool queries against an
 * ancillary table whose DDL lives in lib/ensure-schema.ts (ensureRcaSchema,
 * version 16), never in the Drizzle app schema. rca_pattern remembers what an
 * investigation LEARNED (priors for the next one); action_insight remembers
 * what an investigation CONCLUDED about one flagged entity, keyed so the
 * board's read path can look it up without re-running anything.
 *
 * Why a sibling table rather than columns on rca_pattern: rca_pattern is
 * append-only per investigation and keyed by metric alone; the ledger is
 * upsert-by-entity with a lifecycle (new → ongoing → recovered, resolved by a
 * human later — §16 item 5/6). Forcing the two shapes into one table would
 * make the priors query wade through ledger rows and vice versa.
 *
 * Lifecycle, per scan pass (syncFlaggedItems):
 *   - a key seen for the first time            → 'new'
 *   - seen again on a later day                → 'ongoing'
 *   - not in this pass's flagged set           → 'recovered'
 *   - 'recovered' then flagged again           → 'new' (a new episode)
 *   - 'resolved' (a person marked it done)    → stays resolved while still
 *     flagged for DONE_GRACE_DAYS, then 'ongoing' again with resolved_at
 *     kept ("back again"); not flagged any more → 'recovered', resolved_at
 *     kept so the Done list can say it recovered; flagged again after that
 *     → 'new' with resolved_at cleared (a new episode).
 * A signature change (severity band or impact magnitude) clears the stored
 * investigation so the next pass re-runs it (§17 item 5).
 *
 * A row is a real-world entity (§18.3): every provider's items are
 * reconciled together, keyed by SKU / store id first, so two providers
 * naming the same SKU write one row with both their refs — never two rows.
 */
import { snapshotKeyPrefix } from "../materializations/board-catalog.js";
import { pool } from "@workspace/db";
import type { Investigation } from "../ask/rca-engine.js";
import { logger } from "../../lib/logger.js";
import { entityKey, entityOf, ledgerKeyForItem, signatureFor } from "./investigation-target.js";
import {
  SEVERITY_ORDER,
  type ActionDriver,
  type ActionSeverity,
  type InsightItemRef,
  type InsightRow,
  type InsightSource,
  type InsightStatus,
  type InvestigationTarget,
  type RenderedInsight,
  type ReviewVerdict,
  type ScannedActionItem,
  type FlaggedEntity,
} from "./types.js";

const COLUMNS = `
  "id", "ledger_key" AS "ledgerKey", "source", "status", "metric", "entity", "window_days" AS "windowDays",
  "target", "signature", "item_refs" AS "itemRefs", "severity", "impact_inr" AS "impactInr", "title", "body",
  "action", "context_line" AS "contextLine", "verdict", "why", "drivers", "related_keys" AS "relatedKeys",
  "data_version" AS "dataVersion", "investigation_ms" AS "investigationMs",
  "first_seen_at" AS "firstSeenAt", "last_seen_at" AS "lastSeenAt", "investigated_at" AS "investigatedAt",
  "recovered_at" AS "recoveredAt", "resolved_at" AS "resolvedAt",
  "review_verdict" AS "reviewVerdict", "reviewed_at" AS "reviewedAt", "reviewed_by" AS "reviewedBy",
  "last_sent_signature" AS "lastSentSignature", "last_sent_at" AS "lastSentAt"
`;

interface RawRow {
  id: string;
  ledgerKey: string;
  source: InsightSource;
  status: InsightStatus;
  metric: string | null;
  entity: string | null;
  windowDays: number | null;
  target: InvestigationTarget | null;
  signature: string | null;
  itemRefs: InsightItemRef[];
  severity: ActionSeverity | null;
  impactInr: number | null;
  title: string | null;
  body: string | null;
  action: string | null;
  contextLine: string | null;
  verdict: string | null;
  why: string | null;
  drivers: ActionDriver[] | null;
  relatedKeys: string[];
  dataVersion: string | null;
  investigationMs: number | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  investigatedAt: Date | null;
  recoveredAt: Date | null;
  resolvedAt: Date | null;
  reviewVerdict: ReviewVerdict | null;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  lastSentSignature: string | null;
  lastSentAt: Date | null;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

/**
 * How long an item a person marked done may stay flagged before it comes back
 * to the list as "back again" (founder, 20-Nov-2026: a tick must never hide a
 * real problem for good). A day's sync is the unit, so 3 days is three passes.
 */
export const DONE_GRACE_DAYS = 3;
const DONE_GRACE_MS = DONE_GRACE_DAYS * 24 * 3600 * 1000;

/** How long a done item stays listed under Done on the Actions page. */
export const DONE_LIST_DAYS = 7;

/**
 * The status a row moves to when this pass flags it again — pure, so the
 * lifecycle in the header can be tested without a database.
 */
export function nextFlaggedStatus(
  prior: Pick<InsightRow, "status" | "firstSeenAt" | "resolvedAt">,
  now: number = Date.now(),
): InsightStatus {
  if (prior.status === "recovered") return "new";
  if (prior.status === "new" && now - Date.parse(prior.firstSeenAt) > 20 * 3600 * 1000) return "ongoing";
  if (prior.status === "resolved" && prior.resolvedAt && now - Date.parse(prior.resolvedAt) > DONE_GRACE_MS) return "ongoing";
  return prior.status;
}

function toRow(r: RawRow): InsightRow {
  return {
    ...r,
    itemRefs: r.itemRefs ?? [],
    relatedKeys: r.relatedKeys ?? [],
    firstSeenAt: iso(r.firstSeenAt)!,
    lastSeenAt: iso(r.lastSeenAt)!,
    investigatedAt: iso(r.investigatedAt),
    recoveredAt: iso(r.recoveredAt),
    resolvedAt: iso(r.resolvedAt),
    reviewVerdict: r.reviewVerdict ?? null,
    reviewedAt: iso(r.reviewedAt),
    reviewedBy: r.reviewedBy ?? null,
    lastSentSignature: r.lastSentSignature ?? null,
    lastSentAt: iso(r.lastSentAt),
  };
}

/**
 * Record what the actions pulse just sent (HANDOFF §21.4): the row's signature
 * at send time, so the next daily send can tell "same thing again" (skip) from
 * "changed" (send). Called only after a confirmed, non-manual send — a test
 * send or a failure must never move this, or a row could go unsent forever.
 */
export async function markSent(entries: { ledgerKey: string; signature: string | null }[]): Promise<void> {
  if (!entries.length) return;
  await pool.query(
    `UPDATE "action_insight" AS a SET "last_sent_signature" = v."signature", "last_sent_at" = now()
     FROM (SELECT * FROM unnest($1::text[], $2::text[]) AS t("ledger_key", "signature")) AS v
     WHERE a."ledger_key" = v."ledger_key" AND ${brandScope().replace(/"ledger_key"/g, 'a."ledger_key"')}`,
    [entries.map((e) => e.ledgerKey), entries.map((e) => e.signature ?? "")],
  );
}

/** True when the row can be investigated and holds no current result. */
export function needsInvestigation(row: Pick<InsightRow, "target" | "why" | "status">): boolean {
  return Boolean(row.target) && row.why == null && row.status !== "resolved";
}

function refOf(item: ScannedActionItem): InsightItemRef {
  return {
    boardSlug: item.boardSlug,
    itemId: item.itemId,
    title: item.title,
    sourceTileKey: item.sourceTileKey,
    severity: item.severity,
    impactRupees: item.impactRupees,
  };
}

const LIVE = `"status" IN ('new', 'ongoing', 'resolved')`;

/**
 * Multi-brand: a brand's rows carry its namespace in the ledger key
 * (`brand:<id>:…`, the same prefix as its snapshot keys — board-catalog.ts),
 * and every query that reaches rows by board or by scan is limited to the
 * current brand's. The demo's keys are unchanged (no prefix). Brand ids are
 * validated to [A-Za-z0-9_-], so the literal is safe to inline.
 */
function brandScope(): string {
  const p = snapshotKeyPrefix();
  return p ? `left("ledger_key", ${p.length}) = '${p}'` : `"ledger_key" NOT LIKE 'brand:%'`;
}
function nsKey(key: string): string {
  return key.startsWith("brand:") ? key : snapshotKeyPrefix() + key;
}

/** `item_refs` contains a ref from any of these boards — one containment clause per slug, OR'd (each hits the GIN index). */
function refsFromAny(slugs: string[], firstParam: number): { sql: string; params: string[] } {
  const params = slugs.map((boardSlug) => JSON.stringify([{ boardSlug }]));
  return { sql: `(${params.map((_, i) => `"item_refs" @> $${firstParam + i}::jsonb`).join(" OR ")})`, params };
}

/** Every row that carries a reference from any of these boards (any status). */
async function rowsForBoards(slugs: string[]): Promise<InsightRow[]> {
  if (!slugs.length) return [];
  const any = refsFromAny(slugs, 1);
  const { rows } = await pool.query<RawRow>(`SELECT ${COLUMNS} FROM "action_insight" WHERE ${any.sql} AND ${brandScope()}`, any.params);
  return rows.map(toRow);
}

/** Live rows referenced from any of these boards — holistic included, each row once. */
export async function listInsightsForBoards(slugs: string[]): Promise<InsightRow[]> {
  if (!slugs.length) return [];
  const any = refsFromAny(slugs, 1);
  const { rows } = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM "action_insight" WHERE ${LIVE} AND ${any.sql} AND ${brandScope()} ORDER BY "first_seen_at"`,
    any.params,
  );
  return rows.map(toRow);
}

/** Rows the board's read path renders from — live only, holistic included. */
export function listBoardInsights(boardSlug: string): Promise<InsightRow[]> {
  return listInsightsForBoards([boardSlug]);
}

export async function findByItemRef(boardSlug: string, itemId: string): Promise<InsightRow | null> {
  const { rows } = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM "action_insight" WHERE "item_refs" @> $1::jsonb AND ${brandScope()} ORDER BY "last_seen_at" DESC LIMIT 1`,
    [JSON.stringify([{ boardSlug, itemId }])],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * The engine's own output stored on the row an item maps onto — what the
 * actions dock hands the answer step instead of running the same
 * investigation again (HANDOFF §21.6). Null when none has run.
 */
export async function investigationOf(boardSlug: string, itemId: string): Promise<Investigation | null> {
  const { rows } = await pool.query<{ investigation: Investigation | null }>(
    `SELECT "investigation" FROM "action_insight" WHERE "item_refs" @> $1::jsonb AND "investigation" IS NOT NULL AND ${brandScope()} ORDER BY "investigated_at" DESC LIMIT 1`,
    [JSON.stringify([{ boardSlug, itemId }])],
  );
  return rows[0]?.investigation ?? null;
}

export async function findByKey(ledgerKey: string): Promise<InsightRow | null> {
  const { rows } = await pool.query<RawRow>(`SELECT ${COLUMNS} FROM "action_insight" WHERE "ledger_key" = $1 AND ${brandScope()}`, [ledgerKey]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * The stored engine output for these rows, keyed by ledger key — what T4's
 * clustering (cluster.ts) reads its verified facts from. One query for the
 * whole list; `investigation` is not in COLUMNS on purpose (a few KB per row
 * the board's read path never needed), so it is fetched only when the
 * cluster flag is on, and only for rows that hold one.
 */
export async function listInvestigations(keys: string[]): Promise<Map<string, Investigation>> {
  if (!keys.length) return new Map();
  const { rows } = await pool.query<{ ledgerKey: string; investigation: Investigation | null }>(
    `SELECT "ledger_key" AS "ledgerKey", "investigation" FROM "action_insight"
     WHERE "ledger_key" = ANY($1::text[]) AND "investigation" IS NOT NULL AND ${brandScope()}`,
    [keys],
  );
  return new Map(rows.filter((r) => r.investigation).map((r) => [r.ledgerKey, r.investigation!]));
}

/** Severity band first, rupee impact within it — the same order the pass ranks by. */
function rankItems<T extends Pick<ScannedActionItem, "severity" | "impactRupees">>(items: T[]): T[] {
  return [...items].sort((a, z) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[z.severity] || z.impactRupees - a.impactRupees);
}

/**
 * Reconcile every scanned board's flagged items against the ledger in ONE
 * step — §18.3. Items are grouped by ledger key first (the real-world entity
 * when the item names one, whichever provider it came from), so a declining
 * SKU on Product Catalogue and the same SKU's dead stock on Inventory & Cash
 * are one row carrying both providers' refs from the start — one candidate,
 * one investigation. Returns the live rows for the scanned boards (what the
 * pass ranks from).
 *
 * `boards` is the set whose refs this pass owns: their refs on a row are
 * replaced wholesale (titles and impact may have moved); refs from boards NOT
 * scanned this pass are kept as they were, so a run filtered to one board can
 * never recover another board's rows. Items from unscanned boards are ignored.
 */
export async function syncFlaggedItems(
  items: ScannedActionItem[],
  meta: { boards: string[]; dataVersion: string | null },
): Promise<InsightRow[]> {
  const scanned = new Set(meta.boards);
  const byKey = new Map<string, ScannedActionItem[]>();
  for (const it of items) {
    if (!scanned.has(it.boardSlug)) continue;
    const key = nsKey(ledgerKeyForItem(it));
    byKey.set(key, [...(byKey.get(key) ?? []), it]);
  }
  const existing = new Map((await rowsForBoards(meta.boards)).map((r) => [r.ledgerKey, r]));

  for (const [key, group] of byKey) {
    const ranked = rankItems(group);
    // The row's signature follows its most severe / largest item.
    const lead = ranked[0]!;
    const signature = signatureFor(lead);
    // The investigation follows the highest-ranked item that has one: a SKU
    // row made of a transfer (no target) and a stock-out at a store
    // investigates that store; a row whose items all lack one stays
    // lifecycle-only. A prior target on the row is kept (COALESCE below) so
    // the investigation identity does not wander as the lead item changes.
    const target = ranked.find((g) => g.target)?.target ?? null;
    const entity = lead.entity ? entityKey(lead.entity) : target ? entityOf(target) : null;
    const refs = group.map(refOf);
    const prior = existing.get(key) ?? (await findByKey(key));
    if (!prior) {
      await pool.query(
        `INSERT INTO "action_insight"
           ("ledger_key", "source", "status", "metric", "entity", "window_days", "target", "signature", "item_refs", "data_version")
         VALUES ($1, 'declarative-scan', 'new', $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT ("ledger_key") DO NOTHING`,
        [
          key,
          target ? `${target.table}.${target.metric}` : null,
          entity,
          target?.windowDays ?? null,
          target ? JSON.stringify(target) : null,
          signature,
          JSON.stringify(refs),
          meta.dataVersion,
        ],
      );
      continue;
    }
    const mergedRefs = [...prior.itemRefs.filter((r) => !scanned.has(r.boardSlug)), ...refs];
    const signatureMoved = prior.signature !== signature;
    const nextStatus = nextFlaggedStatus(prior);
    await pool.query(
      `UPDATE "action_insight" SET
         "status" = $2, "signature" = $3, "item_refs" = $4, "data_version" = $5, "last_seen_at" = now(),
         "target" = COALESCE("target", $6), "metric" = COALESCE("metric", $7), "entity" = COALESCE("entity", $8), "window_days" = COALESCE("window_days", $9),
         "recovered_at" = CASE WHEN $2 = 'new' THEN NULL ELSE "recovered_at" END,
         "resolved_at" = CASE WHEN $2 = 'new' THEN NULL ELSE "resolved_at" END,
         "why" = CASE WHEN $10 THEN NULL ELSE "why" END,
         "drivers" = CASE WHEN $10 THEN NULL ELSE "drivers" END,
         "action" = CASE WHEN $10 THEN NULL ELSE "action" END,
         "verdict" = CASE WHEN $10 THEN NULL ELSE "verdict" END,
         "investigation" = CASE WHEN $10 THEN NULL ELSE "investigation" END,
         "investigated_at" = CASE WHEN $10 THEN NULL ELSE "investigated_at" END,
         "review_verdict" = CASE WHEN $10 THEN NULL ELSE "review_verdict" END,
         "reviewed_at" = CASE WHEN $10 THEN NULL ELSE "reviewed_at" END,
         "reviewed_by" = CASE WHEN $10 THEN NULL ELSE "reviewed_by" END
       WHERE "ledger_key" = $1 AND ${brandScope()}`,
      [
        key,
        nextStatus,
        signature,
        JSON.stringify(mergedRefs),
        meta.dataVersion,
        target ? JSON.stringify(target) : null,
        target ? `${target.table}.${target.metric}` : null,
        entity,
        target?.windowDays ?? null,
        signatureMoved && prior.why != null,
      ],
    );
  }

  // Rows the scanned boards referenced that are no longer flagged: drop those
  // boards' refs; a row with no refs left has recovered.
  for (const row of existing.values()) {
    if (byKey.has(row.ledgerKey) || row.source === "holistic-scan") continue;
    const remaining = row.itemRefs.filter((r) => !scanned.has(r.boardSlug));
    if (remaining.length) {
      await pool.query(`UPDATE "action_insight" SET "item_refs" = $2 WHERE "ledger_key" = $1 AND ${brandScope()}`, [row.ledgerKey, JSON.stringify(remaining)]);
    } else if (row.status === "new" || row.status === "ongoing" || row.status === "resolved") {
      // Keep the refs so the recovered row still says which item it was about.
      // A done row recovers too (resolved_at kept): the Done list reads it.
      await pool.query(`UPDATE "action_insight" SET "status" = 'recovered', "recovered_at" = now() WHERE "ledger_key" = $1 AND ${brandScope()}`, [row.ledgerKey]);
    }
  }

  return listInsightsForBoards(meta.boards);
}

export async function saveInvestigation(
  ledgerKey: string,
  r: { source: InsightSource; rendered: RenderedInsight; investigation: Investigation; ms: number; dataVersion: string | null },
): Promise<void> {
  // `action` (§19.4) is the driver-derived recommendation, null when no lever
  // explains the move — the same column a holistic row uses for its own line.
  // Not a schema change: the column has existed since the ledger's DDL.
  // A new diagnosis replaces the one a human may have reviewed, so the review
  // goes with it (§16 item 5) — a verdict never outlives the text it judged.
  await pool.query(
    `UPDATE "action_insight" SET
       "source" = $2, "verdict" = $3, "why" = $4, "drivers" = $5, "investigation" = $6,
       "investigation_ms" = $7, "investigated_at" = now(), "data_version" = COALESCE($8, "data_version"),
       "action" = $9,
       "review_verdict" = NULL, "reviewed_at" = NULL, "reviewed_by" = NULL
     WHERE "ledger_key" = $1 AND ${brandScope()}`,
    [
      ledgerKey,
      r.source,
      r.rendered.verdict,
      r.rendered.why,
      JSON.stringify(r.rendered.drivers),
      JSON.stringify(r.investigation),
      Math.round(r.ms),
      r.dataVersion,
      r.rendered.action,
    ],
  );
}

export async function setRelatedKeys(ledgerKey: string, keys: string[]): Promise<void> {
  await pool.query(`UPDATE "action_insight" SET "related_keys" = $2 WHERE "ledger_key" = $1 AND ${brandScope()}`, [ledgerKey, JSON.stringify(keys)]);
}

/**
 * §16 item 5 — record a human's verdict on the row's diagnosis, or clear it
 * (`null`). Only a row that holds a diagnosis can be reviewed; the route
 * checks that, this just writes. Returns the row as it now stands.
 */
export async function setReviewVerdict(ledgerKey: string, verdict: ReviewVerdict | null, reviewedBy: string | null): Promise<InsightRow | null> {
  const { rows } = await pool.query<RawRow>(
    `UPDATE "action_insight" SET
       "review_verdict" = $2,
       "reviewed_at" = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
       "reviewed_by" = CASE WHEN $2::text IS NULL THEN NULL ELSE $3::text END
     WHERE "ledger_key" = $1 AND ${brandScope()}
     RETURNING ${COLUMNS}`,
    [ledgerKey, verdict, reviewedBy],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * A person marks the row done (true) or takes the tick back (false). Done
 * hides it from the list while it stays within DONE_GRACE_DAYS; the pass
 * moves it on from there (nextFlaggedStatus). Undo puts it back as
 * 'ongoing' — it was open before the tick, and the next pass corrects the
 * status if it has recovered meanwhile.
 */
export async function setDone(ledgerKey: string, done: boolean): Promise<InsightRow | null> {
  const { rows } = await pool.query<RawRow>(
    done
      ? `UPDATE "action_insight" SET "status" = 'resolved', "resolved_at" = now()
         WHERE "ledger_key" = $1 AND ${brandScope()} RETURNING ${COLUMNS}`
      : `UPDATE "action_insight" SET "status" = CASE WHEN "status" = 'recovered' THEN 'recovered' ELSE 'ongoing' END, "resolved_at" = NULL
         WHERE "ledger_key" = $1 AND ${brandScope()} RETURNING ${COLUMNS}`,
    [ledgerKey],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

/** Rows a person marked done in the last DONE_LIST_DAYS, on any of these boards — the Done list. */
export async function listRecentlyDone(slugs: string[]): Promise<InsightRow[]> {
  if (!slugs.length) return [];
  const any = refsFromAny(slugs, 1);
  const { rows } = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM "action_insight"
     WHERE "resolved_at" > now() - interval '${DONE_LIST_DAYS} days' AND "status" IN ('resolved', 'recovered')
       AND ${any.sql} AND ${brandScope()} ORDER BY "resolved_at" DESC`,
    any.params,
  );
  return rows.map(toRow);
}

/** A pattern the holistic scan surfaced — a full item, not a decoration of one. */
export interface HolisticItem {
  patternKey: string;
  /** The one thing the pattern is about, when the model named one that exists — the ledger keys the row by it, so the same read next week is the same row. */
  entity?: FlaggedEntity | null;
  severity: ActionSeverity;
  impactInr: number;
  title: string;
  body: string;
  action: string;
  contextLine: string;
  why: string;
  drivers: ActionDriver[];
}

/**
 * A row the SERVER authored in full — the client never computed it, so the
 * ledger carries title/body/action and the pane appends it as an item. Two
 * sources write these: the holistic scan (an LLM reading a whole board, no
 * target — nothing to re-run) and the look-back scan (a deterministic
 * window check with a target that IS the window it flagged, so the pass
 * investigates it like any flagged row). `why` is null until an
 * investigation writes one; a holistic row is born with its own.
 */
export interface AuthoredItem extends Omit<HolisticItem, "why"> {
  why: string | null;
  entity?: FlaggedEntity | null;
  target?: InvestigationTarget | null;
}

export type AuthoredSource = Extract<InsightSource, "holistic-scan" | "lookback-scan">;

const AUTHORED_PREFIX: Record<AuthoredSource, string> = { "holistic-scan": "holistic", "lookback-scan": "lookback" };

export function syncHolisticItems(
  board: { slug: string; title: string; tile: string },
  items: HolisticItem[],
  meta: { dataVersion: string | null; ms: number },
): Promise<void> {
  return syncAuthoredItems(board, items, meta, "holistic-scan");
}

export async function syncAuthoredItems(
  board: { slug: string; title: string; tile: string },
  items: AuthoredItem[],
  meta: { dataVersion: string | null; ms: number },
  source: AuthoredSource,
): Promise<void> {
  const prefix = AUTHORED_PREFIX[source];
  const keys = new Set<string>();
  for (const it of items) {
    // A holistic pattern is keyed by the entity it is about when the model
    // named one: the model's own patternKey drifts from pass to pass
    // ("bags_totes_bimodal_cover", "bags_totes_bipolar_imbalance", fourteen
    // spellings in one day), which made every pass a "new" row and the old
    // one "recovered". A look-back row keeps its patternKey — it carries the
    // window, and two windows of one entity are two rows on purpose.
    const slot = source === "holistic-scan" && it.entity ? entityKey(it.entity) : it.patternKey;
    const key = nsKey(`${prefix}|${board.slug}|${slot}`);
    keys.add(key);
    const itemId = `${prefix}:${slot}`;
    const refs: InsightItemRef[] = [
      { boardSlug: board.slug, itemId, title: it.title, sourceTileKey: board.tile, severity: it.severity, impactRupees: it.impactInr },
    ];
    const target = it.target ?? null;
    const entity = it.entity ? entityKey(it.entity) : target ? entityOf(target) : null;
    await pool.query(
      `INSERT INTO "action_insight"
         ("ledger_key", "source", "status", "signature", "item_refs", "severity", "impact_inr", "title", "body", "action",
          "context_line", "verdict", "why", "drivers", "data_version", "investigation_ms", "investigated_at",
          "metric", "entity", "window_days", "target")
       VALUES ($1, $14, 'new', $2, $3, $4, $5, $6, $7, $8, $9, $15, $10, $11, $12, $13, CASE WHEN $10::text IS NULL THEN NULL ELSE now() END,
               $16, $17, $18, $19)
       ON CONFLICT ("ledger_key") DO UPDATE SET
         "status" = CASE WHEN "action_insight"."status" = 'recovered' THEN 'new'
                         WHEN "action_insight"."status" = 'new' AND "action_insight"."first_seen_at" < now() - interval '20 hours' THEN 'ongoing'
                         WHEN "action_insight"."status" = 'resolved' AND "action_insight"."resolved_at" < now() - interval '${DONE_GRACE_DAYS} days' THEN 'ongoing'
                         ELSE "action_insight"."status" END,
         "resolved_at" = CASE WHEN "action_insight"."status" = 'recovered' THEN NULL ELSE "action_insight"."resolved_at" END,
         "signature" = EXCLUDED."signature", "item_refs" = EXCLUDED."item_refs", "severity" = EXCLUDED."severity",
         "impact_inr" = EXCLUDED."impact_inr", "title" = EXCLUDED."title", "body" = EXCLUDED."body",
         "context_line" = EXCLUDED."context_line",
         "data_version" = EXCLUDED."data_version", "investigation_ms" = EXCLUDED."investigation_ms",
         "last_seen_at" = now(), "recovered_at" = NULL,
         "metric" = EXCLUDED."metric", "entity" = EXCLUDED."entity", "window_days" = EXCLUDED."window_days", "target" = EXCLUDED."target",
         -- A holistic row carries its own why/action; a look-back row keeps an
         -- investigation it already holds when the signature has not moved
         -- (same band, same rupee bucket — the same story), and drops it when
         -- it has, so the pass re-reads a window that has genuinely changed.
         "why" = CASE WHEN $14 = 'holistic-scan' OR "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN EXCLUDED."why" ELSE "action_insight"."why" END,
         "drivers" = CASE WHEN $14 = 'holistic-scan' OR "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN EXCLUDED."drivers" ELSE "action_insight"."drivers" END,
         "action" = CASE WHEN $14 = 'holistic-scan' OR "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN EXCLUDED."action" ELSE "action_insight"."action" END,
         "verdict" = CASE WHEN $14 = 'holistic-scan' OR "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN EXCLUDED."verdict" ELSE "action_insight"."verdict" END,
         "investigation" = CASE WHEN $14 = 'holistic-scan' OR "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN NULL ELSE "action_insight"."investigation" END,
         "investigated_at" = CASE WHEN $14 = 'holistic-scan' THEN now()
                                  WHEN "action_insight"."signature" IS DISTINCT FROM EXCLUDED."signature" THEN NULL
                                  ELSE "action_insight"."investigated_at" END,
         -- A review judged the row's text; if the text moved, the review is
         -- of something no longer shown. Same key, same words → the review stands.
         "review_verdict" = CASE WHEN "action_insight"."why" IS DISTINCT FROM EXCLUDED."why" THEN NULL ELSE "action_insight"."review_verdict" END,
         "reviewed_at" = CASE WHEN "action_insight"."why" IS DISTINCT FROM EXCLUDED."why" THEN NULL ELSE "action_insight"."reviewed_at" END,
         "reviewed_by" = CASE WHEN "action_insight"."why" IS DISTINCT FROM EXCLUDED."why" THEN NULL ELSE "action_insight"."reviewed_by" END`,
      [
        key,
        signatureFor({ severity: it.severity, impactRupees: it.impactInr }),
        JSON.stringify(refs),
        it.severity,
        it.impactInr,
        it.title,
        it.body,
        it.action,
        it.contextLine,
        it.why,
        JSON.stringify(it.drivers),
        meta.dataVersion,
        Math.round(meta.ms),
        source,
        source === "holistic-scan" ? "holistic" : null,
        target ? `${target.table}.${target.metric}` : null,
        entity,
        target?.windowDays ?? null,
        target ? JSON.stringify(target) : null,
      ],
    );
  }
  // Patterns the scan no longer sees have recovered.
  await pool.query(
    `UPDATE "action_insight" SET "status" = 'recovered', "recovered_at" = now()
     WHERE "source" = $3 AND "status" IN ('new', 'ongoing', 'resolved')
       AND "item_refs" @> $1::jsonb AND NOT ("ledger_key" = ANY($2::text[])) AND ${brandScope()}`,
    [JSON.stringify([{ boardSlug: board.slug }]), [...keys], source],
  );
}

/** The data version the ledger last saw a pass at — the scheduler's version lane reads this. */
export async function latestLedgerDataVersion(): Promise<string | null> {
  try {
    const { rows } = await pool.query<{ v: string | null }>(
      `SELECT "data_version" AS v FROM "action_insight" WHERE "data_version" IS NOT NULL AND ${brandScope()} ORDER BY "last_seen_at" DESC LIMIT 1`,
    );
    return rows[0]?.v ?? null;
  } catch (err) {
    logger.warn({ err }, "insight-ledger: latest data version lookup failed");
    return null;
  }
}
