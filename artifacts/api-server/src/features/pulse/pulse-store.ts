/**
 * Pulse entity store.
 *
 * A pulse is a named report carrying one or more cards delivered together.
 * The v2 design treats this as the primary object; the pre-existing
 * pulse_subscription row is now an implementation detail underneath each card.
 *
 * IMPORTANT — delivery still runs off pulse_subscription. scheduler.ts is keyed
 * on subscription id throughout, including the partial unique index on
 * pulse_delivery_log that guarantees one dispatch per subscription per slot.
 * Re-keying that to pulses means touching the only code path that prevents a
 * duplicate WhatsApp message reaching a real group, and it cannot be verified
 * without live Baileys (deployed only). So each card owns a subscription and
 * writes through to it; the cron cutover is a separate change, verified when deployed.
 *
 * The consequence worth knowing: a pulse with N cards currently produces N
 * deliveries, not one grouped message. The design wants one. Grouping is part
 * of the same deferred scheduler change.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  db,
  pulse,
  pulseCard,
  pulseRecipient,
  pulseSubscription,
  pulseDeliveryLog,
  channel,
  liveRequest,
  users,
  type Pulse,
} from "@workspace/db";
import { logger } from "../../lib/logger.js";
import {
  loadRetirement,
  retirePulse,
  retireSubscriptionKey,
  retireRegistryCard,
  unretireName,
} from "./pulse-retirement.js";
import { isPulseKeyedDispatchEnabled } from "./scheduler.js";
import { registryIdForReportType } from "./report-meta.js";
import { isRendererKey } from "./pulse-registry.js";
import { visiblePulses } from "./pulse-visibility.js";
import { answerCardBuildable } from "./answer-card.js";
import { cleanAnswerCardTitle, sanitizeAnswerCardSpec } from "./answer-card-meta.js";
import { builderForReportType } from "../digest/digest-service.js";



export const CADENCES = ["daily", "weekly", "every-3-days", "on-change"] as const;
export type Cadence = (typeof CADENCES)[number];
export const isCadence = (v: unknown): v is Cadence =>
  typeof v === "string" && (CADENCES as readonly string[]).includes(v);

export const SOURCE_KINDS = ["builtin", "board", "tile", "question", "answer"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const isSourceKind = (v: unknown): v is SourceKind =>
  typeof v === "string" && (SOURCE_KINDS as readonly string[]).includes(v);

// "off" (30-Aug): the digest card keeps its last numbers — no refresh job is
// registered. A real state, chosen from the editor's Daily | Live | Off pills.
export const REFRESH_MODES = ["daily", "live", "off"] as const;
export type RefreshMode = (typeof REFRESH_MODES)[number];
export const isRefreshMode = (v: unknown): v is RefreshMode =>
  typeof v === "string" && (REFRESH_MODES as readonly string[]).includes(v);

/**
 * Whether a set of (not-yet-saved) cards could all be recomputed on demand —
 * the same predicate liveAvailable uses on a real pulse (hydrate() below),
 * extracted so the create-step draft can ask the same question before a
 * pulse exists (see routes/pulses.ts POST /meta/live-available). An empty
 * list is never live-available; every card must qualify, not just one.
 */
export function cardsLiveAvailable(
  cards: { kind?: string | null; reportType?: string | null; cardSpec?: unknown }[],
): boolean {
  return (
    cards.length > 0 &&
    cards.every((c) => {
      // Registry cards (web-flow's two pulses, seeded from pulse-registry.ts)
      // carry a renderer key instead of a legacy reportType — reportType is
      // null on these by construction, so the branch below always failed
      // them (found 4-Sep: shipped as liveAvailable:false, "Add at least one
      // report card" despite one existing — the digest still computed a
      // snapshot on manual refresh, so the failure was invisible until
      // someone actually tried Live refresh in the UI). Checked first since a
      // registry card's own kind is "report", not "answer" — no overlap.
      const spec = (c.cardSpec ?? {}) as { registryCardId?: unknown; renderer?: unknown };
      if (typeof spec.registryCardId === "string" && spec.registryCardId) {
        return typeof spec.renderer === "string" && isRendererKey(spec.renderer);
      }
      return c.kind === "answer"
        ? answerCardBuildable(c.cardSpec)
        : Boolean(c.reportType) && builderForReportType(c.reportType) !== null;
    })
  );
}

const REPORT_NAMES: Record<string, string> = {
  R1_MORNING: "Morning Brief",
  R2_TRADING_ALERT: "Trading Alert",
  R3_CLOSE_OF_DAY: "Close of Day",
  R4_WEEKLY: "Weekly Review",
  R5_STOCK_CASH: "Stock & Cash",
  R6_DROP_PERFORMANCE: "Drop Performance",
  R7_CAMPAIGN_RESULT: "Campaign Result",
  R8_STORE_SCORECARD: "Store Scorecard",
};

export interface PulseCardView {
  id: string;
  kind: string;
  title: string;
  reportType: string | null;
  cardSpec: unknown;
  subscriptionId: string | null;
  order: number;
}

