/**
 * CARD NUMBERS — the figures the user is looking at, handed to the model.
 *
 * A thread opened FROM a pulse card or a board tile used to reach the model
 * with the card's title, spec and source question but not its numbers, so
 * "why is Yelahanka down?" was answered from whatever the planner gathered,
 * not from the ₹ figure on the card in front of the user (Abhishek, 3-Sep).
 *
 * One computation, never two. Every block here is a TEXT PROJECTION of the
 * same model the UI renders:
 *   · registry / live cards  → `resolveSources` + `buildCardModel` (the exact
 *     path GET /api/pulses/:id/cards/:cardId/model and the digest take)
 *   · answer cards           → `cardSpec.answer` (tableData / chartData /
 *     blocks) — what AnswerCardPreview draws, chat-parity
 *   · WhatsApp variant       → `cardSpec.waVariant.spec` (hero, secondary, rows)
 *   · report (R-code) cards  → `buildCaption` — the caption the send composes
 *     from the same registry metrics as the PNG
 *   · board tiles            → the ask-added card's stored answer, or the
 *     tile's own server-side model where one exists (`cardForRef`)
 *   · whole board            → the above once per tile (BOARD NUMBERS)
 * Nothing in this module recomputes a business figure. When the model cannot
 * be built the block SAYS so ("card numbers unavailable: <reason>") instead of
 * silently omitting it — a missing block reads to the model as "no numbers
 * exist", which is a different, wrong claim.
 *
 * Pure builders (`answerCardNumbers`, `modelCardNumbers`, `waVariantNumbers`,
 * `renderCardNumbersBlock`) carry no I/O so they unit-test without a
 * database; `resolveCardNumbers` is the route-facing entry point and takes
 * its I/O as injectable deps for the same reason.
 */

import { brandProxy } from "../../lib/brand-context.js";
import type { ScannedActionItem } from "../actions/types.js";
import { inr, pct } from "../pulse/card-canvas.js";
import { getBoardSpec } from "../boards/board-specs.js";
import { registryIdForReportType } from "../pulse/report-meta.js";
import { cardForRef } from "../pulse/tile-cards.js";
import type { CardSource } from "../pulse/pulse-registry.js";
// The stores and the model builder reach the database (lib/db throws at
// import time without DATABASE_URL). They are loaded lazily, on the first
// un-injected call, so the pure builders and the injected resolver stay
// importable in a test process with no database at all.
import type { getPulse } from "../pulse/pulse-store.js";
import type { getBoardDetail } from "../boards/board-store.js";
import type { buildCardModel, resolveSources } from "../pulse/card-models.js";
import type { buildCaption } from "../pulse/report-renderer.js";
import { isPulseCardKind, parsePulseCardRef } from "./pulse-card-ref.js";
import type { MessageContext } from "./conversation-store.js";
import { logger } from "../../lib/logger.js";
import { actionsNumbersBlock, sourceTileOf } from "../actions/ask-context.js";

/**
 * The actions dock switches context every time a row is clicked; the heavy
 * half of what it needs — the source board's tile figures — is the same for
 * every row of that board and does not change between the boards' refreshes.
 * Cached per row for a few minutes, so switching rows costs one ledger read,
 * not a board's worth of snapshot reads each time.
 */
const ACTIONS_NUMBERS_TTL_MS = 3 * 60_000;
type ActionsNumbers = Map<string, { at: number; block: string }>;
const _actionsNumbers: ActionsNumbers = brandProxy((): ActionsNumbers => new Map(), new Map() as ActionsNumbers); // per brand (multi-brand)

