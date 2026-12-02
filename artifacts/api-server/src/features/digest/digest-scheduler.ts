/**
 * Digest card refresh scheduler — a cron registration entirely SEPARATE from
 * scheduler.ts's WhatsApp dispatch path. It touches no dispatch code, no
 * delivery-claim index, no Baileys call. Each job just refreshes one pulse's
 * digest_card row on its own cadence, independent of whether the pulse has
 * any WhatsApp recipients — that decoupling is the whole point of a
 * digest-only pulse (README §2.1: "a pulse with no channel is still
 * scheduled and still refreshed server-side, purely to feed digests").
 */
import { snapshotKeyPrefix } from "../materializations/board-catalog.js";
import { brandClientId, runAsClient } from "../../lib/brand-context.js";
import { schedule, type ScheduledTask } from "node-cron";
import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, pulse, pulseCard } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { deliverySchedulerEnabled } from "../../lib/delivery-gate.js";
import { builderForReportType } from "./digest-service.js";
import { answerCardBuildable, resolveAnswerTable } from "../pulse/answer-card.js";
import {
  ANSWER_CHAT_RENDERER,
  buildAnswerChatModel,
  cleanAnswerCardTitle,
  type AnswerChatModel,
} from "../pulse/answer-card-meta.js";
import { buildCardModel, resolveSources } from "../pulse/card-models.js";
import type { CardSource } from "../pulse/pulse-registry.js";
import {
  upsertDigestCard,
  projectDigestCard,
  businessDateNow,
  pruneOldCards,
  isDigestCapable,
  rendererOf,
  type DigestWrite,
} from "./digest-store.js";

// Moved to digest-store (getDigestBoard shares the capability rule; importing
// the scheduler from the store would be a cycle). Re-exported so existing
// importers — digest-capable.test.ts among them — keep their path.
export { isDigestCapable, rendererOf };
import type { DigestCardDraft } from "./digest-service.js";
import {
  enqueueJobIfSnapshotMissing,
  fetchDataVersion,
  getSnapshot,
  hasActiveJob,
  registerHandler,
  runJobForKey,
  withCurrentDataVersion,
  withPinnedDataVersion,
} from "../materializations/index.js";

/** cardId → cron task. Keyed by CARD since the card-log change: a pulse
 *  carrying six cards owns six jobs. */
const jobs = new Map<string, ScheduledTask>();

/** cardId → pulseId, so reloadDigestJob can stop the jobs of cards that have
 *  since been deleted from the pulse — they are absent from the reload query
 *  by definition, so the pulse they belonged to has to be remembered here. */
const pulseOfJob = new Map<string, string>();
let cleanupJob: ScheduledTask | null = null;

/**
 * Sentinel reportType used in job descriptors and canonical keys for
 * kind:"answer" cards, which carry a cardSpec recipe instead of a registry
 * report type. Never stored on the card row itself.
 */
export const ANSWER_REPORT_TYPE = "ANSWER";

/** The reportType to key this card's digest job by — the card's own type for
 *  registry cards, the ANSWER sentinel for answer cards. */
function jobReportType(row: { reportType: string | null; kind?: string | null }): string | null {
  if (row.kind === "answer") return ANSWER_REPORT_TYPE;
  return row.reportType;
}

/** Reads ONE answer card's row fresh from the DB (the spec may have been
 *  edited since the job was registered). By cardId, not "the pulse's first
 *  buildable answer card" — the old lookup made every card of a split pulse
 *  (one card per store) silently render the first card's content. */
async function answerCardRow(cardId: string) {
  const [row] = await db
    .select({
      title: pulseCard.title,
      kind: pulseCard.kind,
      cardSpec: pulseCard.cardSpec,
      createdAt: pulseCard.createdAt,
    })
    .from(pulseCard)
    .where(eq(pulseCard.id, cardId))
    .limit(1);
  return row ?? null;
}

/** Hourly runs at the top of every hour in the trading window; daily/weekly/
 *  monthly reduce to the standard 5-field cron the rest of the pulse feature
 *  already uses (features/pulse/suggestions.ts::timeToCron). BUILTIN catalogue
 *  pulses only (seed-digest-pulses.ts) — their digest cadence is still the
 *  legacy cadence/sendTime/days triple. Create-step (non-builtin) pulses use
 *  cronForRefreshMode below instead. */