export interface PulseView {
  id: string;
  name: string;
  sourceKind: string;
  sourceRef: string | null;
  sourceLabel: string;
  /** The Ask thread this pulse was created from — follow-up/back links
   *  resume it. Null for board/config-origin pulses. */
  originThreadId: string | null;
  /** 'draft' (composing — no digest, no crons, not subscribable) | 'active'. */
  status: string;
  cadence: string;
  sendTime: string;
  days: string;
  /** Digest refresh cadence — 'daily' | 'live'. Independent of cadence/sendTime/
   *  days above, which govern the WhatsApp send schedule only (see
   *  .agents/HANDOFF-pulse-create-step.md §4B). */
  refreshMode: string;
  /** Which layout WhatsApp sends — 'digest' (as-built) or 'wa' (the
   *  phone-fit variant stored per-card in each card's cardSpec.waVariant).
   *  Board-origin only (§4D, phase 4); ask-origin pulses never need this. */
  waLayout: string;
  timezone: string;
  enabled: boolean;
  lastSentAt: string | null;
  /**
   * Who created this pulse — a session userId for user-created pulses,
   * "system"/"example"/"admin" for seeded ones. Surfaced so the UI can show
   * ownership and gate schedule edits on it; the server does not enforce it
   * yet (single-tenant today).
   */
  createdBy: string;
  cards: PulseCardView[];
  recipients: { channelId: string; displayName: string; waJid: string }[];
  /**
   * Whether this pulse can actually be scheduled/delivered yet.
   *
   * Delivery still runs off pulse_subscription (see the module header). Only
   * cards that carry a subscriptionId reach the scheduler; composer-created
   * cards have none until the pulse↔scheduler re-key lands (separate task).
   * A pulse with no subscription-backed card would let the UI toggle a
   * schedule that delivers nothing — so the composer keys its schedule/send
   * controls off this flag and stays honest instead.
   */
  /**
   * Has at least one subscription-backed card, so the scheduler will actually
   * dispatch it. Composer-created pulses are false: the pulse-keyed path needs
   * a subscription id for the claim's foreign key and skips pulses without one
   * ("no subscription-backed card — not schedulable"). Such a pulse is fully
   * editable but will never send, so the UI must not present it as Active.
   */
  schedulable: boolean;
  /**
   * "pending" when a non-owner has asked the workspace owner to flip this
   * pulse to Live refresh (POST /:id/request-live) and nobody has resolved it
   * yet by setting refreshMode. Undefined when there is no open request.
   */
  liveRequestStatus?: "pending";
  /**
   * Plain-language list of what still has to happen before this pulse can send.
   * Empty when it is ready.
   *
   * Exists because the composer previously offered no next step and, worse,
   * told a user who had just added three report cards to "add a built-in report
   * card". Whatever decides schedulability decides this list, in the same
   * place, so the two cannot contradict each other again.
   */
  blockers: string[];
  /**
   * Whether delivery config (schedule, cadence, recipients, enable/pause) can
   * be edited right now. Tracks PULSE_KEYED_DISPATCH — see
   * deliveryEditsAllowed(). Surfaced so the composer can render real controls
   * or read-only status without duplicating the rule client-side.
   */
  deliveryEditable: boolean;
  /**
   * Whether every card in this pulse can be recomputed on demand, i.e.
   * whether the owner is allowed to pick "Live" refresh. True only when each
   * card is an answer card with a re-runnable recipe (answerCardBuildable) or
   * a report card whose builder exists (builderForReportType) — never derived
   * from sourceKind/origin, and false for a pulse with no cards yet.
   */
  liveAvailable: boolean;
}

// ── Migration ─────────────────────────────────────────────────────────────────

/**
 * Wrap existing subscriptions in pulses, once.
 *
 * Subscriptions are grouped by report type × scope × schedule: the same report
 * going to three channels at 09:30 is ONE pulse with three recipients, not
 * three identically-named pulses. That grouping is the whole point of the v2
 * model — a pulse is what gets delivered, recipients are who receives it.
 *
 * Idempotent: a subscription already referenced by a pulse_card is skipped, so
 * this is safe on every boot and adds nothing on restart.
 *
 * `clientId` scopes the whole sweep — the subscriptions read, the retirements
 * consulted, and the client stamped on each pulse created. It was previously
 * read from a constant for the query but left to the column default on the
 * insert, so a non-default client's subscriptions would have produced pulses
 * belonging to "default". Boot still calls this with no argument.
 */
export async function migrateSubscriptionsToPulses(clientId = brandClientId()): Promise<void> {
  try {
    const subs = await db
      .select()
      .from(pulseSubscription)
      .where(eq(pulseSubscription.clientId, clientId));
    if (subs.length === 0) return;

    const claimed = await db.select({ subscriptionId: pulseCard.subscriptionId }).from(pulseCard);
    const have = new Set(claimed.map((c) => c.subscriptionId).filter(Boolean));

    // A deleted pulse cascades its cards, which UNCLAIMS their subscriptions —
    // so without this check "already wrapped" reverts to false and the next
    // boot wraps the same subscription into a brand new pulse. This recreator
    // is keyed on subscription id, not name, so it survives a rename and is
    // the one a name-only tombstone would miss entirely.
    const retired = await loadRetirement(clientId);

    const pending = subs.filter((s) => !have.has(s.id) && !retired.subscriptions.has(s.id));
    if (pending.length === 0) return;

    const groups = new Map<string, typeof pending>();
    for (const s of pending) {
      const k = `${s.reportType}|${s.scope}|${s.sendTime ?? ""}|${s.days ?? "*"}`;
      const list = groups.get(k) ?? [];
      list.push(s);
      groups.set(k, list);
    }

    let created = 0;
    for (const group of groups.values()) {
      const head = group[0]!;
      const base = REPORT_NAMES[head.reportType] ?? head.reportType;
      // Scope is part of the identity — "Morning Brief" for the network and
      // for a single store are different pulses, so say which.
      const name = head.scope && head.scope !== "network" ? `${base} · ${head.scope}` : base;

      const [row] = await db
        .insert(pulse)
        .values({
          clientId,
          name,
          sourceKind: "builtin",
          sourceLabel: "Built in",
          cadence: (head.days ?? "*") === "*" ? "daily" : "weekly",
          sendTime: head.sendTime ?? "07:30",
          days: head.days ?? "*",
          timezone: head.timezone,
          // Enabled if any subscription in the group is live.
          enabled: group.some((s) => s.enabled),
          createdBy: head.createdBy,
        })
        .returning();
      if (!row) continue;

      // One card per distinct report in the group — here always one, since the
      // group key includes reportType. Each card keeps its own subscription so
      // the scheduler is untouched.
      await db.insert(pulseCard).values({
        pulseId: row.id,
        kind: "report",
        title: base,
        reportType: head.reportType,
        subscriptionId: head.id,
        order: 0,
      });

      const channelIds = [
        ...new Set(group.map((s) => s.channelId).filter((c): c is string => Boolean(c))),
      ];
      if (channelIds.length) {
        await db
          .insert(pulseRecipient)
          .values(channelIds.map((channelId) => ({ pulseId: row.id, channelId })))
          .onConflictDoNothing();
      }
      created++;
    }

    if (created) logger.info({ created, from: pending.length }, "Wrapped subscriptions in pulses");
  } catch (err) {
    logger.error({ err }, "Failed to migrate subscriptions to pulses");
  }
}

