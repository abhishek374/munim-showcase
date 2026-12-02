/**
 * Fixes 3 and 5 of the PilotStore Ask root-cause trace (6-Oct-2026,
 * d2c "Claude outputs/ask-root-cause/readout.md", RC3 and RC4).
 *
 * FIX 3 — ASK_EVIDENCE_CLOSE: the closing step comes from the executed record.
 *   The answer prompt used to require an owner action on every answer ("THE
 *   CLOSE — never optional"). With no lever data gathered the model filled it
 *   from the brand's DRAFT business context (bundles, festive occasions,
 *   GoKwik) or invented one (homepage banners, "around day 10"): 11 of the 12
 *   hallucination defects and 8 context-leak defects were closing advice.
 *   Now code decides, from the executed record only (lever readings, ranked
 *   rows grouped by a promotable dimension, any breakdown at all), whether a
 *   close has evidence, and builds it from those figures:
 *     lever      → leverClose (the RCA lever reading, in the block's figures)
 *     rows       → the push sentence over the top rows (groundedClose)
 *     follow-up  → a breakdown that is not merchandise: the answer's own first
 *                  follow-up, asked as "Next, ask: …"
 *     none       → no close: the answer ends on its figures.
 *   B8 (7-Oct-2026, J18): when the router's reading says the question asks
 *   what to do (asksAction), the code-built answer table's ranked rows of an
 *   entity the owner can act on are evidence too (a custom formula's, and a
 *   "lowest" ranking's, worded "look into"), the prompt makes the close
 *   required, and finalize adds it when the shipped answer has no action.
 *   The prompt carries that decision as a fact. Whether a sentence the model
 *   still writes is supported is NOT judged here (founder principle, 6-Oct:
 *   meaning is judged by Jev rules in ask-rulebook.v1.json — advice_missing_data,
 *   invented_specifics, generic_next_step).
 *
 * FIX 5 — ASK_CONTEXT_HYGIENE: the answer prompt holds one consistent context,
 *   in the owner's words.
 *   - The brand's business_context.md lines tagged [inferred] (a reading, not
 *     verified — the owner-priority bullets are all [inferred]) stay out of the
 *     ANSWER prompt; the planner keeps them.
 *   - One description of channels: every order in the data is the one Shopify
 *     store; sales channels (Online Store checkout, GoKwik checkout, …) are
 *     parts of it, never stores. The snapshot heading no longer calls the
 *     whole business "the online store".
 *   - Table, column and metric ids stay out of the answer prompt: the semantic
 *     block, the gathered labels and the contract name metrics by display name.
 *   All of it is context construction: material is removed or relabelled in
 *   the prompt; no text is judged.
 *
 * Both flags act in brand mode only (a brand folder is loaded); the legacy
 * demo prompt is byte-identical. Read per call so a test (or a per-request
 * brand) sees the current value.
 */
import { getBrand } from "../../lib/brand-profile.js";
import type { BrandCapabilities } from "@workspace/board-grammar";
import { groundedClose, isPromotableDimension, leverClose } from "./capability-honesty.js";
import { NOT_CAPTURED, SEMANTIC_LAYER, metricKeyDisplayName } from "./semantic-layer/schema.js";
import type { MetricResult } from "./metric-tool.js";
import type { LeverReading } from "./rca-engine.js";
import type { AnswerTable } from "./answer-table.js";