function cronFor(cadence: string, sendTime: string, days: string): string | null {
  if (cadence === "hourly") return "0 10-21 * * *";
  const parts = sendTime.split(":").map((n) => parseInt(n, 10));
  const hh = parts[0];
  const mm = parts[1];
  if (hh === undefined || mm === undefined || Number.isNaN(hh) || Number.isNaN(mm)) return null;
  if (cadence === "monthly") return `${mm} ${hh} 1 * *`;
  const dow = days === "*" || !days ? "*" : days;
  return `${mm} ${hh} * * ${dow}`;
}

/** Deterministic per-pulse minute (0-59), stable across restarts, so pulses
 *  sharing a refresh_mode don't all fire in the same instant. Exported for
 *  direct unit testing (digest-scheduler.test.ts) — cron registration itself
 *  needs a live DB + node-cron, this pure piece doesn't. */
export function jitterMinute(pulseId: string): number {
  return crypto.createHash("md5").update(pulseId).digest()[0]! % 60;
}

/** Refresh cron for create-step (non-builtin) pulses, keyed off refresh_mode
 *  — fully decoupled from cadence/sendTime/days, which govern the WhatsApp
 *  send schedule only (HANDOFF-pulse-create-step.md §4B, rule 03). 'daily'
 *  fires once, before 06:00 IST; 'live' fires hourly; 'off' returns null and
 *  no job registers — the card deliberately keeps its last numbers. */
export function cronForRefreshMode(refreshMode: string, pulseId: string): string | null {
  if (refreshMode === "off") return null;
  const minute = jitterMinute(pulseId);
  if (refreshMode === "live") return `${minute} * * * *`;
  return `${minute} 5 * * *`;
}

/**
 * Everything building one card needs, independent of where it came from — a
 * cron fire, a manual trigger, or a materialization job replaying a descriptor.
 *
 * `renderer` and `source` are set only for registry cards. They travel in the
 * job descriptor rather than being re-read from the database at build time, so
 * a job that was queued against one card spec cannot quietly build a different
 * one if the spec is edited while the job sits in the queue.
 */
export interface DigestCardJob {
  pulseId: string;
  cardId: string;
  title: string;
  reportType: string;
  renderer?: string | null;
  source?: CardSource[] | null;
  /** The pulse's client_id — the brand the card is built as (multi-brand). Absent: the caller's brand. */
  clientId?: string;
}

/** A queued descriptor can outlive its pulse or card. Treat removal as a
 * terminal no-op, not as unavailable data that deserves a retry. */
async function digestCardStillExists(job: Pick<DigestCardJob, "pulseId" | "cardId">): Promise<boolean> {
  const [row] = await db
    .select({ cardId: pulseCard.id })
    .from(pulseCard)
    .innerJoin(pulse, eq(pulseCard.pulseId, pulse.id))
    // Brand isolation: a card of another brand's pulse is never built (or
    // overwritten) — jobs run as their pulse's brand, so this is that brand.
    .where(and(eq(pulseCard.id, job.cardId), eq(pulse.id, job.pulseId), eq(pulse.clientId, brandClientId())))
    .limit(1);
  return Boolean(row);
}

/** Runs one card's builder and returns what to write. Returns null (without
 *  throwing) when the underlying data isn't ready yet — the prior card, if
 *  any, is left untouched rather than overwritten with a fabricated one. */
