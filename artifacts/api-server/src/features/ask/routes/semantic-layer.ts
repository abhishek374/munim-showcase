/**
 * Semantic Layer API
 * GET /api/semantic-layer — expose the metric dictionary for the Metrics page.
 * Returns all tables with their metrics in a UI-friendly format.
 * Source of truth: SEMANTIC_LAYER from lib/semantic-layer/schema.ts
 */
import { brandClientId } from "../../../lib/brand-context.js";
import { Router } from "express";
import type { Request, Response } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, metricDictionaryEntry, metricDictionaryChangelog } from "@workspace/db";
import { SEMANTIC_LAYER, metricTier, resolveDictionaryMetric, resolveLineage } from "../semantic-layer/schema.js";
import { EMPTY_USAGE, buildMetricUsageIndex } from "../metric-context.js";
import { logger } from "../../../lib/logger.js";
import { canAdminBrand } from "../../../lib/admin.js";
import { getCapabilities, isMetricAvailable } from "../../../lib/capabilities.js";
import { availableLineage, neutralizeNetworkWording, salesWording, tableListed } from "../capability-honesty.js";
import {
  METRIC_REQUEST_REVIEW_STATUSES,
  METRIC_REQUEST_TYPES,
  createMetricRequest,
  findOpenMetricRequestForKey,
  listMetricRequests,
  reviewMetricRequest,
  suggestedMetrics,
  type DraftMetric,
  type MetricRequestReviewStatus,
  type MetricRequestType,
} from "../rawspec-gap-ledger.js";

const router = Router();

/**
 * The brand's own words for a dictionary label or definition: a brand with no
 * physical stores reads Orders / AOV / total, never the retail chain's Bills /
 * Avg bill / Network — the same rewrite the boards (sales-vocabulary) and Ask
 * (capability-honesty) already apply. The demo and store brands: unchanged,
 * byte for byte. Display only; the stored entry keeps its text.
 */
function brandWords(text: string, caps: ReturnType<typeof getCapabilities>): string {
  return salesWording(neutralizeNetworkWording(text, caps), caps);
}

/**
 * A change request on one of THIS brand's dictionary entries, matched by the
 * route's own :id and :reqId — another brand's request (or a request on a
 * different entry) is "not found", never nudged or resolved from here.
 */
async function changeRequestInBrand(entryId: string, reqId: string) {
  const [row] = await db
    .select({ request: metricDictionaryChangelog })
    .from(metricDictionaryChangelog)
    .innerJoin(metricDictionaryEntry, eq(metricDictionaryEntry.id, metricDictionaryChangelog.entryId))
    .where(
      and(
        eq(metricDictionaryChangelog.id, reqId),
        eq(metricDictionaryChangelog.entryId, entryId),
        eq(metricDictionaryEntry.clientId, brandClientId()),
      ),
    )
    .limit(1);
  return row?.request;
}


/** Domains a curator can file a metric under. Kept as a small fixed set so the
 *  filter row stays a simple chip strip rather than growing its own typo problem. */
const DOMAINS = ["product", "inventory", "sales", "website", "marketing", "ops", "uncategorized"] as const;
type Domain = (typeof DOMAINS)[number];

/**
 * GET /api/semantic-layer
 * Returns tables, each with their metric definitions.
 * Omits raw column detail and join registry (internal plumbing, not needed by the UI).
 */
router.get("/", (_req: Request, res: Response) => {
  // Brand gating: only the metrics this brand's data can feed; a table left
  // with none is dropped, and so is a metric-less table capabilities.json
  // marks absent (tableListed). Every table and metric in legacy mode.
  const caps = getCapabilities();
  const tables = Object.values(SEMANTIC_LAYER.tables)
    .map((table) => {
      const metrics = table.metrics.filter((m) => isMetricAvailable(`${table.name}.${m.name}`));
      return { table, metrics };
    })
    .filter(({ table, metrics }) => tableListed(table, metrics.length, caps))
    .map(({ table, metrics }) => ({
      name: table.name,
      description: table.description,
      grain: table.grain,
      metrics,
    }));

  res.json({ tables });
});

