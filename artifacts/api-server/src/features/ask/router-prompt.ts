/**
 * Ask Munim — the router's prompt. ONE prompt: the graph's `router` node
 * (router.ts) and scripts/router-probe.ts both build it from here, so
 * `probe:router` measures exactly what the node sends.
 *
 * Prompt v2 of the 14-Sep router probe (0 real errors on 107 bank questions
 * on gemini-3.5-flash-lite with the FULL USE WHEN table index — the verdict
 * is eval/ask-munim/checks/results/router-probe-2026-09-14.md). The six v2
 * label definitions are verbatim; `edit_previous` (15-Sep) is the only
 * addition. The node always uses the full index (routerTableIndex): the
 * compact one invented three needs_new_data labels in the probe.
 *
 * `pushback` (15-Sep, ASK_AGENT_ON_PUSHBACK=on only) is an extra label, added
 * by `{ pushback: true }`: without it the prompt, the schema and the label set
 * are byte-for-byte the version without it.
 *
 * `ranking` and `trend` (16-Sep) split two shapes out of lookup, so the router
 * names every type of the ONE taxonomy (question-type.ts): the seven question
 * types, then the routing-only labels. Still one exclusive label per question;
 * the type and the routing intent are read from it (splitRouterLabel).
 */
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { businessSubject } from "./business-context.js";
import { legacyOr } from "./semantic-layer/brand-overlay.js";
import type { MetricCall } from "./metric-tool.js";
import { PUSHBACK_LABEL, QUESTION_TYPES, ROUTING_LABELS } from "./question-type.js";
import { ROLES_REQUIRED, ROLES_ROUTER_SECTION, rolesSchemaProperties } from "./router-roles.js";

export { PUSHBACK_LABEL };
/** The labels the router always offers: the seven question types, then needs_new_data and edit_previous. */
export const ROUTER_LABELS = [...QUESTION_TYPES, ...ROUTING_LABELS] as const;
export type RouterLabel = (typeof ROUTER_LABELS)[number] | typeof PUSHBACK_LABEL;

export interface RouterPromptOptions {
  /** Offer the pushback label (ASK_AGENT_ON_PUSHBACK). */
  pushback?: boolean;
  /**
   * ASK_ROLES (router-roles.ts): the router's one call also returns the
   * reading, the fit of the registered candidates and the difficulty. Off →
   * the prompt and the schema are byte-identical to before.
   */
  roles?: boolean;
  /**
   * ASK_SCORECARD (scorecard.ts): the router's one call also says whether the
   * question is about the business as a whole — read by meaning, so "how is my
   * network doing" or "kaisa chal raha hai" count. Off → byte-identical.
   */
  scope?: boolean;
}

const SCOPE_RULE =
  'SCOPE: also return "scope": "business" when the question asks how the business AS A WHOLE is doing or performing — overall sales, the network, all stores, the shop, the brand, "how did we do today", "how are we tracking this month", in any language or phrasing; "specific" when it is about one product, category, store, channel, customer group, campaign, a named metric breakdown, or anything else.';

/** The labels the model may return with these options — ROUTER_LABELS, plus pushback when offered. */
export function routerLabels(opts: RouterPromptOptions = {}): readonly RouterLabel[] {
  return opts.pushback ? [...ROUTER_LABELS, PUSHBACK_LABEL] : ROUTER_LABELS;
}

const PUSHBACK_RULE =
  '- pushback: ONLY when a PREVIOUS ANSWER block is given and the question says that answer is wrong or incomplete — "that\'s not what I asked", "you missed X", "that number looks wrong", "that\'s wrong". A new question, or a change to how the answer is shown, is NOT pushback. Without a PREVIOUS ANSWER block, never pushback.';

/** The FULL table index (name + USE WHEN) — what prompt v2 was measured with. */
export function routerTableIndex(): string {
  return Object.values(SEMANTIC_LAYER.tables)
    .filter((t) => !t.hidden)
    .map((t) => `- ${t.name}: ${t.useWhen}`)
    .join("\n");
}