async function buildDigestCard(
  job: DigestCardJob,
  runAt = new Date(),
): Promise<{ write: DigestWrite; runAt: Date } | null> {
  const { pulseId, reportType } = job;

  // Registry card: one model, drawn by the client as React and by
  // renderPulseCard as a PNG. buildCardModel is the SAME function the pulse
  // editor's model endpoint calls, so the digest cannot drift from the preview.
  if (job.renderer) {
    if (!job.source?.length) {
      logger.warn(
        { pulseId, cardId: job.cardId, renderer: job.renderer },
        "refreshDigestCard: registry card has no sources — card left unchanged",
      );
      return null;
    }
    try {
      const sources = await resolveSources(job.source);
      const model = buildCardModel(job.renderer, sources);
      return { write: { shape: "card", title: job.title, renderer: job.renderer, model }, runAt };
    } catch (err) {
      logger.error(
        { err, pulseId, cardId: job.cardId, renderer: job.renderer },
        "refreshDigestCard: registry card build threw",
      );
      return null;
    }
  }

  // Answer card: the digest IS the chat rendition (standing rule, 29-Aug).
  // The write carries the AskAnswer as a card-shaped model the client mounts
  // with the same component the Ask chat uses. FRESH when the recipe re-runs
  // (tracker row 238, 30-Aug): today's multi-column table plus a regenerated
  // 1–2 line note — prose and numbers move together, never a stale sentence
  // above fresh figures. Frozen snapshot (with its as-of date) only when the
  // re-run isn't possible.
  if (reportType === ANSWER_REPORT_TYPE) {
    try {
      const card = await answerCardRow(job.cardId);
      if (!card || card.kind !== "answer" || !answerCardBuildable(card.cardSpec)) {
        logger.info({ pulseId, cardId: job.cardId }, "refreshDigestCard: answer card not buildable — card left unchanged");
        return null;
      }
      const resolved = await resolveAnswerTable(card.cardSpec, card.title, card.createdAt ?? null);
      let model: AnswerChatModel | null;
      if (resolved?.source === "fresh" && resolved.table) {
        const spec = card.cardSpec as {
          question?: unknown;
          answer?: { preferredViz?: unknown; chartData?: unknown[]; tableData?: unknown[] };
        } | null;
        const saved = spec?.answer;
        // Both forms travel so the digest's chart↔table toggle can flip
        // between them. The card OPENS in the persisted toggle choice, or —
        // absent one — in its NATIVE form. Without the explicit default, the
        // mere presence of chartData made the client open a table-native
        // card as a chart (30-Aug: preview showed the table, digest a chart).
        const prefViz =
          saved?.preferredViz === "chart" || saved?.preferredViz === "table"
            ? saved.preferredViz
            : Array.isArray(saved?.chartData) && saved.chartData.length && !(Array.isArray(saved?.tableData) && saved.tableData.length)
              ? "chart"
              : "table";
        model = {
          question: typeof spec?.question === "string" ? spec.question : null,
          answer: {
            tableData: resolved.table.rows,
            ...(resolved.chartPoints?.length ? { chartData: resolved.chartPoints, chartType: "bar" } : {}),
            preferredViz: prefViz,
          },
          // The data date, not the refresh time: the headers say "Last 7
          // days", this line says which 7 (founder, 24-Nov-2026).
          asOf: resolved.dataAsOf ?? runAt.toISOString().slice(0, 10),
          note: resolved.narrative,
        };
      } else {
        model = buildAnswerChatModel(card.cardSpec, card.createdAt ?? null);
      }
      if (!model) {
        logger.info({ pulseId, cardId: job.cardId }, "refreshDigestCard: answer card holds no answer — card left unchanged");
        return null;
      }
      // Belt to the store-time braces: cards saved before the title gate
      // existed carry narration as their title ("I have drafted a
      // proposal…", 30-Aug) — cleaning here heals them on their next
      // refresh without a migration, same pattern as buildAnswerChatModel's
      // re-sanitize.
      const cleanTitle =
        cleanAnswerCardTitle(card.title, typeof model.question === "string" ? model.question : null) ??
        card.title;
      return {
        write: { shape: "card", title: cleanTitle, renderer: ANSWER_CHAT_RENDERER, model },
        runAt,
      };
    } catch (err) {
      logger.error({ err, pulseId }, "refreshDigestCard: answer-card builder threw");
      return null;
    }
  }
  const builder = builderForReportType(reportType);
  if (!builder) {
    logger.warn({ pulseId, reportType }, "refreshDigestCard: no builder registered for this report type");
    return null;
  }
  let draft;
  try {
    draft = await builder();
  } catch (err) {
    logger.error({ err, pulseId, reportType }, "refreshDigestCard: builder threw");
    return null;
  }
  if (!draft) {
    logger.info(
      { pulseId, reportType },
      "refreshDigestCard: underlying data not available — card left unchanged",
    );
    return null;
  }
  return { write: { shape: "headline", draft }, runAt };
}