async function actionsNumbers(ref: string, label: string, deps: CardNumbersDeps): Promise<string> {
  const key = ref || "all";
  const hit = _actionsNumbers.get(key);
  if (hit && Date.now() - hit.at < ACTIONS_NUMBERS_TTL_MS) return hit.block;
  // The list itself: every open row, the ₹ the pane ranks by, the next step.
  const parts: (string | null)[] = [await actionsNumbersBlock()];
  // From a row: that row's source tile, then the rest of its board — the
  // question is about that board's numbers, not only the row's title.
  const src = await sourceTileOf(ref);
  if (src) {
    if (src.sourceTileKey) parts.push(await tileNumbers(src.sourceTileKey, label, deps).catch((err: unknown) => cardNumbersUnavailable(label, errorText(err))));
    parts.push(await boardNumbers(src.boardSlug, label, deps).catch((err: unknown) => cardNumbersUnavailable(label, errorText(err))));
  }
  const block = parts.filter(Boolean).join("\n\n");
  _actionsNumbers.set(key, { at: Date.now(), block });
  return block;
}

/** Rows shown across all of a card's tables — keeps the prompt bounded. */
export const CARD_NUMBERS_ROW_CAP = 40;
/** Rows one table may take before the next table gets its share. */
const PER_TABLE_ROWS = 14;
const HEADLINE_MAX = 280;

// ── Block shape and text rendering ────────────────────────────────────────────

export interface CardTable {
  label?: string;
  columns: string[];
  rows: string[][];
}

export interface CardNumbers {
  title: string;
  /** "as rendered <asOf>" — the data's latest day, never the clock. */
  asOf: string;
  headline?: string | null;
  tables: CardTable[];
  /** Scalar facts ("cutoff 16:00", "month elapsed +48.0%") — one line. */
  facts?: string[];
}

export const CARD_NUMBERS_HEADER = "CARD NUMBERS";

/**
 * The text block. Rows are capped at `cap` across every table; a table that
 * loses rows says how many, so the model never mistakes a truncated list for
 * the whole card.
 */
export function renderCardNumbersBlock(n: CardNumbers, cap: number = CARD_NUMBERS_ROW_CAP): string {
  const lines: string[] = [`${CARD_NUMBERS_HEADER} (as rendered ${n.asOf}) — card "${n.title}":`];
  if (n.headline) lines.push(`Headline: ${n.headline}`);
  if (n.facts?.length) lines.push(`Facts: ${n.facts.join(" · ")}`);
  let remaining = Math.max(0, cap);
  for (const t of n.tables) {
    const total = t.rows.length;
    const label = t.label ? `${t.label} ` : "";
    const take = Math.min(total, remaining, PER_TABLE_ROWS);
    lines.push(`${label}(${total} row${total === 1 ? "" : "s"}) — ${t.columns.join(" | ")}`);
    for (const r of t.rows.slice(0, take)) lines.push(`  ${r.join(" | ")}`);
    if (total > take) lines.push(`  (+${total - take} more row${total - take === 1 ? "" : "s"} not shown)`);
    remaining -= take;
  }
  lines.push(
    "These are the card's own displayed figures — real, current values. When the user asks about this card, " +
      "quote them exactly as shown; never re-estimate them.",
  );
  return lines.join("\n");
}

export function cardNumbersUnavailable(title: string, reason: string): string {
  return `${CARD_NUMBERS_HEADER} — card "${title}": card numbers unavailable: ${reason}`;
}

// ── Cell formatting (the card's own ₹ / % grammar) ────────────────────────────

const RUPEE_KEY = /rupees/i;
const PCT_KEY = /pct|percent|^vs|share|deltapp|^rate$|elapsed/i;
const MONEY_KEY = /sales|sold|yest|mtd|target|proj|gap|exposure|value|avg7|lastmo|last7avg|move/i;

type RowFmt = "inr" | "pct" | "days" | "x" | undefined;

function plainNumber(v: number): string {
  if (Number.isInteger(v)) return String(v);
  return (Math.round(v * 10) / 10).toString();
}

