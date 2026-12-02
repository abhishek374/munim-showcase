/**
 * Board summaries and the summary across boards (founder, 19-Nov-2026).
 *
 * Until now "What needs you today" on a board was the rule items that crossed
 * a threshold, and "Actions across boards" was those items from every board,
 * ranked. Nothing read a whole board, and a board whose numbers were all
 * normal said nothing. After each actions pass (so after each sync) this:
 *
 *   1. reads every visible board as Ask does (ask/board-index.ts readBoard:
 *      every tile's CARD NUMBERS and the board's open action items), and
 *      writes ONE summary per board with one LLM call: a point for every tile
 *      that has figures (severity fine when nothing is unusual), each open
 *      action item once, and the one thing to do this week;
 *   2. writes the summary across boards from those board summaries with one
 *      more call: every board appears, a thing two boards both say is said
 *      once with both boards named, the one thing to do overall.
 *
 * The essence of actions stays where it was (founder, 20-Nov-2026): a board's
 * rules find a metric outside its range, the root-cause engine investigates it,
 * and the item carries the verdict and the action. The summary only reads
 * those items. So, in code: a point with no flagged item behind it is at most
 * "worth_knowing" (no range check fired), and the summary's action is null
 * when no point carries an item — it is never an action the model made up
 * from the figures alone.
 *
 * Code checks what code can: every number in a summary must appear in the
 * text it was written from, or that line is dropped (the headline falls back
 * to the top point; an ungrounded action becomes null); and the coverage —
 * which tiles had figures, which the summary covered, which boards the
 * overall summary named — is computed and stored with each summary.
 *
 * Behind ACTIONS_BOARD_SUMMARY=on. Cost: one flex call per board plus one,
 * metered under source "actions-summary".
 */
import type { ServiceTier } from "@workspace/integrations-gemini-ai";
import { GEMINI_MODEL } from "../ask/config.js";
import { usageFromResponse, type LlmUsage } from "../ask/llm-usage.js";
import { logger } from "../../lib/logger.js";
import type { BoardIndexEntry } from "../ask/board-index.js";

export const ACTIONS_BOARD_SUMMARY = process.env.ACTIONS_BOARD_SUMMARY === "on";
export const SUMMARY_MODEL = process.env.ACTIONS_SUMMARY_MODEL ?? GEMINI_MODEL;
const SEVERITIES = ["act_today", "needs_look", "worth_knowing", "fine"] as const;
export type SummarySeverity = (typeof SEVERITIES)[number];
const SEVERITY_RANK: Record<SummarySeverity, number> = { act_today: 0, needs_look: 1, worth_knowing: 2, fine: 3 };
export const OVERALL_SCOPE = "*";
const MAX_OVERALL_POINTS = 8;

export interface SummaryPoint {
  /** Board summary: the tile title. Overall summary: the board title. */
  about: string;
  severity: SummarySeverity;
  text: string;
  /**
   * The open action items this point covers, so the app can open them from it.
   * Board summary: item ids on that board. Overall: "boardSlug|itemId". Only
   * ids present in the input survive (validateSummary).
   */
  items: string[];
}

export interface BoardSummary {
  slug: string;
  title: string;
  status: "ok" | "no_figures" | "failed";
  headline: string;
  points: SummaryPoint[];
  action: string | null;
  coverage: { tilesWithFigures: string[]; tilesCovered: string[]; tilesUnavailable: string[]; openItems: number; droppedUngrounded: number };
  dataVersion: string | null;
  at: string;
}

export interface OverallSummary {
  status: "ok" | "failed";
  headline: string;
  points: SummaryPoint[];
  action: string | null;
  coverage: { boards: string[]; boardsNamed: string[]; droppedUngrounded: number };
  dataVersion: string | null;
  at: string;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/** Each tile in a board read and whether it had figures (card-numbers.ts block headers). */
export function tileStatusesOf(readText: string): { withFigures: string[]; unavailable: string[] } {
  const withFigures: string[] = [];
  const unavailable: string[] = [];
  const re = /CARD NUMBERS[^\n]*? card "([^"]*)":([^\n]*)/g;
  for (const m of readText.matchAll(re)) {
    const title = (m[1] ?? "").trim() || "(untitled tile)";
    if (/card numbers unavailable/i.test(m[2] ?? "")) unavailable.push(title);
    else withFigures.push(title);
  }
  return { withFigures, unavailable };
}