// ── Reads ─────────────────────────────────────────────────────────────────────

async function hydrate(rows: Pulse[]): Promise<PulseView[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);

  const cards = await db
    .select()
    .from(pulseCard)
    .where(inArray(pulseCard.pulseId, ids))
    .orderBy(asc(pulseCard.order));

  const recips = await db
    .select({
      pulseId: pulseRecipient.pulseId,
      channelId: pulseRecipient.channelId,
      displayName: channel.displayName,
      waJid: channel.waJid,
    })
    .from(pulseRecipient)
    .leftJoin(channel, eq(pulseRecipient.channelId, channel.id))
    .where(inArray(pulseRecipient.pulseId, ids));

  // Enabled backing subscriptions. Disabling a report through the existing
  // subscription controls must keep suppressing a migrated pulse, so the view
  // has to know which backings are actually live rather than merely present.
  const backingIds = [...new Set(cards.map((c) => c.subscriptionId).filter((v): v is string => !!v))];
  const liveSubIds = new Set<string>(
    backingIds.length
      ? (
          await db
            .select({ id: pulseSubscription.id })
            .from(pulseSubscription)
            .where(
              and(inArray(pulseSubscription.id, backingIds), eq(pulseSubscription.enabled, true)),
            )
        ).map((s) => s.id)
      : [],
  );

  // createdBy stores a session userId (a users.id uuid) for user-created
  // pulses and a plain word ("system", "example", "admin") for seeded ones.
  // Resolve the uuids to emails so the view shows a readable owner.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const creatorIds = [...new Set(rows.map((r) => r.createdBy).filter((v) => UUID_RE.test(v)))];
  const creatorEmail = new Map<string, string>(
    creatorIds.length
      ? (
          await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(inArray(users.id, creatorIds))
        ).map((u) => [u.id, u.email])
      : [],
  );

  // Which scheduler is running decides what "can send" means, so schedulability
  // is answered per environment rather than by one rule that is wrong in one of
  // them. Under the pulse-keyed path delivery is pulse-owned: a report card and
  // a recipient are enough. Under the legacy per-subscription path only
  // subscription-backed cards are ever dispatched, so a composer-built pulse
  // genuinely cannot send and must not claim otherwise.
  const pulseOwnsDelivery = deliveryEditsAllowed();

  const pendingLiveRequestPulseIds = new Set<string>(
    (
      await db
        .select({ pulseId: liveRequest.pulseId })
        .from(liveRequest)
        .where(and(inArray(liveRequest.pulseId, ids), eq(liveRequest.status, "pending")))
    ).map((r) => r.pulseId),
  );

  return rows.map((p) => {
    const mine = cards.filter((c) => c.pulseId === p.id);
    // Report cards render from the registry; answer cards render from their
    // own saved recipe (answer-card.ts); a registry card (cardSpec.
    // registryCardId) renders from pulse-registry.ts's RENDERERS map and
    // carries no reportType at all — same gap and same fix as
    // cardsLiveAvailable above, which this must not disagree with.
    const hasReportCard = mine.some(
      (c) =>
        Boolean((c.cardSpec as { registryCardId?: unknown } | null)?.registryCardId) ||
        c.reportType ||
        (c.kind === "answer" && answerCardBuildable(c.cardSpec)),
    );
    const hasRecipient = recips.some((r) => r.pulseId === p.id);
    const backedIds = mine.map((c) => c.subscriptionId).filter(Boolean);
    // A migrated pulse whose backing subscriptions were all disabled stays
    // suppressed under both paths — the existing lifecycle control still wins.
    const backingLive = backedIds.length === 0 || backedIds.some((id) => liveSubIds.has(id!));

    const schedulable = pulseOwnsDelivery
      ? hasReportCard && hasRecipient && backingLive
      : backedIds.length > 0 && backingLive;

    const liveAvailable = cardsLiveAvailable(mine);

    return {
    id: p.id,
    name: p.name,
    sourceKind: p.sourceKind,
    sourceRef: p.sourceRef,
    sourceLabel: p.sourceLabel,
    originThreadId: p.originThreadId,
    status: p.status,
    cadence: p.cadence,
    sendTime: p.sendTime,
    days: p.days,
    refreshMode: p.refreshMode,
    waLayout: p.waLayout,
    timezone: p.timezone,
    enabled: p.enabled,
    lastSentAt: p.lastSentAt ? p.lastSentAt.toISOString() : null,
    createdBy: creatorEmail.get(p.createdBy) ?? p.createdBy,
    schedulable,
    /** What still has to happen before this pulse can send. Empty when ready. */
    blockers: [
      ...(hasReportCard ? [] : ["Add at least one report card"]),
      ...(hasRecipient ? [] : ["Choose at least one recipient"]),
      ...(backingLive ? [] : ["Its backing report is disabled in subscriptions"]),
      ...(pulseOwnsDelivery || backedIds.length > 0
        ? []
        : ["This server delivers per subscription, so a composer-built pulse can't send yet"]),
      ...(p.enabled || !hasReportCard || !hasRecipient ? [] : ["Turn the schedule on"]),
    ],
    deliveryEditable: deliveryEditsAllowed(),
    liveAvailable,
    liveRequestStatus: pendingLiveRequestPulseIds.has(p.id) ? "pending" as const : undefined,
    cards: cards
      .filter((c) => c.pulseId === p.id)
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        title: c.title,
        reportType: c.reportType,
        cardSpec: c.cardSpec,
        subscriptionId: c.subscriptionId,
        order: c.order,
      })),
    recipients: recips
      .filter((r) => r.pulseId === p.id)
      .map((r) => ({
        channelId: r.channelId,
        displayName: r.displayName ?? "Unknown channel",
        waJid: r.waJid ?? "",
      })),
    };
  });
}