async function buildAndStoreDigestCard(
  job: DigestCardJob,
  businessDate: string,
): Promise<{ write: DigestWrite; runAt: Date } | null> {
  if (!(await digestCardStillExists(job))) {
    logger.info({ pulseId: job.pulseId, cardId: job.cardId }, "Digest card removed — refresh skipped");
    return null;
  }
  const result = await buildDigestCard(job);
  if (!result) return null;
  // A delete can land while the builder is fetching data. Re-check before the
  // write so a stale job never recreates a digest projection.
  if (!(await digestCardStillExists(job))) {
    logger.info({ pulseId: job.pulseId, cardId: job.cardId }, "Digest card removed during refresh — write skipped");
    return null;
  }
  await upsertDigestCard(job.pulseId, job.cardId, businessDate, result.runAt, result.write);
  logger.info(
    { pulseId: job.pulseId, cardId: job.cardId, shape: result.write.shape },
    "Digest card refreshed",
  );
  return result;
}

export async function refreshDigestCard(
  job: DigestCardJob,
  businessDate = businessDateNow(),
): Promise<boolean> {
  if (process.env.NODE_ENV === "test") {
    return (await buildAndStoreDigestCard(job, businessDate)) !== null;
  }
  return withCurrentDataVersion(async () =>
    (await buildAndStoreDigestCard(job, businessDate)) !== null
  );
}

registerHandler("digest-card", async ({ job }) => {
  const {
    pulseId,
    cardId,
    title = "",
    renderer = null,
    source = null,
    reportType,
    sourceBusinessDate = null,
    reviewBusinessDate = businessDateNow(),
    versionComputedAt = "",
    projectionAt = new Date().toISOString(),
  } = job.descriptor as {
    pulseId: string;
    cardId: string;
    title?: string;
    renderer?: string | null;
    source?: CardSource[] | null;
    reportType: string;
    sourceBusinessDate?: string | null;
    reviewBusinessDate?: string;
    versionComputedAt?: string;
    projectionAt?: string;
  };
  const cardJob: DigestCardJob = { pulseId, cardId, title, reportType, renderer, source };
  if (!(await digestCardStillExists(cardJob))) {
    logger.info({ pulseId, cardId }, "Queued digest card belongs to a deleted pulse — completing as no-op");
    return {
      payload: Buffer.from(JSON.stringify({ pulseId, cardId, skipped: "pulse_or_card_deleted" })),
      contentType: "application/json",
      businessDate: sourceBusinessDate,
    };
  }
  const result = await withPinnedDataVersion(
    {
      dataVersion: job.dataVersion,
      businessDate: sourceBusinessDate,
      computedAt: versionComputedAt,
    },
    () => buildDigestCard(cardJob, new Date(projectionAt)),
  );
  if (!result) {
    throw new Error(`Digest data unavailable for ${renderer ?? reportType}`);
  }
  if (!(await digestCardStillExists(cardJob))) {
    logger.info({ pulseId, cardId }, "Digest card removed during queued build — completing as no-op");
    return {
      payload: Buffer.from(JSON.stringify({ pulseId, cardId, skipped: "pulse_or_card_deleted" })),
      contentType: "application/json",
      businessDate: sourceBusinessDate,
    };
  }
  return {
    payload: Buffer.from(
      JSON.stringify({
        pulseId,
        cardId,
        reportType,
        renderer,
        dataVersion: job.dataVersion,
        sourceBusinessDate,
        reviewBusinessDate,
        generatedAt: result.runAt.toISOString(),
        card: result.write,
      }),
    ),
    contentType: "application/json",
    businessDate: sourceBusinessDate,
    // The build may race a delete after the last application-side check.
    // Check inside the publication transaction too, immediately before the
    // projection write, so the FK cascade can never turn an intentional
    // deletion into a retryable worker failure.
    project: async (client) => {
      const existing = await client.query(
        `SELECT 1
           FROM pulse_card
           INNER JOIN pulse ON pulse.id = pulse_card.pulse_id
          WHERE pulse_card.id = $1 AND pulse.id = $2 AND pulse.client_id = $3`,
        [cardId, pulseId, brandClientId()],
      );
      if ((existing.rowCount ?? 0) === 0) return;
      await projectDigestCard(
        client,
        pulseId,
        cardId,
        reviewBusinessDate,
        result.runAt,
        result.write,
      );
    },
  };
});