/** The item ids a read tags ("[item <id>]", actions/ask-context.ts actionLinesForBoard). */
export function itemIdsOf(readText: string): string[] {
  return [...readText.matchAll(/\[item ([^\]]+)\]/g)].map((m) => m[1]!.trim());
}

/** How many open action items the read lists ("OPEN ACTION ITEMS on … (N, …"). */
export function openItemsOf(readText: string): number {
  const m = /OPEN ACTION ITEMS on "[^"]*" \((\d+),/.exec(readText);
  return m ? Number(m[1]) : 0;
}

const NUM = /\d[\d,]*(?:\.\d+)?/g;
// Commas only: "1.0" must not match a count of "1" (figures are copied verbatim, decimals included).
const canon = (s: string): string => s.replace(/,/g, "");

/** Every number in `text` appears in `source` (commas ignored). Small counts (≤ 12) and years pass. */
export function grounded(text: string, source: string): boolean {
  const have = new Set((source.match(NUM) ?? []).map(canon));
  for (const raw of text.match(NUM) ?? []) {
    const n = canon(raw);
    if (have.has(n)) continue;
    const v = Number(n);
    // A whole count ("3 tiles") or a year; never a decimal figure like "1.0L".
    if (!raw.includes(".") && Number.isInteger(v) && (v <= 12 || (v >= 2020 && v <= 2035))) continue;
    return false;
  }
  return true;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);

/** Parse and ground a model summary against its source text. */
export function validateSummary(
  raw: unknown,
  source: string,
  aboutKey: "tile" | "board",
  /** The item ids a point may name; anything else is dropped from the point. */
  knownItems: string[] = [],
): { headline: string; points: SummaryPoint[]; action: string | null; dropped: number } | null {
  const known = new Set(knownItems);
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  let dropped = 0;
  const points: SummaryPoint[] = [];
  for (const p of Array.isArray(r["points"]) ? r["points"] : []) {
    if (!p || typeof p !== "object") continue;
    const q = p as Record<string, unknown>;
    const about = str(q[aboutKey]);
    const text = str(q["text"]);
    const severity = SEVERITIES.find((s) => s === q["severity"]);
    if (!about || !text || !severity) continue;
    if (!grounded(text, source)) {
      dropped++;
      continue;
    }
    const items = [...new Set((Array.isArray(q["items"]) ? q["items"] : []).map((x) => String(x).trim()).filter((x) => known.has(x)))];
    // Only a flagged item (a metric outside its range) is something to act on.
    const capped = items.length || SEVERITY_RANK[severity] >= SEVERITY_RANK.worth_knowing ? severity : "worth_knowing";
    points.push({ about, severity: capped, text, items });
  }
  points.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  let headline = str(r["headline"]);
  if (headline && !grounded(headline, source)) {
    dropped++;
    headline = null;
  }
  let action = str(r["action"]);
  if (action && !grounded(action, source)) {
    dropped++;
    action = null;
  }
  if (!points.length && !headline) return null;
  // No flagged item, nothing to do: an action only ever comes from an item.
  if (!points.some((p) => p.items.length)) action = null;
  return { headline: headline ?? points[0]!.text, points, action, dropped };
}

/** The text a board summary is grounded on and the overall call reads. */
export function boardSummaryText(s: BoardSummary): string {
  return [
    `BOARD "${s.title}" (${s.status}): ${s.headline}`,
    ...s.points.map((p) => `- [${p.severity}] ${p.about}: ${p.text}${p.items.length ? ` {items: ${p.items.map((i) => `${s.slug}|${i}`).join(", ")}}` : ""}`),
    `Action: ${s.action ?? "none"}`,
  ].join("\n");
}