// ── Metric requests for metrics that do not exist yet (T5, 27-Sep-2026) ──────
// Registered BEFORE every /dictionary/:id route: static paths first, per the
// repo's Express rule. A change to an EXISTING metric stays on that metric's
// own changelog row (/dictionary/:id/requests below); these are for a NEW
// metric — the pre-filled draft the rawSpec promotion queue suggests, or a
// free-form ask. Approve-first: filing a request registers nothing; a person
// takes it through the munim-add-metric skill.

function boundedNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/**
 * GET /api/semantic-layer/metric-requests/suggested?minQuestions=2&days=30&limit=20
 * The rawSpec promotion queue: dictionary-miss formulas Ask has composed,
 * ranked by distinct questions, each rendered as a DRAFT definition. Empty
 * — never a failure — when the ledger cannot be read: the Metrics page hides
 * the section rather than showing an error for an advisory list.
 */
router.get("/metric-requests/suggested", async (req: Request, res: Response) => {
  const minQuestions = boundedNumber(req.query.minQuestions, 2, 1, 1000);
  const days = boundedNumber(req.query.days, 30, 1, 365);
  const limit = boundedNumber(req.query.limit, 20, 1, 100);
  try {
    const items = await suggestedMetrics({ minQuestions, days, limit });
    res.json({ items });
  } catch (err) {
    logger.warn({ err }, "metric-requests/suggested: ledger unavailable — returning an empty list");
    res.json({ items: [] });
  }
});

/** GET /api/semantic-layer/metric-requests — every new-metric request, newest first. */
router.get("/metric-requests", async (_req: Request, res: Response) => {
  res.json(await listMetricRequests());
});

interface MetricRequestBody {
  metricName?: string | null;
  tableName?: string | null;
  requestType?: string | null;
  description?: string;
  sourceGapKey?: string | null;
  draft?: DraftMetric | null;
}

/**
 * POST /api/semantic-layer/metric-requests
 * Body: MetricRequestInput. `sourceGapKey` ties the request to the gap it
 * was drafted from — one OPEN request per key (409 pointing at it), so the
 * suggestions list can say "already requested" instead of collecting
 * duplicates.
 */
router.post("/metric-requests", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as MetricRequestBody;
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (!description) {
    res.status(400).json({ error: "description is required" });
    return;
  }
  const requestType = (body.requestType ?? "add_metric") as MetricRequestType;
  if (!METRIC_REQUEST_TYPES.includes(requestType)) {
    res.status(400).json({ error: `requestType must be one of: ${METRIC_REQUEST_TYPES.join(", ")}` });
    return;
  }
  const sourceGapKey = typeof body.sourceGapKey === "string" && body.sourceGapKey.trim() ? body.sourceGapKey.trim() : null;
  if (sourceGapKey) {
    const existing = await findOpenMetricRequestForKey(sourceGapKey);
    if (existing) {
      res.status(409).json({ error: "A request for this metric is already open", request: existing });
      return;
    }
  }
  const created = await createMetricRequest({
    metricName: typeof body.metricName === "string" ? body.metricName.trim() : "",
    tableName: typeof body.tableName === "string" ? body.tableName.trim() : "",
    requestType,
    description,
    sourceGapKey,
    draft: body.draft && typeof body.draft === "object" ? body.draft : null,
    submittedBy: req.session?.userId ?? null,
  });
  res.status(201).json(created);
});

/**
 * PATCH /api/semantic-layer/metric-requests/:id
 * Admin-only: approve or reject a draft metric from /metrics' Drafts view.
 * Approving registers nothing — the daily job merges approved drafts into
 * schema.ts through the munim-add-metric skill. Reuses the board/pulse admin
 * group (lib/admin.ts), as the change-request queue does. 409 when the
 * request was already reviewed.
 */