function scheduledSlot(at: Date): string {
  return at.toISOString().slice(0, 16);
}

/**
 * Multi-brand: a card is refreshed as its pulse's brand (the cron that fires
 * it runs outside any request). A pulse whose brand is not on this deployment
 * is not refreshed.
 */
async function enqueueDigestRefresh(
  job: DigestCardJob,
  slot: string,
): Promise<{ canonicalKey: string; dataVersion: string } | null> {
  if (job.clientId === undefined) return enqueueDigestRefreshAsBrand(job, slot);
  return runAsClient(job.clientId, () => enqueueDigestRefreshAsBrand(job, slot), () => {
    logger.warn({ pulseId: job.pulseId, clientId: job.clientId }, "Digest card's brand is not on this deployment — not refreshed");
    return null;
  });
}

async function enqueueDigestRefreshAsBrand(
  job: DigestCardJob,
  slot: string,
): Promise<{ canonicalKey: string; dataVersion: string } | null> {
  if (!(await digestCardStillExists(job))) {
    logger.info({ pulseId: job.pulseId, cardId: job.cardId }, "Digest card removed — not enqueuing refresh");
    return null;
  }
  const { dataVersion, businessDate: sourceBusinessDate, computedAt } =
    await fetchDataVersion(true);
  // Keyed on the CARD. Keying on the pulse would collapse every card of a
  // six-card pulse onto one snapshot, so five of them would never be built.
  // Namespaced like every snapshot key (brand isolation: deployments share the queue).
  const canonicalKey = `${snapshotKeyPrefix()}digest-card:${job.cardId}:${job.renderer ?? job.reportType}:${slot}`;
  await enqueueJobIfSnapshotMissing({
    kind: "digest-card",
    canonicalKey,
    dataVersion,
    descriptor: {
      pulseId: job.pulseId,
      cardId: job.cardId,
      title: job.title,
      renderer: job.renderer ?? null,
      source: job.source ?? null,
      reportType: job.reportType,
      sourceBusinessDate,
      reviewBusinessDate: businessDateNow(),
      versionComputedAt: computedAt,
      scheduledSlot: slot,
      projectionAt: new Date().toISOString(),
    },
    priority: 1,
  });
  return { canonicalKey, dataVersion };
}

interface DigestJobRow {
  pulseId: string;
  cardId: string;
  title: string;
  cadence: string;
  sendTime: string;
  days: string;
  refreshMode: string;
  sourceKind: string;
  /** 'draft' pulses register no digest cron — publish flips them active. */
  status?: string;
  reportType: string | null;
  kind?: string | null;
  cardSpec?: unknown;
  clientId?: string;
}

/** The card-level job a row describes, or null if the row is not capable. */
function jobFor(row: DigestJobRow): DigestCardJob | null {
  if (!isDigestCapable(row.sourceKind, row.reportType, row)) return null;
  const renderer = rendererOf(row.cardSpec);
  const reportType = renderer ? "" : jobReportType(row);
  if (!renderer && !reportType) return null;
  return {
    pulseId: row.pulseId,
    cardId: row.cardId,
    title: row.title,
    reportType: reportType ?? "",
    renderer,
    source: renderer ? sourceOf(row.cardSpec) : null,
    ...(row.clientId !== undefined ? { clientId: row.clientId } : {}),
  };
}

/** The endpoint list a registry card declares. */
function sourceOf(cardSpec: unknown): CardSource[] | null {
  if (!cardSpec || typeof cardSpec !== "object") return null;
  const source = (cardSpec as { source?: unknown }).source;
  return Array.isArray(source) ? (source as CardSource[]) : null;
}