export function routerSystemPrompt(tableIndex: string = routerTableIndex(), opts: RouterPromptOptions = {}): string {
  return `You route questions for Munim, a retail-analytics assistant for ${businessSubject("an 11-store Bangalore gifting chain")}. Label the question. Reply with JSON only.

LABELS
- lookup: what happened — a number, list, table, chart, share, insight or a health check, shown now in the chat. The default. Asking for a chart or a report to LOOK AT is still lookup.
- comparison: two periods or two entities set against each other (vs, compared to, the one before, last weekend vs the weekend before).
- why: asks for a cause, driver, explanation or what is behind a move (why, what's driving, impact of, did X hurt Y).
- ranking: orders entities to find the top, bottom, best or worst ("top 5 stores by sales", "which store sold the most last week", "worst 3 categories by margin"). Two periods set against each other stay comparison.
- trend: how a measure moves over time, as a series by day, week or month ("net sales over the last 8 weeks", "daily trend of bills this month", "how has ${legacyOr("footfall", "order count")} moved week by week").
- board_edit: asks to add, change, remove, build or pin a tile, card or board — something SAVED on a board, not just shown. "Show me a board of X" and "build me a board" are board_edit; "show me X" alone is lookup.
- pulse: asks to schedule, send, subscribe to, or alert on a report (WhatsApp pulse, a daily/weekly/anchor report, a threshold alert). "I want a report on X" and "give me the daily X report" are pulse: a report is a delivered thing, not a chat answer.
- needs_new_data: ONLY when the question names a specific product, customer or campaign by name, asks for a custom formula, or asks for a fact no table below could hold (rent, weather, competitor prices…). If a table below plausibly covers the subject, label by shape (lookup/comparison/why/ranking/trend) and let the planner decide — never guess that a table lacks a column.
- edit_previous: ONLY when a PREVIOUS ANSWER block is given and the question changes only how that answer is shown or explained — chart type, sort, top-N of rows already shown, a filter to rows already shown, formatting or rounding, "explain that", "what does X mean" about a term in the previous answer, which of the shown rows is biggest, why the shown total differs from the shown rows — and needs NO new metric, dimension value, entity or window. A new store, category, period, comparison, grouping or a column of a different measure is NOT edit_previous: label it by shape. Without a PREVIOUS ANSWER block, never edit_previous.${opts.pushback ? `\n${PUSHBACK_RULE}` : ""}

TABLES (what exists; a question about any of these subjects is NOT needs_new_data)
${tableIndex}

${opts.roles ? `${ROLES_ROUTER_SECTION}

` : ""}${opts.scope ? `${SCOPE_RULE}

` : ""}Output: {"label": "<one of ${routerLabels(opts).join(" | ")}>", "why": "<at most 8 words>"${opts.scope ? `, "scope": "business | specific"` : ""}${opts.roles ? `, "fit", "candidates", "differs", "window", "windowStated", "grain", "measure", "driver", "driverMeasure", "difficulty", "conventions", "followUp", "edit"` : ""}}`;
}

/** The response schema for these options — its label enum is routerLabels(opts). */
export function routerSchema(opts: RouterPromptOptions = {}) {
  const scope = opts.scope ? { scope: { type: "string", enum: ["business", "specific"] } } : {};
  const scopeReq = opts.scope ? ["scope"] : [];
  if (opts.roles) {
    return {
      type: "object",
      properties: { label: { type: "string", enum: [...routerLabels(opts)] }, why: { type: "string" }, ...scope, ...rolesSchemaProperties() },
      required: ["label", "why", ...scopeReq, ...ROLES_REQUIRED],
    };
  }
  return {
    type: "object",
    properties: { label: { type: "string", enum: [...routerLabels(opts)] }, why: { type: "string" }, ...scope },
    required: ["label", "why", ...scopeReq],
  };
}

/** The schema without pushback (the probe's, and the node's with ASK_AGENT_ON_PUSHBACK off). */
export const ROUTER_SCHEMA = routerSchema();

