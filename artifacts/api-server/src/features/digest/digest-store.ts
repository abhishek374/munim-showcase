/**
 * Pulse Digest store — cards, dispositions, subscriptions, and the counts
 * query that backs the sidebar badge, tab counts, and progress line. Counts
 * are computed from a single query per bucket so they can never disagree
 * (README §3/§4).
 *
 * businessDate is Asia/Kolkata, not UTC — the owner reviews after the last
 * counter closes around 21:20 IST, and midnight expiry has to mean midnight
 * there, not in the server's timezone.
 *
 * on_track cards are stored as ordinary digest_card rows (severity =
 * "on_track") rather than a second table — the on-track strip is just
 * today's on_track cards, and "cleared" is derived from whether every one of
 * them has a disposition of "read" (via Clear or mark-all-read), not a
 * separate flag.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { demoGuestScope } from "../../lib/demo-guest-scope.js";
import { and, desc, eq, gte, lt, inArray, sql } from "drizzle-orm";
import { db, digestCard, digestDisposition, digestSubscription, pulse, pulseCard, board, type DigestCard } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { builderForReportType, type DigestCardDraft } from "./digest-service.js";
import type { MaterializationTransaction } from "../materializations/store.js";
import { answerCardBuildable } from "../pulse/answer-card.js";
import { hasAdapter } from "../pulse/card-models.js";

const KOLKATA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** "YYYY-MM-DD" for the current instant in Asia/Kolkata. */
export function businessDateNow(): string {
  const ist = new Date(Date.now() + KOLKATA_OFFSET_MS);
  return ist.toISOString().slice(0, 10);
}

export type DispositionState = "unread" | "read" | "flagged" | "snoozed";

// ── Card upsert ────────────────────────────────────────────────────────────

/**
 * The two shapes a digest row can take.
 *
 * "headline" is the D_* catalogue: a severity, a value, drivers, a sparkline.
 * "card" is a registry card: a renderer key and the model it draws, which the
 * client mounts as the same React component the pulse editor shows.
 *
 * A discriminated union rather than one wide optional record, so a caller
 * cannot half-populate a row — a headline with no severity, or a card with no
 * model, are both unrepresentable here rather than caught at the database.
 */
export type DigestWrite =
  | { shape: "headline"; draft: DigestCardDraft }
  | { shape: "card"; title: string; renderer: string; model: unknown };

/** Column values for either shape. The columns of the OTHER shape are set
 *  explicitly to null: this is an upsert, and a row that changes shape must not
 *  keep the previous shape's values sitting beside the new ones. */
function columnsFor(write: DigestWrite) {
  if (write.shape === "card") {
    return {
      title: write.title,
      renderer: write.renderer,
      model: write.model,
      severity: null,
      value: null,
      deltaPrior: null,
      deltaTarget: null,
      deltaPriorDirection: 0,
      deltaTargetDirection: 0,
      comparisonNote: null,
      driverSummary: null,
      why: null,
      drivers: null,
      sparkSeries: null,
    };
  }
  const d = write.draft;
  return {
    title: d.title,
    renderer: null,
    model: null,
    severity: d.severity,
    value: d.value,
    deltaPrior: d.deltaPrior,
    deltaTarget: d.deltaTarget,
    deltaPriorDirection: d.deltaPriorDirection,
    deltaTargetDirection: d.deltaTargetDirection,
    comparisonNote: d.comparisonNote,
    driverSummary: d.driverSummary,
    why: d.why,
    drivers: d.drivers,
    sparkSeries: d.sparkSeries,
  };
}

