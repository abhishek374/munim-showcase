/**
 * Metric Dictionary support for Ask Munim and the dictionary screen:
 *
 *   · the USAGE INDEX — which boards (tile by tile) and pulses (card by card)
 *     read each semantic-layer metric. One computation, three readers: the
 *     dictionary's "Used in" column, the lineage sheet, and Munim's metric
 *     context, so none of them can disagree about where a number lives.
 *   · the context blocks for the dictionary dock's two kinds:
 *       "metric"            ref = "<table>.<name>" — one row
 *       "metric-dictionary" ref = "dictionary"     — the whole list
 *
 * Usage is DECLARED, never guessed (6-Sep, after "Used by" showed a dash on
 * every row while net sales sat on every board):
 *   boards — a spec tile's `metrics` (board-specs.ts TileSpec), the legacy
 *            Sales Deep Dive map (LEGACY_TILE_METRICS), and an Ask-added
 *            card's stored executable plan (cardSpec.answer.boardCard.spec
 *            .metricCalls) plus the old template `metricIds`;
 *   pulses — an R-coded report card's registry MetricRefs, a template card's
 *            source tile (cardSpec.sourceTileKey, or its renderer's tile in
 *            PULSES) inheriting that tile's metrics, and an answer card's
 *            stored plan, same path as a board card.
 * A metric none of those name has genuinely no surface today.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, eq, inArray } from "drizzle-orm";
import { db, board, boardCard, pulse, pulseCard, metricDictionaryEntry } from "@workspace/db";
import { SEMANTIC_LAYER, resolveDictionaryMetric, resolveLineage, type LineageNode } from "./semantic-layer/schema.js";
import { registryForReportType } from "../pulse/report-meta.js";
import { PULSES } from "../pulse/pulse-registry.js";
import { BOARD_SPECS, LEGACY_TILE_METRICS } from "../boards/board-specs.js";
import { isKnownTileVisible } from "../boards/board-capabilities.js";
import { isMetricAvailable } from "../../lib/capabilities.js";
import { availableDictionaryEntries, availableLineage } from "./capability-honesty.js";


export interface UsageBoard {
  slug: string;
  title: string;
  /** The tiles on that board that read the metric. */
  tiles: { key: string; title: string }[];
}
export interface UsagePulse {
  id: string;
  name: string;
  status: string;
  /** The cards on that pulse that read the metric. */
  cards: string[];
  /** R-codes of report cards that compute it (kept for the lineage sheet). */
  reportTypes: string[];
}
export interface MetricUsage {
  boards: UsageBoard[];
  pulses: UsagePulse[];
}

/** "<table>.<name>" — the first dot splits, so a table name never carries one. */
export function parseMetricRef(ref: string): { table: string; name: string } | null {
  const dot = ref.indexOf(".");
  if (dot <= 0 || dot === ref.length - 1) return null;
  return { table: ref.slice(0, dot), name: ref.slice(dot + 1) };
}

const refOf = (table: string, name: string) => `${table}.${name}`;

/** A stat band has no title of its own — name it from its key so usage
 *  never prints a blank ("Inventory & Cash []"). */
function tileTitle(key: string, title: string): string {
  if (title.trim()) return title;
  const tail = key.slice(key.indexOf(":") + 1).replace(/-/g, " ");
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}

/** Every tile → metrics declaration, spec boards and the legacy map alike. */
export function tileMetricDeclarations(): Map<string, { slug: string; title: string; metrics: string[] }> {
  const out = new Map<string, { slug: string; title: string; metrics: string[] }>();
  for (const spec of Object.values(BOARD_SPECS)) {
    for (const t of spec.tiles) {
      if (t.metrics?.length) out.set(t.key, { slug: spec.slug, title: tileTitle(t.key, t.title), metrics: t.metrics });
    }
  }
  for (const [key, t] of Object.entries(LEGACY_TILE_METRICS)) {
    if (!out.has(key)) out.set(key, { slug: key.slice(0, key.indexOf(":")), title: t.title, metrics: t.metrics });
  }
  return out;
}

/** A metric name that exists under exactly one semantic table resolves to
 *  that table — the legacy `metricIds` on old template cards are bare names. */