/** ₹1,584 / ₹1,584.5 — as the answer table writes a rupee cell (local: reading-lines imports would close a module cycle). */
const rupees = (n: number) => `₹${Number.isInteger(n) ? n.toLocaleString("en-IN") : n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

type Caps = BrandCapabilities | null;

/** Fix 3: the close is built from the executed record (dev on, prod off). */
export function evidenceCloseOn(): boolean {
  return process.env["ASK_EVIDENCE_CLOSE"] === "on" && !!getBrand();
}

/** Fix 5: the answer prompt drops [inferred] context, internal names and the store/channel contradiction (dev on, prod off). */
export function contextHygieneOn(): boolean {
  return process.env["ASK_CONTEXT_HYGIENE"] === "on" && !!getBrand();
}

// ── Fix 3: does the close have evidence? ─────────────────────────────────────

/** A time axis is not an entity a close can name (same test as metric-tool's TIME_DIMENSION). */
const TIME_DIMENSION = /(^|_)(date|day|week|month|hour|period|year)(_|$)|_at$|^week_ending$/;

export type CloseEvidenceKind = "lever" | "rows" | "follow-up" | "none";

export interface CloseEvidence {
  kind: CloseEvidenceKind;
  /** The code-built close for "lever" and "rows"; null otherwise. */
  close: string | null;
  /** What the decision rests on, for the trace and the tests. */
  basis: string;
}

/** The one non-time dimension of an executed breakdown, or null. */
function entityDimensionOf(r: MetricResult): string | null {
  if (r.call.dimension?.length) {
    const dims = r.call.dimension.filter((d) => !TIME_DIMENSION.test(d));
    return dims.length === 1 ? dims[0]! : null;
  }
  // A custom formula (derived query) groups inside its own steps: its key is
  // the one text column every output row carries.
  if (!r.call.derived || !r.series?.length) return null;
  const keys = Object.keys(r.series[0]!).filter(
    (k) => !k.startsWith("_") && !TIME_DIMENSION.test(k) && r.series!.every((row) => typeof row[k] === "string"),
  );
  return keys.length === 1 ? keys[0]! : null;
}

function measureName(r: MetricResult): string {
  if (r.call.metric) return metricKeyDisplayName(`${r.call.table}.${r.call.metric}`) ?? r.call.metric.replace(/_/g, " ");
  return "value";
}

/**
 * Whether the answer's close has evidence, decided from the executed record
 * only — the investigation's lever readings and the gathered results' shape
 * (status, rows, the dimension they are grouped by, the asked direction).
 * Never from the answer's words.
 */
export function closeEvidence(
  gathered: MetricResult[] | null | undefined,
  investigation: { levers?: LeverReading[] } | null | undefined,
  caps: Caps,
  /** B8 (J18): the question asks what to do (router reading asksAction) and the code-built answer table, when there is one. */
  asked?: { asksAction?: boolean; table?: AnswerTable | null },
): CloseEvidence {
  const lever = leverClose(investigation?.levers);
  if (lever) return { kind: "lever", close: lever, basis: "an RCA lever reading" };
  // B8 (J18): asked what to do, the built table's ranked rows of a promotable entity are the evidence —
  // a custom formula's or a "lowest" ranking's too, each in its own direction's words.
  if (asked?.asksAction && asked.table) {
    const close = tableClose(asked.table, caps);
    if (close) return { kind: "rows", close, basis: `the ranked ${asked.table.noun} of the answer table, ${asked.table.directionWords}` };
  }
  const ok = (gathered ?? []).filter((r) => r.status === "ok" && Array.isArray(r.series) && r.series.length >= 2 && entityDimensionOf(r));
  for (const r of ok) {
    const dim = entityDimensionOf(r)!;
    // A "lowest" ranking is not a list of things to push, and a custom formula's
    // rows have no one registered measure to rank them by: both get a follow-up.
    if (!r.call.metric || !isPromotableDimension(dim) || r.rankDir === "asc") continue;
    const measure = measureName(r);
    const rows = r.series!
      .filter((row) => typeof row["value"] === "number" && row[dim] != null && String(row[dim]).trim())
      .map((row) => ({ [dim]: String(row[dim]), [measure]: row["value"] as number }));
    if (rows.length < 2) continue;
    const close = groundedClose({ tableData: rows as never, chartData: null, chartSeries: undefined, answer: "", followUps: [] }, caps);
    // groundedClose falls back to a follow-up or neutral step when the push
    // names data the brand lacks; only its push sentence is a rows close.
    if (close.startsWith("This week, push")) return { kind: "rows", close, basis: `ranked rows of ${measure} by ${dim.replace(/_/g, " ")}` };
  }
  if (ok.length) return { kind: "follow-up", close: null, basis: `a breakdown by ${entityDimensionOf(ok[0]!)!.replace(/_/g, " ")}` };
  return { kind: "none", close: null, basis: "no lever reading and no breakdown was executed" };
}

const NUMBER_WORDS = ["", "", "two", "three"];
const joinList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));

/** A ranked row's figure as the table states it: "0% of 35 customers", "₹1,584". */
function rowFigure(t: AnswerTable, row: { label: string; value: number; base: number | null }): string {
  const u = t.measure.unit.trim();
  const v = /^(₹|inr|rs\.?)$/i.test(u) ? rupees(row.value) : u === "%" ? `${Math.round(row.value * 100) / 100}%` : `${Math.round(row.value * 100) / 100}${/^[a-z]+$/i.test(u) ? ` ${u}` : ""}`;
  return t.base && row.base !== null ? `${v} of ${Math.round(row.base).toLocaleString("en-IN")} ${t.base.what}` : v;
}

/**
 * B8 (J18): the close over the built answer table's first ranked rows, in the
 * asked direction — the top rows are pushed, the lowest rows are looked into,
 * each with its figure from the table. Null when the rows are not an entity
 * an owner can act on (a day, a channel …) or there are fewer than two.
 */
export function tableClose(t: AnswerTable, caps: Caps): string | null {
  if (!isPromotableDimension(t.labelKey)) return null;
  const rows = t.facts.ranking.slice(0, 3);
  if (rows.length < 2) return null;
  const what = t.measure.name.replace(/\s*\([^)]*\)\s*$/, "").replace(/\s*%$/, "").toLowerCase();
  const n = NUMBER_WORDS[rows.length]!;
  const close =
    t.direction === "asc"
      ? `This week, look into ${joinList(rows.map((r) => `${r.label} (${rowFigure(t, r)})`))}, the lowest ${n} ${t.noun} by ${what} here.`
      : `This week, push ${joinList(rows.map((r) => r.label))}, the top ${n} ${t.noun} by ${what} here.`;
  // the push form goes through groundedClose's own capability check (a push naming data the brand lacks is no close)
  if (t.direction !== "asc") {
    const probe = groundedClose({ tableData: rows.map((r) => ({ [t.labelKey]: r.label, [what]: r.value })) as never, chartData: null, chartSeries: undefined, answer: "", followUps: [] }, caps);
    if (!probe.startsWith("This week, push")) return null;
  }
  return close;
}

/**
 * B8 (J18): finalize's guarantee. The question asked what to do and the
 * executed record supports an action (a lever reading or ranked rows), but
 * the shipped answer has no action sentence: the code-built close is added.
 */
export function askedActionClose(answer: string, ev: CloseEvidence, asksAction: boolean | undefined, hasAction: (text: string) => boolean): string | null {
  if (!asksAction || !ev.close || (ev.kind !== "lever" && ev.kind !== "rows")) return null;
  if (answer.includes(ev.close) || hasAction(answer)) return null;
  return ev.close;
}

/** Rule 19 of the answer prompt under ASK_EVIDENCE_CLOSE: head (before the cause clause). */
export const EVIDENCE_CLOSE_HEAD = `19. THE CLOSE — optional. Whether this answer ends with a next step is decided in CODE from the
    executed record and stated in the CLOSE line at the end of GATHERED REAL DATA; follow it.
    The BUSINESS CONTEXT is background about who the business is: never evidence for a cause, a
    share or a rupee figure, never the source of an action, and never a reason to add a claim the
    question did not ask about.`;

/** Rule 19 under ASK_EVIDENCE_CLOSE: tail (after the cause clause). */
export const EVIDENCE_CLOSE_TAIL = `    (b) ACTION: only as the CLOSE line allows. An action of your own must name a figure the answer
        already states and the row it belongs to — never a channel, campaign, banner, bundle,
        discount, occasion or timing the gathered data does not hold. With no evidence, write none:
        a figure-only answer is complete.
    (c) No new numbers in the close.`;

/**
 * The CLOSE line of the answer prompt's per-question tail: the decision
 * above, stated as a fact the model writes from. "" when the flag is off.
 */
export function closeEvidenceBlock(ev: CloseEvidence, asksAction = false): string {
  switch (ev.kind) {
    case "lever":
    case "rows":
      if (asksAction) {
        // B8 (J18): the question asks what to do and the record supports an action — never decline it
        return `CLOSE (decided in code from the executed record — ${ev.basis}): the question asks what to do, and these rows support an action. End "answer" with this sentence, verbatim: "${ev.close}" — or with ONE sentence of your own instead that names the same rows and a figure the answer already states. Never say an action or recommendation cannot be given.`;
      }
      return `CLOSE (decided in code from the executed record — ${ev.basis}): end "answer" with this sentence, verbatim: "${ev.close}" — or with ONE sentence of your own instead that names a figure the answer already states. Nothing else after the figures.`;
    case "follow-up":
      return `CLOSE (decided in code from the executed record — ${ev.basis}, not something to push): end "answer" with your first followUps question, written as: Next, ask: "<that question>". No other action or recommendation.`;
    default:
      return `CLOSE (decided in code from the executed record — ${ev.basis}): there is no evidence for an action here. End "answer" on the figures: no action, recommendation, next step or follow-up sentence in "answer" (the followUps field still carries two).`;
  }
}

/**
 * The close code puts back when a later step removed the answer's only
 * action (capability honesty's strip): the evidence close, or none at all —
 * never the "compare these figures" boilerplate on an answer with no evidence.
 */
export function evidenceCloseForResult(
  result: {
    investigation?: { levers?: LeverReading[] } | null;
    lastMetricCalls?: { dimension?: string[] }[];
    tableData?: Record<string, string | number>[] | null;
    chartData?: { label: string; value: number }[] | null;
    chartSeries?: string[] | null;
    answer?: string;
    followUps?: string[];
    entityDimension?: string | null;
  },
  caps: Caps,
): string | null {
  const lever = leverClose(result.investigation?.levers);
  if (lever) return lever;
  const breakdown = (result.lastMetricCalls ?? []).some((c) => (c.dimension ?? []).some((d) => !TIME_DIMENSION.test(d)));
  if (!breakdown) return null;
  const close = groundedClose(result as never, caps);
  // Only the push over the rows or the answer's own follow-up; groundedClose's neutral
  // "compare with last month" / "check as more days come in" steps are not evidence.
  if (close.startsWith("This week, push")) return close;
  const asked = /^Next, ask: "(.*)"$/.exec(close)?.[1]?.replace(/\?$/, "");
  return asked && (result.followUps ?? []).some((f) => f.trim().replace(/[?.!]$/, "") === asked) ? close : null;
}

// ── Fix 5: the answer prompt's business context ──────────────────────────────

/**
 * A business_context.md for the ANSWER prompt: every line tagged [inferred]
 * (a reading the builder made, not verified — "Bundle Uptake", "Prepaid
 * Payment Mix", the festive occasions) removed. qualitativeContext then
 * strips [data] lines and figures as before, and drops a heading left empty
 * (the owner-priority section is all [inferred]).
 */
export function withoutInferredLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/\[inferred\]/i.test(line))
    .join("\n");
}

// ── Fix 5: one description of channels ───────────────────────────────────────

/**
 * The STORES block of a brand with no physical stores. One Shopify store
 * holds every order; sales channels are parts of it. Plain words: the block
 * reaches the answer prompt too.
 */
export function brandStoreList(displayName: string, stores: { id: string; name: string; type: string }[]): string {
  const lines = stores.map((s) => `  Shopify store, every order in the data, all sales channels (store_id: ${s.id})`);
  return (
    `  (store_id is the EXACT value to use in any store_id filter. ${displayName} has no physical stores in this data: ` +
    `every order is in the one Shopify store below, so a store_id filter removes nothing. A sales channel ` +
    `(Shopify's Online Store checkout, a checkout app such as GoKwik, draft orders) is a PART of these orders, never a store.)\n` +
    lines.join("\n")
  );
}

