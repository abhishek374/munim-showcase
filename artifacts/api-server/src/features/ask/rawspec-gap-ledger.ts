/**
 * Ask Munim — the rawSpec gap ledger, DB half (T5, 27-Sep-2026).
 *
 * The thin Postgres layer over rawspec-gap.ts (pure: key, aggregation,
 * draft). Two tables (lib/db/src/schema/index.ts):
 *
 *  rawspec_gap     — one row per dictionary-miss rawSpec use, written
 *                    fire-and-forget beside metric-tool.ts's warn. Never
 *                    awaited on the request path, never throws: an answer
 *                    must not wait on, or fail because of, this ledger.
 *  metric_request  — a human's request for a metric that does not exist yet
 *                    (POST /api/semantic-layer/metric-requests), optionally
 *                    tied to the gap key it was drafted from.
 *
 * `@workspace/db` is imported LAZILY, inside the write/read paths: that
 * package throws at import time without DATABASE_URL, and metric-tool.ts
 * (which calls recordRawSpecUse) is exercised by dozens of tests with no
 * database. Without one, a record is a caught failure and a read is an
 * empty list.
 *
 * Retention: rows older than ASK_RAWSPEC_GAP_RETENTION_DAYS (default 90)
 * are pruned opportunistically — at most once a day per process, when the
 * suggestions are read — there is no periodic job for this ledger (the LLM
 * spend ledger prunes by dropping month partitions inside the startup
 * schema guard; this table is small enough for a DELETE). `pruneRawSpecGaps`
 * is exported for a manual run.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { logger } from "../../lib/logger.js";
import { brandClientId } from "../../lib/brand-context.js";
import {
  aggregateRawSpecUses,
  makeRecordRawSpecUse,
  suggestionsFrom,
  type DraftMetric,
  type RawSpecUseInput,
  type RawSpecUseRow,
  type RawSpecUseSource,
  type RawSpecShape,
  type SuggestedMetric,
} from "./rawspec-gap.js";

export type { SuggestedMetric, DraftMetric } from "./rawspec-gap.js";

export const RAWSPEC_GAP_RETENTION_DAYS: number = (() => {
  const n = Number(process.env.ASK_RAWSPEC_GAP_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90;
})();

/** Newest rows read per suggestions call — a bound, not a page: misses are rare (tens a day). */
const ROW_CAP = 5000;

// ── Who is asking (optional context) ──────────────────────────────────────────

export interface RawSpecUseContext {
  source: RawSpecUseSource;
  question?: string | null;
  userId?: string | null;
}

const useContext = new AsyncLocalStorage<RawSpecUseContext>();

/**
 * Run `fn` with the caller's identity in scope for every raw-spec use it
 * executes: metric-tool.ts records a use from inside resolveSpec, which has
 * no question or user of its own. An engine or tile refresh that wraps its
 * executor call here gets its rows attributed; without a wrapper a row is
 * source "workflow" with no question — still counted, just anonymous.
 */
export function withRawSpecUseContext<T>(context: RawSpecUseContext, fn: () => Promise<T>): Promise<T> {
  return useContext.run(context, fn);
}

/**
 * Name the engine for the calls `fn` makes, keeping the question and user
 * already in scope. askQuestion sets the scope for the whole turn; the agent
 * loop, which runs inside it, says its own executor calls are the agent's.
 */
export function withRawSpecUseSource<T>(source: RawSpecUseSource, fn: () => Promise<T>): Promise<T> {
  return useContext.run({ ...useContext.getStore(), source }, fn);
}

/** The scope a raw-spec use would be recorded against right now; undefined outside any. */
export function rawSpecUseScope(): RawSpecUseContext | undefined {
  return useContext.getStore();
}

// ── Lazy DB ───────────────────────────────────────────────────────────────────

type Db = typeof import("@workspace/db");

async function loadDb(): Promise<Db> {
  return import("@workspace/db");
}

async function writeRow(row: RawSpecUseRow): Promise<void> {
  const { db, rawspecGap } = await loadDb();
  await db.insert(rawspecGap).values({
    key: row.key,
    table: row.table,
    aggregation: row.aggregation,
    column: row.column,
    spec: row.spec,
    questionHash: row.questionHash,
    questionHead: row.questionHead,
    userId: row.userId,
    source: row.source,
    at: row.at,
    // The request's brand — the write is fire-and-forget but still runs
    // inside the request's AsyncLocalStorage scope.
    clientId: brandClientId(),
  });
}