/** One cell, formatted the way the card formats that kind of number. */
export function formatCell(key: string, v: unknown, rowFmt?: RowFmt): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v;
  if (typeof v !== "number" || !Number.isFinite(v)) return String(v);
  const fmt: RowFmt =
    rowFmt ??
    (RUPEE_KEY.test(key) ? "inr" : PCT_KEY.test(key) ? "pct" : MONEY_KEY.test(key) ? "inr" : undefined);
  if (fmt === "pct") return pct(v);
  // A key-guessed rupee column only earns its ₹ at the scale the cards print
  // with inr(); a small value under a money-shaped key (hero.target = 45) is
  // as likely a count or a rate, so it stays bare rather than asserting a
  // currency the card never showed. An explicit row fmt is trusted outright.
  if (fmt === "inr") return rowFmt === "inr" || Math.abs(v) >= 1000 ? inr(v) : plainNumber(v);
  if (fmt === "days") return `${plainNumber(v)}d`;
  if (fmt === "x") return `${plainNumber(v)}x`;
  return plainNumber(v);
}

// ── Generic model projection (registry / live cards) ──────────────────────────

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): boolean =>
  v === null || v === undefined || ["string", "number", "boolean"].includes(typeof v);

/** A row's printable columns: its scalars, plus one level of nested object scalars as "a.b". */
function rowColumns(row: Rec): string[] {
  const cols: string[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (k === "storeId" || k === "isWhole" || k === "state" || k === "fmt" || k === "tone") continue;
    if (isScalar(v)) cols.push(k);
    else if (isRec(v)) for (const [sk, sv] of Object.entries(v)) if (isScalar(sv)) cols.push(`${k}.${sk}`);
  }
  return cols;
}

function cellAt(row: Rec, col: string): unknown {
  const dot = col.indexOf(".");
  if (dot < 0) return row[col];
  const inner = row[col.slice(0, dot)];
  return isRec(inner) ? inner[col.slice(dot + 1)] : undefined;
}

function rowFmtOf(row: Rec): RowFmt {
  const f = row["fmt"];
  return f === "inr" || f === "pct" || f === "days" || f === "x" ? f : undefined;
}

function tableFromRows(label: string, rows: Rec[]): CardTable | null {
  const columns = rows[0] ? rowColumns(rows[0]) : [];
  if (!columns.length) return null;
  return {
    label,
    columns,
    rows: rows.map((r) => {
      const fmt = rowFmtOf(r);
      return columns.map((c) => formatCell(c.slice(c.indexOf(".") + 1), cellAt(r, c), fmt));
    }),
  };
}

/**
 * Project any card model into tables + facts without knowing its renderer:
 * top-level scalars become facts, arrays of objects become tables, nested
 * objects (hero, average, total) become one-row tables. Arrays nested inside
 * rows (hourly bars) are dropped — they are the chart's shape, not figures
 * the user reads off the card. `latest` is the as-of.
 */
export function projectModel(model: unknown): { asOf: string; facts: string[]; tables: CardTable[] } {
  const facts: string[] = [];
  const tables: CardTable[] = [];
  if (!isRec(model)) {
    return { asOf: "now", facts: model === undefined ? [] : [String(model)], tables };
  }
  const latest = typeof model["latest"] === "string" ? model["latest"] : null;
  for (const [k, v] of Object.entries(model)) {
    if (k === "latest") continue;
    if (isScalar(v)) {
      facts.push(`${k} ${formatCell(k, v)}`);
    } else if (Array.isArray(v)) {
      if (v.length === 0) continue;
      if (v.every(isRec)) {
        const t = tableFromRows(k, v as Rec[]);
        if (t) tables.push(t);
      } else if (v.every(isScalar)) {
        facts.push(`${k} ${v.slice(0, 12).map((x) => formatCell(k, x)).join(", ")}`);
      }
    } else if (isRec(v)) {
      const t = tableFromRows(k, [v]);
      if (t) tables.push(t);
    }
  }
  return { asOf: latest ? `for data through ${latest}` : "now", facts, tables };
}