/** The planning-side channel facts (planner, composer, agent): generic Shopify, true for every brand. */
export const CHANNEL_PLANNING_NOTE =
  "CHANNELS (Shopify's own fields; they override any gotcha or context line that reads a channel as a physical store): " +
  "every order in this data was placed on the brand's Shopify store (store_id web — a store_id filter removes nothing). " +
  "fact_order.sales_channel names the channel that created the order: 'Online Store' is Shopify's own web checkout (source_name web), " +
  "'GoKwik checkout' (or 'App <id>') is a checkout app on the same website, 'Draft Orders' are made by staff, 'Point of Sale' is Shopify POS. " +
  "A question about the web / Online Store channel, GoKwik or another channel is a sales_channel filter or breakdown, never store_id " +
  "and never an unfiltered total — e.g. \"AOV on the web channel\" is fact_order.aov with filters [{\"column\": \"sales_channel\", \"op\": \"eq\", \"value\": \"Online Store\"}]. " +
  "Sales billed on a non-Shopify point of sale are not in this data.";

// ── Fix 5: internal names out of the answer prompt ───────────────────────────

const REF = /\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\b/g;

/**
 * Registered metric ids ("fact_order.orders") written as their display names
 * ("Orders"). Anything that is not a registered table.metric pair is left as
 * it is — a file name, a JSON row, a decimal.
 */