router.patch("/metric-requests/:id", async (req: Request, res: Response) => {
  if (!(await canAdminBrand(req.session.userId))) {
    res.status(403).json({ error: "Only a super admin or this brand's admin can approve or reject a draft metric" });
    return;
  }
  const body = (req.body ?? {}) as { status?: unknown; note?: unknown };
  if (typeof body.status !== "string" || !METRIC_REQUEST_REVIEW_STATUSES.includes(body.status as MetricRequestReviewStatus)) {
    res.status(400).json({ error: `status must be one of: ${METRIC_REQUEST_REVIEW_STATUSES.join(", ")}` });
    return;
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  const result = await reviewMetricRequest(String(req.params.id), body.status as MetricRequestReviewStatus, req.session.userId ?? null, note);
  if (!result) {
    res.status(404).json({ error: "Metric request not found" });
    return;
  }
  if (!result.changed) {
    res.status(409).json({ error: `This draft was already ${result.request.status}`, request: result.request });
    return;
  }
  res.json(result.request);
});

/**
 * GET /api/semantic-layer/dictionary
 *
 * The curated set the Metric Dictionary screen shows, each with a "used by"
 * count of how many boards reference it. The count is what makes the screen's
 * warning honest — changing a formula really does update that many boards.
 *
 * Reads metric_dictionary_entry (Postgres, editable, versioned) joined fresh
 * against SEMANTIC_LAYER for definition/formula/unit/baselineRule — those are
 * never stored on the entry itself, so they can never drift from what the
 * metric actually computes. Archived entries are excluded; hidden ones are
 * still returned (with their status) so a curator can find and un-hide them.
 */
router.get("/dictionary", async (_req: Request, res: Response) => {
  const caps = getCapabilities();
  const entries = (
    await db
      .select()
      .from(metricDictionaryEntry)
      .where(
        and(eq(metricDictionaryEntry.clientId, brandClientId()), inArray(metricDictionaryEntry.status, ["active", "hidden"])),
      )
  ).filter((e) => isMetricAvailable(`${e.metricTable}.${e.metricName}`));
  // ↑ Brand gating (brand contract §1): the dictionary lists only the metrics
  // this brand's data can feed. Every entry in legacy mode.

  // "Used in" comes from the shared usage index (metric-context.ts): declared
  // tile metrics, Ask-added cards' stored plans, pulse cards via their source
  // tile or report registry. Built once for the whole list, never per row.
  let usageIndex = new Map<string, Awaited<ReturnType<typeof buildMetricUsageIndex>> extends Map<string, infer U> ? U : never>();
  try {
    usageIndex = await buildMetricUsageIndex();
  } catch (err) {
    // Board/pulse tables unavailable — report the metrics without usage
    // rather than failing the whole screen.
    logger.warn({ err }, "metric dictionary: usage index unavailable");
  }

  // Open change-requests, one lookup for the whole list rather than per row —
  // only entries with a live request carry the pencil-dialog's pending icon.
  const openRequests = entries.length
    ? await db
        .select()
        .from(metricDictionaryChangelog)
        .where(
          and(
            inArray(metricDictionaryChangelog.entryId, entries.map((e) => e.id)),
            eq(metricDictionaryChangelog.action, "change_requested"),
            eq(metricDictionaryChangelog.status, "open"),
          ),
        )
        .orderBy(desc(metricDictionaryChangelog.createdAt))
    : [];
  const openRequestByEntry = new Map<string, (typeof openRequests)[number]>();
  for (const r of openRequests) if (!openRequestByEntry.has(r.entryId)) openRequestByEntry.set(r.entryId, r);

  const metrics = entries.flatMap((entry) => {
    const resolved = resolveDictionaryMetric(entry.metricTable, entry.metricName);
    const usage = usageIndex.get(`${entry.metricTable}.${entry.metricName}`) ?? EMPTY_USAGE;
    const openRequest = openRequestByEntry.get(entry.id);
    const openRequestOut = openRequest
      ? {
          id: openRequest.id,
          note: openRequest.note,
          changedBy: openRequest.changedBy,
          createdAt: openRequest.createdAt,
          lastNudgedAt: openRequest.lastNudgedAt,
        }
      : null;
    // An entry with no backing definition is a bug (the table got hidden, or
    // the metric was renamed) — surface it as a candidate for review rather
    // than silently dropping it or showing a placeholder.
    if (!resolved) {
      return [
        {
          id: entry.id,
          name: entry.metricName,
          table: entry.metricTable,
          label: brandWords(entry.label, caps),
          grain: entry.grain ?? "",
          definition: "No longer resolves in the semantic layer — needs review",
          formula: "",
          unit: "",
          baselineRule: "",
          dimensions: [],
          domain: entry.domain,
          ownerLabel: entry.ownerLabel,
          ownerUserId: entry.ownerUserId,
          status: entry.status,
          broken: true,
          tier: null,
          usage: EMPTY_USAGE,
          usedByBoards: 0,
          openRequest: openRequestOut,
        },
      ];
    }
    return [
      {
        id: entry.id,
        name: entry.metricName,
        table: entry.metricTable,
        label: brandWords(entry.label, caps),
        grain: entry.grain ?? "",
        definition: brandWords(entry.descriptionOverride ?? resolved.definition, caps),
        formula: resolved.formula,
        unit: resolved.unit,
        baselineRule: resolved.baselineRule,
        dimensions: resolved.dimensions,
        domain: entry.domain,
        ownerLabel: entry.ownerLabel,
        ownerUserId: entry.ownerUserId,
        status: entry.status,
        broken: false,
        tier: metricTier(entry.metricTable, entry.metricName) ?? null,
        usage,
        usedByBoards: usage.boards.length,
        openRequest: openRequestOut,
      },
    ];
  });

  res.json({ metrics, domains: DOMAINS });
});

interface DictionaryEditBody {
  label?: string;
  descriptionOverride?: string | null;
  domain?: Domain;
  ownerLabel?: string | null;
  status?: "active" | "hidden" | "archived";
  note?: string;
}

const EDITABLE_FIELDS = ["label", "descriptionOverride", "domain", "ownerLabel", "status"] as const;

/**
 * PATCH /api/semantic-layer/dictionary/:id
 *
 * Curation-tier edit ONLY — label, description override, domain, owner,
 * visibility. There is no route here (or anywhere) that lets a request touch
 * a metric's executable spec; that stays compiled TypeScript, changed only
 * through the normal code-review path. Every write lands atomically with a
 * metric_dictionary_changelog row carrying the full before/after snapshot.
 */
router.patch("/dictionary/:id", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const body = req.body as DictionaryEditBody;

  if (body.domain !== undefined && !DOMAINS.includes(body.domain)) {
    res.status(400).json({ error: `domain must be one of: ${DOMAINS.join(", ")}` });
    return;
  }
  if (body.status !== undefined && !["active", "hidden", "archived"].includes(body.status)) {
    res.status(400).json({ error: "status must be active, hidden, or archived" });
    return;
  }

  const [before] = await db.select().from(metricDictionaryEntry).where(and(eq(metricDictionaryEntry.id, id), eq(metricDictionaryEntry.clientId, brandClientId())));
  if (!before) {
    res.status(404).json({ error: "Metric dictionary entry not found" });
    return;
  }

  const patch: Partial<typeof metricDictionaryEntry.$inferInsert> = {};
  for (const field of EDITABLE_FIELDS) {
    if (body[field] !== undefined) (patch as Record<string, unknown>)[field] = body[field];
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: "No editable fields in request body" });
    return;
  }

  const action =
    body.status === "archived"
      ? "archived"
      : body.status === "hidden"
        ? "hidden"
        : body.status === "active" && before.status !== "active"
          ? "unhidden"
          : "edited";

  const userId = req.session.userId;
  const after = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(metricDictionaryEntry)
      .set({ ...patch, updatedBy: userId, updatedAt: new Date() })
      .where(and(eq(metricDictionaryEntry.id, id), eq(metricDictionaryEntry.clientId, brandClientId())))
      .returning();
    await tx.insert(metricDictionaryChangelog).values({
      entryId: id,
      action,
      before: before as unknown as object,
      after: updated as unknown as object,
      changedBy: userId,
      note: body.note,
    });
    return updated;
  });

  res.json({ entry: after });
});