function uniqueTableFor(metricName: string): string | null {
  const hits = Object.values(SEMANTIC_LAYER.tables).filter((t) => t.metrics.some((m) => m.name === metricName));
  return hits.length === 1 ? hits[0]!.name : null;
}

type StoredPlan = { answer?: { boardCard?: { spec?: { metricCalls?: { table?: string; metric?: string }[] } } } };

function plannedRefs(spec: unknown): string[] {
  const calls = (spec as StoredPlan | null)?.answer?.boardCard?.spec?.metricCalls;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((c) => (c?.table && c?.metric ? [refOf(c.table, c.metric)] : []));
}

/** renderer → the registry card's source tile, for "tile"-kind cards whose
 *  stored spec carries the renderer but not the tile. */
const RENDERER_TILE = new Map<string, string>();
for (const p of PULSES) {
  for (const c of p.cards) {
    if (c.sourceTileKey && !RENDERER_TILE.has(c.renderer)) RENDERER_TILE.set(c.renderer, c.sourceTileKey);
  }
}

/**
 * The whole index in one pass — every metric ref → its boards and pulses.
 * Three small table reads; call it once per request, never per metric.
 */
export async function buildMetricUsageIndex(): Promise<Map<string, MetricUsage>> {
  const index = new Map<string, MetricUsage>();
  const boardAcc = new Map<string, Map<string, UsageBoard>>(); // ref → slug → board
  const pulseAcc = new Map<string, Map<string, UsagePulse>>(); // ref → pulseId → pulse

  const addBoard = (ref: string, b: { slug: string; title: string }, tile: { key: string; title: string }) => {
    let bySlug = boardAcc.get(ref);
    if (!bySlug) boardAcc.set(ref, (bySlug = new Map()));
    let entry = bySlug.get(b.slug);
    if (!entry) bySlug.set(b.slug, (entry = { slug: b.slug, title: b.title, tiles: [] }));
    if (!entry.tiles.some((t) => t.key === tile.key)) entry.tiles.push(tile);
  };
  const addPulse = (ref: string, p: { id: string; name: string; status: string }, card: string, reportType?: string | null) => {
    let byId = pulseAcc.get(ref);
    if (!byId) pulseAcc.set(ref, (byId = new Map()));
    let entry = byId.get(p.id);
    if (!entry) byId.set(p.id, (entry = { id: p.id, name: p.name, status: p.status, cards: [], reportTypes: [] }));
    if (!entry.cards.includes(card)) entry.cards.push(card);
    if (reportType && !entry.reportTypes.includes(reportType)) entry.reportTypes.push(reportType);
  };

  // Boards: rows for titles (a spec board's DB row is what the sidebar shows).
  // Brand isolation: only this brand's boards, cards and pulses are indexed.
  const boardRows = await db
    .select({ id: board.id, slug: board.slug, title: board.title })
    .from(board)
    .where(eq(board.clientId, brandClientId()));
  const boardBySlug = new Map(boardRows.map((b) => [b.slug, b]));
  const boardById = new Map(boardRows.map((b) => [b.id, b]));

  // 1. Declared tiles.
  const tiles = tileMetricDeclarations();
  for (const [key, t] of tiles) {
    // A tile this brand's data cannot feed is not a place the metric is used
    // (brand gating; every tile counts in legacy mode).
    if (!isKnownTileVisible(key)) continue;
    const row = boardBySlug.get(t.slug);
    const b = row ?? { slug: t.slug, title: BOARD_SPECS[t.slug]?.title ?? t.slug };
    for (const ref of t.metrics) addBoard(ref, b, { key, title: t.title });
  }

  // 2. Ask-added / template board cards.
  const cardRows = await db
    .select({ boardId: boardCard.boardId, title: boardCard.title, cardSpec: boardCard.cardSpec, id: boardCard.id })
    .from(boardCard);
  for (const c of cardRows) {
    const b = boardById.get(c.boardId);
    if (!b) continue;
    const refs = new Set(plannedRefs(c.cardSpec));
    const ids = (c.cardSpec as { metricIds?: unknown })?.metricIds;
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const table = uniqueTableFor(id);
        if (table) refs.add(refOf(table, id));
      }
    }
    for (const ref of refs) addBoard(ref, b, { key: `${b.slug}:${c.id}`, title: c.title });
  }

  // 3. Pulse cards.
  const pulseRows = await db
    .select({ id: pulse.id, name: pulse.name, status: pulse.status })
    .from(pulse)
    .where(eq(pulse.clientId, brandClientId()));
  const pulseById = new Map(pulseRows.map((p) => [p.id, p]));
  const pcRows = await db
    .select({ pulseId: pulseCard.pulseId, title: pulseCard.title, reportType: pulseCard.reportType, cardSpec: pulseCard.cardSpec })
    .from(pulseCard);
  for (const c of pcRows) {
    const p = pulseById.get(c.pulseId);
    if (!p) continue;
    const refs = new Set<string>();
    if (c.reportType) {
      for (const m of registryForReportType(c.reportType)?.metrics ?? []) refs.add(refOf(m.table, m.metricName));
    }
    const spec = (c.cardSpec ?? null) as { sourceTileKey?: unknown; renderer?: unknown } | null;
    const tileKey =
      typeof spec?.sourceTileKey === "string"
        ? spec.sourceTileKey
        : typeof spec?.renderer === "string"
          ? RENDERER_TILE.get(spec.renderer)
          : undefined;
    if (tileKey) for (const ref of tiles.get(tileKey)?.metrics ?? []) refs.add(ref);
    for (const ref of plannedRefs(c.cardSpec)) refs.add(ref);
    for (const ref of refs) addPulse(ref, p, c.title, c.reportType);
  }

  for (const ref of new Set([...boardAcc.keys(), ...pulseAcc.keys()])) {
    index.set(ref, {
      boards: [...(boardAcc.get(ref)?.values() ?? [])],
      pulses: [...(pulseAcc.get(ref)?.values() ?? [])],
    });
  }
  return index;
}