export async function listPulses(): Promise<PulseView[]> {
  const rows = await db
    .select()
    .from(pulse)
    .where(eq(pulse.clientId, brandClientId()))
    .orderBy(asc(pulse.name));
  return hydrate(rows);
}

export async function getPulse(id: string): Promise<PulseView | undefined> {
  const rows = await db
    .select()
    .from(pulse)
    .where(and(eq(pulse.id, id), eq(pulse.clientId, brandClientId())))
    .limit(1);
  if (!rows[0]) return undefined;
  return (await hydrate(rows))[0];
}

// ── Writes ────────────────────────────────────────────────────────────────────

/** Shared by createPulse and createPulseWithCards so the board/tile slug and
 *  default-label derivation can't drift between the two entry points. */
function deriveSourceFields(input: {
  sourceKind?: SourceKind;
  sourceRef?: string | null;
  sourceLabel?: string;
}) {
  // A board ref IS the board slug; a tile ref is "<board-slug>:<tile-id>".
  // Recording the slug here is what makes the digest's "Open board" action
  // work for user-created pulses, not just the seeded catalogue.
  const sourceBoardSlug =
    input.sourceKind === "board"
      ? (input.sourceRef ?? null)
      : input.sourceKind === "tile"
        ? (input.sourceRef?.split(":")[0] ?? null)
        : null;
  const sourceLabel =
    input.sourceLabel ??
    (input.sourceKind === "board"
      ? `Board · ${input.sourceRef ?? ""}`
      : input.sourceKind === "tile"
        ? `Tile · ${input.sourceRef ?? ""}`
        : input.sourceKind === "question"
          ? "Question"
          : input.sourceKind === "answer"
            ? "Ask Munim"
            : "Built in");
  return { sourceBoardSlug, sourceLabel };
}

export async function createPulse(input: {
  name: string;
  sourceKind?: SourceKind;
  sourceRef?: string | null;
  sourceLabel?: string;
  cadence?: Cadence;
  sendTime?: string;
  days?: string;
  createdBy?: string;
}): Promise<PulseView | undefined> {
  const { sourceBoardSlug, sourceLabel } = deriveSourceFields(input);

  const [row] = await db
    .insert(pulse)
    .values({
      clientId: brandClientId(),
      name: input.name,
      sourceKind: input.sourceKind ?? "question",
      sourceRef: input.sourceRef ?? null,
      sourceBoardSlug,
      sourceLabel,
      cadence: input.cadence ?? "daily",
      sendTime: input.sendTime ?? "07:30",
      days: input.days ?? "*",
      createdBy: input.createdBy ?? "admin",
      enabled: false, // never start delivering without an explicit schedule action
    })
    .returning();
  if (!row) return undefined;
  // Asking for a name back outranks the old delete — otherwise a user who
  // deletes "Targets" and then builds their own can never let the built-in
  // return. Only the name is cleared; see unretire's note on why a create
  // must not lift a subscription tombstone.
  await unretireName(input.name);
  return getPulse(row.id);
}

/**
 * Atomic create: the pulse and every one of its cards land in one
 * transaction, or none do (HANDOFF-pulse-create-step.md §4A — rule 01, "the
 * pulse exists only after Create pulse"). Used by the create-step draft flow
 * instead of createPulse + a loop of addCard, which could leave a pulse
 * behind with only some of its cards if a later insert failed.
 */
export async function createPulseWithCards(input: {
  name: string;
  sourceKind?: SourceKind;
  sourceRef?: string | null;
  sourceLabel?: string;
  /** The Ask thread this draft came from — resumed by follow-up/back links. */
  originThreadId?: string | null;
  refreshMode?: RefreshMode;
  /** 'draft' composes without joining the digest; publish flips it active. */
  status?: "draft" | "active";
  cards: { title: string; kind?: string; reportType?: string | null; cardSpec?: unknown }[];
  createdBy?: string;
  /** HH:MM — the send time an Ask draft named ("every morning at 9"); absent = the column default. */
  sendTime?: string;
}): Promise<PulseView | undefined> {
  const { sourceBoardSlug, sourceLabel } = deriveSourceFields(input);

  const newId = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(pulse)
      .values({
        clientId: brandClientId(),
        name: input.name,
        sourceKind: input.sourceKind ?? "question",
        sourceRef: input.sourceRef ?? null,
        sourceBoardSlug,
        sourceLabel,
        originThreadId: input.originThreadId ?? null,
        status: input.status ?? "active",
        refreshMode: input.refreshMode ?? "daily",
        createdBy: input.createdBy ?? "admin",
        enabled: false,
        ...(input.sendTime ? { sendTime: input.sendTime } : {}),
      })
      .returning({ id: pulse.id });
    if (!row) throw new Error("Failed to insert pulse");

    for (const [i, c] of input.cards.entries()) {
      await tx.insert(pulseCard).values({
        pulseId: row.id,
        kind: c.kind ?? (c.reportType ? "report" : "answer"),
        title: answerCardTitle(c.title, c.cardSpec),
        reportType: c.reportType ?? null,
        // Same creation-meta gate as addCard — every path into pulse_card
        // stores the cleaned copy, so no delivery surface can replay it.
        cardSpec: c.cardSpec == null ? null : sanitizeAnswerCardSpec(c.cardSpec),
        order: i,
      });
    }
    return row.id;
  });

  // Outside the transaction on purpose: a failed tombstone cleanup must not
  // roll back a pulse the user successfully created. Same rule as createPulse.
  await unretireName(input.name);
  return getPulse(newId);
}