/**
 * GET /api/semantic-layer/dictionary/:id/history
 * The version log for one entry — who changed what, when.
 */
router.get("/dictionary/:id/history", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  // Brand isolation: another brand's entry has no history here.
  const [own] = await db
    .select({ id: metricDictionaryEntry.id })
    .from(metricDictionaryEntry)
    .where(and(eq(metricDictionaryEntry.id, id), eq(metricDictionaryEntry.clientId, brandClientId())));
  if (!own) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const rows = await db
    .select()
    .from(metricDictionaryChangelog)
    .where(eq(metricDictionaryChangelog.entryId, id))
    .orderBy(metricDictionaryChangelog.createdAt);
  res.json({ history: rows.reverse() });
});

/**
 * POST /api/semantic-layer/dictionary/:id/requests
 *
 * File a change request against a metric whose formula/spec Ask Munim can't
 * touch from chat — the row's own log, not a fire-and-forget chat reply. One
 * open request per entry at a time (409 pointing at it) so a busy metric
 * doesn't collect duplicates; nudge the existing one instead.
 */
router.post("/dictionary/:id/requests", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const note = typeof (req.body as { note?: unknown })?.note === "string" ? (req.body as { note: string }).note.trim() : "";
  if (!note) {
    res.status(400).json({ error: "note is required" });
    return;
  }

  const [entry] = await db.select().from(metricDictionaryEntry).where(and(eq(metricDictionaryEntry.id, id), eq(metricDictionaryEntry.clientId, brandClientId())));
  if (!entry) {
    res.status(404).json({ error: "Metric dictionary entry not found" });
    return;
  }

  const [existing] = await db
    .select()
    .from(metricDictionaryChangelog)
    .where(
      and(
        eq(metricDictionaryChangelog.entryId, id),
        eq(metricDictionaryChangelog.action, "change_requested"),
        eq(metricDictionaryChangelog.status, "open"),
      ),
    )
    .orderBy(desc(metricDictionaryChangelog.createdAt))
    .limit(1);
  if (existing) {
    res.status(409).json({ error: "A change request is already open for this metric", request: existing });
    return;
  }

  const userId = req.session.userId;
  const [created] = await db
    .insert(metricDictionaryChangelog)
    .values({
      entryId: id,
      action: "change_requested",
      before: entry as unknown as object,
      after: entry as unknown as object,
      changedBy: userId,
      note,
      status: "open",
    })
    .returning();

  res.status(201).json({ request: created });
});