export function modelCardNumbers(
  title: string,
  model: unknown,
  headline?: string | null,
  cap: number = CARD_NUMBERS_ROW_CAP,
): string {
  const { asOf, facts, tables } = projectModel(model);
  return renderCardNumbersBlock({ title, asOf, headline: headline ?? null, facts, tables }, cap);
}

// ── Answer cards (cardSpec.answer) and ask-added board tiles ──────────────────

interface AnswerLike {
  answer?: string;
  tableData?: Record<string, unknown>[] | null;
  chartData?: { label: string; value: number; values?: number[] }[] | null;
  chartSeries?: string[] | null;
  blocks?: unknown[];
}

function answerTables(a: AnswerLike | null | undefined, entityRow?: Record<string, unknown> | null): CardTable[] {
  const tables: CardTable[] = [];
  const rows = entityRow ? [entityRow] : Array.isArray(a?.tableData) ? a!.tableData! : [];
  if (rows.length && isRec(rows[0])) {
    const columns = Object.keys(rows[0]).filter((k) => !k.startsWith("_"));
    if (columns.length) {
      tables.push({
        label: "table",
        columns,
        rows: rows.map((r) => columns.map((c) => (r[c] === null || r[c] === undefined ? "—" : String(r[c])))),
      });
    }
  }
  if (!tables.length && Array.isArray(a?.chartData) && a!.chartData!.length) {
    // A multi-series chart (chartSeries + every point's `values`) reads one
    // column per series, not just the primary value — otherwise a "vs last
    // week" chart's own comparison column is invisible to the model reading
    // this block.
    const series = a?.chartSeries?.length ? a.chartSeries : null;
    const hasValues = series && a!.chartData!.every((p) => (p.values?.length ?? 0) === series.length);
    tables.push(
      hasValues
        ? {
            label: "chart points",
            columns: ["label", ...series!],
            rows: a!.chartData!.map((p) => [String(p.label), ...p.values!.map((v) => formatCell("value", v))]),
          }
        : {
            label: "chart points",
            columns: ["label", "value"],
            rows: a!.chartData!.map((p) => [String(p.label), formatCell("value", p.value)]),
          },
    );
  }
  for (const b of Array.isArray(a?.blocks) ? a!.blocks! : []) {
    if (!isRec(b)) continue;
    if (b["kind"] === "stats" && Array.isArray(b["stats"])) {
      const stats = (b["stats"] as unknown[]).filter(isRec);
      tables.push({
        label: "stats",
        columns: ["label", "value"],
        rows: stats.map((s) => [String(s["label"] ?? ""), String(s["value"] ?? "—")]),
      });
    } else if (b["kind"] === "table" && Array.isArray(b["rows"]) && (b["rows"] as unknown[]).every(isRec)) {
      const brows = b["rows"] as Rec[];
      const columns = brows[0] ? Object.keys(brows[0]) : [];
      if (columns.length) {
        tables.push({
          label: typeof b["title"] === "string" ? b["title"] : "table",
          columns,
          rows: brows.map((r) => columns.map((c) => (r[c] == null ? "—" : String(r[c])))),
        });
      }
    } else if (b["kind"] === "chart" && Array.isArray(b["data"])) {
      const pts = (b["data"] as unknown[]).filter(isRec);
      tables.push({
        label: typeof b["title"] === "string" ? b["title"] : "chart",
        columns: ["label", "value"],
        rows: pts.map((p) => [String(p["label"] ?? ""), formatCell("value", p["value"])]),
      });
    }
  }
  return tables;
}

/** kind:"answer" pulse card — exactly what AnswerCardPreview shows (chat parity). */
export function answerCardNumbers(title: string, cardSpec: unknown, cap: number = CARD_NUMBERS_ROW_CAP): string {
  const s = cardSpec as { answer?: AnswerLike; entityRow?: Record<string, unknown> | null } | null | undefined;
  const a = s?.answer;
  const tables = answerTables(a, s?.entityRow ?? null);
  const headline = typeof a?.answer === "string" && a.answer.trim() ? a.answer.trim().slice(0, HEADLINE_MAX) : null;
  if (!tables.length && !headline) return cardNumbersUnavailable(title, "the saved answer holds no table, chart or text");
  return renderCardNumbersBlock({ title, asOf: "as saved on the card", headline, tables }, cap);
}