/** Every "slug|itemId" the board summaries carry — what an overall point may name. */
export function overallItemsOf(boards: BoardSummary[]): string[] {
  return boards.flatMap((b) => b.points.flatMap((p) => p.items.map((i) => `${b.slug}|${i}`)));
}

/**
 * The plain-language block of docs/ACTIONS-RENDERING-GUIDELINES.md §0.6
 * (founder, 24-Nov-2026), shared by every prompt that writes card or summary
 * text so the summaries read like the cards. Change the doc first.
 */
export const PLAIN_LANGUAGE_RULES = `Write for a store owner on a phone who has not seen the board. Plain words, short sentences, one idea per sentence, active voice.
Order: what happened (the thing, then what happened to it) → the numbers (now, then before, one time window) → what it likely means → one thing to do.
Name products by their short name plus SKU number ("Batman #4380").
Never use: velocity, band, forecast band, interval, baseline, deviation, anomaly, cohort, contribution, swing, premise, "sales-at-risk", "mover". Say what moved and by how much instead.
Every number has its comparison next to it ("₹31.1k, down from ₹68.4k").
Say "may" for anything that is not measured. If something was not tested, say "could not tell".
Never call a large fall "normal" unless the figures you were given say it is normal.`;

/**
 * Founder, 24-Nov-2026: a board tile read one forecast three times (headline,
 * point, card). Every open item is drawn in full as its own card under the
 * summary, so the summary never restates one (ACTIONS-RENDERING-GUIDELINES.md
 * §0.8). Simulated on 23-Nov inputs: every board repeated its cards without
 * this rule, none with it.
 */
export const NO_REPEAT_RULES = `NEVER RESTATE A CARD. Every open action item is shown in full, as its own card, right under your summary. So:
- Never write a point about an open action item, and never copy its title or figures into the headline or a point. You may name the single most important item in the headline in a few words ("1 thing needs a look: Batman #4380").
- The headline is a one-line verdict: how many things need the owner and which matters most, or that nothing does. Do not repeat the headline's fact in a point.
- Points are only for tile figures that no card shows. Never write a point that only says nothing needs attention. If there is nothing beyond the cards, return no points.
- The tile "What needs you today" lists each card's own figures. Use them to get an item's numbers right (they are the numbers the owner sees on the card), never as a point of their own. If an item's investigation measured a different window, the card's figures win.`;

export const BOARD_SUMMARY_SYSTEM = `You write the action summary for ONE board of a D2C store's analytics app, for the store owner, after each data sync. You get every tile's current figures (one CARD NUMBERS block per tile, the tile's title in quotes) and the board's OPEN ACTION ITEMS.

Return JSON only: {"headline": string, "points": [{"tile": "<tile title exactly as given>", "severity": "act_today" | "needs_look" | "worth_knowing" | "fine", "text": string, "items": ["<id from an [item …] tag>"]}], "action": string | null}

Rules:
- One point for EVERY tile that has figures, except "What needs you today" (its figures are the cards'); skip tiles marked unavailable. A tile with nothing unusual still gets one short point with severity "fine".
- What matters: a move against the tile's own comparison (forecast, target, last week, last month, baseline), a decline, a concentration, a gap, an open action item.
- Open action items are shown as cards under your summary: never write a point about one (see NEVER RESTATE A CARD below). Every point has "items": [].
- Write for the owner: never a raw field name (delta7Pct, vsFcst, dayTarget, d5, gapToTarget); say "vs the last 7 days", "vs forecast", "day target", "by day 5", "short of target".
- When you weigh which item matters most for the headline: an item marked "(investigated: not-an-anomaly …)" was checked and is normal for it, so it never leads; an item marked "(investigated: untested …)" could NOT be checked (too little history) and is never called normal.
- Copy every number exactly as written in the input. Never compute, round or combine figures. Name no cause the input does not state.
- headline: one sentence, the verdict for this board now (see NEVER RESTATE A CARD).
- Only an open action item is something to act on: a metric the board's rules found outside its range, investigated. A tile move with no open item behind it is "worth_knowing" or "fine", never "needs_look" or "act_today".
- action: always null. Each card shows its own action.
- At most 30 words a point, no markdown.

${NO_REPEAT_RULES}

How to write every headline, point and action:
${PLAIN_LANGUAGE_RULES}`;