export const EMPTY_USAGE: MetricUsage = { boards: [], pulses: [] };

/** One metric's usage — builds the whole index; prefer the index for lists. */
export async function metricUsage(table: string, metricName: string): Promise<MetricUsage> {
  const index = await buildMetricUsageIndex();
  return index.get(refOf(table, metricName)) ?? EMPTY_USAGE;
}

// ── Context blocks ───────────────────────────────────────────────────────────

const READ_ONLY_NOTE = [
  `The user opened this from the Metric Dictionary to UNDERSTAND a metric — what it`,
  `means, how it is computed, where it is used, and why it moved — or to propose a NEW`,
  `one. Answer from the definition given here and query the metric itself for numbers.`,
  `A registered formula is compiled code: it cannot change from chat — never claim an`,
  `edit was made or queued. To change an EXISTING metric's formula, tell them to open`,
  `that row's pencil and use "Request a change" there (label, domain and owner are`,
  `edited on the pencil too). For a NEW metric the user describes ("add a new metric:`,
  `…"), work it out: compute it with a custom formula from the real columns and report`,
  `what it shows. Never say it was saved, filed, requested or queued, and never send`,
  `them to "+ New metric" — they are already in it. Say nothing about saving it, drafts`,
  `or confirming: the app adds that itself when there is something to save.`,
].join("\n");

function lineageLine(nodes: LineageNode[]): string {
  return nodes.map((n) => `${n.label} (${n.kind}, ${n.direction}: ${n.relationship})`).join("; ");
}

function usageLines(usage: MetricUsage): string[] {
  const boards = usage.boards.length
    ? usage.boards.map((b) => `${b.title} (${b.tiles.map((t) => t.title).join(", ")})`).join("; ")
    : "none";
  const pulses = usage.pulses.length
    ? usage.pulses.map((p) => `${p.name}${p.status === "draft" ? " [draft]" : ""} (${p.cards.join(", ")})`).join("; ")
    : "none";
  return [`Used on boards — tile in brackets: ${boards}`, `Used on pulses — card in brackets: ${pulses}`];
}