/** An ask-added board tile — its stored answer is what the tile draws. */
export function tileAnswerNumbers(title: string, answer: unknown, cap: number = CARD_NUMBERS_ROW_CAP): string {
  return answerCardNumbers(title, { answer }, cap);
}

// ── WhatsApp variant (pulse-wa) ───────────────────────────────────────────────

interface WaVariantLike {
  title?: string;
  hero?: { label?: string; value?: string; deltaText?: string };
  secondary?: { label?: string; value?: string }[];
  rows?: { label?: string; value?: string; delta?: string }[];
}

export function waVariantNumbers(title: string, spec: unknown): string {
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    return cardNumbersUnavailable(title, "no WhatsApp layout has been saved for this card");
  }
  const v = spec as WaVariantLike;
  const tables: CardTable[] = [];
  const headline = v.hero
    ? `${v.hero.label ?? "hero"}: ${v.hero.value ?? "—"}${v.hero.deltaText ? ` (${v.hero.deltaText})` : ""}`
    : null;
  if (v.secondary?.length) {
    tables.push({
      label: "callouts",
      columns: ["label", "value"],
      rows: v.secondary.map((s) => [s.label ?? "", s.value ?? "—"]),
    });
  }
  if (v.rows?.length) {
    const hasDelta = v.rows.some((r) => r.delta);
    tables.push({
      label: "rows",
      columns: hasDelta ? ["label", "value", "delta"] : ["label", "value"],
      rows: v.rows.map((r) => (hasDelta ? [r.label ?? "", r.value ?? "—", r.delta ?? ""] : [r.label ?? "", r.value ?? "—"])),
    });
  }
  return renderCardNumbersBlock({ title: v.title ?? title, asOf: "in the saved WhatsApp layout", headline, tables });
}

// ── Resolution (I/O, injectable) ──────────────────────────────────────────────

export interface CardNumbersDeps {
  getPulse: typeof getPulse;
  getBoardDetail: typeof getBoardDetail;
  getBoardSpec: typeof getBoardSpec;
  resolveSources: typeof resolveSources;
  buildCardModel: typeof buildCardModel;
  buildCaption: typeof buildCaption;
  cardForRef: typeof cardForRef;
  /** One board's server scan — the open items with their card figures; null for a board with no scan. Injected in tests. */
  scanBoard?: (slug: string) => Promise<ScannedActionItem[] | null>;
}

/** The background pass's own scans (actions/background-pass.ts SCANNABLE_BOARDS). */
async function defaultScanBoard(slug: string): Promise<ScannedActionItem[] | null> {
  const { SCANNABLE_BOARDS } = await import("../actions/background-pass.js");
  const scan = SCANNABLE_BOARDS.find((b) => b.slug === slug);
  return scan ? scan.scan() : null;
}

/** A "What needs you today" tile (vizKind actions-today) is drawn from these scans. */
interface ActionsTileSpec {
  title: string;
  vizKind?: string;
  params?: Record<string, number | string>;
}

/**
 * "What needs you today" (founder, 24-Nov-2026): its figures are the cards'
 * own — ₹31.1k, down from ₹68.4k — read from the same server scan the
 * background pass runs, so Ask and the summaries quote the card's numbers
 * instead of re-deriving them over another window. Until now the tile read as
 * "card numbers unavailable", and only the cards' titles reached the model.
 */