export const OVERALL_SUMMARY_SYSTEM = `You write the summary of "Actions across boards" for a D2C store owner: every board read together after each data sync. You get each board's summary (its headline, its points with a severity, its action).

Return JSON only: {"headline": string, "points": [{"board": "<board title exactly as given>", "severity": "act_today" | "needs_look" | "worth_knowing" | "fine", "text": string, "items": ["<slug|id from a {items: …} list>"]}], "action": string | null}

Rules:
- A board appears in a point only when it has tile figures worth the owner's attention; never write a point that only says a board has nothing to report.
- Order by severity (act_today first), then by the size of the figure at stake.
- When two boards say the same thing (the same product, category or figure), say it once, in one point, and name both boards in the text.
- At most ${MAX_OVERALL_POINTS} points. Copy every number exactly from the input; never compute a new one.
- A point built from board points that list {items: …} carries those same ids in its "items"; every such id appears in exactly one point.
- Write for the owner: never a raw field name (delta7Pct, vsFcst, dayTarget); plain words.
- headline: one sentence on how the business stands overall, naming the one thing that most needs the owner (or saying plainly that nothing does). action: the most important board action given in the input (an "Action:" line), or null when every board's action is none. Never an action of your own.
- A board point that says Munim "could not tell" stays "could not tell": never turn it into "normal" or "within range".
- At most 30 words a point, no markdown.

${NO_REPEAT_RULES}

How to write the headline, every point and the action:
${PLAIN_LANGUAGE_RULES}`;

// ── The model call ──────────────────────────────────────────────────────────

export type Generate = (system: string, user: string, label: string) => Promise<string>;

async function recordUsage(label: string, call: LlmUsage | undefined, ms: number, failure?: unknown): Promise<void> {
  try {
    const { recordLlmCall } = await import("../ask/llm-usage-ledger.js");
    await recordLlmCall(label, call, { source: "actions-summary", totalMs: ms }, failure);
  } catch (err) {
    logger.warn({ err, label }, "actions-summary: usage ledger write failed");
  }
}

/** The real call: background, nobody waiting — Flex, JSON, temperature 0, bounded thinking (holistic-scan.ts). */
export const geminiGenerate: Generate = async (system, user, label) => {
  try {
    return await generateOnce(system, user, label, "flex");
  } catch (err) {
    // One retry, on the standard tier: a dropped connection or a busy Flex
    // (local run 19-Nov: the overall call failed twice on Flex). A second
    // failure is the board's.
    logger.warn({ err, label }, "actions-summary: model call failed — retrying once on the standard tier");
    return generateOnce(system, user, label, "standard");
  }
};

async function generateOnce(system: string, user: string, label: string, tier: "flex" | "standard"): Promise<string> {
  const started = performance.now();
  const { ai } = await import("@workspace/integrations-gemini-ai");
  try {
    const response = await ai.models.generateContent({
      model: SUMMARY_MODEL,
      contents: [{ role: "user", parts: [{ text: user }] }],
      config: {
        serviceTier: tier as ServiceTier,
        systemInstruction: system,
        responseMimeType: "application/json",
        temperature: 0,
        thinkingConfig: { thinkingBudget: 1024 },
        maxOutputTokens: 4096,
      },
    });
    void recordUsage(label, usageFromResponse("actions-summary", SUMMARY_MODEL, response), performance.now() - started);
    return response.text ?? "";
  } catch (err) {
    void recordUsage(label, undefined, performance.now() - started, err);
    throw err;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return null;
  }
}

// ── One board, then all boards ──────────────────────────────────────────────

export interface SummaryDeps {
  generate: Generate;
  /** One board's read (ask/board-index.ts readBoard). */
  read: (entry: BoardIndexEntry) => Promise<string>;
  /** Every visible board, with or without readable tiles. */
  boards: () => Promise<BoardIndexEntry[]>;
  save: (scope: string, slug: string, summary: BoardSummary | OverallSummary, dataVersion: string | null) => Promise<void>;
  now?: () => Date;
}