/**
 * Rename only. Delivery fields (cadence/sendTime/days/enabled) are NOT
 * editable through the pulse until the pulse↔scheduler re-key: a pulse can
 * group several subscriptions while its cards reference only the group head,
 * so a write-through here would update SOME of the scheduler's rows and
 * silently leave the rest delivering on the old config. The API rejects
 * delivery edits with 409; this store function doesn't accept them at all so
 * the partial-write path can't be reintroduced by accident.
 */
export async function updatePulse(
  id: string,
  patch: {
    name?: string;
    cadence?: Cadence;
    sendTime?: string;
    days?: string;
    enabled?: boolean;
    refreshMode?: RefreshMode;
  },
): Promise<PulseView | undefined> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.name) set.name = patch.name;
  // Digest refresh cadence is independent of the WA delivery-config gate
  // below (§4B) — it never touches pulse_subscription or the scheduler's
  // dispatch claim, so it's always editable regardless of
  // deliveryEditsAllowed(). Resolving a pending live-request (rule 04) is a
  // side effect of setting this to 'live', handled by the caller
  // (routes/pulses.ts), not here — this function only writes the column.
  if (patch.refreshMode !== undefined) set.refreshMode = patch.refreshMode;

  const wantsDeliveryEdit =
    patch.cadence !== undefined ||
    patch.sendTime !== undefined ||
    patch.days !== undefined ||
    patch.enabled !== undefined;

  if (wantsDeliveryEdit) {
    // Safe only when the pulse-keyed path owns delivery. See
    // deliveryEditsAllowed() for why the flag is the exact boundary.
    if (!deliveryEditsAllowed()) {
      throw new DeliveryContractError(
        "Delivery editing is unavailable while dispatch runs per-subscription.",
      );
    }
    if (patch.cadence !== undefined) set.cadence = patch.cadence;
    if (patch.sendTime !== undefined) set.sendTime = patch.sendTime;
    if (patch.days !== undefined) set.days = patch.days;
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    // No write-through to pulse_subscription: under the flag the scheduler
    // derives the cron from pulse.sendTime/days and never reads the
    // subscription's schedule, so mirroring would only create a second,
    // divergent copy of the truth.
  }

  await db.update(pulse).set(set).where(eq(pulse.id, id));
  return getPulse(id);
}

/**
 * Replace a pulse's recipient set.
 *
 * Guarded by the same flag as every other delivery edit. Under the pulse-keyed
 * path the scheduler resolves its targets from pulse_recipient directly
 * (scheduler.ts, "Resolve recipient channels"), so this table IS the delivered
 * audience rather than a projection of it — which is precisely what made
 * editing unsafe before the cutover and safe after.
 */
export async function setRecipients(
  pulseId: string,
  channelIds: string[],
): Promise<PulseView | undefined> {
  if (!deliveryEditsAllowed()) {
    throw new DeliveryContractError(
      "Recipient editing is unavailable while dispatch runs per-subscription.",
    );
  }

  // Validate before writing. channel_id is a uuid FK, so a malformed or unknown
  // id would surface as a Postgres error and a 500. Silently dropping unknown
  // ids would be worse still: the caller would believe it had set a recipient
  // that is not there, and a pulse would quietly deliver to fewer people.
  const unique = [...new Set(channelIds)];
  const malformed = unique.filter((id) => !UUID_RE.test(id));
  if (malformed.length) {
    throw new UnknownChannelError(malformed);
  }

  if (unique.length) {
    const found = await db
      .select({ id: channel.id })
      .from(channel)
      // Brand isolation: another brand's channel is an unknown channel.
      .where(and(inArray(channel.id, unique), eq(channel.clientId, brandClientId())));
    const have = new Set(found.map((c) => c.id));
    const missing = unique.filter((id) => !have.has(id));
    if (missing.length) {
      throw new UnknownChannelError(missing);
    }
  }

  await db.delete(pulseRecipient).where(eq(pulseRecipient.pulseId, pulseId));
  if (unique.length) {
    await db
      .insert(pulseRecipient)
      .values(unique.map((channelId) => ({ pulseId, channelId })))
      .onConflictDoNothing();
  }
  return getPulse(pulseId);
}

/**
 * Thrown when a mutation would break the pulse↔subscription delivery contract.
 * Routes map it to 409; see DELIVERY_EDIT_DEFERRED in routes/pulses.ts.
 */
export class DeliveryContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryContractError";
  }
}

/** A live-delivery pulse can be deleted only after a deliberate client confirmation. */
export class DeleteConfirmationRequiredError extends Error {
  constructor() {
    super("Confirm that you want to stop delivery and delete this pulse.");
    this.name = "DeleteConfirmationRequiredError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown when a recipient references a channel that does not exist. Routes map it to 400. */
export class UnknownChannelError extends Error {
  readonly channelIds: string[];
  constructor(channelIds: string[]) {
    super(`Unknown channel${channelIds.length > 1 ? "s" : ""}: ${channelIds.join(", ")}`);
    this.name = "UnknownChannelError";
    this.channelIds = channelIds;
  }
}

/**
 * Whether any card of the pulse is backed by a scheduler subscription.
 * Migration groups several legacy subscriptions into one pulse but records
 * only the group head on the card, so a card-level subscription id is a
 * signal the pulse participates in live delivery — and card ids alone are NOT
 * the full set of backing subscriptions.
 */
async function isSubscriptionBacked(pulseId: string): Promise<boolean> {
  const cards = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId));
  return cards.some((c) => Boolean(c.subscriptionId));
}

/**
 * Resolve all subscriptions which migration put behind a pulse's visible card.
 *
 * Migration records just a group's head id on `pulse_card`, but its grouping
 * identity is stable and explicit: report type × scope × send time × days.
 * Reconstructing that group before deletion lets us stop every legacy cron,
 * rather than silently leaving sibling subscriptions delivering.
 */