/**
 * POST /api/semantic-layer/dictionary/:id/requests/:reqId/nudge
 * Bump the request so whoever's tracking it knows it's still waiting.
 */
router.post("/dictionary/:id/requests/:reqId/nudge", async (req: Request, res: Response) => {
  const reqId = String(req.params.reqId);
  const row = await changeRequestInBrand(String(req.params.id), reqId);
  if (!row || row.action !== "change_requested") {
    res.status(404).json({ error: "Change request not found" });
    return;
  }
  if (row.status !== "open" && row.status !== "in_progress") {
    res.status(400).json({ error: `Request is already ${row.status} — nothing to nudge` });
    return;
  }

  const [updated] = await db
    .update(metricDictionaryChangelog)
    .set({ lastNudgedAt: new Date() })
    .where(eq(metricDictionaryChangelog.id, reqId))
    .returning();

  res.json({ request: updated });
});

/**
 * PATCH /api/semantic-layer/dictionary/:id/requests/:reqId
 * Admin-only: move a request to in_progress, or close it resolved/no_action
 * with a remark. Reuses the board/pulse admin group (lib/admin.ts) — there is
 * no separate metric-curator role.
 */
router.patch("/dictionary/:id/requests/:reqId", async (req: Request, res: Response) => {
  const reqId = String(req.params.reqId);
  const body = req.body as { status?: unknown; resolutionNote?: unknown };

  if (!(await canAdminBrand(req.session.userId))) {
    res.status(403).json({ error: "Only a super admin or this brand's admin can resolve a metric change request" });
    return;
  }
  if (typeof body.status !== "string" || !["in_progress", "resolved", "no_action"].includes(body.status)) {
    res.status(400).json({ error: "status must be in_progress, resolved, or no_action" });
    return;
  }

  const row = await changeRequestInBrand(String(req.params.id), reqId);
  if (!row || row.action !== "change_requested") {
    res.status(404).json({ error: "Change request not found" });
    return;
  }

  const [updated] = await db
    .update(metricDictionaryChangelog)
    .set({
      status: body.status,
      resolutionNote: typeof body.resolutionNote === "string" ? body.resolutionNote.trim() || null : row.resolutionNote,
    })
    .where(eq(metricDictionaryChangelog.id, reqId))
    .returning();

  res.json({ request: updated });
});