export async function summarizeBoard(entry: BoardIndexEntry, dataVersion: string | null, deps: SummaryDeps): Promise<BoardSummary> {
  const at = (deps.now?.() ?? new Date()).toISOString();
  const read = await deps.read(entry);
  const tiles = tileStatusesOf(read);
  const openItems = openItemsOf(read);
  const base = { slug: entry.slug, title: entry.title, dataVersion, at };
  const cov = (covered: string[], dropped: number) => ({ tilesWithFigures: tiles.withFigures, tilesCovered: covered, tilesUnavailable: tiles.unavailable, openItems, droppedUngrounded: dropped });
  if (!tiles.withFigures.length && !openItems) {
    return { ...base, status: "no_figures", headline: `No figures on ${entry.title} yet: none of its tiles has a server-side model.`, points: [], action: null, coverage: cov([], 0) };
  }
  try {
    const text = await deps.generate(BOARD_SUMMARY_SYSTEM, `Board: ${entry.title}${entry.description ? ` (${entry.description})` : ""}.\n\n${read}`, `board summary · ${entry.title}`);
    const v = validateSummary(parseJson(text), read, "tile", itemIdsOf(read));
    if (!v) throw new Error("no usable summary in the response");
    const wanted = new Set(tiles.withFigures.map((t) => t.toLowerCase()));
    const covered = [...new Set(v.points.map((p) => p.about).filter((t) => wanted.has(t.toLowerCase())))];
    return { ...base, status: "ok", headline: v.headline, points: v.points, action: v.action, coverage: cov(covered, v.dropped) };
  } catch (err) {
    logger.warn({ err, board: entry.slug }, "actions-summary: board summary failed");
    return { ...base, status: "failed", headline: `The summary for ${entry.title} could not be written this pass.`, points: [], action: null, coverage: cov([], 0) };
  }
}

export async function summarizeOverall(boards: BoardSummary[], dataVersion: string | null, deps: Pick<SummaryDeps, "generate" | "now">): Promise<OverallSummary> {
  const at = (deps.now?.() ?? new Date()).toISOString();
  const titles = boards.map((b) => b.title);
  const source = boards.map(boardSummaryText).join("\n\n");
  const named = (points: SummaryPoint[]): string[] =>
    titles.filter((t) => points.some((p) => p.about.toLowerCase() === t.toLowerCase() || p.text.toLowerCase().includes(t.toLowerCase())));
  try {
    const text = await deps.generate(OVERALL_SUMMARY_SYSTEM, source, "actions across boards summary");
    const v = validateSummary(parseJson(text), source, "board", overallItemsOf(boards));
    if (!v) throw new Error("no usable summary in the response");
    const points = v.points.slice(0, MAX_OVERALL_POINTS);
    return { status: "ok", headline: v.headline, points, action: v.action, coverage: { boards: titles, boardsNamed: named(points), droppedUngrounded: v.dropped }, dataVersion, at };
  } catch (err) {
    logger.warn({ err }, "actions-summary: overall summary failed");
    return { status: "failed", headline: "The summary across boards could not be written this pass.", points: [], action: null, coverage: { boards: titles, boardsNamed: [], droppedUngrounded: 0 }, dataVersion, at };
  }
}

/** Every board, then the overall summary; each saved as it lands. Never throws. */
export async function runBoardSummaries(dataVersion: string | null, injected?: SummaryDeps): Promise<{ boards: BoardSummary[]; overall: OverallSummary | null }> {
  try {
    const deps = injected ?? (await defaultDeps());
    const entries = await deps.boards();
    const boards = await Promise.all(
      entries.map(async (e) => {
        const s = await summarizeBoard(e, dataVersion, deps);
        await deps.save(e.slug, e.slug, s, dataVersion).catch((err: unknown) => logger.warn({ err, board: e.slug }, "actions-summary: save failed"));
        return s;
      }),
    );
    const usable = boards.filter((b) => b.status !== "failed");
    const overall = usable.length ? await summarizeOverall(usable, dataVersion, deps) : null;
    if (overall) await deps.save(OVERALL_SCOPE, OVERALL_SCOPE, overall, dataVersion).catch((err: unknown) => logger.warn({ err }, "actions-summary: overall save failed"));
    logger.info(
      { dataVersion, boards: boards.map((b) => ({ slug: b.slug, status: b.status, tiles: `${b.coverage.tilesCovered.length}/${b.coverage.tilesWithFigures.length}` })), overall: overall ? `${overall.coverage.boardsNamed.length}/${overall.coverage.boards.length} boards` : null },
      "actions-summary: complete",
    );
    return { boards, overall };
  } catch (err) {
    logger.warn({ err }, "actions-summary: run failed");
    return { boards: [], overall: null };
  }
}