async function subscriptionGroupForPulse(
  pulseId: string,
): Promise<{ clientId: string; ids: string[] }> {
  const [owner] = await db
    .select({ clientId: pulse.clientId })
    .from(pulse)
    .where(eq(pulse.id, pulseId))
    .limit(1);
  if (!owner) return { clientId: brandClientId(), ids: [] };

  const cards = await db
    .select({ subscriptionId: pulseCard.subscriptionId })
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, pulseId));
  const headIds = cards.flatMap((card) => (card.subscriptionId ? [card.subscriptionId] : []));
  if (!headIds.length) return { clientId: owner.clientId, ids: [] };

  const [heads, candidates] = await Promise.all([
    db.select().from(pulseSubscription).where(inArray(pulseSubscription.id, headIds)),
    db.select().from(pulseSubscription).where(eq(pulseSubscription.clientId, owner.clientId)),
  ]);
  if (!heads.length) return { clientId: owner.clientId, ids: [] };

  const groupKeys = new Set(
    heads.map((sub) => `${sub.reportType}|${sub.scope}|${sub.sendTime ?? ""}|${sub.days ?? "*"}`),
  );
  return {
    clientId: owner.clientId,
    ids: candidates
      .filter((sub) =>
        groupKeys.has(`${sub.reportType}|${sub.scope}|${sub.sendTime ?? ""}|${sub.days ?? "*"}`),
      )
      .map((sub) => sub.id),
  };
}

/**
 * Delete a pulse and, for a confirmed live-delivery delete, first stop every
 * backing subscription in the migrated delivery group. Returns the subscription
 * ids whose scheduler jobs must be reconciled by the route.
 */
export async function deletePulse(
  id: string,
  opts: { deletedBy?: string | null; confirmScheduleDelete?: boolean } = {},
): Promise<string[]> {
  const subscriptionBacked = await isSubscriptionBacked(id);
  if (subscriptionBacked && !opts.confirmScheduleDelete) {
    throw new DeleteConfirmationRequiredError();
  }

  const subscriptionGroup = subscriptionBacked
    ? await subscriptionGroupForPulse(id)
    : { clientId: brandClientId(), ids: [] };
  const subscriptionIds = subscriptionGroup.ids;
  if (subscriptionIds.length) {
    // Stop the old per-subscription dispatcher before deleting the pulse. This
    // is also harmless under pulse-keyed dispatch and keeps a future rollback
    // from reviving an intentionally deleted schedule.
    await db
      .update(pulseSubscription)
      .set({ enabled: false })
      .where(inArray(pulseSubscription.id, subscriptionIds));

    // A pulse delete cascades its cards. Tombstone every group member first so
    // migration cannot wrap a sibling into a brand-new pulse on the next boot.
    await Promise.all(
      subscriptionIds.map((subscriptionId) =>
        retireSubscriptionKey(subscriptionId, {
          clientId: subscriptionGroup.clientId,
          retiredBy: opts.deletedBy ?? null,
        }),
      ),
    );
  }

  // Record the tombstone BEFORE the delete, while the pulse and its cards are
  // still readable — the card subscription ids are one of the keys, and they
  // cascade away with the row. Without this the boot seeders read the missing
  // row as a gap to fill and recreate the pulse on the next restart; the
  // digest catalogue recreates it *enabled*, so a deleted pulse resumes
  // delivering. See pulse-retirement.ts.
  await retirePulse(id, { retiredBy: opts.deletedBy ?? null });

  // pulse_delivery_log rows are durable dispatch history with a plain (non-
  // cascading) FK — a pulse that ever dispatched could not be deleted at all.
  // Detach the history instead of deleting it, so the audit trail survives.
  // Claim semantics are moot for a deleted pulse: nothing will dispatch it.
  await db.update(pulseDeliveryLog).set({ pulseId: null }).where(eq(pulseDeliveryLog.pulseId, id));
  await db.delete(pulse).where(eq(pulse.id, id));
  return subscriptionIds;
}

export async function addCard(
  pulseId: string,
  input: { title: string; reportType?: string | null; kind?: string; cardSpec?: unknown },
): Promise<PulseView | undefined> {
  const existing = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId));
  await db.insert(pulseCard).values({
    pulseId,
    kind: input.kind ?? (input.reportType ? "report" : "answer"),
    // Same creation-meta gate as the spec below, for the TITLE — narration
    // ("I have drafted a proposal…") replayed as a digest header (30-Aug).
    title: answerCardTitle(input.title, input.cardSpec),
    reportType: input.reportType ?? null,
    // Answer specs are cleaned of creation-meta narration at the door — a
    // caveat about how the card was made must not replay in the digest daily.
    cardSpec: input.cardSpec == null ? null : sanitizeAnswerCardSpec(input.cardSpec),
    order: existing.length,
  });
  return getPulse(pulseId);
}

/** The stored card title: the given one when it reads as a name, else the
 *  spec's question. Every path into pulse_card runs this, mirroring
 *  sanitizeAnswerCardSpec — no delivery surface should have to re-clean. */
function answerCardTitle(title: string, cardSpec: unknown): string {
  const question = (cardSpec as { question?: unknown } | null)?.question;
  return cleanAnswerCardTitle(title, typeof question === "string" ? question : null) ?? title;
}

/**
 * Persist the chart↔table view choice for an answer card (30-Aug): the last
 * selected view IS the card's saved form — the digest opens it that way and
 * WhatsApp sends that rendering. Stored inside cardSpec.answer.preferredViz
 * (the same field the chat stamps at save time), merged rather than replacing
 * the spec so the recipe and snapshot stay untouched.
 */