export async function describeMetricContext(ref: string, label: string): Promise<string> {
  const parsed = parseMetricRef(ref);
  if (!parsed) return `METRIC: "${label}" from the metric dictionary. Its reference could not be read.\n\n${READ_ONLY_NOTE}`;
  const resolved = resolveDictionaryMetric(parsed.table, parsed.name);
  if (!resolved) {
    return [
      `METRIC: "${label}" (${ref}) is in the dictionary but no longer resolves in the semantic`,
      `layer — it is flagged "Needs review". Say so plainly; there is nothing to compute.`,
      ``,
      READ_ONLY_NOTE,
    ].join("\n");
  }
  if (!isMetricAvailable(ref)) {
    return [
      `METRIC: "${label}" (${ref}) is not available for this brand — its data does not feed it.`,
      `Say so plainly; there is nothing to compute, and do not describe its drivers as if they were.`,
      ``,
      READ_ONLY_NOTE,
    ].join("\n");
  }
  const [entry] = await db
    .select()
    .from(metricDictionaryEntry)
    .where(
      and(
        eq(metricDictionaryEntry.clientId, brandClientId()),
        eq(metricDictionaryEntry.metricTable, parsed.table),
        eq(metricDictionaryEntry.metricName, parsed.name),
      ),
    );
  // Brand gating: only drivers / dependents the brand's data feeds (legacy: all).
  const lineage = availableLineage(resolveLineage(parsed.table, parsed.name), isMetricAvailable);
  const usage = await metricUsage(parsed.table, parsed.name);

  return [
    `METRIC IN THE DICTIONARY: "${entry?.label ?? label}" (${ref}).`,
    `Definition: ${entry?.descriptionOverride ?? resolved.definition}`,
    `Formula: ${resolved.formula || "—"}`,
    `Unit: ${resolved.unit || "—"} · Grain: ${entry?.grain || "—"} · Baseline rule: ${resolved.baselineRule || "—"}`,
    `Splits and filters by: ${resolved.dimensions.join(", ") || "none declared"}`,
    entry ? `Domain: ${entry.domain} · Owner: ${entry.ownerLabel ?? "no owner set"} · Status: ${entry.status}` : "",
    `Explained by (its drivers): ${lineageLine(lineage.explainedBy) || "no declared drivers — a plain aggregation"}`,
    `Explains (metrics it drives): ${lineageLine(lineage.explains) || "nothing in the driver tree names it as a cause"}`,
    ...usageLines(usage),
    ``,
    READ_ONLY_NOTE,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function describeDictionaryContext(): Promise<string> {
  // Brand gating: the model is told only the metrics this brand's data feeds —
  // listing gross margin and sessions here told it they exist (legacy: all).
  const entries = availableDictionaryEntries(
    await db
      .select()
      .from(metricDictionaryEntry)
      .where(
        and(eq(metricDictionaryEntry.clientId, brandClientId()), inArray(metricDictionaryEntry.status, ["active", "hidden"])),
      ),
    isMetricAvailable,
  );
  const index = await buildMetricUsageIndex();
  const lines = entries.map((e) => {
    const r = resolveDictionaryMetric(e.metricTable, e.metricName);
    const owner = e.ownerLabel ? `owner ${e.ownerLabel}` : "no owner set";
    const u = index.get(refOf(e.metricTable, e.metricName));
    const where = u ? `${u.boards.length} board(s), ${u.pulses.length} pulse(s)` : "no board or pulse";
    return r
      ? `  - ${e.label} (${e.metricTable}.${e.metricName}; ${e.domain}; ${owner}; ${where}) — ${e.descriptionOverride ?? r.definition}`
      : `  - ${e.label} (${e.metricTable}.${e.metricName}; ${e.domain}; ${owner}) — no longer resolves, flagged for review`;
  });
  return [
    `METRIC DICTIONARY: the ${entries.length} metrics boards, pulses and Ask read from.`,
    ...lines,
    ``,
    `The user is browsing the whole dictionary. Help them find the metric that fits a`,
    `question, compare definitions, and spot gaps (no owner, no surface, overlapping`,
    `metrics). To go deep on one metric they can focus it from its row's Munim glyph.`,
    ``,
    READ_ONLY_NOTE,
  ].join("\n");
}