// ── Storage (runtime DDL, like materializations/schema.ts) ──────────────────

let schemaReady: Promise<void> | undefined;

async function ensureSummarySchema(): Promise<void> {
  schemaReady ??= (async () => {
    const { pool } = await import("@workspace/db");
    await pool.query(`CREATE TABLE IF NOT EXISTS "action_board_summary" (
      "scope_key" text PRIMARY KEY,
      "board_slug" text NOT NULL,
      "data_version" text,
      "summary" jsonb NOT NULL,
      "updated_at" timestamp with time zone NOT NULL DEFAULT now()
    )`);
  })().catch((err: unknown) => {
    schemaReady = undefined;
    throw err;
  });
  return schemaReady;
}

/** The brand namespace every actions key carries (insight-ledger.ts nsKey). */
async function scopeKey(slug: string): Promise<string> {
  const { snapshotKeyPrefix } = await import("../materializations/board-catalog.js");
  return `${snapshotKeyPrefix()}summary:${slug}`;
}

async function saveSummary(_scope: string, slug: string, summary: BoardSummary | OverallSummary, dataVersion: string | null): Promise<void> {
  await ensureSummarySchema();
  const { pool } = await import("@workspace/db");
  await pool.query(
    `INSERT INTO "action_board_summary" ("scope_key", "board_slug", "data_version", "summary", "updated_at")
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT ("scope_key") DO UPDATE SET "data_version" = EXCLUDED."data_version", "summary" = EXCLUDED."summary", "updated_at" = now()`,
    [await scopeKey(slug), slug, dataVersion, JSON.stringify(summary)],
  );
}

/** The stored summaries for this brand: the overall one and one per board. */
export async function listSummaries(): Promise<{ overall: OverallSummary | null; boards: BoardSummary[] }> {
  await ensureSummarySchema();
  const { pool } = await import("@workspace/db");
  const prefix = await scopeKey("");
  const { rows } = await pool.query<{ board_slug: string; summary: unknown }>(
    `SELECT "board_slug", "summary" FROM "action_board_summary" WHERE left("scope_key", ${prefix.length}) = $1`,
    [prefix],
  );
  const overall = (rows.find((r) => r.board_slug === OVERALL_SCOPE)?.summary ?? null) as OverallSummary | null;
  const boards = rows.filter((r) => r.board_slug !== OVERALL_SCOPE).map((r) => r.summary as BoardSummary);
  return { overall, boards };
}

/** One board's stored summary, or null. Never throws. */
export async function boardSummaryFor(slug: string): Promise<BoardSummary | null> {
  try {
    return (await listSummaries()).boards.find((b) => b.slug === slug) ?? null;
  } catch {
    return null;
  }
}

async function defaultDeps(): Promise<SummaryDeps> {
  const [index, store, caps] = await Promise.all([
    import("../ask/board-index.js"),
    import("../boards/board-store.js"),
    import("../boards/board-capabilities.js"),
  ]);
  return {
    generate: geminiGenerate,
    // The bare read (figures + open items), never an earlier summary.
    read: (entry) => index.readBoard(entry, undefined, { withSummary: false }),
    // Every visible board, readable tiles or not: a board with none is recorded as "no figures".
    boards: async () =>
      (await store.listBoards({})).boards
        .filter((b) => caps.isBoardVisible(b.slug))
        .map((b) => ({ slug: b.slug, title: b.title, description: b.description ?? "", tiles: [] })),
    save: saveSummary,
  };
}