export async function setCardViz(
  pulseId: string,
  cardId: string,
  viz: "chart" | "table",
): Promise<boolean> {
  const [card] = await db
    .select({ id: pulseCard.id, kind: pulseCard.kind, cardSpec: pulseCard.cardSpec })
    .from(pulseCard)
    .where(and(eq(pulseCard.pulseId, pulseId), eq(pulseCard.id, cardId)))
    .limit(1);
  if (!card || card.kind !== "answer") return false;
  const spec = (card.cardSpec ?? {}) as Record<string, unknown>;
  const answer = (spec.answer ?? {}) as Record<string, unknown>;
  await db
    .update(pulseCard)
    .set({ cardSpec: { ...spec, answer: { ...answer, preferredViz: viz } } })
    .where(eq(pulseCard.id, cardId));
  return true;
}

/**
 * Persist which sections of a TEMPLATE card this copy hides (30-Aug):
 * cardSpec.presentation.hideSections, merged — the renderer skips those
 * panels at draw time. Additive by design: an absent flag draws the card
 * exactly as before, and only renderers that honor the flag change at all.
 * Refuses seeded registry cards (registryCardId): seedPulses rewrites their
 * spec on every boot, so the edit would silently vanish — same rule as
 * replaceCard. A chip-added copy on a user's own pulse is the target.
 */
export async function setCardHiddenSections(
  pulseId: string,
  cardId: string,
  hideSections: string[],
): Promise<"ok" | "not_found" | "registry"> {
  const [card] = await db
    .select({ id: pulseCard.id, cardSpec: pulseCard.cardSpec })
    .from(pulseCard)
    .where(and(eq(pulseCard.pulseId, pulseId), eq(pulseCard.id, cardId)))
    .limit(1);
  if (!card) return "not_found";
  const spec = (card.cardSpec ?? {}) as Record<string, unknown>;
  if (typeof spec.registryCardId === "string" && spec.registryCardId) return "registry";
  const presentation = (spec.presentation ?? {}) as Record<string, unknown>;
  await db
    .update(pulseCard)
    .set({ cardSpec: { ...spec, presentation: { ...presentation, hideSections } } })
    .where(eq(pulseCard.id, cardId));
  return "ok";
}

/**
 * Reorder a pulse's cards to exactly the given id sequence (30-Aug: drag
 * handles in the composer). All-or-nothing: the sequence must name every
 * card of the pulse exactly once, so a stale client (card added/removed
 * elsewhere since it loaded) can't silently drop or duplicate a position.
 * Order is what the digest group, the WhatsApp send and the composer all
 * read — one write moves every surface together.
 */
export async function reorderCards(pulseId: string, cardIds: string[]): Promise<boolean> {
  const rows = await db
    .select({ id: pulseCard.id })
    .from(pulseCard)
    .where(eq(pulseCard.pulseId, pulseId));
  const existing = new Set(rows.map((r) => r.id));
  if (cardIds.length !== existing.size || cardIds.some((id) => !existing.has(id))) return false;
  await db.transaction(async (tx) => {
    for (const [i, id] of cardIds.entries()) {
      await tx.update(pulseCard).set({ order: i }).where(eq(pulseCard.id, id));
    }
  });
  return true;
}

/**
 * Rename ONE card copy (30-Aug). Refuses seeded registry cards for the same
 * reason every in-place edit does: seedPulses rewrites their row on boot, so
 * the new name would silently vanish. The digest header picks the new title
 * up on the card's next refresh.
 */
export async function setCardTitle(
  pulseId: string,
  cardId: string,
  title: string,
): Promise<"ok" | "not_found" | "registry"> {
  const [card] = await db
    .select({ id: pulseCard.id, cardSpec: pulseCard.cardSpec })
    .from(pulseCard)
    .where(and(eq(pulseCard.pulseId, pulseId), eq(pulseCard.id, cardId)))
    .limit(1);
  if (!card) return "not_found";
  const spec = (card.cardSpec ?? {}) as Record<string, unknown>;
  if (typeof spec.registryCardId === "string" && spec.registryCardId) return "registry";
  await db.update(pulseCard).set({ title }).where(eq(pulseCard.id, cardId));
  return "ok";
}

/**
 * Replace a card's content in place — same row, same id, same order.
 *
 * In place is the point, not a convenience: digest_card is keyed on
 * (card_id, business_date), so keeping the id keeps the card's history
 * continuous where an append+delete would orphan every prior day's row.
 *
 * REGISTRY cards (cardSpec.registryCardId) are the exception: seedPulses
 * rewrites them on every boot, so an in-place edit would silently vanish.
 * Since 24-Nov-2026 they are SWAPPED instead: the new card is inserted at the
 * built-in's position and the built-in is removed and retired (registry_card
 * tombstone), so the seeder leaves it out.
 *
 * One refusal, a 409 at the route: subscription-backed cards, for the same
 * reason removeCard refuses them — the card row is what a live delivery is
 * wired to.
 */
export class CardReplaceError extends Error {}

export async function replaceCard(
  pulseId: string,
  cardId: string,
  input: { title: string; reportType?: string | null; kind?: string; cardSpec?: unknown },
): Promise<PulseView | undefined> {
  const [card] = await db
    .select()
    .from(pulseCard)
    .where(and(eq(pulseCard.id, cardId), eq(pulseCard.pulseId, pulseId)));
  if (!card) return undefined;

  if (card.subscriptionId && !deliveryEditsAllowed()) {
    throw new CardReplaceError("This card is wired to live delivery and can't be replaced yet.");
  }

  const values = {
    title: answerCardTitle(input.title, input.cardSpec),
    kind: input.kind ?? (input.reportType ? "report" : "answer"),
    reportType: input.reportType ?? null,
    cardSpec: input.cardSpec == null ? null : sanitizeAnswerCardSpec(input.cardSpec),
  };

  const registryCardId = (card.cardSpec as { registryCardId?: unknown } | null)?.registryCardId;
  if (typeof registryCardId === "string" && registryCardId) {
    // A built-in card can't be edited in place (seedPulses rewrites it on
    // boot). Replacing it is a swap instead (founder, 24-Nov-2026: "replace
    // the existing card", not add one at the end): the new card takes the
    // built-in's position, and the built-in is removed and retired so the
    // seeder does not put it back. Its digest history ends with it.
    const [owner] = await db
      .select({ sourceRef: pulse.sourceRef, clientId: pulse.clientId, name: pulse.name })
      .from(pulse)
      .where(eq(pulse.id, pulseId))
      .limit(1);
    if (owner?.sourceRef) {
      await retireRegistryCard(owner.sourceRef, registryCardId, { clientId: owner.clientId, pulseName: owner.name });
    }
    await db.transaction(async (tx) => {
      await tx.insert(pulseCard).values({ pulseId, ...values, order: card.order });
      await tx.delete(pulseCard).where(eq(pulseCard.id, cardId));
    });
    return getPulse(pulseId);
  }

  await db.update(pulseCard).set(values).where(eq(pulseCard.id, cardId));
  return getPulse(pulseId);
}