async function actionsTileNumbers(tile: ActionsTileSpec, deps: CardNumbersDeps, cap?: number): Promise<string> {
  const scopes = String(tile.params?.boards ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const scanBoard = deps.scanBoard ?? defaultScanBoard;
  const scanned = await Promise.all(scopes.map((slug) => scanBoard(slug).catch(() => null)));
  if (scanned.every((x) => x === null)) {
    return cardNumbersUnavailable(tile.title, "this tile shows the board summary and the open items listed under OPEN ACTION ITEMS; it has no figures of its own");
  }
  const rows: string[][] = [];
  for (const it of scanned.flat()) {
    if (!it) continue;
    const figures = it.figures ?? [];
    if (!figures.length) rows.push([it.title, "—", "—"]);
    for (const f of figures) rows.push([it.title, f.label, f.value]);
  }
  if (!rows.length) return renderCardNumbersBlock({ title: tile.title, asOf: "after the last sync", headline: "No open items on this board.", tables: [] }, cap);
  return renderCardNumbersBlock(
    {
      title: tile.title,
      asOf: "after the last sync",
      headline: "Each open item's card, with the figures the card shows. These are the numbers to quote for an item; an investigation may measure a different window.",
      tables: [{ label: "cards", columns: ["card", "figure", "value"], rows }],
    },
    cap,
  );
}

let defaultDeps: Promise<CardNumbersDeps> | undefined;

/** The real stores and builders — loaded once, on first use (see the import note above). */
function loadDefaultDeps(): Promise<CardNumbersDeps> {
  defaultDeps ??= Promise.all([
    import("../pulse/pulse-store.js"),
    import("../boards/board-store.js"),
    import("../pulse/card-models.js"),
    import("../pulse/report-renderer.js"),
  ]).then(([pulseStore, boardStore, cardModels, reportRenderer]) => ({
    getPulse: pulseStore.getPulse,
    getBoardDetail: boardStore.getBoardDetail,
    getBoardSpec,
    resolveSources: cardModels.resolveSources,
    buildCardModel: cardModels.buildCardModel,
    buildCaption: reportRenderer.buildCaption,
    cardForRef,
  }));
  return defaultDeps;
}

interface RendererSpec {
  renderer?: unknown;
  source?: unknown;
  registryCardId?: unknown;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Registry / live card: the same `resolveSources` → `buildCardModel` the model endpoint runs. */
async function liveCardNumbers(
  title: string,
  spec: RendererSpec,
  deps: CardNumbersDeps,
  cap: number = CARD_NUMBERS_ROW_CAP,
): Promise<string> {
  if (typeof spec.renderer !== "string") {
    return cardNumbersUnavailable(title, "the card has no renderer in its card_spec, so no model can be built");
  }
  const source = Array.isArray(spec.source) ? (spec.source as CardSource[]) : [];
  if (!source.length) return cardNumbersUnavailable(title, `the card (renderer "${spec.renderer}") declares no sources`);
  try {
    const sources = await deps.resolveSources(source);
    const model = deps.buildCardModel(spec.renderer, sources);
    return modelCardNumbers(title, model, null, cap);
  } catch (err) {
    return cardNumbersUnavailable(title, `the card model could not be built — ${errorText(err)}`);
  }
}

/** Legacy report card (R-code, no renderer): the caption the send composes from the registry metrics. */
async function reportCardNumbers(title: string, reportType: string, deps: CardNumbersDeps): Promise<string> {
  const registryId = registryIdForReportType(reportType);
  if (!registryId) return cardNumbersUnavailable(title, `report type "${reportType}" is not in the registry`);
  try {
    const caption = await deps.buildCaption(registryId);
    return renderCardNumbersBlock({ title, asOf: "in the report's current caption", headline: caption, tables: [] });
  } catch (err) {
    return cardNumbersUnavailable(title, `the report could not be built — ${errorText(err)}`);
  }
}

async function pulseCardNumbers(
  kind: string,
  ref: string,
  label: string,
  deps: CardNumbersDeps,
): Promise<string> {
  const parsed = parsePulseCardRef(ref);
  if (!parsed) return cardNumbersUnavailable(label, "the card reference could not be read");
  const p = await deps.getPulse(parsed.pulseId);
  if (!p) return cardNumbersUnavailable(label, "its pulse could not be loaded");
  const card = p.cards.find((c) => c.id === parsed.cardId);
  if (!card) return cardNumbersUnavailable(label, `no card "${parsed.cardId}" on pulse "${p.name}"`);
  const spec = (card.cardSpec ?? {}) as RendererSpec & { waVariant?: { spec?: unknown } };

  if (kind === "pulse-wa") {
    return waVariantNumbers(card.title, spec.waVariant?.spec);
  }
  if (card.kind === "answer") return answerCardNumbers(card.title, card.cardSpec);
  if (typeof spec.renderer === "string") return liveCardNumbers(card.title, spec, deps);
  if (card.reportType) return reportCardNumbers(card.title, card.reportType, deps);
  return cardNumbersUnavailable(card.title, "the card has neither a renderer, a report type nor a saved answer");
}

async function tileNumbers(ref: string, label: string, deps: CardNumbersDeps): Promise<string> {
  const sep = ref.indexOf(":");
  if (sep <= 0) return cardNumbersUnavailable(label, "the tile reference could not be read");
  const slug = ref.slice(0, sep);
  const cardRef = ref.slice(sep + 1);

  // Built-in spec tile: the ref IS its key. It draws itself client-side from
  // the v3 endpoints; the server has a model for it only where a `tile:*`
  // renderer or a registry card is declared for that key (cardForRef).
  const specTile = deps.getBoardSpec(slug)?.tiles.find((t) => t.key === ref);
  if (specTile && (specTile as ActionsTileSpec).vizKind === "actions-today") return actionsTileNumbers(specTile as ActionsTileSpec, deps);
  if (specTile) {
    const own = deps.cardForRef(ref, "tile");
    const rs = (own.cardSpec ?? null) as RendererSpec | null;
    if (rs && typeof rs.renderer === "string" && Array.isArray(rs.source) && rs.source.length) {
      return liveCardNumbers(specTile.title, rs, deps);
    }
    return cardNumbersUnavailable(specTile.title, BUILTIN_TILE_NO_MODEL);
  }

  const b = await deps.getBoardDetail(slug);
  if (!b) return cardNumbersUnavailable(label, `board "${slug}" could not be loaded`);
  const card = b.cards?.find((c) => (c as { cardId?: string }).cardId === cardRef || c.id === cardRef) as
    | { title?: string; answer?: unknown }
    | undefined;
  if (!card) return cardNumbersUnavailable(label, `no tile "${cardRef}" on board "${b.title}"`);
  if (!card.answer) return cardNumbersUnavailable(card.title ?? label, "the tile has no stored answer to read numbers from");
  return tileAnswerNumbers(card.title ?? label, card.answer);
}

// ── Whole board (kind "board") ────────────────────────────────────────────────

/** Tiles a board block carries, and rows each tile may show — the prompt budget. */
export const BOARD_NUMBERS_TILE_CAP = 12;
export const BOARD_NUMBERS_ROWS_PER_TILE = 10;
export const BOARD_NUMBERS_HEADER = "BOARD NUMBERS";

const BUILTIN_TILE_NO_MODEL =
  "this built-in tile is drawn in the browser from the v3 endpoints and has no server-side card model yet";

/** Join per-tile blocks into the board block; pure so the assembly is testable. */
export function renderBoardNumbersBlock(boardTitle: string, tileBlocks: string[], omitted: number): string {
  const n = tileBlocks.length + omitted;
  return [
    `${BOARD_NUMBERS_HEADER} — board "${boardTitle}", ${n} tile${n === 1 ? "" : "s"} (each tile's own rendered figures follow; quote them as shown):`,
    ...tileBlocks,
    ...(omitted > 0 ? [`(+${omitted} more tile${omitted === 1 ? "" : "s"} not shown)`] : []),
  ].join("\n\n");
}

/**
 * Every tile's current numbers for a thread that starts from a board (3-Sep,
 * via the Pulse Studio session): built-in spec tiles first, in spec order,
 * then the Ask-added ones. Each tile is its own CARD NUMBERS block (capped
 * per tile) or its own "unavailable" line — a board is read tile by tile, so
 * one tile failing never hides the others.
 */
async function boardNumbers(slug: string, label: string, deps: CardNumbersDeps): Promise<string> {
  const b = await deps.getBoardDetail(slug);
  if (!b) return cardNumbersUnavailable(label, `board "${slug}" could not be loaded`);
  const spec = deps.getBoardSpec(b.slug ?? slug);

  const tiles: Array<() => Promise<string>> = [];
  for (const t of spec?.tiles ?? []) {
    tiles.push(async () => {
      if ((t as ActionsTileSpec).vizKind === "actions-today") return actionsTileNumbers(t as ActionsTileSpec, deps, BOARD_NUMBERS_ROWS_PER_TILE * 2);
      const own = deps.cardForRef(t.key, "tile");
      const rs = (own.cardSpec ?? null) as RendererSpec | null;
      if (rs && typeof rs.renderer === "string" && Array.isArray(rs.source) && rs.source.length) {
        return liveCardNumbers(t.title, rs, deps, BOARD_NUMBERS_ROWS_PER_TILE);
      }
      return cardNumbersUnavailable(t.title, BUILTIN_TILE_NO_MODEL);
    });
  }
  for (const c of b.cards ?? []) {
    const card = c as { cardId?: string; title?: string; answer?: unknown };
    if (!card.cardId) continue;
    const title = card.title ?? "untitled tile";
    tiles.push(async () =>
      card.answer
        ? tileAnswerNumbers(title, card.answer, BOARD_NUMBERS_ROWS_PER_TILE)
        : cardNumbersUnavailable(title, "the tile has no stored answer to read numbers from"),
    );
  }
  const shown = tiles.slice(0, BOARD_NUMBERS_TILE_CAP);
  const blocks = await Promise.all(
    shown.map((run) => run().catch((err: unknown) => cardNumbersUnavailable(label, errorText(err)))),
  );
  return renderBoardNumbersBlock(b.title, blocks, tiles.length - shown.length);
}

/**
 * The CARD NUMBERS block for a card-scoped context (pulse-card, pulse-wa,
 * tile) or the BOARD NUMBERS block for a whole-board context; undefined for
 * every other context kind. Never throws: any failure becomes an
 * "unavailable" line so the model is told, not left to assume.
 */
export async function resolveCardNumbers(
  ctx: MessageContext | null | undefined,
  injected?: CardNumbersDeps,
  /** The requesting user: a private board is invisible to getBoardDetail without its owner. */
  userId?: string,
): Promise<string | undefined> {
  if (!ctx?.kind || !ctx.ref) return undefined;
  const label = ctx.label ?? ctx.kind;
  try {
    const base = injected ?? (await loadDefaultDeps());
    const deps: CardNumbersDeps = userId
      ? { ...base, getBoardDetail: ((idOrSlug: string) => base.getBoardDetail(idOrSlug, userId)) as CardNumbersDeps["getBoardDetail"] }
      : base;
    if (isPulseCardKind(ctx.kind)) return await pulseCardNumbers(ctx.kind, ctx.ref, label, deps);
    if (ctx.kind === "tile") return await tileNumbers(ctx.ref, label, deps);
    if (ctx.kind === "board") return await boardNumbers(ctx.ref, label, deps);
    // "Actions across boards": the ledger's ranked list as a card — its rupees
    // are then figures the review gate lets the answer quote.
    if (ctx.kind === "actions") return await actionsNumbers(ctx.ref, label, deps);
    return undefined;
  } catch (err) {
    logger.warn({ err, ctx }, "ask: card numbers could not be resolved");
    return cardNumbersUnavailable(label, errorText(err));
  }
}