/**
 * GET /api/semantic-layer/dictionary/:id/lineage
 *
 * The click-through lineage view: what causally explains this metric, what
 * it explains, and where it's actually consumed (boards + pulses). The
 * causal half comes straight from DriverEdge (resolveLineage, pure — no
 * separate lineage table to drift out of sync). The consumption half is two
 * different scans since boards and pulses record "uses a metric" two
 * different ways: a board_card's cardSpec.metricIds is a flat array a tile
 * writes directly; a pulse_card only carries a reportType, so "uses this
 * metric" means its resolved R1–R8 registry spec declares it — an ad-hoc
 * "answer"-kind pulse card carries no such declaration and isn't counted.
 */
router.get("/dictionary/:id/lineage", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const [entry] = await db.select().from(metricDictionaryEntry).where(and(eq(metricDictionaryEntry.id, id), eq(metricDictionaryEntry.clientId, brandClientId())));
  if (!entry) {
    res.status(404).json({ error: "Metric dictionary entry not found" });
    return;
  }

  // Brand gating: an entry the brand's data cannot feed has no lineage page
  // (the dictionary list already hides it), and its drivers / dependents are
  // only the metrics the brand has. Legacy: everything is available.
  if (!isMetricAvailable(`${entry.metricTable}.${entry.metricName}`)) {
    res.status(404).json({ error: "Metric dictionary entry not found" });
    return;
  }
  const { explainedBy, explains } = availableLineage(resolveLineage(entry.metricTable, entry.metricName), isMetricAvailable);
  // Shared with the Ask dock's metric context (metric-context.ts) so the
  // lineage sheet and Munim's answer name the same boards and pulses.
  const usedIn = (await buildMetricUsageIndex()).get(`${entry.metricTable}.${entry.metricName}`) ?? EMPTY_USAGE;

  const caps = getCapabilities();
  const worded = <N extends { label: string; relationship: string }>(n: N): N => ({
    ...n,
    label: brandWords(n.label, caps),
    relationship: brandWords(n.relationship, caps),
  });
  res.json({
    metric: { table: entry.metricTable, name: entry.metricName, label: brandWords(entry.label, caps) },
    explainedBy: explainedBy.map(worded),
    explains: explains.map(worded),
    usedIn,
  });
});

export default router;