export async function removeCard(pulseId: string, cardId: string): Promise<PulseView | undefined> {
  // Removing a subscription-backed card would delete the only pulse→
  // subscription reference while the scheduler keeps delivering that
  // subscription — orphaned, invisible delivery. Deferred until the re-key.
  const [card] = await db
    .select()
    .from(pulseCard)
    .where(and(eq(pulseCard.pulseId, pulseId), eq(pulseCard.id, cardId)));
  // Same reasoning as deletePulse: with the pulse-keyed path active the
  // subscription is no longer a dispatch source, so removing the card simply
  // shortens the pulse.
  if (!deliveryEditsAllowed() && card?.subscriptionId) {
    throw new DeliveryContractError(
      "This card is wired to live delivery and can't be removed yet.",
    );
  }
  // Removing a subscription-backed card unclaims its subscription — the same
  // state a deleted pulse leaves behind — so migrateSubscriptionsToPulses
  // would wrap it into a whole new pulse on the next boot, next to the one the
  // card was just removed from. Retire the subscription key only: the pulse
  // itself still exists, so its name must stay available.
  if (card?.subscriptionId) {
    const [owner] = await db
      .select({ clientId: pulse.clientId })
      .from(pulse)
      .where(eq(pulse.id, pulseId))
      .limit(1);
    await retireSubscriptionKey(card.subscriptionId, { clientId: owner?.clientId });
  }
  // A built-in card of a built-in pulse: seedPulses inserts any declared card
  // that is missing, so without a tombstone it returns on the next boot.
  const registryCardId = (card?.cardSpec as { registryCardId?: unknown } | null)?.registryCardId;
  if (typeof registryCardId === "string" && registryCardId) {
    const [owner] = await db
      .select({ sourceRef: pulse.sourceRef, clientId: pulse.clientId, name: pulse.name })
      .from(pulse)
      .where(eq(pulse.id, pulseId))
      .limit(1);
    if (owner?.sourceRef) {
      await retireRegistryCard(owner.sourceRef, registryCardId, { clientId: owner.clientId, pulseName: owner.name });
    }
  }
  await db.delete(pulseCard).where(and(eq(pulseCard.pulseId, pulseId), eq(pulseCard.id, cardId)));
  return getPulse(pulseId);
}

/**
 * Whether pulse CRUD may change delivery configuration.
 *
 * This is exactly the PULSE_KEYED_DISPATCH boundary, because the flag decides
 * who owns delivery truth:
 *
 *   flag OFF — start() registers one cron per pulse_subscription. The schedule
 *     comes from subscription.scheduleCron and the audience from
 *     subscription→channel. A migrated pulse can group several subscriptions
 *     while its cards record only the group head, so any edit here would
 *     change some rows and leave the rest delivering the old config.
 *
 *   flag ON — start() calls startPulseKeyed() and returns, so the
 *     per-subscription path never registers at all. The cron is derived from
 *     pulse.sendTime/days and the targets from pulse_recipient. Backing
 *     subscriptions survive only to supply each card's scope and its
 *     enabled/paused lifecycle. Delivery config is pulse-owned, so editing it
 *     is not just safe — it is the only way to change what actually ships.
 *
 * Keeping the guard tied to the flag (rather than deleting it) means turning
 * the flag off remains a true rollback: the old path resumes with its own
 * config intact.
 */
export function deliveryEditsAllowed(): boolean {
  return isPulseKeyedDispatchEnabled();
}

/**
 * The composer's add-chips — the LIVE registry card catalogue (30-Aug).
 *
 * These used to be the legacy R-type report names, which read as stale next
 * to the actual catalogue: they weren't the tiles the digest renders today.
 * Now each chip IS a current registry card — renderer + sources declared in
 * pulse-registry.ts — so an added chip refreshes in the digest and sends on
 * WhatsApp through the same registry machinery as the catalogue pulses.
 */
export function availableCardTypes(): {
  title: string;
  kind: "tile";
  renderer: string;
  cardSpec: Record<string, unknown>;
}[] {
  // EVERY registry card, catalogue order — the client folds the tail behind
  // a "show all" control. The old top-8 slice silently hid the rest, which
  // read as "these are the only cards" (Abhishek, 30-Aug).
  // Only the cards this brand's data can feed (pulse-visibility.ts; every
  // card in legacy mode).
  return visiblePulses().flatMap((p) => p.cards.map((c) => ({ pulseOrder: p.order, card: c })))
    .sort((a, b) => a.pulseOrder - b.pulseOrder || a.card.order - b.card.order)
    .map(({ card }) => ({
      title: card.title,
      kind: "tile" as const,
      renderer: card.renderer,
      cardSpec: {
        renderer: card.renderer,
        source: card.source,
        ...(card.subtitle ? { subtitle: card.subtitle } : {}),
        ...(card.accent ? { accent: card.accent } : {}),
      },
    }));
}