export async function upsertDigestCard(
  pulseId: string,
  cardId: string,
  businessDate: string,
  runAt: Date,
  write: DigestWrite,
): Promise<DigestCard> {
  const cols = columnsFor(write);
  const [row] = await db
    .insert(digestCard)
    .values({ pulseId, cardId, businessDate, runAt, ...cols, updatedAt: new Date() })
    .onConflictDoUpdate({
      // Keyed on the card, matching digest_card_card_business_date_unique.
      target: [digestCard.cardId, digestCard.businessDate],
      set: { runAt, ...cols, updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new Error(`upsertDigestCard: no row returned for card ${cardId}`);
  return row;
}

export async function projectDigestCard(
  client: MaterializationTransaction,
  pulseId: string,
  cardId: string,
  businessDate: string,
  runAt: Date,
  write: DigestWrite,
): Promise<void> {
  const c = columnsFor(write);
  await client.query(
    `INSERT INTO digest_card
       (pulse_id, card_id, business_date, run_at, severity, title, value,
        delta_prior, delta_target, delta_prior_direction, delta_target_direction,
        comparison_note, driver_summary, why, drivers, spark_series,
        renderer, model, updated_at)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
        $17, $18, NOW())
     ON CONFLICT (card_id, business_date) DO UPDATE SET
       run_at = EXCLUDED.run_at,
       severity = EXCLUDED.severity,
       title = EXCLUDED.title,
       value = EXCLUDED.value,
       delta_prior = EXCLUDED.delta_prior,
       delta_target = EXCLUDED.delta_target,
       delta_prior_direction = EXCLUDED.delta_prior_direction,
       delta_target_direction = EXCLUDED.delta_target_direction,
       comparison_note = EXCLUDED.comparison_note,
       driver_summary = EXCLUDED.driver_summary,
       why = EXCLUDED.why,
       drivers = EXCLUDED.drivers,
       spark_series = EXCLUDED.spark_series,
       renderer = EXCLUDED.renderer,
       model = EXCLUDED.model,
       updated_at = NOW()
     WHERE digest_card.run_at <= EXCLUDED.run_at`,
    [
      pulseId,
      cardId,
      businessDate,
      runAt.toISOString(),
      c.severity,
      c.title,
      c.value,
      c.deltaPrior,
      c.deltaTarget,
      c.deltaPriorDirection,
      c.deltaTargetDirection,
      c.comparisonNote,
      c.driverSummary,
      c.why,
      c.drivers === null ? null : JSON.stringify(c.drivers),
      c.sparkSeries === null ? null : JSON.stringify(c.sparkSeries),
      c.renderer,
      c.model === null ? null : JSON.stringify(c.model),
    ],
  );
}

/**
 * When this pulse's digest cards last ran — the newest run_at across every
 * card the pulse owns. Null until its first refresh lands. Read by the
 * on-demand refresh route so the UI can stamp "refreshed HH:MM" from the
 * same row the digest board reads, not from the request's wall clock.
 */
export async function latestDigestRunAt(pulseId: string): Promise<Date | null> {
  const [row] = await db
    .select({ runAt: digestCard.runAt })
    .from(digestCard)
    .innerJoin(pulse, eq(pulse.id, digestCard.pulseId))
    .where(and(eq(digestCard.pulseId, pulseId), eq(pulse.clientId, brandClientId())))
    .orderBy(desc(digestCard.runAt))
    .limit(1);
  return row?.runAt ?? null;
}

// ── Subscriptions ──────────────────────────────────────────────────────────

/** The user's subscriptions to THIS brand's pulses (brand isolation: every digest read starts here). */
export async function getSubscribedPulseIds(userId: string): Promise<string[]> {
  // A visitor-demo guest follows nothing and may not subscribe (read-only), so
  // their digest reads as if they followed every one of the demo's pulses.
  if (demoGuestScope()) {
    const all = await db.select({ pulseId: pulse.id }).from(pulse).where(eq(pulse.clientId, brandClientId()));
    return all.map((r) => r.pulseId);
  }
  const rows = await db
    .select({ pulseId: digestSubscription.pulseId })
    .from(digestSubscription)
    .innerJoin(pulse, eq(pulse.id, digestSubscription.pulseId))
    .where(and(eq(digestSubscription.userId, userId), eq(pulse.clientId, brandClientId())));
  return rows.map((r) => r.pulseId);
}

export async function subscribe(userId: string, pulseId: string): Promise<void> {
  await db.insert(digestSubscription).values({ userId, pulseId }).onConflictDoNothing();
}

export async function unsubscribe(userId: string, pulseId: string): Promise<void> {
  await db
    .delete(digestSubscription)
    .where(and(eq(digestSubscription.userId, userId), eq(digestSubscription.pulseId, pulseId)));
}

export async function unsubscribeAll(userId: string): Promise<void> {
  await db.delete(digestSubscription).where(eq(digestSubscription.userId, userId));
}

export async function hasAnySubscription(userId: string): Promise<boolean> {
  return (await getSubscribedPulseIds(userId)).length > 0;
}

// ── Disposition ────────────────────────────────────────────────────────────

/** Whether a digest card belongs to one of THIS brand's pulses (brand isolation: by-id routes check it). */
export async function digestCardInBrand(cardId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(cardId)) return false;
  const [row] = await db
    .select({ id: digestCard.id })
    .from(digestCard)
    .innerJoin(pulse, eq(pulse.id, digestCard.pulseId))
    .where(and(eq(digestCard.id, cardId), eq(pulse.clientId, brandClientId())))
    .limit(1);
  return !!row;
}

/** States are mutually exclusive by construction — one row per (card, user),
 *  so setting a new state always replaces the prior one. */
export async function setDisposition(
  cardId: string,
  userId: string,
  state: DispositionState,
  opts: { note?: string; snoozeUntil?: string } = {},
): Promise<void> {
  await db
    .insert(digestDisposition)
    .values({
      cardId,
      userId,
      state,
      note: state === "flagged" ? (opts.note ?? null) : null,
      snoozeUntil: state === "snoozed" ? (opts.snoozeUntil ?? null) : null,
      resolvedAt: null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [digestDisposition.cardId, digestDisposition.userId],
      set: {
        state,
        note: state === "flagged" ? (opts.note ?? null) : null,
        snoozeUntil: state === "snoozed" ? (opts.snoozeUntil ?? null) : null,
        resolvedAt: null,
        updatedAt: new Date(),
      },
    });
}

/** Moves a flagged, unresolved card to Read — keeps the note, sets resolvedAt. */
export async function resolveCard(cardId: string, userId: string): Promise<boolean> {
  const [existing] = await db
    .select()
    .from(digestDisposition)
    .where(and(eq(digestDisposition.cardId, cardId), eq(digestDisposition.userId, userId)))
    .limit(1);
  if (!existing || existing.state !== "flagged" || existing.resolvedAt) return false;

  await db
    .update(digestDisposition)
    .set({ state: "read", resolvedAt: new Date(), updatedAt: new Date() })
    .where(eq(digestDisposition.id, existing.id));
  return true;
}


// ── Digest read model ──────────────────────────────────────────────────────

interface CardWithState {
  card: DigestCard;
  pulseName: string;
  functionLabel: string;
  sourceBoardSlug: string | null;
  /** The stored disposition — what the user actually set. */
  state: DispositionState;
  /** What the card counts as RIGHT NOW. Differs from `state` only for a
   *  snoozed card whose snoozeUntil has passed: it counts as unread again
   *  without any row being mutated. Derived live on every read rather than
   *  flipped by a cron, so it's correct even if no job has run since the
   *  snooze date — see the digest-planning conversation for why. */
  effectiveState: DispositionState;
  note: string | null;
  snoozeUntil: string | null;
  resolvedAt: Date | null;
}

const BOARD_SECTION_TO_FUNCTION: Record<string, string> = {
  trading: "Sales",
  marketing: "Marketing",
  product: "Marketing",
  inventory: "Operations",
  finance: "Finance",
  people: "People",
};

async function cardsWithState(userId: string, cardIds: string[]): Promise<CardWithState[]> {
  if (cardIds.length === 0) return [];
  const rows = await db
    .select({
      card: digestCard,
      pulseName: pulse.name,
      sourceBoardSlug: pulse.sourceBoardSlug,
      section: sql<string>`coalesce(board.section, 'trading')`,
      state: digestDisposition.state,
      note: digestDisposition.note,
      snoozeUntil: digestDisposition.snoozeUntil,
      resolvedAt: digestDisposition.resolvedAt,
    })
    .from(digestCard)
    .innerJoin(pulse, eq(digestCard.pulseId, pulse.id))
    .leftJoin(board, and(eq(board.slug, pulse.sourceBoardSlug), eq(board.clientId, pulse.clientId)))
    .leftJoin(
      digestDisposition,
      and(eq(digestDisposition.cardId, digestCard.id), eq(digestDisposition.userId, userId)),
    )
    .where(and(inArray(digestCard.id, cardIds), eq(pulse.clientId, brandClientId())));

  const today = businessDateNow();
  return rows.map((r) => {
    const state = (r.state as DispositionState | null) ?? "unread";
    const snoozeExpired = state === "snoozed" && !!r.snoozeUntil && r.snoozeUntil <= today;
    return {
      card: r.card,
      pulseName: r.pulseName,
      functionLabel: BOARD_SECTION_TO_FUNCTION[r.section] ?? "Sales",
      sourceBoardSlug: r.sourceBoardSlug,
      state,
      effectiveState: snoozeExpired ? "unread" : state,
      note: r.note,
      snoozeUntil: r.snoozeUntil,
      resolvedAt: r.resolvedAt,
    };
  });
}

export interface DigestCounts {
  needsYou: number;
  followUps: number;
  snoozed: number;
  read: number;
  total: number;
  handled: number;
  left: number;
}

export interface DigestView {
  businessDate: string;
  cards: CardWithState[]; // today, severity != on_track
  onTrack: CardWithState[]; // today, severity == on_track
  followUps: CardWithState[]; // all-time, flagged + unresolved
  snoozed: CardWithState[]; // rolling 7 days, snoozed
  read: CardWithState[]; // today read + resolved
  olderUnreadTail: CardWithState[]; // last 7 days, unread, businessDate != today (expired)
  olderReadTail: CardWithState[]; // last 7 days, read, businessDate != today
  counts: DigestCounts;
}

// ── The digest board ────────────────────────────────────────────────────────

export interface DigestBoardCard {
  /** digest_card id — what a disposition is keyed by. */
  id: string;
  cardId: string | null;
  title: string;
  /** "worst-first" and friends: how the card is ordered, where the title
   *  doesn't say. Null for cards that declare none. */
  subtitle: string | null;
  accent: "primary" | "ink";
  /** 1-based position within its pulse, and the pulse's card count — the
   *  card header's "2 of 2". Computed here so every consumer agrees. */
  index: number;
  total: number;
  runAt: string;
  renderer: string | null;
  model: unknown;
}

export interface DigestBoardGroup {
  pulseId: string;
  pulseName: string;
  cadence: string;
  boardSlug: string | null;
  /** The Ask conversation this pulse was created from — the digest menu's
   *  "Ask Munim for a follow-up" resumes it (null: opens a ctx chat). */
  originThreadId: string | null;
  /** Declared position on the digest. See pulseOrderOf. */
  order: number;
  cards: DigestBoardCard[];
  /**
   * True when this subscribed pulse has produced NO card for this business
   * date yet (today only). A just-created pulse used to be simply absent
   * here until its first refresh landed — indistinguishable from "creating
   * it did nothing" (30-Aug). Now the group appears at once, empty, and the
   * client shows an honest waiting state instead of a blank.
   */
  awaitingFirstRefresh?: boolean;
}

export interface DigestBoard {
  businessDate: string;
  /** Dates that actually have cards, newest first. */
  dates: string[];
  /** The most recent run on this date — the "latest · 16:00" label. */
  latestRunAt: string | null;
  subscriptions: number;
  groups: DigestBoardGroup[];
}

/**
 * The registry renderer a card draws with, or null if it is not one.
 *
 * Requires an ADAPTER, not merely a renderer string. A renderer with no adapter
 * cannot have its model built, so calling such a card digest-capable would
 * register a cron job that throws on every run — visible only in the logs,
 * while the digest silently showed nothing for that card.
 *
 * Lives here (not digest-scheduler) so getDigestBoard can share the exact
 * capability rule without importing the scheduler — the scheduler already
 * imports this store, and the reverse import would be a cycle.
 */
export function rendererOf(cardSpec: unknown): string | null {
  if (!cardSpec || typeof cardSpec !== "object") return null;
  const renderer = (cardSpec as { renderer?: unknown }).renderer;
  if (typeof renderer !== "string") return null;
  return hasAdapter(renderer) ? renderer : null;
}

/**
 * Which pulse cards feed a digest:
 *  - REGISTRY cards, whose cardSpec names a renderer with an adapter. These
 *    carry no reportType at all (seedPulses sets it null on purpose: the card
 *    is not a built-in R-report, it has its own spec), so they are judged
 *    before the reportType check below.
 *  - kind:"answer" cards (Ask Munim's "Add to a pulse…") whenever their
 *    cardSpec snapshot holds a re-runnable recipe or table.
 *  - R-typed cards only on USER-CREATED pulses (sourceKind !== "builtin").
 */
export function isDigestCapable(
  sourceKind: string,
  reportType: string | null | undefined,
  card?: { kind?: string | null; cardSpec?: unknown },
): boolean {
  if (card?.kind === "answer") {
    // Any pulse, built-in included (24-Nov-2026): an answer card on a
    // built-in pulse is one the owner added through Munim, and excluding it
    // meant it never refreshed and never reached the digest.
    return answerCardBuildable(card.cardSpec);
  }
  // Deliberately NOT gated on sourceKind. Registry pulses seed as "builtin",
  // and the builtin exclusion below exists to stop legacy WhatsApp R-cards
  // duplicating what the digest already shows — a concern that says nothing
  // about a card carrying its own renderer.
  if (rendererOf(card?.cardSpec)) return true;
  if (!reportType) return false;
  return sourceKind !== "builtin" && builderForReportType(reportType) !== null;
}

function accentOf(cardSpec: unknown): "primary" | "ink" {
  const a = (cardSpec as { accent?: unknown } | null)?.accent;
  return a === "ink" ? "ink" : "primary";
}

function subtitleOf(cardSpec: unknown): string | null {
  const s = (cardSpec as { subtitle?: unknown } | null)?.subtitle;
  return typeof s === "string" && s.length > 0 ? s : null;
}

/**
 * Where a pulse sits on the digest, from its cards' spec.
 *
 * A pulse with no declared order sorts AFTER every pulse that has one, rather
 * than at 0 — a user-created pulse appearing above the designed catalogue
 * because its missing field defaulted to zero would look like a bug, and
 * "unordered" honestly means "no opinion", which belongs at the end.
 */
function pulseOrderOf(cardSpec: unknown): number {
  const o = (cardSpec as { pulseOrder?: unknown } | null)?.pulseOrder;
  return typeof o === "number" && Number.isFinite(o) ? o : Number.MAX_SAFE_INTEGER;
}

/**
 * The digest for one business date, grouped by pulse.
 *
 * Replaces the severity-bucketed view. That one answered "what needs you
 * today" and sorted by urgency, which meant a card's position depended on a
 * verdict — and the registry's cards are tables, which make no verdict. Here
 * the order is the one the pulse declares, so "see card 2" in a card's own
 * text refers to the card actually sitting second.
 */
export async function getDigestBoard(
  userId: string,
  businessDate: string,
): Promise<DigestBoard> {
  const subs = await getSubscribedPulseIds(userId);
  const dates = await getCardDates(userId);
  if (subs.length === 0) {
    return { businessDate, dates, latestRunAt: null, subscriptions: 0, groups: [] };
  }

  const rows = await db
    .select({
      id: digestCard.id,
      cardId: digestCard.cardId,
      title: digestCard.title,
      runAt: digestCard.runAt,
      renderer: digestCard.renderer,
      model: digestCard.model,
      pulseId: pulse.id,
      pulseName: pulse.name,
      cadence: pulse.cadence,
      boardSlug: pulse.sourceBoardSlug,
      originThreadId: pulse.originThreadId,
      pulseCreatedAt: pulse.createdAt,
      cardOrder: pulseCard.order,
      cardSpec: pulseCard.cardSpec,
    })
    .from(digestCard)
    .innerJoin(pulse, eq(digestCard.pulseId, pulse.id))
    .leftJoin(pulseCard, eq(digestCard.cardId, pulseCard.id))
    .where(and(eq(digestCard.businessDate, businessDate), inArray(digestCard.pulseId, subs), eq(pulse.clientId, brandClientId())));

  const byPulse = new Map<string, DigestBoardGroup>();
  const createdAtOf = new Map(rows.map((r) => [r.pulseId, r.pulseCreatedAt?.getTime() ?? 0]));
  const ordered = [...rows].sort((a, b) => (a.cardOrder ?? 0) - (b.cardOrder ?? 0));

  for (const r of ordered) {
    let group = byPulse.get(r.pulseId);
    if (!group) {
      group = {
        pulseId: r.pulseId,
        pulseName: r.pulseName,
        cadence: r.cadence,
        boardSlug: r.boardSlug,
        originThreadId: r.originThreadId,
        order: pulseOrderOf(r.cardSpec),
        cards: [],
      };
      byPulse.set(r.pulseId, group);
    }
    group.cards.push({
      id: r.id,
      cardId: r.cardId,
      title: r.title,
      subtitle: subtitleOf(r.cardSpec),
      accent: accentOf(r.cardSpec),
      // Filled once the group is complete — a card cannot know its own "of N"
      // until every sibling has been read.
      index: 0,
      total: 0,
      runAt: r.runAt.toISOString(),
      renderer: r.renderer,
      model: r.model,
    });
  }

  // Subscribed pulses with NO card on today's board still get a group — empty,
  // flagged awaitingFirstRefresh. Without this, a pulse created moments ago is
  // invisible until its (asynchronous) first refresh lands, which reads as
  // "creating it did nothing"; and a pulse whose refresh silently failed
  // vanishes instead of showing "hasn't refreshed". Today only: on a past
  // date an absent pulse honestly means nothing ran that day.
  if (businessDate === businessDateNow()) {
    const missing = subs.filter((id) => !byPulse.has(id));
    if (missing.length > 0) {
      const pendingRows = await db
        .select({
          pulseId: pulse.id,
          pulseName: pulse.name,
          cadence: pulse.cadence,
          boardSlug: pulse.sourceBoardSlug,
          originThreadId: pulse.originThreadId,
          sourceKind: pulse.sourceKind,
          pulseCreatedAt: pulse.createdAt,
          reportType: pulseCard.reportType,
          kind: pulseCard.kind,
          cardSpec: pulseCard.cardSpec,
        })
        .from(pulse)
        .innerJoin(pulseCard, eq(pulseCard.pulseId, pulse.id))
        .where(and(inArray(pulse.id, missing), eq(pulse.clientId, brandClientId())));
      for (const r of pendingRows) {
        if (byPulse.has(r.pulseId)) continue;
        // Only pulses that could ever produce a digest card — a group that
        // says "waiting" for a card no refresh will ever build would wait
        // forever, which is worse than absence.
        if (!isDigestCapable(r.sourceKind, r.reportType, r)) continue;
        byPulse.set(r.pulseId, {
          pulseId: r.pulseId,
          pulseName: r.pulseName,
          cadence: r.cadence,
          boardSlug: r.boardSlug,
          originThreadId: r.originThreadId,
          order: pulseOrderOf(r.cardSpec),
          cards: [],
          awaitingFirstRefresh: true,
        });
        createdAtOf.set(r.pulseId, r.pulseCreatedAt?.getTime() ?? 0);
      }
    }
  }

  const groups = [...byPulse.values()];
  for (const g of groups) {
    g.cards.forEach((c, i) => {
      c.index = i + 1;
      c.total = g.cards.length;
    });
  }
  // Declared order first; among UNORDERED pulses, creation time — so a pulse
  // made today lands at the END, after everything the reader already knows,
  // instead of alphabetically mid-page ("14-Day…" sorted above every letter,
  // 30-Aug). Name only breaks exact ties, for stability between reads.
  groups.sort(
    (a, b) =>
      a.order - b.order ||
      (createdAtOf.get(a.pulseId) ?? 0) - (createdAtOf.get(b.pulseId) ?? 0) ||
      a.pulseName.localeCompare(b.pulseName),
  );

  const latestRunAt =
    ordered.length === 0
      ? null
      : ordered.reduce((max, r) => (r.runAt > max ? r.runAt : max), ordered[0]!.runAt).toISOString();

  return { businessDate, dates, latestRunAt, subscriptions: subs.length, groups };
}

/**
 * Every card a user is subscribed to, for ONE business date.
 *
 * The log view. Deliberately not `getDigest` with a date argument: getDigest
 * answers "what needs you today", bucketing by severity and folding read cards
 * into tails, and none of that means anything for a date the user is browsing
 * rather than working. This returns the cards as they ran, in a stable order,
 * and lets the client decide what to show.
 */
export async function getCardsForDate(
  userId: string,
  businessDate: string,
): Promise<CardWithState[]> {
  const subs = await getSubscribedPulseIds(userId);
  if (subs.length === 0) return [];
  const rows = await db
    .select({ id: digestCard.id })
    .from(digestCard)
    .where(and(eq(digestCard.businessDate, businessDate), inArray(digestCard.pulseId, subs)));
  const cards = await cardsWithState(userId, rows.map((r) => r.id));
  // Stable: pulse, then the card's order within it. Without this the log
  // reshuffles between reads, since the id list comes back unordered.
  return cards.sort(
    (a, b) =>
      a.pulseName.localeCompare(b.pulseName) ||
      (a.card.title ?? "").localeCompare(b.card.title ?? ""),
  );
}

/** The business dates this user has any card for, newest first — what the date
 *  picker offers, so it can't land on a day with nothing in it. */
export async function getCardDates(userId: string, limit = 60): Promise<string[]> {
  const subs = await getSubscribedPulseIds(userId);
  if (subs.length === 0) return [];
  const rows = await db
    .selectDistinct({ businessDate: digestCard.businessDate })
    .from(digestCard)
    .where(inArray(digestCard.pulseId, subs))
    .orderBy(desc(digestCard.businessDate))
    .limit(limit);
  return rows.map((r) => r.businessDate);
}

export async function getArchive(userId: string, days: number): Promise<CardWithState[]> {
  const subs = await getSubscribedPulseIds(userId);
  if (subs.length === 0) return [];
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000 + KOLKATA_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
  const rows = await db
    .select({ id: digestCard.id })
    .from(digestCard)
    .where(and(gte(digestCard.businessDate, since), inArray(digestCard.pulseId, subs)));
  return cardsWithState(userId, rows.map((r) => r.id));
}

/**
 * Deletes digest_card rows older than retentionDays (default 60). Pure
 * storage hygiene — the UI never queries past 7 days (getDigest/getArchive
 * both bound their own windows), so this has no effect on what any user
 * sees; it only keeps the table from growing forever. digest_disposition
 * rows cascade-delete with their card (ON DELETE CASCADE), including
 * flagged-but-unresolved follow-ups — a follow-up "never expires" within the
 * digest's own rules, but nothing is meant to live in this table forever;
 * 60 days is well past the 7-day windows every rule in the README describes.
 */
export async function pruneOldCards(retentionDays = 60): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000 + KOLKATA_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
  const deleted = await db
    .delete(digestCard)
    .where(lt(digestCard.businessDate, cutoff))
    .returning({ id: digestCard.id });
  return deleted.length;
}