export function ownerWords(text: string): string {
  if (!text) return text;
  return text.replace(REF, (m, t: string, k: string) => {
    if (!SEMANTIC_LAYER.tables[t]) return m;
    return metricKeyDisplayName(`${t}.${k}`) ?? m;
  });
}

/** A sentence that carries an internal id or a planning instruction: planner material, not answer material. */
const PLANNER_ONLY = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b|\b[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b|\(\)|\b(?:group by|dimension|filters?:|use when|add .{0,40} as a|needs exactly|metric call|rawSpec)\b/i;

function plainSentences(text: string): string {
  return (text.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s && !PLANNER_ONLY.test(s))
    .join(" ");
}

/**
 * The SEMANTIC LAYER block, as the ANSWER prompt sees it under
 * ASK_CONTEXT_HYGIENE: what each metric of the plan's tables measures, by
 * display name, with the definition's plain sentences only — every sentence
 * that carries a table, column or metric id or a planning instruction ("Group
 * by payment_method for COD vs prepaid") is planner material and stays with
 * the planner. Then what is not captured anywhere.
 */
export function answerSemanticContext(relevantTables?: string[]): string {
  const visible = Object.values(SEMANTIC_LAYER.tables).filter((t) => !t.hidden);
  const wanted = relevantTables?.length ? visible.filter((t) => relevantTables.includes(t.name)) : [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const t of wanted) {
    const gotchas = (t.gotchas ?? []).map(plainSentences).filter(Boolean);
    for (const g of gotchas) {
      if (seen.has(g)) continue;
      seen.add(g);
      lines.push(`  - ${g}`);
    }
    for (const m of t.metrics) {
      const name = m.displayName;
      if (seen.has(name)) continue;
      seen.add(name);
      const plain = plainSentences(m.formulaDescription);
      lines.push(`  • ${name}${m.unit ? ` [${m.unit}]` : ""}${plain ? `: ${plain}` : ""}`);
    }
  }
  const notCaptured = NOT_CAPTURED.map((n) => `  - ${n}`).join("\n");
  return (
    "WHAT THE FIGURES MEAN (name every figure by its display name below or in GATHERED REAL DATA; table, column and metric ids are internal and never appear in the owner's text)\n" +
    (lines.length ? `${lines.join("\n")}\n` : "") +
    `\nNOT CAPTURED ANYWHERE (say so plainly if asked)\n${notCaptured}`
  );
}

/** Said once in the answer prompt under ASK_CONTEXT_HYGIENE. */
export const OWNER_NAMES_RULE =
  "NAMES: in \"answer\", the card and followUps, call each figure by its display name (\"Orders\", \"Net sales\"). Table, column and metric ids (anything with an underscore or a dot between two words) are internal: never write one, and never say which table a figure was recorded in.";