function register(row: DigestJobRow): void {
  // A DRAFT is being composed — it renders on demand but keeps no digest
  // schedule until published (30-Aug).
  if (row.status === "draft") return;
  // DELIVERY_SCHEDULER=off (dev shares prod's database): no digest cron here.
  if (!deliverySchedulerEnabled()) return;
  // pulse.enabled is the WhatsApp DELIVERY switch ("never start delivering
  // without an explicit schedule action" — createPulse defaults it false) and
  // deliberately does NOT gate the digest: a freshly created pulse feeds its
  // creator's digest immediately, delivery stays off until scheduled. The
  // digest's own on/off lever is the per-user subscription.
  const job = jobFor(row);
  if (!job) return;
  // Builtin catalogue pulses keep their legacy cadence-based digest cron
  // (daily/weekly/hourly/monthly); create-step pulses use refresh_mode.
  const cronExpr =
    row.sourceKind === "builtin"
      ? cronFor(row.cadence, row.sendTime, row.days)
      : cronForRefreshMode(row.refreshMode, row.pulseId);
  if (!cronExpr) {
    if (row.refreshMode === "off") {
      logger.info({ pulseId: row.pulseId }, "Digest job: refresh off — not registered");
    } else {
      logger.warn(
        { pulseId: row.pulseId, cadence: row.cadence, refreshMode: row.refreshMode },
        "Digest job: unparseable schedule — not registered",
      );
    }
    return;
  }
  const task = schedule(
    cronExpr,
    () => {
      enqueueDigestRefresh(job, scheduledSlot(new Date())).catch((err) =>
        logger.error({ err, pulseId: row.pulseId, cardId: row.cardId }, "Digest refresh enqueue failed"),
      );
    },
    { timezone: "Asia/Kolkata" },
  );
  // Keyed by CARD. A six-card pulse holds six jobs; keying by pulse meant five
  // of them were silently never registered.
  jobs.set(row.cardId, task);
  pulseOfJob.set(row.cardId, row.pulseId);
}

/** The columns register() needs, for every card of every pulse. */
const JOB_COLUMNS = {
  pulseId: pulse.id,
  clientId: pulse.clientId,
  cardId: pulseCard.id,
  title: pulseCard.title,
  cadence: pulse.cadence,
  sendTime: pulse.sendTime,
  days: pulse.days,
  refreshMode: pulse.refreshMode,
  sourceKind: pulse.sourceKind,
  status: pulse.status,
  reportType: pulseCard.reportType,
  kind: pulseCard.kind,
  cardSpec: pulseCard.cardSpec,
} as const;

/** Every digest-capable card across every pulse — the same query
 *  startDigestScheduler uses to register jobs, factored out so a one-off
 *  system-wide refresh doesn't need a live cron registration to enumerate them. */
async function allDigestCapableJobs(): Promise<DigestCardJob[]> {
  const rows = await db
    .select(JOB_COLUMNS)
    .from(pulse)
    .innerJoin(pulseCard, eq(pulseCard.pulseId, pulse.id));
  return rows.map(jobFor).filter((j): j is DigestCardJob => j !== null);
}

/**
 * Force-refresh every digest-capable card right now, regardless of its own
 * cadence — the external schedule-tick's way to keep the Digest board fresh
 * when no replica was alive at a card's own cron minute (an autoscaled app can
 * scale to zero; node-cron only fires in a live process). Reuses the same
 * enqueue path individual cron jobs use (enqueueDigestRefresh, via the job
 * queue's canonicalKey+dataVersion dedup), so concurrent calls/replicas are
 * safe. Deliberately ignores each card's declared cadence for now — refreshing
 * more often than strictly needed is cheap while data is static demo data;
 * cadence-aware gating (mirroring the board scheduler's DB-claimed windows)
 * is a reasonable follow-up if live data makes this costly.
 */
export async function refreshAllDigestCardsNow(): Promise<{ attempted: number; enqueued: number }> {
  const jobs = await allDigestCapableJobs();
  const slot = scheduledSlot(new Date());
  let enqueued = 0;
  for (const job of jobs) {
    if (await enqueueDigestRefresh(job, slot)) enqueued++;
  }
  return { attempted: jobs.length, enqueued };
}