const recordWith = makeRecordRawSpecUse(writeRow, (err, row) =>
  logger.warn({ err: String((err as { message?: unknown })?.message ?? err), key: row.key }, "rawspec-gap: ledger write failed (answer unaffected)"),
);

/**
 * Record one raw-spec use. Returns the write's promise, which never rejects,
 * so a caller may await it (tests) or drop it (the request path — see
 * recordRawSpecUse). Question / user / source fall back to the
 * withRawSpecUseContext scope when the caller does not pass them.
 */
export function recordRawSpecUseAndWait(input: Partial<RawSpecUseInput> & Pick<RawSpecUseInput, "call">): Promise<void> {
  const scope = useContext.getStore();
  return recordWith({
    call: input.call,
    question: input.question ?? scope?.question ?? null,
    userId: input.userId ?? scope?.userId ?? null,
    source: input.source ?? scope?.source ?? "workflow",
    at: input.at,
  });
}

/** Fire-and-forget: the request-path form. Never throws, never awaited. */
export function recordRawSpecUse(input: Partial<RawSpecUseInput> & Pick<RawSpecUseInput, "call">): void {
  try {
    void recordRawSpecUseAndWait(input);
  } catch {
    // makeRecordRawSpecUse already swallows; this guards the synchronous prologue.
  }
}

// ── Reads ─────────────────────────────────────────────────────────────────────

export interface SuggestedMetricsOptions {
  minQuestions?: number;
  days?: number;
  limit?: number;
}

/**
 * The promotion queue: gaps in the trailing `days`, ranked by distinct
 * questions, each with its draft definition and whether an open metric
 * request already cites its key. Empty (never a throw) without a database.
 */
export async function suggestedMetrics(opts: SuggestedMetricsOptions = {}): Promise<SuggestedMetric[]> {
  const days = Math.max(1, Math.min(365, Math.floor(opts.days ?? 30)));
  const { db, rawspecGap, metricRequest } = await loadDb();
  const since = new Date(Date.now() - days * 86_400_000);
  const client = brandClientId();
  const rows = await db
    .select()
    .from(rawspecGap)
    .where(and(eq(rawspecGap.clientId, client), gte(rawspecGap.at, since)))
    .orderBy(desc(rawspecGap.at))
    .limit(ROW_CAP);
  const aggregates = aggregateRawSpecUses(
    rows.map((r) => ({
      key: r.key,
      table: r.table,
      aggregation: r.aggregation,
      column: r.column,
      spec: r.spec as RawSpecShape,
      questionHash: r.questionHash,
      questionHead: r.questionHead,
      userId: r.userId,
      source: r.source as RawSpecUseSource,
      at: r.at,
    })),
    { minQuestions: opts.minQuestions, limit: opts.limit },
  );
  const keys = aggregates.map((a) => a.key);
  const open = keys.length
    ? await db
        .select({ key: metricRequest.sourceGapKey })
        .from(metricRequest)
        .where(
          and(eq(metricRequest.clientId, client), inArray(metricRequest.sourceGapKey, keys), inArray(metricRequest.status, OPEN_STATUSES)),
        )
    : [];
  void pruneIfDue();
  return suggestionsFrom(aggregates, new Set(open.map((o) => o.key).filter((k): k is string => Boolean(k))));
}

// ── Retention ─────────────────────────────────────────────────────────────────

let lastPruneAt = 0;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

async function pruneIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = now;
  try {
    const n = await pruneRawSpecGaps();
    if (n) logger.info({ deleted: n, retentionDays: RAWSPEC_GAP_RETENTION_DAYS }, "rawspec-gap: pruned rows past retention");
  } catch (err) {
    logger.warn({ err }, "rawspec-gap: prune failed (suggestions unaffected)");
  }
}

/** DELETE rows older than `days` (default: the configured retention). Returns the count. */
export async function pruneRawSpecGaps(days: number = RAWSPEC_GAP_RETENTION_DAYS): Promise<number> {
  const { db, rawspecGap } = await loadDb();
  const cutoff = new Date(Date.now() - Math.max(1, days) * 86_400_000);
  const deleted = await db.delete(rawspecGap).where(lt(rawspecGap.at, cutoff)).returning({ id: rawspecGap.id });
  return deleted.length;
}

// ── metric_request ────────────────────────────────────────────────────────────