/** What the router is told about the answer the user is looking at — enough to tell an edit from a new ask, nothing more. */
export interface RouterPreviousView {
  question?: string;
  answerType?: string;
  chartType?: string | null;
  tableData?: Record<string, string | number>[] | null;
  chartData?: { label: string; value: number }[] | null;
  answer?: string;
  lastMetricCalls?: MetricCall[];
}

function describeCall(c: MetricCall): string {
  const what = c.metric ? `${c.table}.${c.metric}` : `${c.table} (raw spec)`;
  const by = c.dimension?.length ? ` by ${c.dimension.join(",")}` : "";
  const where = c.filters?.length ? ` where ${c.filters.map((f) => `${f.column}=${JSON.stringify(f.value ?? null)}`).join(" and ")}` : "";
  const when = c.dateRange ? ` over ${JSON.stringify(c.dateRange)}` : "";
  return `${what}${by}${where}${when}`;
}

/** The PREVIOUS ANSWER block the router sees; "" when there is none. */
export function routerPreviousBlock(prev?: RouterPreviousView): string {
  if (!prev) return "";
  const lines: string[] = ["PREVIOUS ANSWER (what the user is looking at now)"];
  if (prev.question) lines.push(`Asked: "${prev.question.slice(0, 200)}"`);
  const rows = prev.tableData ?? [];
  const points = prev.chartData ?? [];
  if (rows.length) {
    const cols = Object.keys(rows[0] ?? {});
    const firstCol = cols[0];
    const names = firstCol ? rows.slice(0, 12).map((r) => String(r[firstCol])).join(", ") : "";
    lines.push(`Shown: a table — columns ${cols.join(" | ")}; ${rows.length} row${rows.length === 1 ? "" : "s"}${names ? ` (${names}${rows.length > 12 ? ", …" : ""})` : ""}`);
  } else if (points.length) {
    lines.push(`Shown: a ${prev.chartType ?? "chart"} chart of ${points.length} points (${points.slice(0, 12).map((p) => p.label).join(", ")}${points.length > 12 ? ", …" : ""})`);
  } else if (prev.answer) {
    lines.push(`Shown: prose — "${prev.answer.slice(0, 240)}${prev.answer.length > 240 ? "…" : ""}"`);
  }
  if (prev.lastMetricCalls?.length) lines.push(`Computed from: ${prev.lastMetricCalls.slice(0, 6).map(describeCall).join("; ")}`);
  return lines.join("\n");
}

/**
 * What is attached to this message, as the router needs it: the file is
 * THERE. Names only — a cell is never shown to the router. Without this line
 * "Summarise this file" was labelled needs_new_data ("asks to summarise an
 * unprovided external file", 28-Sep-2026 switch-on run, both arms): the
 * router was the one step that had not been told a file came with the
 * question, and that label sends a rejected plan straight to the agent.
 */
export function routerAttachmentsLine(attachments?: { name: string; mimeType: string }[]): string {
  const files = (attachments ?? []).filter((a) => a?.name);
  if (!files.length) return "";
  const kind = (a: { name: string; mimeType: string }) =>
    a.mimeType.startsWith("image/") ? "image" : /csv|sheet|excel/i.test(a.mimeType) || /\.(csv|xlsx?|tsv)$/i.test(a.name) ? "spreadsheet" : "file";
  const list = files.slice(0, 6).map((a) => `${JSON.stringify(a.name.slice(0, 80))} (${kind(a)})`).join(", ");
  return `ATTACHED TO THIS MESSAGE: ${list}. The file is provided and its contents are in front of the answer — "this file", "this sheet", "these SKUs / stores" mean it. A question about it is NOT a request for data Munim lacks.`;
}

/** The router's one user turn: the previous answer (when there is one), what is attached, then the question. */
export function routerUserTurn(question: string, prev?: RouterPreviousView, attachments?: { name: string; mimeType: string }[], rolesBlock?: string): string {
  const block = routerPreviousBlock(prev);
  const attached = routerAttachmentsLine(attachments);
  return `${block ? `${block}\n\n` : ""}${attached ? `${attached}\n\n` : ""}${rolesBlock ? `${rolesBlock}\n\n` : ""}QUESTION: ${question}`;
}