/** Registers one cron job per digest-capable CARD. Call once at boot,
 *  after ensureDigestSchema and the digest pulse seed. */
export async function startDigestScheduler(): Promise<void> {
  if (!deliverySchedulerEnabled()) {
    logger.info("Digest scheduler disabled (DELIVERY_SCHEDULER=off) — no digest jobs on this server");
    return;
  }
  const rows = await db
    .select(JOB_COLUMNS)
    .from(pulse)
    .innerJoin(pulseCard, eq(pulseCard.pulseId, pulse.id));

  let registered = 0;
  for (const r of rows) {
    // Every capable card registers. The old loop skipped a pulse once one of
    // its cards was registered, which is precisely the cap this change lifts.
    if (jobs.has(r.cardId)) continue;
    register(r);
    if (jobs.has(r.cardId)) registered++;
  }
  logger.info({ registered, cards: rows.length }, "Digest scheduler started");

  // Storage hygiene only — see pruneOldCards' doc comment. Runs once a day
  // at a quiet hour; not on the hour a real pulse fires, just to keep DB
  // load visually separate in logs.
  cleanupJob = schedule(
    "0 3 * * *",
    () => {
      pruneOldCards().then(
        (count) => logger.info({ count }, "Digest cleanup: pruned cards older than retention window"),
        (err) => logger.error({ err }, "Digest cleanup job threw"),
      );
    },
    { timezone: "Asia/Kolkata" },
  );
}

/** Hot-reload a pulse's digest jobs after it's created/edited/disabled.
 *
 *  Stops EVERY job the pulse owns before re-registering, because a card can be
 *  removed from a pulse: reloading only the cards that still exist would leave
 *  the deleted one's cron running against a row that is gone. */
export async function reloadDigestJob(pulseId: string): Promise<void> {
  const rows = await db
    .select(JOB_COLUMNS)
    .from(pulse)
    .innerJoin(pulseCard, eq(pulseCard.pulseId, pulse.id))
    .where(and(eq(pulse.id, pulseId), eq(pulse.clientId, brandClientId())));

  for (const [cardId, task] of [...jobs]) {
    if (pulseOfJob.get(cardId) !== pulseId) continue;
    task.stop();
    jobs.delete(cardId);
    pulseOfJob.delete(cardId);
  }

  for (const r of rows) register(r);
}

/** Manual trigger — used after pulse creation (so the card appears in the
 *  digest immediately rather than at the next cron fire), by tests, and by
 *  an admin "refresh now" action. */
export async function triggerDigestNow(pulseId: string): Promise<boolean> {
  const rows = await db
    .select(JOB_COLUMNS)
    .from(pulseCard)
    .innerJoin(pulse, eq(pulseCard.pulseId, pulse.id))
    .where(and(eq(pulseCard.pulseId, pulseId), eq(pulse.clientId, brandClientId())));

  // EVERY capable card, not the first. A six-card pulse that built only its
  // first card would look, in the digest, exactly like a pulse whose other
  // five cards had no data — indistinguishable from the real failure.
  const cardJobs = rows.map(jobFor).filter((j): j is DigestCardJob => j !== null);
  if (cardJobs.length === 0) return false;

  if (process.env.NODE_ENV === "test") {
    const done = await Promise.all(cardJobs.map((j) => refreshDigestCard(j)));
    return done.some(Boolean);
  }

  const results = await Promise.all(cardJobs.map((j) => runOneNow(j)));
  // One card's data being unavailable must not report the whole pulse as
  // failed — the others genuinely refreshed.
  return results.some(Boolean);
}

/** Enqueue one card, run it, and wait for its snapshot. */
async function runOneNow(job: DigestCardJob): Promise<boolean> {
  const slot = `manual-${crypto.randomUUID()}`;
  const queued = await enqueueDigestRefresh(job, slot);
  if (!queued) return false;
  const { canonicalKey, dataVersion } = queued;
  await runJobForKey(canonicalKey, dataVersion);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (await getSnapshot(canonicalKey, dataVersion)) return true;
    if (!(await hasActiveJob(canonicalKey, dataVersion))) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}