export const METRIC_REQUEST_TYPES = ["formula_change", "add_metric", "rename", "other"] as const;
export type MetricRequestType = (typeof METRIC_REQUEST_TYPES)[number];
const OPEN_STATUSES = ["pending", "acknowledged"];
/** What an admin can move a request to from /metrics' Drafts view. */
export const METRIC_REQUEST_REVIEW_STATUSES = ["approved", "rejected"] as const;
export type MetricRequestReviewStatus = (typeof METRIC_REQUEST_REVIEW_STATUSES)[number];

export interface MetricRequestDto {
  id: string;
  metricName: string;
  tableName: string;
  requestType: MetricRequestType;
  description: string;
  sourceGapKey: string | null;
  submittedAt: string;
  status: "pending" | "acknowledged" | MetricRequestReviewStatus;
  /** The draft definition as saved — null for a free-form ask. */
  draft: DraftMetric | null;
  submittedBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
}

function toDto(r: {
  id: string;
  metricName: string;
  tableName: string;
  requestType: string;
  description: string;
  sourceGapKey: string | null;
  submittedAt: Date;
  status: string;
  draft?: unknown;
  submittedBy?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  reviewNote?: string | null;
}): MetricRequestDto {
  return {
    id: r.id,
    metricName: r.metricName,
    tableName: r.tableName,
    requestType: r.requestType as MetricRequestType,
    description: r.description,
    sourceGapKey: r.sourceGapKey,
    submittedAt: r.submittedAt.toISOString(),
    status: r.status as MetricRequestDto["status"],
    draft: (r.draft as DraftMetric | null | undefined) ?? null,
    submittedBy: r.submittedBy ?? null,
    reviewedBy: r.reviewedBy ?? null,
    reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
    reviewNote: r.reviewNote ?? null,
  };
}

/** Every request of this brand, newest first. */
export async function listMetricRequests(): Promise<MetricRequestDto[]> {
  const { db, metricRequest } = await loadDb();
  const rows = await db
    .select()
    .from(metricRequest)
    .where(eq(metricRequest.clientId, brandClientId()))
    .orderBy(desc(metricRequest.submittedAt));
  return rows.map(toDto);
}

/** The open (pending / acknowledged) request for a gap key, if any. */
export async function findOpenMetricRequestForKey(key: string): Promise<MetricRequestDto | null> {
  const { db, metricRequest } = await loadDb();
  const [row] = await db
    .select()
    .from(metricRequest)
    .where(
      and(eq(metricRequest.clientId, brandClientId()), inArray(metricRequest.status, OPEN_STATUSES), inArray(metricRequest.sourceGapKey, [key])),
    )
    .orderBy(desc(metricRequest.submittedAt))
    .limit(1);
  return row ? toDto(row) : null;
}

export interface CreateMetricRequestInput {
  metricName: string;
  tableName: string;
  requestType: MetricRequestType;
  description: string;
  sourceGapKey?: string | null;
  draft?: DraftMetric | null;
  submittedBy?: string | null;
}

/**
 * An admin approves or rejects a request. Approving registers nothing — the
 * daily job (munim-add-metric) merges approved drafts into schema.ts. Only an
 * open request can be reviewed; returns null when the id is unknown, and the
 * current row unchanged when it was already reviewed.
 */
export async function reviewMetricRequest(
  id: string,
  status: MetricRequestReviewStatus,
  reviewedBy: string | null,
  note: string | null,
): Promise<{ request: MetricRequestDto; changed: boolean } | null> {
  const { db, metricRequest } = await loadDb();
  // Another brand's request is "not found" here, never reviewable.
  const [row] = await db
    .select()
    .from(metricRequest)
    .where(and(eq(metricRequest.id, id), eq(metricRequest.clientId, brandClientId())))
    .limit(1);
  if (!row) return null;
  if (!OPEN_STATUSES.includes(row.status)) return { request: toDto(row), changed: false };
  const [updated] = await db
    .update(metricRequest)
    .set({ status, reviewedBy, reviewedAt: new Date(), reviewNote: note })
    .where(eq(metricRequest.id, id))
    .returning();
  return { request: toDto(updated!), changed: true };
}

export async function createMetricRequest(input: CreateMetricRequestInput): Promise<MetricRequestDto> {
  const { db, metricRequest } = await loadDb();
  const [row] = await db
    .insert(metricRequest)
    .values({
      metricName: input.metricName,
      tableName: input.tableName,
      requestType: input.requestType,
      description: input.description,
      sourceGapKey: input.sourceGapKey ?? null,
      draft: input.draft ?? null,
      submittedBy: input.submittedBy ?? null,
      clientId: brandClientId(),
    })
    .returning();
  return toDto(row!);
}
