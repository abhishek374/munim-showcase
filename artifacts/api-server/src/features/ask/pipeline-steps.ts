/**
 * Ask Munim — the pipeline's STEPS, as named functions.
 *
 * Phase 1 of the LangGraph migration (.agents/specs/ask-langgraph-migration.md).
 * Before this, every stage below lived inline in a hand-rolled orchestrator
 * function in ask-service.ts — closures over ~20 locals. They are now plain
 * functions over explicit inputs, called by graph.ts (the LangGraph
 * StateGraph, Ask Munim's sole orchestrator; each node is a thin wrapper
 * around one function here). A second, hand-rolled orchestrator lived here
 * too through the migration as the rollback path (ASK_ENGINE=legacy) and was
 * removed once the graph engine was the only one in use — this file's
 * functions are unchanged by that removal.
 *
 * The prompts, the Gemini calls, the validator, the executor and the RCA
 * math are UNCHANGED — this file is a move, not a rewrite. Anything that
 * decides what the model is asked, or how its output is coerced, is here
 * verbatim from the pre-migration code. The one addition is usage telemetry
 * (llm-usage.ts) returned beside each LLM step's result.
 */

import { buildCardContract } from "./card-contract.js";
import { entityLabel, shapeBreakdown, windowLabelOf } from "./breakdown-shape.js";
import { statedWindow } from "./window-line.js";
import { countedListAsk, type CountedListAsk } from "./finish-types.js";
import { ai } from "@workspace/integrations-gemini-ai";
import { NOT_CAPTURED, SEMANTIC_LAYER, isComputable, metricKeyDisplayName } from "./semantic-layer/schema.js";
import { logger } from "../../lib/logger.js";
import { ASK_CORE_GUIDELINES } from "./core-guidelines.js";
import { businessContextBlock, businessSubject } from "./business-context.js";
import { askDatesLine } from "./date-context.js";
import { getBrand } from "../../lib/brand-profile.js";
import { getCapabilities } from "../../lib/capabilities.js";
import { dataAccessLine, salesWording, snapshotHeadings } from "./capability-honesty.js";
import {
  EVIDENCE_CLOSE_HEAD,
  EVIDENCE_CLOSE_TAIL,
  OWNER_NAMES_RULE,
  answerSemanticContext,
  closeEvidence,
  closeEvidenceBlock,
  contextHygieneOn,
  evidenceCloseOn,
  ownerWords,
} from "./close-context.js";
import { executedDimensionValues } from "./dimension-values.js";
import { legacyOr } from "./semantic-layer/brand-overlay.js";
import { brandScoped, brandState } from "../../lib/brand-context.js";
import {
  executeMetricCalls,
  gatheredDataBlock,
  findBreakdown,
  shownSeriesRows,
  executedDatasets,
  type ExecuteOptions,
  type MetricResult,
} from "./metric-tool.js";
import {
  planDeepDive,
  plannerContextBlock,
  isRealMetric,
  type ConversationTurn,
  type PlannerResult,
} from "./planner.js";
import { normalizeAnswerCoverage, repairTableKeys, validateAnswer } from "./answer-validator.js";
import { buildBoardCardSpec, type BoardCardVerdict } from "./board-card-contract.js";
import { CHART_CHOICE_RULE, dropSatisfiedBaselineFindings } from "./card-rules.js";
import { decorateAnswerTables } from "./answer-decorations.js";
import { normalizeAnswerCards, normalizeVisualAnswer } from "./visual-answer.js";
import {
  reportGate,
  reportInstructionBlock,
  parseReportBlocks,
  promoteVisual,
  buildWaterfallBlock,
  humanizeKey,
  type AskReportBlock,
} from "./report-mode.js";
import { buildWorkingDetail, groundedWorking } from "./working-detail.js";
import { investigationBlock, type Investigation } from "./rca-engine.js";
import { stripCausalAttributions } from "./no-cause-guard.js";
import { freshImageBudget, isImageType, isSheetType, loadAttachmentParts, type AttachmentPart } from "./attachments.js";
import type { AttachmentMeta } from "./conversation-store.js";
import { isUploadTable, registerUploadTables, uploadTablesAnswerBlock, type UploadTable } from "./upload-tables.js";
import { reportTypeForRegistryId } from "../pulse/report-meta.js";
import { METRICS_REGISTRY } from "./semantic-layer/metrics-registry.js";
import { GEMINI_MODEL, DATA_SVC, NODE_GEN_CONFIG, ASK_UPLOAD_TABLES, ASK_DATA_INCIDENT_NOTE } from "./config.js";
import { fetchDataIncidents, incidentContextBlock } from "./data-incident-note.js";
import { usageFromResponse, extractThoughtSummary, summarizeUsage, withContextSizes, contentsCharLength, type LlmUsage } from "./llm-usage.js";
import { checkNodeBudget } from "./node-budget.js";
import type { AskResult, AskWorking, AskReportSpec, AskMetricRef } from "./ask-service.js";
import { storeNameById, getStoreListContext } from "./stores.js";
import { warmUndeclaredTables } from "./undeclared-tables.js";
import { ASK_ANSWER_TABLE, ASK_ROLES, ASK_STANDING_CONTEXT_MARKER, ASK_ANSWER_LAYOUT } from "./config.js";
import { PYRAMID_ANSWER_RULE } from "./answer-layout.js";
import { ROLES_ANSWER_RULE } from "./answer-conventions.js";
import { answerTableFor, answerTablePrompt, type AnswerTableReading } from "./answer-table.js";
import { STANDING_CONTEXT_RULE, STANDING_SNAPSHOT_HEADER } from "./standing-context.js";
import { rulebookInPrompt, rulebookPromptBlock } from "./rulebook-config.js";

// ── Semantic layer → compact prose ───────────────────────────────────────────

/**
 * Column-level semantic context. When the planner resolved specific tables,
 * only THOSE get full detail (selective context — the summary layer already
 * went to the planner whole); with nothing resolved, fall back to the full
 * dump — never a silently-empty context.
 */
/** Exported for scripts/prompt-anatomy.ts only. */
export function buildSemanticContext(relevantTables?: string[]): string {
  const visible = Object.values(SEMANTIC_LAYER.tables).filter((t) => !t.hidden);
  const wanted =
    relevantTables && relevantTables.length
      ? visible.filter((t) => relevantTables.includes(t.name))
      : visible;
  const useAll = wanted.length === 0;
  const tables = (useAll ? visible : wanted)
    .map((t) => {
      const metrics = t.metrics
        .map(
          (m) =>
            `    • ${m.displayName}: ${m.formulaDescription} [baseline: ${m.baselineRule}]`,
        )
        .join("\n");
      const dims = t.dimensions.length ? ` [dimensions: ${t.dimensions.join(", ")}]` : "";
      const layerTag = ` [${t.layer}${t.derivedFrom?.length ? ` ← ${t.derivedFrom.join(", ")}` : ""}${t.refresh ? `; refresh ${t.refresh}` : ""}]`;
      const context =
        (t.alwaysFilter ? `\n    Always filter: ${t.alwaysFilter}` : "") +
        (t.gotchas?.length ? `\n    Gotchas: ${t.gotchas.join(" · ")}` : "");
      return `  ${t.name}${layerTag} (${t.grain})${dims}: ${t.description}\n    Use when: ${t.useWhen}${context}${metrics ? "\n" + metrics : ""}`;
    })
    .join("\n\n");

  const joins = Object.values(SEMANTIC_LAYER.joinRegistry)
    .map((j) => `  ${j.leftTable} → ${j.rightTable}: ${j.description}`)
    .join("\n");

  const notCaptured = NOT_CAPTURED.map((n) => `  - ${n}`).join("\n");

  // Layers, stated once: what the [raw / intermediate / aggregate] tags mean and
  // how to read a number's provenance across them.
  const layersNote =
    "DATA LAYERS: each table above is tagged [layer ← derived from; refresh]. raw = as the source emitted it, freshest; " +
    "intermediate = rebuilt from raw at a working grain; aggregate = pre-shaped rollups, cheapest and last to refresh; " +
    "dimension = reference. The same measure can exist on several layers (net sales on v4_trading_day, sales_sku_day, sales_line) " +
    "and they reconcile exactly for settled days. When the answer mixes layers for one figure, say which layer served which dates.";
  return `SEMANTIC LAYER\n${tables}\n\n${layersNote}\n\nJOIN PATHS\n${joins}\n\nNOT CAPTURED ANYWHERE (say so plainly if asked)\n${notCaptured}`;
}

// ── Data snapshot ─────────────────────────────────────────────────────────────

/**
 * The figures the model answers from, built from the Data Service at question
 * time.
 *
 * This used to be a hardcoded string, and it had drifted badly: it claimed
 * ₹14.2L / 842 bills / ₹1,685 average bill while the Data Service — which every
 * board reads — reported ₹17.3L / 3,740 / ₹462. Ask therefore contradicted the
 * dashboard sitting next to it, confidently and in detail, quoting invented
 * store-level notes ("40% greeting-card attach", "2.1× network average") that
 * existed nowhere but in that string. A wrong answer delivered fluently is
 * worse than no answer.
 *
 * One source of truth: boards and Ask now read the same endpoints. When the
 * Data Service is unreachable we FAIL rather than fall back to a remembered
 * copy — see askQuestion. Silence beats confident fiction.
 */
const SNAPSHOT_TTL_MS = 60_000;
// Per brand (multi-brand): one brand's snapshot never answers another's question.
const snapshotState = brandState(() => ({ cache: null as { text: string; at: number } | null }));

function inr(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "—";
  if (Math.abs(n) >= 1_00_00_000) return `₹${(n / 1_00_00_000).toFixed(2)}Cr`;
  if (Math.abs(n) >= 1_00_000) return `₹${(n / 1_00_000).toFixed(1)}L`;
  if (Math.abs(n) >= 1_000) return `₹${(n / 1_000).toFixed(1)}K`;
  return `₹${Math.round(n)}`;
}

const pct = (n: number | null | undefined, d = 1): string =>
  n == null || Number.isNaN(n) ? "—" : `${n > 0 ? "+" : ""}${n.toFixed(d)}%`;

async function ds<T>(path: string): Promise<T> {
  const r = await fetch(`${DATA_SVC}${path}`);
  if (!r.ok) throw new Error(`Data Service ${path} returned HTTP ${r.status}`);
  return (await r.json()) as T;
}

/** Best-effort section: a missing sub-report degrades that section, not the answer. */
async function section<T>(path: string, render: (d: T) => string): Promise<string> {
  try {
    return render(await ds<T>(path));
  } catch (err) {
    logger.warn({ err, path }, "ask-service: data snapshot section unavailable");
    return "";
  }
}

/**
 * v4 network headline: the DATA AS OF date, the NETWORK block and the daily
 * trend series — everything buildDataSnapshot used to source from the legacy
 * /data/network/summary (sales_daily). Mandatory (not best-effort like the
 * other sections): without a "most recent day" to anchor to, no answer in
 * the prompt has a date to be honest about, and there's no fallback universe
 * to degrade to that wouldn't reintroduce the two-universe contradiction this
 * replaces (see buildDataSnapshot's comment).
 */
async function v4NetworkSection(): Promise<{ date: string; text: string }> {
  const meta = await ds<{ latest: string }>("/data/v3/meta");
  const [total, bills, baseline, byStoreSales, byStoreBaseline, daily] = await executeMetricCalls([
    { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "baseline", dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "baseline", dimension: ["store_id"], dateRange: { lastNDays: 1 } },
    { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 30 } },
  ]);

  const physicalSales = (byStoreSales?.series ?? [])
    .map((r) => ({ id: String(r["store_id"]), v: Number(r["value"] ?? 0) }))
    .filter((r) => r.id !== "web" && storeNameById.has(r.id));
  const baselineById = new Map(
    (byStoreBaseline?.series ?? []).map((r) => [String(r["store_id"]), Number(r["value"] ?? 0)]),
  );

  let storesAboveBaseline = 0;
  let storesBelowBaseline = 0;
  for (const s of physicalSales) {
    const b = baselineById.get(s.id);
    if (b == null) continue;
    if (s.v > b) storesAboveBaseline++;
    else if (s.v < b) storesBelowBaseline++;
  }
  const sortedByValue = [...physicalSales].sort((a, b) => b.v - a.v);
  const topStore = sortedByValue[0] ? storeNameById.get(sortedByValue[0].id) ?? sortedByValue[0].id : "—";
  const bottomStore = sortedByValue.at(-1)
    ? storeNameById.get(sortedByValue.at(-1)!.id) ?? sortedByValue.at(-1)!.id
    : "—";

  const totalSales = total?.status === "ok" ? total.value ?? null : null;
  const totalBills = bills?.status === "ok" ? bills.value ?? null : null;
  const totalBaseline = baseline?.status === "ok" ? baseline.value ?? null : null;
  const avgBill = totalSales != null && totalBills ? totalSales / totalBills : null;
  const vsBaselinePct =
    totalSales != null && totalBaseline ? ((totalSales - totalBaseline) / totalBaseline) * 100 : null;

  // A brand with one online store has no "network" and no store lines: the
  // model quoted "network-level sales" from this heading (4-Oct).
  const headings = snapshotHeadings(getCapabilities());
  const parts = [
    `DATA AS OF: ${meta.latest} (the most recent complete trading day; "yesterday" means this date).`,
    "",
    headings.latest,
    `- ${headings.salesLabel}: ${inr(totalSales)} (${pct(vsBaselinePct)} vs the weekday-matched baseline)`,
    // ASK_CONTEXT_HYGIENE (fix 5): a brand with no physical stores reads orders and AOV here too, as its answers do.
    ((line: string) => (contextHygieneOn() && !headings.storeLines ? salesWording(line, getCapabilities()) : line))(
      `- Total bills: ${totalBills != null ? totalBills.toLocaleString("en-IN") : "—"} | Avg bill: ${inr(avgBill)}`,
    ),
    ...(headings.storeLines
      ? [
          `- Top store: ${topStore} | Bottom store: ${bottomStore}`,
          `- Physical stores above their weekday-matched baseline: ${storesAboveBaseline} | below: ${storesBelowBaseline} | reporting: ${physicalSales.length} of ${storeNameById.size}`,
        ]
      : []),
  ];

  const series = (daily?.series ?? [])
    .map((r) => ({ date: String(r["date"]), v: Number(r["value"] ?? 0) }))
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(-14);
  if (series.length) {
    parts.push(
      "",
      headings.daily,
      ...series.map((d) => `- ${d.date}: ${inr(d.v)}`),
    );
  }

  return { date: meta.latest, text: parts.join("\n") };
}

/** Best-effort v4 inventory headline block; degrades to "" if the executor is unavailable. */
async function v4InventorySection(): Promise<string> {
  try {
    const [total, byStore, freeable, stockouts, capital] = await executeMetricCalls([
      { table: "v4_inventory_snapshot", metric: "frozen_capital" },
      { table: "v4_inventory_snapshot", metric: "frozen_capital", dimension: ["store_id"] },
      { table: "v4_inventory_snapshot", metric: "transfer_freeable" },
      { table: "v4_inventory_snapshot", metric: "stockouts_on_sellers" },
      { table: "v4_inventory_current", metric: "capital_in_stock" },
    ]);
    const lines = ["", "INVENTORY (v4 — the same numbers the Inventory board shows; latest snapshot)"];
    if (total?.status === "ok" && total.value != null) lines.push(`- Frozen capital (stock past its ageing floor): ${inr(total.value)}`);
    if (capital?.status === "ok" && capital.value != null) lines.push(`- Capital in stock: ${inr(capital.value)}`);
    if (freeable?.status === "ok" && freeable.value != null) lines.push(`- Freeable by stock transfer (no new spend): ${inr(freeable.value)}`);
    if (stockouts?.status === "ok" && stockouts.value != null) lines.push(`- Selling SKUs out of stock: ${stockouts.value}`);
    if (byStore?.status === "ok" && byStore.series?.length) {
      const top = [...byStore.series]
        .map((r) => ({ id: String(r["store_id"]), v: Number(r["value"] ?? 0) }))
        .sort((x, y) => y.v - x.v)
        .slice(0, 5);
      lines.push(`- Most frozen capital by store: ${top.map((r) => `${storeNameById.get(r.id) ?? r.id} ${inr(r.v)}`).join(" | ")}`);
    }
    return lines.length > 2 ? lines.join("\n") : "";
  } catch (err) {
    logger.warn({ err }, "ask-service: v4 inventory snapshot section unavailable");
    return "";
  }
}

async function buildDataSnapshot(): Promise<string> {
  const now = Date.now();
  const snapshotCache = snapshotState().cache;
  if (snapshotCache && now - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache.text;

  // The network section is mandatory — without it there is no "yesterday" to
  // anchor an answer to, and every date in the reply would be a guess. Reads
  // v4 (agg_trading_day) — the same universe the planner executes metricCalls
  // against — not the legacy sales_daily this used to read. The two used to
  // disagree (₹17.3L/3,740 bills legacy vs ₹1.17Cr/6,144 bills v4 for the same
  // day), so the model would quote one number in the snapshot and a different
  // one from its own executed calls in the same answer (num-01, root-05).
  const network = await v4NetworkSection();
  const parts: string[] = [network.text];
  // ASK_CONTEXT_HYGIENE (fix 5): a brand with no physical stores gets no store comparison (the demo's
  // "Candles & Fragrance" read) and no PRODUCT DROPS heading with nothing under it (pm: "product drop").
  const storeless = contextHygieneOn() && !snapshotHeadings(getCapabilities()).storeLines;

  if (!storeless) parts.push(
    await section<{
      category: string;
      insight: string;
      stores: {
        storeName: string;
        salesPerSqft: number;
        sellthroughPct: number;
        avgBill: number;
        attachRate: number;
      }[];
    }>("/data/v3/stores/compare", (d) =>
      [
        "",
        `STORE COMPARISON (category: ${d.category})`,
        ...d.stores.map(
          (x) =>
            `- ${x.storeName}: ${inr(x.salesPerSqft)}/sqft | sell-through ${x.sellthroughPct}% | avg bill ${inr(x.avgBill)} | attach ${x.attachRate}%`,
        ),
        d.insight ? `- Read: ${d.insight}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  );

  // INVENTORY — v4, board-exact. This section used to read the legacy
  // /data/inventory/aging endpoint (stale inventory.csv: ₹64.8L frozen,
  // Electronic City on top) while the planner's executed v4 metrics said
  // ₹98.8L with Yelahanka on top — the same answer then contradicted itself
  // across turns (eval 23-Aug: pulse-03 fail, num-02/root-03 partials). Same
  // executor, same registry functions the Inventory board and the planner use.
  parts.push(await v4InventorySection());
  parts.push(
    await section<{ id: string; name: string; daysLive: number; status: string; totalSkus: number }[]>(
      "/data/v3/drops",
      (d) =>
        storeless && !d.length ? "" : [
          "",
          "PRODUCT DROPS",
          ...d.map(
            (x) => `- ${x.name} (${x.status}): day ${x.daysLive}, ${x.totalSkus} SKUs`,
          ),
        ].join("\n"),
    ),
  );

  const text = parts.filter(Boolean).join("\n").trim();
  snapshotState().cache = { text, at: now };
  return text;
}

// ── Store metadata — see stores.ts (single source of truth) ─────────────────

// ── System prompt ─────────────────────────────────────────────────────────────

// Exported for scripts/prompt-anatomy.ts (the per-section token ledger of the
// answer prompt); nothing else outside this module should call it.
//
// ORDER MATTERS FOR COST. Gemini's implicit prefix cache only covers the bytes
// before the first byte that differs between calls, and only once that
// identical prefix is ~8-11K tokens long (probed 10-Sep). Measured 14-Sep
// (scripts/prompt-anatomy.ts): with the rules at the END the static head was
// 2,453 tokens and the answer node cached 7% of its prompt; with the rules
// moved up here the static head is ~7.6K, and the TTL-cached snapshot that
// follows it is identical for everyone inside its TTL, so the cacheable
// prefix reaches ~8.9K. Keep every per-question block AFTER the rules.
// Who the answer prompt says Munim serves. Legacy keeps the PilotStore POS
// wording verbatim; a brand folder (MUNIM_BRAND_DIR) names the brand instead.
// Functions, not constants (multi-brand): the request's brand decides.
const ANSWER_SUBJECT = (): string =>
  businessSubject(
    "an 11-store gifting chain in Bangalore (stores: Jayanagar, Koramangala, Indiranagar, HSR Layout, Whitefield, Malleshwaram, JP Nagar, Sadashivanagar, Banashankari, Yelahanka, Electronic City)",
  );
// Brand mode reads the line off capabilities.json (capability-honesty.ts):
// the old fixed brand line claimed web sessions and inventory, and the
// 4-Oct PilotStore bot repeated it to the founder. Per call, so a brand's
// refreshed capabilities (or a per-request brand) are what the prompt says.
function dataAccessLineFor(): string {
  if (!getBrand()) return "You have access to POS data, inventory snapshots, hourly billing, campaign attribution, and product drop performance.";
  return (
    dataAccessLine(getCapabilities()) ??
    "You have access to the business's sales, orders, web sessions, inventory and campaign data, as far as the tables below hold them."
  );
}

export const buildSystemPrompt = (
  storeList: string,
  dataSnapshot: string,
  contextBlock?: string,
  plannerBlock?: string,
  activeContextBlock?: string,
  summaryBlock?: string,
  relevantTables?: string[],
  gatheredBlock?: string,
  durableMemoryBlock?: string,
  /**
   * T11 (ASK_UPLOAD_TABLES): the ATTACHED TABLES block for the answer
   * (upload-tables.ts uploadTablesAnswerBlock) — which file each session
   * table is, so the answer says "filtered to the 312 SKUs in promo-list.xlsx"
   * and never names upload_x. Per-question, so it sits BELOW the rules with
   * the snapshot (see the caching note above); absent = the prompt is
   * byte-identical to before this parameter existed.
   */
  uploadBlock?: string,
  /**
   * The DATES line (date-context.ts): today in IST and the latest data day.
   * Per question, so it sits BELOW the "specific to THIS question" marker;
   * absent = the prompt is byte-identical to before this parameter existed.
   */
  datesLine?: string,
  /** ASK_BOARD_INDEX (board-index.ts): this turn's BOARD FIGURES READ block; absent = byte-identical. */
  boardReadsBlock?: string,
) => `You are Munim, a retail intelligence AI for ${ANSWER_SUBJECT()}.

${dataAccessLineFor()}

${businessContextBlock({ answer: true })}

${ASK_CORE_GUIDELINES}
${contextHygieneOn() ? `\n${OWNER_NAMES_RULE}\n` : ""}
STORES
${storeList}

RESPONSE RULES
1. Respond ONLY with a valid JSON object. No markdown, no text outside the JSON.
2. Use Indian number formatting: ₹ prefix, L for lakhs, K for thousands. Never write 140000 — write ₹1.4L.
3. Use the actual numbers from the data snapshot and gathered results that follow these rules. Be specific, not vague. Every number you
   state has TWO scopes, always — an ENTITY (a specific store/channel/SKU, OR "network"/"all
   stores" as an entity in its own right — there is no such thing as an unscoped number) and a
   DATE (a specific date or range). Before writing a number, name its entity and its date scope
   to yourself, then confirm a call in the gathered results actually computed THAT figure for
   THAT entity and THAT date — not a number you recall for a different entity, a different date,
   or "roughly this size." A real figure for the wrong entity or the wrong date is exactly as
   fabricated as an invented one.
   Derive anything you like from numbers gathered this turn — label the column for what it is
   ("Unit price", "Share %", "vs last week") — and every derived cell must reconcile against its
   inputs: the code re-checks each one against the same row's numbers, the gathered totals and
   baselines, and the column's own sum or mean. When the user asked for a derived column and its
   inputs were gathered, COMPUTE it — "not gathered" is not an honest answer for a share when
   the total is in the gathered block.
4. If you cannot answer confidently from the data provided, say so honestly rather than guessing —
   this includes when you know a real number but not for the specific entity/date this claim needs.
${ASK_ANSWER_LAYOUT ? PYRAMID_ANSWER_RULE : legacyOr(
  `5. Keep "answer" to 2–4 sentences. Make it actionable — end with what the owner should do if relevant.`,
  evidenceCloseOn()
    ? `5. Keep "answer" to 2–5 sentences, and end it as the CLOSE line in GATHERED REAL DATA says (rule 19) — a close only where it gives evidence for one.`
    : `5. Keep "answer" to 2–5 sentences, and end it with THE CLOSE (rule 19) — never optional.`,
)}
   A COUNTED LIST COMES FIRST: when the question counts a list ("top 5 stores", "which 3
   categories", "bottom 10 SKUs"), the prose accounts for all N before it says anything else.
   Up to 5: name every one in rank order, each with its figure — one sentence can carry
   several ("…followed by C (2,789), D (2,454) and E (2,169)"). More than 5: name the first 3
   with their figures and say the table or chart below lists all N. A total for the list, a
   note on the formula or advice never takes the place of a name: if something has to give,
   ${legacyOr("drop the advice or run to a fifth sentence.", evidenceCloseOn() ? "run to a further sentence — never drop a name." : "run to a further sentence — never drop a name or the close.")}
6. Choose answerType from the SHAPE OF THE DATA YOU FOUND, not from the wording of the
   question. Decide what you are showing first, then pick the form that shows it:
   - "chart" — a dated series of 5 or more points (chartType "line"), 3 or more entities
     ranked or compared on ONE measure (chartType "bar"), a ranking / more than 8 entities /
     long labels (chartType "hbar"), or a part-to-whole breakdown per entity ("stacked_bar")
     or over dated labels ("stacked_area"). ${CHART_CHOICE_RULE} To show the SAME measure
     against a baseline, a prior period, or its parts, add "chartSeries": ["<name>", ...]
     (2-3 for line/bar, 2 for hbar, 2-6 for stacked) and give EVERY chartData point a
     "values" array of the same length, first entry === value.
   - "table" — rows that carry 3 or more columns which all matter (actual AND baseline AND
     bills), or several measures side by side per entity. Use a table when the numbers need
     to be read; use a chart when the shape needs to be seen.
   - "prose" ONLY when the answer genuinely rests on a single number, or on no numbers.
   A "why" or "give me insights" question is NOT automatically prose or a table. Decompose it,
   then look at what you actually found: a 30-day series is a line chart, ${legacyOr(`eleven stores against
   their baselines`, `each category against
   its baseline`)} is a bar chart. Those questions are exactly where a visual earns its place,
   because the owner is being asked to see a pattern rather than look up a figure.
   Never force a visualization onto a single number.
7. For tableData: each row is a flat object with string/number values. Column names should be
   human-readable (e.g. "Store", "Sales", "vs Avg"). COLUMN ORDER: the entity/date column
   ("Store", "Category", "Date") comes FIRST, metric columns after — never lead with a metric.
   For a single-row aggregate with no entity, lead with a scope column (e.g. "Period": "Last 14 days").
8. For chartData: label is a short string (date, hour, store name), value is a number
   (the primary series' value — values[0] on a multi-series point).
9. chartType is "line"/"bar"/"hbar"/"stacked_bar"/"stacked_area" per rule 6, null if
   answerType is not "chart". chartSeries is the series names (2+) when the chart compares
   more than one thing, else omit it — never invent a second series with no real evidence.
10. In the "working" field, describe ONLY what the gathered calls (GATHERED REAL DATA, after these rules) actually did — the metric,
    the window, the filters they carry. Code overwrites this field with the executed calls' own
    account, so anything you invent here is discarded; what you must not do is repeat that invention
    in the PROSE. Never describe a filter, grouping or aggregation that is not visible in the
    GATHERED REAL DATA labels. When the data service could not express the narrowing the question
    asked for and you narrowed the rows YOURSELF while writing (counting the names that contain a
    word, picking the rows above a threshold), say that plainly in "answer" — "I counted these by
    reading all 120 SKU names" — never "filtered where name contains 'bottle'". Both answers can be
    correct; only one of them describes what happened.
    NAME THE WINDOW you actually got, not the words the question used. A label reading
    "(2026-07-01 → 2026-07-31 (the last complete calendar month))" means the figures are JULY —
    say "in July" or "last month (July 2026)", never "August" or "this month".
    PARTIAL WINDOWS: a label carrying "— PARTIAL: data only runs to <date>" means the window
    asked for is longer than the data. Both "working" and "answer" must say "up to <date>"
    (e.g. ${legacyOr('"August so far, up to 8 August"', '"this month so far, up to the 8th"')}) and must never present that figure as a whole
    month, week or quarter, or compare it like-for-like against a complete one without
    saying that the periods are different lengths.${legacyOr("", `
    SESSION COVERAGE: a label carrying "— PARTIAL: the session data covers only <from> to <to>" means
    the figure is for those days only (Shopify keeps about 35 days of sessions). Say which days it
    covers, e.g. "over 28 Aug to 20 Sep, the days Shopify sessions cover", never the longer window asked for.`)}
    "BOTH X AND Y" QUESTIONS (e.g. ${legacyOr('"customers who bought both a candle and a greeting card"', '"customers who bought both of two products"')}):
    say which "both" you counted — anywhere in the window (two separate purchases) vs on the
    SAME bill/order (one basket) are different numbers from the same data. Name which one your
    figure is before stating it.
11. In the "spec" field, generate a ReportSpec that could save this answer as a recurring report.
12. In "followUps", give exactly 2 questions THIS answer makes worth asking next. They must
    follow from what you just said — name the store, category, drop or metric that
    stood out in your own answer. ${legacyOr('"Why is Whitefield 9.7% below baseline?"', '"Why is that category 9.7% below baseline?"')} is a
    follow-up; "How are sales doing?" is not. Only ask what the data that follows these rules could
    actually answer. Keep each under 60 characters.
17. RCA NARRATION (whenever an RCA INVESTIGATION block follows these rules): narrate the
    investigation's VERIFIED hypotheses — the items the block tags CAUSE-ELIGIBLE. Never state as
    the cause a driver, hypothesis, segment or steered step the investigation left UNVERIFIED
    (untested, inconclusive, no baseline, direction-inconsistent) or caveated (a proxy scan, a
    "deviation" investigation): such an item may be mentioned only as unverified, with the caveat
    the block gives it, and never with "because", "due to", "driven by" or their kin. An item the
    block marks RULED OUT is stated as ruled out. When nothing is CAUSE-ELIGIBLE, the answer says
    the cause is not established and what was checked — it does not pick the largest mover.
13. MULTI-CARD SETS — fill "cards" ONLY when the user explicitly enumerates a set of
    cards ("two pulse cards: 1)… 2)…", "first card…, second card…"): one entry per
    requested card, in the user's order. Each card stands alone: "title" is a short NAME
    (≤50 chars, like a report name — never a sentence), "answer" is 1–2 sentences scoped
    to that card, and its own "stats" and/or "tableData" carry that card's numbers.
    Every figure obeys rule 3 — entity- and date-scoped, traced to a gathered result.
    Still fill the top-level answer/tableData as the combined view of the whole set.
    When the user did not enumerate cards, OMIT "cards" entirely.

JSON SCHEMA (respond with exactly this shape, no extra keys):
{
  "answer": "${ASK_ANSWER_LAYOUT ? "<line 1: the bottom line and what to do; then 2–4 lines starting with • — rule 5>" : "<2–4 sentence answer using actual numbers>"}",
  "confidence": "high" | "medium" | "low",
  "sourceFunction": "<metric/join path used, e.g. daily_sales_vs_avg(grain=store-day)>",
  "grain": "<grain of the answer, e.g. store-day, sku×drop, network-day>",
  "supportingData": "<one extra data point worth knowing, or null>",
  "followUps": ["<question this answer makes worth asking next>", "<another grounded follow-up>"],
  "answerType": "prose" | "table" | "chart",
  "chartType": "line" | "bar" | "hbar" | "stacked_bar" | "stacked_area" | null,
  "chartSeries": ["<series name>", ...] | omit for one series,
  "tableData": [{"<col>": "<val>", ...}, ...] | null,
  "chartData": [{"label": "<str>", "value": <num>, "values": [<one per chartSeries>] | omit}, ...] | null,
  "cards": [{"title": "<short card NAME>", "answer": "<1–2 sentences for this card>",
             "stats": [{"label": "<str>", "value": "<str>"}, ...] | null,
             "tableData": [{"<col>": "<val>", ...}, ...] | null,
             "chartData": [{"label": "<str>", "value": <num>, "values": [<num>, ...] | omit}, ...] | null,
             "chartType": "line" | "bar" | "hbar" | "stacked_bar" | "stacked_area" | null,
             "chartSeries": ["<series name>", ...] | omit}, ...],  // ONLY per rule 13; omit otherwise
  "card": {
    "title": "<a NAME for the card, 2–8 words — never a sentence, never an instruction>",
    "headline": "<ONE sentence that reads the data — shown under the table>",
    "baseline": "<what the comparison column is, e.g. 'weekday baseline' / 'same day last week' / 'average of rows', or null>",
    "suggestions": [{"kind": "metric", "text": "<an extra metric worth adding>"},
                    {"kind": "baseline", "text": "<a different comparison to offer>"},
                    {"kind": "formatting", "text": "<how to flag deviations>"},
                    {"kind": "question", "text": "<a grounded follow-up>"}]
  },
  "working": {
    "metricName": "<primary metric name>",
    "dateRange": "<date range used, e.g. Last 7 days>",
    "filters": "<the filters the gathered calls actually carry, e.g. ${legacyOr("store=Koramangala", "category=<the category>")} — \"none\" when they carry none; never a filter you wish had run>",
    "joinPath": "<e.g. order_lines → stores on store_id>"
  },
  "spec": {
    "name": "<short report name>",
    "shortDescription": "<one-sentence description>",
    "grain": "<grain>",
    "scheduleDescription": "<e.g. Daily at 7:30 am>",
    "triggerRule": "<when to fire>",
    "fireCondition": "<condition>",
    "cadence": "daily" | "weekly" | "exception" | "bi-weekly" | "post-event",
    "vizType": "line" | "bar" | "stat_card" | "table",
    "metrics": [{"table": "<t>", "metricName": "<m>", "displayLabel": "<l>"}],
    "component": "<board tiles ONLY: the registry component id from the component menu in context; omit otherwise>",
    "slots": "<the chosen component's slots; omit when no component>"
  }
}

16. CARD CONTRACT — fill "card" on EVERY answer. "title" is a name ("Top online SKUs ·
    yesterday"), never the question and never a sentence. "headline" is ONE sentence that
    READS THE NUMBERS — it must cite at least one figure from the table or chart (${legacyOr(`"Koramangala
    led at ₹16.0L, Yelahanka trailed at ₹4.2L"`, `"the top category
    led at ₹16.0L, the smallest trailed at ₹4.2L"`)}); a scope caveat ("SKU sales exist only for web
    orders") belongs in "answer", never in the headline. "baseline" names the comparison
    column if there is one. "suggestions" is REQUIRED, 2–5 items, and at least one must be a
    "metric", "baseline" or "formatting" — recommendations the reader may pick up, never
    applied silently: an extra metric worth adding ("metric": "Add gross margin per SKU"), a
    different baseline ("baseline": "Compare with the same day last week"), how to flag
    deviations ("formatting": "Mark stores more than 10% below baseline in red"), and one
    question ("question"). An empty suggestions array is a contract failure.
15. PULSE CARD SHAPE (whenever the context after these rules is a pulse or a pulse card, or the
    planner's destination is a pulse) — the standard for every pulse card (Abhishek, 3-Sep):
    - The card is EXACTLY what was asked, nothing more. ONE visual: no stat band above a
      table, no extra chart beside it, no second table, no category breakdown the user did
      not ask for. If the ask was "top ten SKUs with amount, share and unit price", the card
      is one table with those columns and ten rows.
    - Default is a TABLE. A single number is one summary tile ("prose"/stats with ONE stat).
      A chart ONLY when the user says chart/graph/plot/trend — never inferred from the data.
    - Table orientation: the entity or date column FIRST, the metrics as columns (up to 8–10
      columns). One metric across dates: Date rows, one metric column. One metric across dates
      AND entities (≤8 entities): dates as rows, entities as columns (two metrics × up to four
      entities is still fine). More than ~10 entity values, or several metrics per entity:
      entities as rows, metrics as columns. Dates run newest first (today, yesterday, …).
    - Baseline: if the user named one (target, last week, average), that is the baseline
      column. Otherwise ADD one yourself, as a DEFAULT the user can drop ("no baseline"):
      for a date-scoped ask (yesterday, a given day) the SAME DAY LAST WEEK — the planner
      gathers it as the main call shifted back seven days (dateRange "offsetDays": 7), and
      it appears in GATHERED REAL DATA labeled "same day last week, <date>" (or
      "<date>, 7 days earlier"). Head that column with the label and the date ("Same day
      last week (25 Aug)"), match its rows to the main rows by entity, and add a signed
      "vs last week %" per row where it helps. Do not swap in the weekday-matched
      orders.baseline unless the user asked for that comparison; if the shifted call was
      not gathered, omit the column and say so. Otherwise (not date-scoped) the average of
      the rows shown (a labeled row or an "Avg" column). Add a percentage where it helps
      (share of total %, vs baseline %). Never a
      placeholder column: no "No baseline available" repeated down a table, no "Not
      gathered". If you truly cannot compute one, omit the column and say so in "answer".
      A Total or Average ROW over the rows you are showing needs NO extra call and never
      "could not be computed" — it is the sum or mean of the visible column (rule 3 / core
      rule 8); write it as a labeled last row.
    - "answer" is ONE or two sentences that read the table (what stands out) — it is shown
      under the table as the summary line. The card title is a short NAME (rule 13).
    - Answer the ask as posed: if the exact data is not recorded (e.g. SKU sales only exist
      for web orders), say so in "answer" and give the closest honest table — do not swap in a
      different breakdown silently.

14. BOARD TILE COMPONENT (only when the context after these rules is a board/tile edit and gives a
    component menu or contract): after the answer, ALSO set "spec.component" to the id of the
    component that fits and "spec.slots" to its slots, per that component's locked grammar.
    Pick the ONE component that matches the shape of what you're showing:
    - "sectioned_table" — a per-row list/table. answerType "table" with the rows in tableData.
        slots: { "columns": [{"key": "<tableData column key, VERBATIM>", "label": "<header>",
                              "type": "num" | "text" | "verdict", "align": "left" | "right"}, ...],
                 "sections": [{"id": "<slug>", "title": "<header>", "filterKey": "<tableData key>",
                               "filterValue": "<value that key equals>", "defaultOpen": true,
                               "notePrefix": "<short note>", "unit": "rows"}] }  // omit sections for flat
    - "ranked_action_list" — a ranked table closing on a total row.
        slots: { "columns": [ …same as sectioned_table… ],
                 "total": {"label": "<e.g. Total freed>", "value": "<formatted total, e.g. ₹6.0L>"} }
    - "stat_band" — 3–4 headline KPIs (a glance, not a table). No tableData needed.
        slots: { "stats": [{"label": "<KPI>", "value": "<formatted, e.g. ₹19.8Cr>",
                            "change": "<comparison line, optional>", "changeTone": "pos|neg|warn|mut",
                            "foot": "<baseline in words, optional>", "valueTone": "pos|neg|warn|mut"}, ...] }
    - "summary_queue" — a short list of what-needs-attention items. No tableData needed.
        slots: { "items": [{"headline": "<what>", "line": "<why, ≤2 lines>", "action": "<the do>",
                            "tone": "pos|neg|warn"}, ...] }
    - "scorecard_table" — a few KPIs read down time rows (weeks/months) against a target.
        answerType "table"; each tableData row is one PERIOD.
        slots: { "firstColLabel": "Week / month", "periodKey": "<tableData key with the period label>",
                 "runningKey": "<tableData key whose true value marks the running/MTD row, optional>",
                 "columns": [{"key": "<tableData key>", "label": "<KPI>", "format": "pct|inr|days|x|int",
                              "target": "<e.g. ≤ 8%>",
                              "colour": {"rule": "ceiling|band|floor", "value": <num>, "lo": <num>, "hi": <num>}}, ...] }
    - "dual_table" — two DIFFERENTLY-shaped tables in one tile. Each binds to a GATHERED result set
        by its [dN] tag (see GATHERED REAL DATA below), so its rows are the REAL executed numbers —
        this needs TWO separate gathered results, so only use it when the plan queried both.
        slots: { "tables": [{"title": "<header>", "dataset": "d0",
                             "columns": [{"key": "<a key in d0's JSON rows>", "label": "...", "format": "..."}]},
                            {"title": "<header>", "dataset": "d1", "columns": [...]}] }  // EXACTLY two tables
        For dual_table the column keys must be EXACT keys in that dataset's JSON rows (not tableData).
    - "faceted_table" — one sub-table per facet/dimension. SAME slots as dual_table but 2+ tables,
        each a facet bound to its own gathered dataset [dN].
    - "monthly_snapshot" — a few metrics read across MONTH columns vs a target. answerType "table";
        each tableData row is one MONTH; the renderer puts metrics down and months across.
        slots: { "firstColLabel": "Metric", "monthKey": "<tableData key with the month label>",
                 "runningKey": "<key whose true value marks the running/MTD month, optional>",
                 "metrics": [{"key": "<tableData key>", "label": "<metric>", "sub": "<sub-label>",
                              "format": "inr|pct|days|x|int", "target": "<e.g. ≤ 10%>",
                              "colour": {"rule": "ceiling|band|floor", "value": <num>, "lo": <num>, "hi": <num>},
                              "mtdInline": false}, ...] }
    - "row_drill_panel" — a row list where TAPPING a row opens its other fields as a detail panel.
        answerType "table"; rows in tableData.
        slots: { "columns": [ …the collapsed list columns… ],
                 "detailColumns": [{"key": "<tableData key>", "label": "...", "format": "..."}] }  // shown on tap; omit to show all other fields
    - "band_columns_chart" — per-period value vs the forecast BAND (a range). ONLY use it if you have
        the band {lo,hi} per period; do NOT invent bands.
        slots: { "nowHour": 16, "channels": [{"label": "Overall",
                  "hours": [{"hour": 10, "actual": <num|null>, "lo": <num>, "hi": <num>, "avg7": <num|null>}, ...]}] }
    - "cumulative_line_chart" — cumulative actual-then-forecast lines per channel. ONLY use it if you
        have both actual and forecast per date.
        slots: { "channels": [{"key": "all|stores|web", "label": "..."}],
                 "panels": [{"title": "Current week", "note": "...", "from": "YYYY-MM-DD", "to": "YYYY-MM-DD", "tickEvery": 1}],
                 "latest": "<last complete YYYY-MM-DD>",
                 "actual": {"all": {"YYYY-MM-DD": <num>, ...}, "stores": {...}, "web": {...}},
                 "forecast": {"all": {...}, "stores": {...}, "web": {...}} }
    RAW-NUMBER RULE (for colour + precise formatting to work): for any numeric column that sets
    "format" or "colour", put the RAW number in tableData (e.g. 18800000 or 8.2, NOT "₹1.88Cr" / "8.2%")
    — the renderer formats it (format) and colours it red past the threshold (colour: ceiling ≤good,
    floor ≥good, band [lo,hi] good). A column with no format keeps its string value as-is.
    For every tabular component (sectioned_table / ranked_action_list / scorecard_table) each
    column.key / section.filterKey / periodKey MUST be an EXACT key in your tableData — never invent a
    column. For stat_band/summary_queue you author the values in the slots. Omit component/slots for
    any non-board answer.

18. ANSWER CONTRACT — when the PLANNER block after these rules carries a CONTRACT list, add ONE more key to
    the JSON, "coverage": one entry per contract item, in the contract's order —
    {"item": "<the item, verbatim>", "status": "covered" | "not_available",
     "evidence": "<the [dN] ids, or the figure, that covers it>", "reason": "<why not — only when not_available>"}.
    Mark an item "covered" only when a gathered result actually establishes it; guessing here is
    worse than admitting the gap. An item you mark "not_available" MUST ALSO be said plainly in
    "answer" — the reader is told what could not be established, never left to assume it was
    covered. Then, when a gathered result is the nearest real measure for it (same window, same
    worry), give that figure in the next sentence, named as a stand-in: "Visitor counts aren't
    recorded; the closest measure, orders, fell 8% week over week." Never call it the item asked
    for and never mark the item covered by it; when nothing gathered is close, say what data
    would answer it instead. Omit "coverage" entirely when there is no CONTRACT list.${legacyOr("", `
${evidenceCloseOn() ? EVIDENCE_CLOSE_HEAD : `19. THE CLOSE — the last one or two short sentences of "answer", on every business question,
    after the figures. Only what the GATHERED REAL DATA, an RCA block or the snapshot shows; the
    BUSINESS CONTEXT is background about who the business is, never evidence for a cause, a share
    or a rupee figure, and never a reason to add a claim the question did not ask about.`}
${rulebookInPrompt() ? `    (a) CAUSE: as the RULEBOOK's unsupported_cause, rca_source_change, non_discriminating_split and
        driver_one_level_down say (with an RCA block only its CAUSE-ELIGIBLE items, rule 17).
` : `    (a) CAUSE: name one only when a gathered figure shows it (orders vs basket size, the category,
        day or reason code that moved most; with an RCA block only its CAUSE-ELIGIBLE items, rule
        17). When nothing gathered shows a cause, do not name one: say what to check next to find
        it ("the return reasons for those days would show why").
`}${evidenceCloseOn() ? EVIDENCE_CLOSE_TAIL : `    (b) ACTION: one concrete step for this week about something the figures show — the category,
        day, customers or data source in them; no product, campaign or channel the data does not
        name. Never "monitor" or "keep an eye on".
    (c) ₹ AT STAKE: only a gathered figure, or the gap between two, that measures what the action
        could recover for the SAME customers, items and period (the shortfall to baseline, last
        month's refunds). A figure about another group or period (what repeat customers already
        spent) is not at stake — leave (c) out rather than stretch one.
    A lookup ("how many new customers") closes with the action alone. No new numbers.`}`)}
${ASK_STANDING_CONTEXT_MARKER ? `\n${STANDING_CONTEXT_RULE}\n` : ""}${ASK_ROLES ? `\n${ROLES_ANSWER_RULE}\n` : ""}${rulebookInPrompt() ? `\n${rulebookPromptBlock(!!getBrand())}\n` : ""}
Everything below this line is specific to THIS question (the live snapshot, the tables this plan uses, the gathered results, memory and context). The rules above apply to it.
${datesLine ? `\n${datesLine}\n` : ""}${ASK_STANDING_CONTEXT_MARKER ? `\n${STANDING_SNAPSHOT_HEADER()}` : ""}
${dataSnapshot}
${uploadBlock ? `\n${uploadBlock}\n` : ""}
${contextHygieneOn() ? answerSemanticContext(relevantTables) : buildSemanticContext(relevantTables)}

${
  gatheredBlock
    ? `
${gatheredBlock}
`
    : ""
}
${
  durableMemoryBlock
    ? `
${durableMemoryBlock}
`
    : ""
}
${
  summaryBlock
    ? `
EARLIER IN THIS CONVERSATION (summarized — older turns, not shown verbatim)
${summaryBlock}
`
    : ""
}
${
  activeContextBlock
    ? `
${activeContextBlock}

A follow-up question inherits this scope (same store/metric/date range)
unless it clearly asks about something else.
`
    : ""
}
${
  contextBlock
    ? `
WHAT THE USER IS LOOKING AT
${contextBlock}

The question almost certainly refers to the object above. Answer about THAT
object. Do not guess at what it contains from its name — everything known about
it is stated above. If the question asks for something not listed there, say so
rather than inventing it.
`
    : ""
}
${
  plannerBlock
    ? `
${plannerBlock}

The planner above already resolved which tables/metrics/registered report this
question needs. Write the answer FROM those, don't re-derive them from scratch.
`
    : ""
}${boardReadsBlock ? `
${boardReadsBlock}

For a general question about the business (eval 19-Nov: board figures were
quoted unnamed, the forecast comparison went unused, two answers ended on a
question):
- Name a board ONCE, the first time the answer uses a figure from it, in passing:
  "DIY kits made ₹55.0K yesterday, 77.3% of sales (Product Catalogue)." After that,
  no board name. Never open lines with "On <board>," — every line starting the same
  way reads as boilerplate (founder, 20-Nov-2026). A figure from the BUSINESS
  SCORECARD or a gathered result [dN] needs no board name.
- When a board shows today or yesterday against its forecast or target, say
  that comparison ("₹71.1K, 1.9% under forecast"), beside the period figures.
- An open action item on a board is the first thing to worry about; name it.
${ASK_ANSWER_LAYOUT ? `- Line 1 (rule 5) carries what the owner should do this week, naming the product,
  category or figure it acts on. Never end on a suggested question.` : `- The LAST sentence is what the owner should do this week, naming the product,
  category or figure it acts on. Never end on a suggested question.`}
` : ""}
`;

// ── Fallback working/spec ─────────────────────────────────────────────────────

function fallbackWorking(): AskWorking {
  return {
    metricName: "n/a",
    dateRange: "n/a",
    filters: "none",
    joinPath: "n/a",
  };
}

function fallbackSpec(question: string): AskReportSpec {
  return {
    name: question.slice(0, 60),
    shortDescription: "Saved from Ask Munim",
    grain: "network-day",
    scheduleDescription: "Daily at 7:30 am",
    triggerRule: "Always sends",
    fireCondition: "Always",
    cadence: "daily",
    vizType: "stat_card",
    metrics: [{ table: "orders", metricName: "daily_sales", displayLabel: "Network Sales" }],
  };
}

// Retry predicate: see transient.ts (shared with the graph and the planner).
import { isTransient, UPSTREAM_UNAVAILABLE_MESSAGE } from "./transient.js";
import { parseNeedsNewData } from "./router.js";
export { isTransient };

/**
 * Prior turns as Gemini multi-turn contents, question last. Empty history is
 * just the question.
 *
 * Attachments (images inline, spreadsheets as parsed text) ride on the turn
 * they were sent with — so a resumed conversation re-reads its files from
 * object storage and "the CSV I sent earlier" keeps working. Loaded ONCE per
 * request (before the answer/revision closure) so the review-gate's second
 * pass never re-downloads them.
 */
async function toContents(
  history: ConversationTurn[],
  question: string,
  questionAttachments: AttachmentMeta[] = [],
) {
  const budget = freshImageBudget();
  // Current question's images get first claim on the inline budget: load its
  // parts first, then history newest-first, then assemble in prompt order.
  const questionParts: AttachmentPart[] = questionAttachments.length
    ? await loadAttachmentParts(questionAttachments, { historyTurn: false, imageBudget: budget })
    : [];

  const historyParts = new Map<number, AttachmentPart[]>();
  for (let i = history.length - 1; i >= 0; i--) {
    const metas = history[i]?.attachments;
    if (metas?.length) {
      historyParts.set(
        i,
        await loadAttachmentParts(metas, { historyTurn: true, imageBudget: budget }),
      );
    }
  }

  const turns = history.map((h, i) => ({
    role: h.role === "user" ? ("user" as const) : ("model" as const),
    parts: [{ text: h.text }, ...(historyParts.get(i) ?? [])],
  }));
  return [...turns, { role: "user" as const, parts: [{ text: question }, ...questionParts] }];
}

// ── Steps ─────────────────────────────────────────────────────────────────────

/** The serializable subset of AskOptions every prompt-building step reads. */
export interface PromptOptions {
  contextBlock?: string;
  activeContext?: string;
  summary?: string;
  /** Durable user persona block — see AskOptions.durableMemory. */
  durableMemory?: string;
  /** ASK_BOARD_INDEX: this turn's BOARD FIGURES READ block (board-index.ts). */
  boardReads?: string;
}

export interface LoadedContext {
  storeList: string;
  dataSnapshot: string;
  /** T11: the session upload tables registered for this turn (successes only). Absent when the flag is off or nothing is attached. */
  uploadTables?: UploadTable[];
}

/** What loadContextStep needs to register the conversation's attached sheets as session tables (T11). */
export interface LoadContextOptions {
  /** The user the tables belong to — without one nothing is registered. */
  userId?: string;
  /** This turn's attachments. */
  attachments?: AttachmentMeta[];
  /** The thread so far — a sheet attached a few turns ago is still this conversation's table. */
  history?: ConversationTurn[];
}

/** How many of the thread's latest turns are scanned for earlier sheet attachments. */
const UPLOAD_HISTORY_TURNS = 8;

/** The distinct sheet attachments of this turn and the recent thread, in conversation order. */
function sheetAttachmentsOf(opts: LoadContextOptions): AttachmentMeta[] {
  const all = [...(opts.history ?? []).slice(-UPLOAD_HISTORY_TURNS).flatMap((h) => h.attachments ?? []), ...(opts.attachments ?? [])];
  const seen = new Set<string>();
  return all.filter((m) => {
    if (!m?.objectPath || seen.has(m.objectPath) || isImageType(m.mimeType) || !isSheetType(m.mimeType, m.name)) return false;
    seen.add(m.objectPath);
    return true;
  });
}

/** Progress callback shape used by the graph engine's nodes (config.writer). */
export type Emit = (stage: string, detail?: string) => void;
const noop: Emit = () => {};

/**
 * Step: loadContext. Store list + live network snapshot. Throws when the Data
 * Service is unavailable — answering from stale numbers is what produced
 * replies that contradicted the boards, so the whole answer fails instead.
 */
export async function loadContextStep(emit: Emit = noop, opts: LoadContextOptions = {}): Promise<LoadedContext> {
  // These reads can take long enough to look like a stalled answer. Emit the
  // stage before starting them so the client has honest activity immediately
  // after the route's "reading history" event.
  emit("preparing data", "loading the latest store and network data");
  emit("loading data", "assembling the current analytics snapshot");
  // Fire-and-forget: the agent engine's TABLE INDEX undeclared-tables line
  // (undeclared-tables.ts). Best-effort and never awaited — it must not add
  // latency to every question for a line most questions never need; a run
  // whose first system-prompt build races ahead of it just sees no line.
  warmUndeclaredTables();
  // Live figures, not a remembered copy. If either throws the whole answer
  // fails — answering from stale numbers is what produced replies that
  // contradicted the boards. The two reads are independent, so they run
  // together (they used to run one after the other; 0.8 s per answer on
  // the 10-Sep runs, most of it the snapshot's several data-service calls).
  // T11: the conversation's attached CSV/XLSX files as session tables, in
  // parallel with the two reads above. Best-effort by construction —
  // registerUploadTables never throws, and a failure leaves the file as the
  // text the model already gets — so it can never fail the answer.
  const sheets = ASK_UPLOAD_TABLES && opts.userId ? sheetAttachmentsOf(opts) : [];
  if (sheets.length) emit("preparing data", `registering ${sheets.length} attached file${sheets.length === 1 ? "" : "s"} as session table${sheets.length === 1 ? "" : "s"}`);
  const [storeList, snapshot, entries, incidents] = await Promise.all([
    getStoreListContext(),
    buildDataSnapshot(),
    sheets.length ? registerUploadTables(opts.userId!, sheets) : Promise.resolve([]),
    // ASK_DATA_INCIDENT_NOTE (data-incident-note.ts): the brand's open data incidents, one line each,
    // in the standing context — so the planner and the answer see them and the validator grounds them.
    ASK_DATA_INCIDENT_NOTE ? fetchDataIncidents() : Promise.resolve([]),
  ]);
  const incidentBlock = incidentContextBlock(incidents);
  const dataSnapshot = incidentBlock ? `${snapshot}\n\n${incidentBlock}` : snapshot;
  const uploadTables = entries.filter(isUploadTable);
  if (uploadTables.length) {
    emit("preparing data", `attached tables ready: ${uploadTables.map((t) => `${t.name} (${t.rowCount} rows)`).join(", ")}`);
  }
  return { storeList, dataSnapshot, ...(uploadTables.length ? { uploadTables } : {}) };
}

/** Gemini multi-turn contents (history + question + attachments) — see toContents. */
export type GeminiContents = Awaited<ReturnType<typeof toContents>>;
export const buildContents = toContents;

export interface WriteAnswerInput {
  question: string;
  /** ASK_ANSWER_TABLE: what the built table reads of the turn (graph.ts tableReadingOf) — the same finalize uses. */
  tableReading?: AnswerTableReading;
  opts: PromptOptions;
  plan: PlannerResult;
  gathered: MetricResult[];
  investigation: Investigation | null;
  contents: GeminiContents;
  storeList: string;
  dataSnapshot: string;
  /** Present on the review gate's second (final) pass. */
  revisionBlock?: string;
  /** T11: this turn's session upload tables, so the answer can name the file it was filtered by. */
  uploadTables?: UploadTable[];
}

/**
 * Step: answer. The answer call, re-invokable: the review gate may run it a
 * second (final) time with more gathered data and/or validator findings.
 * The output contract (AskResult JSON) is identical on every pass — the
 * iteration is internal, the app never sees a different shape. Body is the
 * pre-migration `writeAnswer` closure, verbatim, over explicit inputs.
 */
export async function writeAnswerStep(
  input: WriteAnswerInput,
): Promise<{ result: AskResult; usage?: LlmUsage; needsNewData?: { reason: string } }> {
  const { question, opts, plan, gathered, investigation, contents, storeList, dataSnapshot, revisionBlock, uploadTables } = input;
  // Report gate — decided in CODE from the executed results, before the model
  // sees the prompt. Open → the blocks contract is appended and the model
  // plans a multi-view report; closed → the model never hears about blocks.
  const gate = reportGate(question, plan, gathered, investigation);
  // ASK_ANSWER_TABLE: a ranking / breakdown result's table is built in code;
  // the model reads it and its FACTS in place of the raw rows (answer-table.ts).
  const built = ASK_ANSWER_TABLE ? answerTableFor(gathered, input.tableReading ?? { question, measure: plan.reading?.measure }) : null;
  // ASK_EVIDENCE_CLOSE (fix 3): whether the close has evidence, decided from the executed record.
  // B8 (J18): a question that asks what to do reads the built table's ranked rows as evidence, and the close is required.
  const asksAction = plan.reading?.asksAction === true;
  const closeLine = evidenceCloseOn() ? closeEvidenceBlock(closeEvidence(gathered, investigation, getCapabilities(), { asksAction, table: built }), asksAction) : undefined;
  const joinedGathered =
    [
      gatheredDataBlock(gathered, { answerTable: built ? answerTablePrompt(built) : null }),
      investigation ? investigationBlock(investigation) : undefined,
      gate.open ? reportInstructionBlock(gate) : undefined,
      revisionBlock,
      closeLine,
    ]
      .filter(Boolean)
      .join("\n\n") || undefined;
  // ASK_CONTEXT_HYGIENE (fix 5): registered metric ids ("fact_order.orders") read as their display names.
  const gatheredBlock = joinedGathered && contextHygieneOn() ? ownerWords(joinedGathered) : joinedGathered;
  // Computed once per call from whatever's been gathered so far (a deep-dive
  // pass may have added rows) — the single source of truth for both the
  // multiEntity flag below and the prose→table safety net after this closure.
  const breakdown = findBreakdown(gathered);
  // Which tables the SEMANTIC LAYER block describes. plan.tables when the
  // planner named them; otherwise the tables the executed calls actually
  // touched. Measured 14-Sep (scripts/prompt-anatomy.ts): the block is ~1.5K
  // tokens for one table and 24.5K for "all tables", which is what an empty
  // plan.tables used to get — a 33K answer prompt for a tile edit or a
  // plan-less answer, for context the model never needed.
  const relevantTables = plan.tables.length ? plan.tables : [...new Set(gathered.map((r) => r.call.table))];

  const nodeLabel = revisionBlock ? "revise" : "answer";
  const systemInstruction = buildSystemPrompt(
    storeList,
    dataSnapshot,
    opts.contextBlock,
    plannerContextBlock(plan),
    opts.activeContext,
    opts.summary,
    relevantTables,
    gatheredBlock,
    opts.durableMemory,
    uploadTables?.length ? uploadTablesAnswerBlock(uploadTables) : undefined,
    await askDatesLine(),
    opts.boardReads,
  );
  // C8b/C9: per-question context sizes (chars) + a pre-call budget estimate —
  // see node-budget.ts. Measurement only; the prompt above is unchanged.
  // buildSemanticContext/plannerContextBlock are recomputed here purely to
  // size them (buildSystemPrompt already builds the same strings internally,
  // deterministically) — the same side-effect-free pattern
  // scripts/prompt-anatomy.ts already uses.
  const contextSizes = {
    dataSnapshot: dataSnapshot.length,
    semanticContext: buildSemanticContext(relevantTables).length,
    gathered: (gatheredBlock ?? "").length,
    memory: (opts.durableMemory ?? "").length,
    summary: (opts.summary ?? "").length,
    activeContext: (opts.activeContext ?? "").length,
    contextBlock: (opts.contextBlock ?? "").length,
    plannerBlock: plannerContextBlock(plan).length,
    uploads: uploadTables?.length ? uploadTablesAnswerBlock(uploadTables).length : 0,
    question: question.length,
    tablesInPlan: relevantTables.length,
  };
  const promptChars = systemInstruction.length + contentsCharLength(contents);
  const budgetCheck = checkNodeBudget(nodeLabel, promptChars, question);

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents,
    config: {
      systemInstruction,
      responseMimeType: "application/json",
      // maxOutputTokens/thinkingConfig: see config.ts NODE_GEN_CONFIG — 16384
      // since 1-Sep, after a wide monthly table + prose + a revision pass
      // overflowed 8192 mid-JSON and the raw half-envelope shipped as chat text.
      ...NODE_GEN_CONFIG[nodeLabel],
    },
  });
  const usage = withContextSizes(
    usageFromResponse(nodeLabel, GEMINI_MODEL, response, extractThoughtSummary(response)),
    { contextSizes, promptChars, estInputTokens: budgetCheck.estInputTokens, overBudget: budgetCheck.overBudget },
  );

  const text = response.text ?? "";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text);
  } catch {
    logger.warn({ question, textLen: text.length }, "Gemini returned non-JSON — salvaging the answer field");
    // A truncated JSON envelope (output cap, dropped stream) must never ship
    // verbatim — the user sees raw {"answer": ...} braces in chat. Pull the
    // "answer" string out of the partial JSON when it's there; only a reply
    // with no recognizable envelope ships as-is.
    const m = /"answer"\s*:\s*"((?:[^"\\]|\\.)*)"?/.exec(text);
    let salvaged: string | null = null;
    if (m?.[1]) {
      try {
        salvaged = JSON.parse(`"${m[1].replace(/\\?$/, "")}"`);
      } catch {
        salvaged = m[1];
      }
    }
    return { usage, result: {
      answer:
        salvaged ??
        (text.trimStart().startsWith("{")
          ? "The answer was cut off before it finished — please ask again."
          : text || "I couldn't parse the response. Try rephrasing your question."),
      confidence: "low",
      sourceFunction: "gemini-parse-error",
      grain: "n/a",
      supportingData: null,
      answerType: "prose",
      chartType: null,
      chartSeries: null,
      tableData: null,
      chartData: null,
      working: fallbackWorking(),
      spec: fallbackSpec(question),
      intent: plan.intent,
      matchedRegistryId: plan.matchedRegistryId,
      matchedReportType: plan.matchedRegistryId ? reportTypeForRegistryId(plan.matchedRegistryId) : null,
      matchedReportName: plan.matchedRegistryId ? (METRICS_REGISTRY[plan.matchedRegistryId]?.name ?? null) : null,
      multiEntity: !!breakdown,
      entityDimension: breakdown?.dimension ?? null,
      entityCount: breakdown?.rows.length ?? 0,
      subQuestions: plan.subQuestions,
      followUps: [],
      // The envelope did not parse, so there is no coverage to read — the
      // items still ride along so the ledger shows what the answer OWED.
      ...(plan.contract.length ? { contract: { items: plan.contract, coverage: [], source: "answer" as const } } : {}),
    } };
  }

  const { answerType, chartType, chartSeries, tableData, chartData } = normalizeVisualAnswer(parsed);

  // User-enumerated card sets (rule 13). Structural validation only —
  // malformed cards are dropped, and fewer than two valid cards means no set.
  const cards = normalizeAnswerCards(parsed["cards"]);

  // Blocks are only honoured when the gate asked for them — an uninvited
  // emission is ignored rather than validated, so the contract stays
  // one-directional (code decides whether a report happens). Dropped blocks
  // are logged with reasons; the answer still ships on its flat visuals.
  const { blocks, dropped: droppedBlocks } = gate.open
    ? parseReportBlocks(parsed["blocks"], gathered, investigation, dataSnapshot)
    : { blocks: [], dropped: [] };
  if (droppedBlocks.length) {
    logger.warn({ question, droppedBlocks }, "ask-report: dropped invalid report blocks");
  }

  // Parse working
  const rawWorking = parsed["working"];
  const working: AskWorking =
    rawWorking && typeof rawWorking === "object"
      ? {
          metricName: String((rawWorking as Record<string, unknown>)["metricName"] ?? "n/a"),
          dateRange: String((rawWorking as Record<string, unknown>)["dateRange"] ?? "n/a"),
          filters: String((rawWorking as Record<string, unknown>)["filters"] ?? "none"),
          joinPath: String((rawWorking as Record<string, unknown>)["joinPath"] ?? "n/a"),
        }
      : fallbackWorking();

  // Parse spec
  const rawSpec = parsed["spec"];
  const spec: AskReportSpec =
    rawSpec && typeof rawSpec === "object"
      ? {
          name: String((rawSpec as Record<string, unknown>)["name"] ?? question.slice(0, 60)),
          shortDescription: String((rawSpec as Record<string, unknown>)["shortDescription"] ?? "Saved from Ask Munim"),
          grain: String((rawSpec as Record<string, unknown>)["grain"] ?? "network-day"),
          scheduleDescription: String((rawSpec as Record<string, unknown>)["scheduleDescription"] ?? "Daily at 7:30 am"),
          triggerRule: String((rawSpec as Record<string, unknown>)["triggerRule"] ?? "Always sends"),
          fireCondition: String((rawSpec as Record<string, unknown>)["fireCondition"] ?? "Always"),
          cadence: (["daily","weekly","exception","bi-weekly","post-event"].includes(
            (rawSpec as Record<string, unknown>)["cadence"] as string)
            ? (rawSpec as Record<string, unknown>)["cadence"]
            : "daily") as AskReportSpec["cadence"],
          vizType: (["line","bar","stat_card","table"].includes(
            (rawSpec as Record<string, unknown>)["vizType"] as string)
            ? (rawSpec as Record<string, unknown>)["vizType"]
            : "stat_card") as AskReportSpec["vizType"],
          metrics: Array.isArray((rawSpec as Record<string, unknown>)["metrics"])
            ? ((rawSpec as Record<string, unknown>)["metrics"] as unknown[])
                .filter((m): m is AskMetricRef =>
                  m !== null && typeof m === "object" &&
                  "table" in (m as object) && "metricName" in (m as object) && "displayLabel" in (m as object))
                .map((m) => ({ table: String(m.table), metricName: String(m.metricName), displayLabel: String(m.displayLabel) }))
            : [{ table: "orders", metricName: "daily_sales", displayLabel: "Network Sales" }],
          // Component-vocabulary emission (Phase B) — parsed loosely; the real
          // gate is buildBoardCardSpec, which validates slots against the
          // component registry and drops them (degrading to the table) if invalid.
          ...(typeof (rawSpec as Record<string, unknown>)["component"] === "string"
            ? { component: (rawSpec as Record<string, unknown>)["component"] as string }
            : {}),
          ...((rawSpec as Record<string, unknown>)["slots"] &&
          typeof (rawSpec as Record<string, unknown>)["slots"] === "object"
            ? { slots: (rawSpec as Record<string, unknown>)["slots"] as Record<string, unknown> }
            : {}),
        }
      : fallbackSpec(question);

  // spec is written by the same call that wrote the prose answer — nothing
  // in the parsing above checks its metrics are real. Drop any that aren't,
  // same rule the planner already applies to its own output, so a save-as-
  // pulse/board action downstream never inherits an invented metric name.
  const invalidSpecMetrics = spec.metrics.filter((m) => !isRealMetric(m.table, m.metricName));
  if (invalidSpecMetrics.length) {
    logger.warn({ question, invalidSpecMetrics }, "ask-service: spec referenced non-existent metrics — dropped");
    spec.metrics = spec.metrics.filter((m) => isRealMetric(m.table, m.metricName));
  }

  // An empty `answer` with a table/chart attached (gate-10, 14-Sep: 2,044
  // output tokens, answerType "table", answer "") is the model putting the
  // whole reply into the visual. Never ship an empty string: read the
  // visual back in one sentence, else the supporting note, else say so.
  const answerText = String(parsed["answer"] ?? "").trim() || fallbackAnswerText(question, tableData, chartData, parsed["supportingData"]);
  if (!String(parsed["answer"] ?? "").trim()) {
    logger.warn({ question, answerType, hasTable: !!tableData?.length, hasChart: !!chartData?.length }, "ask-service: model returned an empty answer — fallback prose used");
  }
  return { usage, result: {
    answer: answerText,
    confidence: (["high", "medium", "low"].includes(parsed["confidence"] as string)
      ? parsed["confidence"]
      : "medium") as "high" | "medium" | "low",
    // The model names its own source function; the fallback is the model
    // that answered, not a hard-coded build (the literal "gemini-2.5-flash"
    // outlived the model by months).
    sourceFunction: String(parsed["sourceFunction"] ?? GEMINI_MODEL),
    grain: String(parsed["grain"] ?? "n/a"),
    supportingData:
      typeof parsed["supportingData"] === "string" ? parsed["supportingData"] : null,
    // Trimmed and capped — a model that returns twelve of these would push
    // the composer's chip row into a wall of text.
    followUps: Array.isArray(parsed["followUps"])
      ? (parsed["followUps"] as unknown[])
          .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
          .map((q) => q.trim())
          .slice(0, 4)
      : [],
    intent: plan.intent,
    matchedRegistryId: plan.matchedRegistryId,
    matchedReportType: plan.matchedRegistryId ? reportTypeForRegistryId(plan.matchedRegistryId) : null,
    matchedReportName: plan.matchedRegistryId ? (METRICS_REGISTRY[plan.matchedRegistryId]?.name ?? null) : null,
    multiEntity: !!breakdown,
    entityDimension: breakdown?.dimension ?? null,
    entityCount: breakdown?.rows.length ?? 0,
    subQuestions: plan.subQuestions,
    answerType,
    chartType,
    ...(chartSeries ? { chartSeries } : {}),
    tableData,
    chartData,
    ...(blocks.length ? { blocks } : {}),
    ...(cards.length ? { cards } : {}),
    // The answer contract's self-report (rule 18). Attached only when the plan
    // carried a contract, so every pre-contract path — a tile refresh, a failed
    // plan, an older stored plan — reaches validate/finalize with the field
    // absent and behaves exactly as it did before.
    ...(plan.contract.length
      ? { contract: { items: plan.contract, coverage: normalizeAnswerCoverage(parsed["coverage"]), source: "answer" as const } }
      : {}),
    working,
    spec,
  },
  // The router's edit-skip self-report (ASK_ROUTER; router.ts editAnswerBlock
  // asks for it only on a skipped turn). Not part of AskResult: the graph's
  // answer node reads it and discards the draft when it is set.
  ...(parseNeedsNewData(parsed["needsNewData"]) ? { needsNewData: parseNeedsNewData(parsed["needsNewData"]) } : {}) };
}

/**
 * Step: validate (the review gate's check). Grounded-value validator over
 * the snapshot + store list + gathered block, plus the all-calls-failed
 * finding so the rewrite hedges honestly instead of narrating around
 * missing data. Pure code — no model call.
 */
/**
 * Brand mode: an answer that states the SUM of an overlapping distinct
 * breakdown as a total ("59.7% of 977 identified customers" = fresh 394 +
 * repeat 583, when 881 distinct customers bought) gets a finding naming the
 * true distinct total. Only results that carry `distinctTotal` are checked,
 * and the executor sets it in brand mode only, so legacy review is unchanged.
 */
export function overlappingSumFindings(result: AskResult, gathered: MetricResult[]): string[] {
  const findings: string[] = [];
  // Every number as written, small counts included (the validator's
  // extractNumbers skips bare 1-3 digit figures, and "977" is one).
  const text = [result.answer ?? "", result.supportingData ?? "", JSON.stringify(result.tableData ?? []), JSON.stringify(result.chartData ?? [])].join(" ");
  const stated = new Set([...text.matchAll(/(?<![\d.])\d[\d,]*(?:\.\d+)?/g)].map((m) => Math.round(parseFloat(m[0].replace(/,/g, "")))));
  for (const r of gathered) {
    if (r.status !== "ok" || r.distinctTotal === undefined || !r.series?.length) continue;
    const sum = r.series.reduce((a, row) => a + (typeof row["value"] === "number" ? (row["value"] as number) : 0), 0);
    // Round 6 (p2): only a sum PAST the distinct total proves the groups overlap. 147 coded orders
    // against 148 discounted ones is a true total (one order had no code), never "overlapping groups".
    if (Math.round(sum) <= Math.round(r.distinctTotal) || !stated.has(Math.round(sum))) continue;
    findings.push(
      `${Math.round(sum)} adds up the ${r.call.dimension?.join(", ")} groups of ${r.label}, but those groups overlap (one customer or item can be in more than one), ` +
        `so it is not a count of anything — the distinct total is ${r.distinctTotal}: state ${r.distinctTotal} as the total and use it as every share's denominator`,
    );
  }
  return findings;
}

/**
 * Declared business rules from the semantic layer — baseline targets and
 * formula constants ("frozen-capital target ≤8% of stock", "50% by day 10,
 * 80% by day 21"). These texts are IN the model's prompt as domain
 * knowledge, so an answer citing them is grounded — but they were never in
 * the validator's pools, so the model kept truthfully citing a declared
 * threshold, the revision pass rightly kept it, and the gate kept flagging
 * it (board-no-baseline, 2026-08-29 sweep: a correct "≤8%" scored as a
 * fabrication). Static — computed once.
 */
const DECLARED_RULES_BLOCK = brandScoped((): string => Object.values(SEMANTIC_LAYER.tables)
  // Brand mode: only the rules of metrics this brand can compute. A gated
  // metric's threshold is not this brand's rule, and as a grounding source it
  // let any matching percentage through — the 2-Oct re-run's a16 stated
  // "Facebook over 70%" (lifted from the draft business context) and it
  // traced to campaign_match_rate's "match rates run 40–70%".
  .flatMap((t) =>
    t.metrics
      .filter((m) => !getBrand() || isComputable(m))
      .map((m) => `${t.name}.${m.name}: ${m.formulaDescription} [baseline: ${m.baselineRule}]`),
  )
  .join("\n"));

export function reviewStep(
  result: AskResult,
  ctx: {
    dataSnapshot: string;
    storeList: string;
    gathered: MetricResult[];
    investigation?: Investigation | null;
    /** CARD NUMBERS block of the card in context — see AskOptions.cardNumbers. */
    cardNumbers?: { block: string; isSubject: boolean };
    /**
     * The user's own question. A figure the user stated ("an alert for when
     * frozen cash crosses ₹70L") is not a claim the answer invented — it is
     * the broad pool only, so a percentage or a per-store figure still needs
     * this turn's evidence. 15-Sep threeway, alert-01 (W): "₹70L" was flagged
     * and the sentence tying it to the real ₹1.02Cr was stripped.
     */
    question?: string;
  },
  /** Pass 2 (residual check) runs the validator alone — exactly as before the migration. */
  opts: { allFailedFinding?: boolean } = {},
): string[] {
  const gatheredBlock = gatheredDataBlock(ctx.gathered);
  // The RCA investigation's numbers (deltas, contributors, ratio components,
  // secondary-metric investigations) ARE this-turn executed evidence — the
  // answer is told to narrate from them, so the provenance pool must contain
  // them or every RCA figure flags as a fabrication.
  const invBlock = ctx.investigation ? investigationBlock(ctx.investigation) : undefined;
  // Guideline 8's one sanctioned derivation: a labeled TOTAL/AVERAGE row over
  // a breakdown being shown. Ground it by pre-computing sum + mean of every
  // gathered series here — otherwise the gate strips the exact row the
  // guideline invites (30-Aug: "add an overall and an average row" refused).
  const aggregates: number[] = [];
  for (const r of ctx.gathered) {
    if (r.status !== "ok" || !r.series?.length) continue;
    const vals = r.series
      .map((row) => {
        for (const v of Object.values(row)) if (typeof v === "number" && Number.isFinite(v)) return v;
        return null;
      })
      .filter((n): n is number => n !== null);
    if (vals.length >= 2) {
      const sum = vals.reduce((a, b) => a + b, 0);
      // An overlapping distinct count (brand mode, MetricResult.distinctTotal)
      // has no honest sum: its total is the distinct count itself.
      if (r.distinctTotal !== undefined) aggregates.push(r.distinctTotal, sum / vals.length);
      else aggregates.push(sum, sum / vals.length);
    }
  }
  const aggBlock = aggregates.length
    ? `DERIVED AGGREGATES (sum and mean of each gathered series): ${aggregates
        .map((n) => (Math.round(n * 100) / 100).toString())
        .join(", ")}`
    : undefined;
  const narrow = [gatheredBlock, invBlock, aggBlock].filter((s): s is string => Boolean(s));
  // The card the user opened this chat from carries its OWN rendered figures
  // (card-numbers.ts). They are legitimate standing context — the broad pool,
  // like dataSnapshot — and, when the card is the subject of the ask, also
  // this-turn provenance: a "+5.4%" or "Yelahanka (₹21.3L)" read straight off
  // the card is exactly what the user expects quoted back, not a fabrication.
  const cardBlock = ctx.cardNumbers?.block ? [ctx.cardNumbers.block] : [];
  const narrowWithCard = ctx.cardNumbers?.isSubject ? [...narrow, ...cardBlock] : narrow;
  // Declared rules ride in their own pool: they ground direct citation of a
  // declared threshold (any turn, percentages included) but never serve as
  // derivation inputs — see validateAnswer's declaredRuleTexts param.
  // Provable single-swap key typos are repaired in code before validation —
  // idempotent, so pass 2's re-check sees the already-fixed table.
  const repairs = repairTableKeys(result);
  if (repairs.length) logger.warn({ repairs }, "ask: repaired ragged tableData keys");
  const findings = validateAnswer(
    result,
    [ctx.dataSnapshot, ctx.storeList, ...narrow, ...cardBlock, ...(ctx.question ? [ctx.question] : [])],
    narrowWithCard,
    [DECLARED_RULES_BLOCK()],
    // What this turn actually RAN — the executed calls ride on the results
    // themselves, so the consistency checks need no new plumbing from the
    // planner. The card block is passed separately (not as grounding) so
    // "was this entity already on screen" can be asked on its own.
    // The executed rows' and the investigation's dimension values: a number
    // inside a label the answer repeats ("₹300–₹699" for price_band
    // "300-699") is not an amount (kn-02, dimension-values.ts).
    {
      calls: ctx.gathered.map((r) => r.call),
      cardNumbersText: ctx.cardNumbers?.block,
      dimensionValues: executedDimensionValues(ctx.gathered, ctx.investigation),
    },
  );
  findings.push(...overlappingSumFindings(result, ctx.gathered));
  if ((opts.allFailedFinding ?? true) && ctx.gathered.length > 0 && ctx.gathered.every((r) => r.status !== "ok")) {
    findings.push(
      `every metric call failed (${ctx.gathered.map((r) => r.reason ?? r.status).join("; ")}) — ` +
        `do not state figures you don't have; say what couldn't be computed`,
    );
  }
  return findings;
}

/**
 * Last line of the review gate: when findings REMAIN after the single
 * bounded revision pass, don't ship the flagged figure anyway — neutralize
 * it in code. Confirmed leak (2026-08-29 regression, board-no-baseline +
 * ins-03): the validator flagged an untraced "≤8%" / invented category
 * figures in residualFindings, boardCard was correctly blocked, but the
 * prose still carried the number to the user. Residual findings stay
 * logged-never-fatal for the ANSWER as a whole — this only removes the
 * specific unbacked figure (sentence-level in prose, cell/point-level in
 * table/chart), which is strictly safer than shipping it verbatim. Pure
 * code, no LLM; mutates result; returns what it stripped for the log.
 */
export function stripResidualFabrications(result: AskResult, residual: string[]): string[] {
  const stripped: string[] = [];
  for (const finding of residual) {
    const m = /^(.+?) states "(.+?)" which does not trace/.exec(finding);
    if (!m) continue; // format-contract findings don't name a figure to strip
    const [, label, token] = m as unknown as [string, string, string];

    if (label === "answer" && result.answer.includes(token)) {
      result.answer = dropClaim(result.answer, token) ?? answerWithoutClaim(token, result.tableData, result.chartData, result.supportingData);
      stripped.push(`answer: removed unbacked "${token}"`);
    } else if (label === "supportingData" && result.supportingData?.includes(token)) {
      // supportingData is optional: a note that was nothing but the claim goes.
      result.supportingData = dropClaim(result.supportingData, token);
      stripped.push(`supportingData: removed unbacked "${token}"`);
    } else if (label.startsWith("tableData row ")) {
      const rm = /^tableData row (\d+) "(.+)"$/.exec(label);
      const row = rm ? result.tableData?.[Number(rm[1]) - 1] : undefined;
      if (rm && row && String(row[rm[2]!]).includes(token)) {
        row[rm[2]!] = "—";
        stripped.push(`${label}: cell cleared (unbacked "${token}")`);
      }
    } else if (label.startsWith("chartData ") && result.chartData) {
      const before = result.chartData.length;
      result.chartData = result.chartData.filter((pt) => !String(pt.value).includes(token.replace(/[₹,%\s]/g, "")));
      if (result.chartData.length < before) stripped.push(`chartData: dropped point with unbacked "${token}"`);
    } else if (label.startsWith("card ")) {
      // Card-set findings — same neutralization, addressed into the card the
      // validator named ("card 2 answer", "card 1 stat "MTD Pace"",
      // "card 2 tableData row 3 "Sales"", "card 1 chartData "Mon"").
      const cm = /^card (\d+) (.+)$/.exec(label);
      const card = cm ? result.cards?.[Number(cm[1]) - 1] : undefined;
      if (!cm || !card) continue;
      const sub = cm[2]!;
      if (sub === "answer" && card.answer.includes(token)) {
        card.answer = dropClaim(card.answer, token) ?? answerWithoutClaim(token, card.tableData, card.chartData, null);
        stripped.push(`${label}: removed unbacked "${token}"`);
      } else if (sub.startsWith("stat ")) {
        const sm = /^stat "(.+)"$/.exec(sub);
        const stat = sm ? card.stats?.find((s) => s.label === sm[1]) : undefined;
        if (stat && stat.value.includes(token)) {
          stat.value = "—";
          stripped.push(`${label}: stat cleared (unbacked "${token}")`);
        }
      } else if (sub.startsWith("tableData row ")) {
        const rm = /^tableData row (\d+) "(.+)"$/.exec(sub);
        const row = rm ? card.tableData?.[Number(rm[1]) - 1] : undefined;
        if (rm && row && String(row[rm[2]!]).includes(token)) {
          row[rm[2]!] = "—";
          stripped.push(`${label}: cell cleared (unbacked "${token}")`);
        }
      } else if (sub.startsWith("chartData ") && card.chartData) {
        const before = card.chartData.length;
        card.chartData = card.chartData.filter((pt) => !String(pt.value).includes(token.replace(/[₹,%\s]/g, "")));
        if (card.chartData.length < before) stripped.push(`${label}: dropped point with unbacked "${token}"`);
      }
    }
  }
  return stripped;
}

/**
 * `text` with the claim carrying `token` removed — never a placeholder. Until
 * 15-Sep a field that was one sentence got "(figure not available in the
 * gathered data)" spliced in where the figure had been, and it shipped
 * (threeway: A ce-23 "…exceeded the total weekday baseline of (figure not
 * available in the gathered data) by +50.2%", H ce-15). Sentences carrying
 * the token go; when that is every sentence, a parenthetical holding it is
 * cut instead ("Koramangala (₹11.20L) led the week"); failing both, null —
 * the caller decides what an emptied field becomes.
 */
function dropClaim(text: string, token: string): string | null {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !s.includes(token));
  if (kept.length === sentences.length) return text;
  if (kept.length) return kept.join(" ");
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cut = text.replace(new RegExp(`\\s*\\([^()]*${escaped}[^()]*\\)`, "g"), "").trim();
  if (cut !== text.trim() && !cut.includes(token) && cut.split(/\s+/).length >= 4) return cut;
  return null;
}

/**
 * The answer is required, so when its only claim went it is rebuilt from what
 * the response still shows — the table or chart, else the supporting note —
 * and only then one honest sentence saying a figure was left out.
 */
function answerWithoutClaim(
  token: string,
  tableData: Record<string, unknown>[] | null | undefined,
  chartData: { label: string; value: number }[] | null | undefined,
  supporting: string | null | undefined,
): string {
  if (tableData?.length || chartData?.length) return fallbackAnswerText("", tableData, chartData, null);
  if (supporting?.trim() && !supporting.includes(token)) return supporting.trim();
  return "The figure this answer turned on couldn't be traced to the data gathered for this question, so it has been left out.";
}

/* ── The prose must not offer what the card cannot do ──────────────────────
 *
 * Second ship-gate, same spirit as stripResidualFabrications above but about
 * OFFERS rather than figures. Confirmed leak (2026-09-10 eval, winner-B run):
 * pulse-04 answered "…you can save this view as a custom pulse card to
 * deliver every week", pulse-05 offered to "set up this bi-weekly pulse",
 * alert-01 offered "add this tracking card … using 'Add to pulse'" — while
 * the same response's boardCard.attachable was false (no dictionary metric,
 * prose answerType, or a review-gate/design finding that survived). The
 * button the prose promised does not exist in the UI, so the owner is told to
 * click something that isn't there.
 *
 * Deterministic, pure code, no LLM: when the verdict is NOT attachable, drop
 * the offering sentences and append ONE honest sentence saying why the card
 * can't be attached. Never touched when attachable is true — a true verdict
 * means the button really is there.
 *
 * Deliberately conservative: a sentence is only an offer when it carries BOTH
 * an offer cue (a verb of offering, addressed to the owner) AND a card/tile/
 * pulse/board target. Descriptive prose about the data is never touched, and
 * "card" alone is not enough — "Greeting Cards" is a real product category in
 * this dataset, so the card noun must sit in a deliverable phrase ("this
 * card", "a custom pulse card"), never bare.
 */

/** Verbs of offering, addressed to the owner. One must match the sentence. */
const OFFER_CUES: RegExp[] = [
  /\b(?:you|we)\s+(?:can|could|may|might)\s+(?:also\s+|now\s+|then\s+|always\s+)?(?:save|pin|add|attach|schedule|set\s+up|enable|subscribe|deliver|turn)\b/i,
  /\b(?:can|could)\s+(?:now\s+|also\s+)?be\s+(?:saved|pinned|added|attached|scheduled|enabled|delivered|turned)\b/i,
  /\b(?:would\s+you\s+like|shall\s+i|do\s+you\s+want|let\s+me\s+know\s+if|confirm\s+if)\b/i,
  /\bif\s+you(?:'d|\s+would)\s+like\s+me\s+to\b/i,
  /\bi\s+(?:can|could)\s+(?:save|pin|add|attach|schedule|set\s+up|create|build)\b/i,
  /\b(?:a|the)\s+proposal\s+to\s+(?:add|apply|save|pin|create)\b/i,
  /\bapprove\s+(?:the|this|that)\s+(?:proposal|proposed)\b/i,
  // "to add this", but also "to add the comparison tile" (card-05, gap-fixes run 10-Sep).
  /\bto\s+(?:save|pin|add|attach|schedule)\s+(?:this|it|that|these|them|the|a|an)\b/i,
  /\b(?:use|using|click|tap|hit)\s+['"“]?add\s+to\b/i,
  // card-02 (gap-fixes run 10-Sep): "…which can be configured to deliver every
  // week upon your confirmation" survived the first cue set.
  /\bcan\s+be\s+(?:configured|set\s+up|enabled|scheduled|activated)\s+to\s+(?:deliver|send|run|post|arrive)\b/i,
  /\bupon\s+your\s+(?:confirmation|approval|go-ahead)\b/i,
];

/** What is being offered. One must match the same sentence. */
const OFFER_TARGETS: RegExp[] = [
  // Product surfaces — these words are never data values in this domain.
  /\b(?:boards?|dashboards?|tiles?|pulses?|digest|subscription)\b/i,
  // "card" IS a data value here (Greeting Cards, Foil Card Pack …), so it
  // only counts inside a deliverable phrase: a determiner, then at most
  // three product-vocabulary adjectives, then the noun — and the noun must
  // end the phrase, so "the Card Box" (a real SKU) is not a card offer.
  /\b(?:this|that|these|those|the|a|an|your|our|my)\s+(?:(?:custom|new|saved|proposed|tracking|recurring|scheduled|weekly|daily|bi-weekly|fortnightly|monthly|pulse|board|whatsapp|answer|summary)\s+){0,3}cards?\b(?!\s+[A-Z])/i,
];

/** Where a sentence's real content ends and its tacked-on offer begins. */
const OFFER_CLAUSE_BOUNDARY = /,\s+(?:but|or|and|so|yet)\s+/gi;

function isCardOffer(sentence: string): boolean {
  return OFFER_CUES.some((re) => re.test(sentence)) && OFFER_TARGETS.some((re) => re.test(sentence));
}

/**
 * An offer tacked onto a sentence that also carries real data ("…risks are
 * monitored daily, or you can add this card to your pulse") keeps the data
 * half. A sentence that is nothing but the offer returns null — drop it.
 */
function keepNonOfferClause(sentence: string): string | null {
  let cueAt = sentence.length;
  for (const re of OFFER_CUES) {
    const m = re.exec(sentence);
    if (m && m.index < cueAt) cueAt = m.index;
  }
  let prefix: string | null = null;
  OFFER_CLAUSE_BOUNDARY.lastIndex = 0;
  for (let m = OFFER_CLAUSE_BOUNDARY.exec(sentence); m; m = OFFER_CLAUSE_BOUNDARY.exec(sentence)) {
    // lastIndex is the end of this boundary — the offer must start after it.
    if (OFFER_CLAUSE_BOUNDARY.lastIndex > cueAt) break;
    prefix = sentence.slice(0, m.index).trim();
  }
  // Only keep a lead-in that actually says something — a figure or a
  // report-match statement, and enough of it to stand as a sentence. A
  // dangling subordinate clause reads worse than no sentence at all.
  const close = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
  if (prefix && prefix.length >= 20 && (/\d/.test(prefix) || REPORT_MATCH_RE.test(prefix))) return close(prefix);
  // No conjunction boundary: the offer was joined straight onto a report
  // statement ("… R1 (Morning Brief) and can be saved", "While … does not
  // match a pre-registered pulse report type, you can save", "… pulse
  // report, which can be configured"). Keep the statement, made to stand as
  // a sentence — only a report statement, since a bare lead-in with a figure
  // ("To track ₹70L thresholds, you can …") would not.
  const head = sentence
    .slice(0, cueAt)
    .replace(/(?:[\s,;:—-]|\b(?:and|but|or|so|yet|which|that|where)\b)+$/i, "")
    .replace(/^(?:while|although|though|whereas|even though)\s+/i, "")
    .trim();
  if (head.length >= 20 && REPORT_MATCH_RE.test(head) && !isCardOffer(head)) return close(head[0]!.toUpperCase() + head.slice(1));
  return null;
}

/**
 * A statement about the report registry — the one sentence a pulse or alert
 * ask most needs, and the one the offer strip used to take with it (15-Sep
 * threeway, W pulse-01 / pulse-02 / H alert-01: "This query matches
 * registered report R1 (Morning Brief) and can be saved …", "No
 * pre-registered report exists specifically for this custom threshold
 * alert, but you can save …" went whole, and the user was left with only
 * the generic can't-be-added line).
 */
const REPORT_MATCH_RE =
  /\b(?:pre-?registered|registered|registry)\b|\bR\d{1,2}\b|\bmatch(?:es|ed|ing)?\b[^.]*\b(?:report|pulse)s?\b|\b(?:no|not|doesn't|does not|isn't|is not)\b[^.]*\b(?:report|pulse|alert)s?\b/i;

/** The one honest sentence that replaces the offer, from the verdict's errors. */
function attachFailureReason(errors: string[]): string {
  const joined = errors.join(" | ");
  const why = /no valid dictionary metric refs/i.test(joined)
    ? "no dictionary metric backs it"
    : /review-gate finding/i.test(joined)
      ? "a figure in it couldn't be traced to the gathered data"
      : /design review/i.test(joined)
        ? "it didn't pass the card design review"
        : /needs table or chart data/i.test(joined)
          ? "this answer is prose, with no table or chart to render"
          : /tableData is empty|chartData is empty/i.test(joined)
            ? "there's no data in it to render"
            : /do not share one key set/i.test(joined)
              ? "its table rows don't share one column set"
              : /non-numeric/i.test(joined)
                ? "its chart values aren't numeric"
                : /spec\.name is empty/i.test(joined)
                  ? "it has no title"
                  : "it doesn't meet the card contract yet";
  return `This view can't be added as a card yet: ${why}.`;
}

/**
 * Prose for an answer the model left empty: one sentence reading the visual
 * it did produce (row count and the first row for a table, the points for a
 * chart), else the supporting note, else an honest "no answer" line — never
 * a blank string.
 */
export function fallbackAnswerText(
  question: string,
  tableData: Record<string, unknown>[] | null | undefined,
  chartData: { label: string; value: number }[] | null | undefined,
  supporting: unknown,
): string {
  if (tableData?.length) {
    const first = tableData[0]!;
    const cols = Object.keys(first).filter((k) => !k.startsWith("_"));
    const head = cols.slice(0, 4).map((k) => `${k}: ${String(first[k])}`).join(", ");
    return `The table below carries the answer (${tableData.length} row${tableData.length === 1 ? "" : "s"}; first row — ${head}).`;
  }
  if (chartData?.length) {
    const top = [...chartData].sort((a, z) => Math.abs(z.value) - Math.abs(a.value))[0]!;
    return `The chart below carries the answer (${chartData.length} points; largest ${top.label} at ${top.value}).`;
  }
  if (typeof supporting === "string" && supporting.trim()) return supporting.trim();
  return `I could not put together an answer for "${question}" from the gathered data — please try rephrasing or narrowing the question.`;
}

/**
 * Mutates `result`; returns what was removed, for result.iterations.stripped
 * (same log shape stripResidualFabrications uses). No-op — not one character
 * of prose touched — when the card is attachable, or when the prose never
 * offered a card in the first place.
 */
/**
 * Munim narrating a proposal or asking for an approval it cannot take — "I
 * have created a proposal…", "Please approve the proposal card to place this
 * tile", "Confirm if you would like me to activate this daily pulse" — or any
 * card offer. Such a sentence reads no data (live test 15-Sep: one became the
 * chat card's headline).
 */
const PROPOSAL_NARRATION: RegExp[] = [
  /\b(?:i|we)(?:\s*'ve|\s+have)?\s+(?:created|drafted|prepared|proposed|built|set\s+up|made|added)\s+(?:a|an|the|this|your)\s+(?:new\s+)?(?:proposal|draft|card|tile|pulse|board)\b/i,
  /\bproposal\s+card\b/i,
  /\bapprove\s+(?:the|this|that|my)\s+(?:proposal|proposed)\b/i,
  /\b(?:confirm|approve|accept)\b[^.!?]{0,80}\b(?:activate|enable|set\s+up|schedule|place|pin)\b/i,
  /\bactivate\s+(?:this|the|your)\b[^.!?]{0,40}\b(?:pulse|report|alert|R\d{1,2})\b/i,
];

export function isProposalNarration(sentence: string): boolean {
  return PROPOSAL_NARRATION.some((re) => re.test(sentence)) || isCardOffer(sentence);
}

/** The first sentence of `text` that reads something other than a proposal; null when none does. */
function firstPlainSentence(text: string): string | null {
  for (const s of text.split(/(?<=[.!?])\s+/)) {
    const t = s.trim();
    if (t && !isProposalNarration(t)) return t.slice(0, 240);
  }
  return null;
}

/** A follow-up or suggestion that asks the user to approve / activate something. */
const PROPOSAL_ACTION_RE = /^\s*(?:activate|approve|confirm|enable|accept)\b/i;

/**
 * No approval to ask for: when the answer carries NO proposal (no
 * boardProposal, pulseDraft or pulseProposal), a sentence telling the user to
 * approve a proposal card or confirm an activation promises a control that is
 * not there — drop it, and the "Activate R8 …" follow-ups with it (live test
 * 15-Sep: plain Ask "Add this to my board." said "Please approve the proposal
 * card to place this tile on your board" with no proposal strip; a pulse ask
 * said "Confirm if you would like me to activate this daily pulse" with an
 * "Activate R8" chip and no action). Only proposal narration is touched — an
 * ordinary "you can add this to a board" stays, the ⋯ menu has that action.
 * graph.ts calls it on plain Ask turns (a board / tile / pulse context gets
 * its proposal from the route afterwards). Returns what was removed.
 */
export function stripUnbackedProposalClaims(result: AskResult): string[] {
  if (result.boardProposal || result.pulseDraft || result.pulseProposal) return [];
  const stripped: string[] = [];
  const scrub = (text: string, label: string): string => {
    const kept: string[] = [];
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (sentence.trim() && PROPOSAL_NARRATION.some((re) => re.test(sentence))) {
        const shown = sentence.trim();
        stripped.push(`${label}: removed a claim of a proposal the answer does not carry "${shown.length > 160 ? `${shown.slice(0, 157)}…` : shown}"`);
        continue;
      }
      kept.push(sentence);
    }
    return kept.join(" ").trim();
  };
  const answer = scrub(result.answer, "answer");
  if (result.supportingData) result.supportingData = scrub(result.supportingData, "supportingData") || null;
  if (answer !== result.answer.trim()) {
    result.answer = answer || fallbackAnswerText("", result.tableData, result.chartData, result.supportingData);
  }
  const followUps = result.followUps.filter((f) => !PROPOSAL_ACTION_RE.test(f));
  if (followUps.length !== result.followUps.length) {
    stripped.push(`followUps: removed ${result.followUps.length - followUps.length} approve/activate follow-up(s) with no proposal behind them`);
    result.followUps = followUps;
  }
  if (result.card) {
    const before = result.card.suggestions ?? [];
    const suggestions = before.filter((s) => !PROPOSAL_ACTION_RE.test(s.text));
    const headline = result.card.headline && isProposalNarration(result.card.headline) ? firstPlainSentence(result.answer) : result.card.headline;
    if (suggestions.length !== before.length || headline !== result.card.headline) {
      result.card = { ...result.card, suggestions, headline };
    }
  }
  return stripped;
}

export function stripUnattachableOffers(result: AskResult, verdict: BoardCardVerdict | undefined): string[] {
  const stripped: string[] = [];
  if (!verdict || verdict.attachable) return stripped;

  const scrub = (text: string, label: "answer" | "supportingData"): string | null => {
    const kept: string[] = [];
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (!isCardOffer(sentence)) {
        kept.push(sentence);
        continue;
      }
      const lead = keepNonOfferClause(sentence);
      if (lead) kept.push(lead);
      const shown = sentence.trim();
      stripped.push(`${label}: removed offer of an unattachable card "${shown.length > 160 ? `${shown.slice(0, 157)}…` : shown}"`);
    }
    const joined = kept.join(" ").trim();
    return joined.length ? joined : null;
  };

  const answer = scrub(result.answer, "answer");
  const supporting = result.supportingData ? scrub(result.supportingData, "supportingData") : result.supportingData;
  // The card headline is model-written too (card-02: the stripped offer was
  // repeated verbatim as the headline). It must read the data, so an offer
  // there is replaced by the reason sentence rather than left blank.
  const headline = result.card?.headline;
  const headlineIsOffer = typeof headline === "string" && isCardOffer(headline);
  if (!stripped.length && !headlineIsOffer) return stripped;

  const reason = attachFailureReason(verdict.errors);
  if (headlineIsOffer && result.card) {
    stripped.push(`card.headline: removed offer of an unattachable card "${headline.trim().slice(0, 157)}"`);
    result.card = { ...result.card, headline: reason };
  }
  result.answer = answer ? (answer.endsWith(reason) ? answer : `${answer} ${reason}`) : reason;
  result.supportingData = supporting;
  return stripped;
}

/* ── A ranked list names what it was asked for ─────────────────────────────
 *
 * Third prose ship-gate, about COMPLETENESS rather than figures or offers.
 * Confirmed weakness (28-Sep switch-on run, ctl-02 "which 5 SKUs sold the
 * most units"): the executor returned the five rows, the table or chart under
 * the answer carried all five, and the prose named two or three and summed up
 * the rest ("together, the top 5 SKUs generated 14,544 units") — what the
 * model wrote, not a cut made after it. Response rule 5 now asks for every
 * name; that is prompt text, this is the guarantee.
 *
 * Only ever ADDS one whole sentence, and only names: no figure is written
 * here, so nothing new needs tracing. It acts when all of these hold —
 *   - the question counts a list ("top 5 stores", "which 3 categories");
 *   - an executed breakdown by that entity returned at least N rows;
 *   - the answer's own table or chart carries all N of them (so the list is
 *     the one the answer chose — an answer that ranked the physical stores
 *     only, and says so, is left alone);
 *   - the prose names fewer than N and does not already send the reader to
 *     the table or chart.
 * Up to LIST_NAMED_IN_PROSE rows the missing names go in; past that the
 * prose is pointed at the visual, which is where ten names belong.
 */
const LIST_NAMED_IN_PROSE = 5;
const LIST_FILLER = new Set(["the", "and", "for", "with", "our"]);
const POINTS_AT_VISUAL =
  /\b(?:table|chart|list)\b[^.]{0,60}\b(?:below|above|shows?|has|carries|lists?|gives?)\b|\b(?:below|see|shown in|listed in|in)\s+(?:the\s+)?(?:\w+\s+)?(?:table|chart)\b/i;

function listWords(label: string): string[] {
  const words: string[] = label.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.filter((w) => w.length >= 3 && !LIST_FILLER.has(w));
}

/**
 * Does `text` name the row `label`? Answers shorten names ("Mini Soft toy
 * Bear" for "Mini Soft toy - Polar Bear", "HSR" for "HSR Layout"), so a row
 * counts as named on the words that tell it apart from the other rows of the
 * list: its first word when no other row has it, else two of them close by.
 */
export function namesListRow(text: string, label: string, otherLabels: string[]): boolean {
  const others = new Set(otherLabels.flatMap(listWords));
  const words = listWords(label);
  if (!words.length) return text.toLowerCase().includes(label.toLowerCase());
  const own = words.filter((w) => !others.has(w));
  const tell = own.length ? own : words;
  const lower = text.toLowerCase();
  const at = (w: string): number[] => [...lower.matchAll(new RegExp(`(?<![a-z0-9])${w}(?![a-z0-9])`, "g"))].map((m) => m.index);
  if (own.length && tell[0] === words[0] && at(tell[0]!).length) return true;
  const hits = tell.map(at).filter((p) => p.length);
  if (tell.length < 2) return hits.length === 1;
  for (let i = 0; i < hits.length; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      if (hits[i]!.some((a) => hits[j]!.some((b) => Math.abs(a - b) <= 40))) return true;
    }
  }
  return false;
}

/** The N rows the question counts, best first, by the names an answer would use; null when the executed results do not settle them. */
export function rankedListLabels(ask: CountedListAsk, gathered: MetricResult[]): string[] | null {
  const onDim = (col: string) => ask.roots.some((x) => col.toLowerCase().includes(x));
  const hits = gathered.filter(
    (r) => r.status === "ok" && r.series && r.series.length >= ask.n && r.call.dimension?.length === 1 && onDim(r.call.dimension[0]!),
  );
  const hit = hits.find((r) => r.series!.length === ask.n) ?? hits[0];
  if (!hit?.series) return null;
  // More rows than asked for: the executor's `value` ranks them — when there
  // is one such breakdown. Two (this week and last, for "grew the most") are
  // ranked by something the answer derived, and a change ranking
  // (topKByChange) by its change; neither is `value`.
  if (hit.series.length > ask.n && (hits.length > 1 || hit.call.topKByChange)) return null;
  if (!hit.series.every((row) => typeof row["value"] === "number")) return null;
  const sign = ask.direction === "asc" ? 1 : -1;
  const dim = hit.call.dimension![0]!;
  const top = [...hit.series].sort((a, z) => sign * ((a["value"] as number) - (z["value"] as number))).slice(0, ask.n);
  const labels = top.map((row) => (typeof row["_name"] === "string" && row["_name"] ? row["_name"] : entityLabel(dim, row[dim])));
  // An id is not a name ("s10", "sku-plush-08"): with no name for a row the
  // list cannot be written, and a raw key never reaches the prose.
  if (dim.endsWith("_id") && labels.some((label, i) => label === String(top[i]![dim] ?? ""))) return null;
  return labels;
}

export function completeRankedList(result: AskResult, question: string, gathered: MetricResult[]): string[] {
  const ask = countedListAsk(question);
  if (!ask || !result.answer.trim()) return [];
  const labels = rankedListLabels(ask, gathered);
  if (!labels) return [];
  const others = (label: string) => labels.filter((l) => l !== label);
  const visual = result.tableData?.length
    ? { word: "table", text: result.tableData.map((row) => Object.values(row).filter((v) => typeof v === "string").join(" · ")).join("\n") }
    : result.chartData?.length
      ? { word: "chart", text: result.chartData.map((p) => p.label).join("\n") }
      : null;
  if (!visual || !labels.every((l) => namesListRow(visual.text, l, others(l)))) return [];
  const missing = labels.filter((l) => !namesListRow(result.answer, l, others(l)));
  if (!missing.length || POINTS_AT_VISUAL.test(result.answer)) return [];

  const list = `${ask.direction === "asc" ? "bottom" : "top"} ${ask.n}`;
  const names = missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]!;
  const sentence =
    ask.n > LIST_NAMED_IN_PROSE
      ? `The ${visual.word} below lists all ${ask.n}.`
      : `${missing.length === labels.length ? "The" : "The rest of the"} ${list}: ${names} — figures in the ${visual.word} below.`;
  // Straight after the first run of sentences that name a row, so the list
  // reads as one run and the closing advice stays the close — advice that
  // mentions a product ("check stock depth for EDP Perfume") is not the list.
  const sentences = result.answer.trim().split(/(?<=[.!?])\s+/);
  const namesARow = (s: string) => labels.some((l) => namesListRow(s, l, others(l)));
  let at = sentences.findIndex(namesARow);
  if (at < 0) at = 0;
  else while (at < sentences.length && namesARow(sentences[at]!)) at++;
  sentences.splice(at, 0, sentence);
  result.answer = sentences.join(" ");
  return [
    ask.n > LIST_NAMED_IN_PROSE
      ? `answer: the prose named ${labels.length - missing.length} of the ${list} and did not point at the ${visual.word} — pointer added`
      : `answer: the prose named ${labels.length - missing.length} of the ${list} — added ${missing.join("; ")}`,
  ];
}

/**
 * Generic deep-dive is only the FALLBACK for causal questions where the RCA
 * engine couldn't run (no scannable primary metric) — when an investigation
 * ran, discovery/verification already happened pre-answer.
 */
export function wantsDepthFor(causal: boolean, plan: PlannerResult, investigation: Investigation | null): boolean {
  return causal && plan.subQuestions.length > 0 && !investigation;
}

/** The REVISION PASS block injected into the answer prompt on the second pass. */
export function buildRevisionBlock(findings: string[], wantsDepth: boolean, plan: PlannerResult): string {
  return [
    "REVISION PASS — a review of your previous draft found issues. Produce the corrected, final answer (same JSON format, complete answer):",
    ...(findings.length ? findings.map((f) => `  - ${f}`) : []),
    ...(findings.length
      ? [
          `  - For each flagged figure: don't just swap in a different plausible-looking number for the same claim — check the gathered results for a call that actually computed THIS entity and THIS date. If none exists, say the figure isn't available.`,
        ]
      : []),
    ...(wantsDepth
      ? [
          `  - This is a root-cause question, decomposed into: ${plan.subQuestions.join(" | ")}. ` +
            `Use the gathered data (including any newly added breakdowns above) to actually attribute causes with specific numbers — do not just restate aggregates. ` +
            `If the data genuinely cannot attribute a cause, say exactly which data is missing.`,
        ]
      : []),
  ].join("\n");
}

/**
 * The REVISION PASS block injected into the answer prompt for a design-review
 * loop-back. A critique like "no baseline/comparison present" creates real
 * pressure to supply one — confirmed failure mode (2026-08-27,
 * board-no-baseline): the model invented a plausible-looking "≤8% target"
 * rather than admit none exists, passing the design critique by fabricating
 * exactly the kind of number the numeric gate exists to catch. The generic
 * "don't introduce unsupported numbers" line wasn't forceful enough against
 * that pull — spell out the actual alternative.
 */
export function buildDesignRevisionBlock(designFindings: string[]): string {
  return [
    "REVISION PASS — a design/quality review of your previous draft found issues. Produce the corrected, final answer (same JSON format, complete answer), addressing each issue below:",
    ...designFindings.map((f) => `  - ${f}`),
    "  - Do NOT invent a number to satisfy one of these — if a fix (e.g. \"no baseline/comparison present\") would need a figure you don't actually have from the gathered data, say so explicitly (\"no baseline is available for this metric\") instead of adding a plausible-looking placeholder. An honest gap beats a fabricated fix.",
  ].join("\n");
}

/**
 * Step: deepDive. The deep-dive planner picks additional metric calls; code
 * runs them. Returns the EXTRA results only (the caller appends — `gathered`
 * only ever grows).
 */
export async function deepDiveStep(
  question: string,
  plan: PlannerResult,
  gathered: MetricResult[],
  /** T11: the turn's upload tables and owner, so a deep-dive call may reference them too. */
  exec?: ExecuteOptions,
): Promise<{ extra: MetricResult[]; usage?: LlmUsage }> {
  const { calls, usage } = await planDeepDive(
    question,
    plan.subQuestions,
    gatheredDataBlock(gathered) ?? "no metrics gathered in the first pass",
  );
  const extra = calls.length ? await executeMetricCalls(calls, undefined, exec) : [];
  return { extra, usage };
}

/**
 * Brand mode: the question itself asks for a breakdown ("refunds last month,
 * by the day they were paid") — the gathered series is the answer and must
 * show as a table even when the model wrote prose (2-Oct re-run, f06: a
 * 29-row by-day series fetched, tableData null). Never in legacy mode.
 */
export function asksForBreakdown(question: string): boolean {
  return (
    !!getBrand() &&
    /\b(by|per|each|every)\s+(the\s+)?(day|date|week|month|category|product|sku|reason|channel|customer)s?\b|\bdaily\b|\bday[- ]by[- ]day\b|\bweek[- ]by[- ]week\b/i.test(question)
  );
}

/**
 * Retest-b9 s7: a daily breakdown lifted into the table keeps the days the
 * answer reads — "19 Aug to 25 Aug 2026" inside August's daily rows — as the
 * window line does (window-line.ts: "the days the answer reads, from daily
 * rows for 1 – 31 Aug"). Structural: the dates the answer's first sentence
 * states, when they lie inside the rows. The rows unchanged otherwise.
 */
export function daysTheAnswerReads<T extends Record<string, unknown>>(rows: T[], dimension: string, answer: string): T[] {
  if (!/^(?:date|day|trading_date|dt)$/i.test(dimension)) return rows;
  const day = (r: T) => String(r[dimension] ?? "").slice(0, 10);
  const dates = rows.map(day).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (dates.length < 2) return rows;
  const stated = statedWindow(answer, dates.at(-1)!);
  if (!stated || !("start" in stated) || stated.start < dates[0]! || stated.end > dates.at(-1)!) return rows;
  const kept = rows.filter((r) => day(r) >= stated.start && day(r) <= stated.end);
  return kept.length >= 2 && kept.length < rows.length ? kept : rows;
}

/**
 * A lifted breakdown keeps only the rows the gathered block showed the model
 * (metric-tool shownSeriesRows): the rest were never in any prompt, so a table
 * carrying them states figures nothing can trace, and the review gate sends
 * the answer round again for them (24-Nov-2026 prod, "top products last month":
 * 327 rows forced into the table, rows 174-210 flagged, a revise and an agent
 * re-run, 150 s and 19¢). `rows` is findBreakdown's copy of `hit.series`.
 */
export function rowsTheModelSaw<T>(rows: T[], hit: MetricResult | undefined): T[] {
  if (!hit?.series || rows.length !== hit.series.length) return rows;
  const shown = new Set(shownSeriesRows(hit));
  if (shown.size >= hit.series.length) return rows;
  return rows.filter((_, i) => shown.has(hit.series![i]!));
}

/**
 * Step: finalize (part 1) — the two deterministic visualization safety nets.
 * Mutates `result` in place, never re-asks the model, so it can't introduce
 * a new number.
 */
export function applyVizFallbacks(
  result: AskResult,
  gathered: MetricResult[],
  investigation: Investigation | null,
  question: string,
): void {
  // Deterministic safety net: a real per-entity breakdown (3+ rows from a
  // dimension-scoped metric call) must render as a table regardless of what
  // the model chose — RESPONSE RULES item 6 ("default to visualizing") is
  // advisory prompt text the model can ignore, this is the guarantee. Built
  // from the already-executed results, never re-asked of the model, so it
  // can't introduce a new number.
  // Brand mode: a question that asks "by day / by category" gets the
  // executed breakdown as rows even when the model drew only a chart or
  // quoted a few peaks (2-Oct re-run, f06) — the rows are the answer asked for.
  if (result.answerType !== "prose" && !result.tableData?.length && asksForBreakdown(question)) {
    const breakdown = findBreakdown(gathered);
    if (breakdown) {
      const hit = gathered.find((r) => r.status === "ok" && r.call.dimension?.[0] === breakdown.dimension && r.series?.length);
      const rows = daysTheAnswerReads(rowsTheModelSaw(breakdown.rows, hit), breakdown.dimension, result.answer ?? "");
      const shaped = shapeBreakdown(rows, breakdown.dimension, hit?.call.metric ?? null, windowLabelOf(hit?.call.dateRange));
      result.tableData = shaped?.rows ?? rows;
    }
  }
  if (result.answerType === "prose" && (result.multiEntity || asksForBreakdown(question))) {
    const breakdown = findBreakdown(gathered);
    if (breakdown) {
      // The lifted table follows the pulse card shape standard — human
      // labels, ₹ formatting, entity/date first, the right orientation — not
      // the executor's raw long-format rows (3-Sep: 84 rows of
      // store_id/date/value with the question as the title).
      const hit = gathered.find((r) => r.status === "ok" && r.call.dimension?.[0] === breakdown.dimension && r.series?.length);
      const rows = daysTheAnswerReads(rowsTheModelSaw(breakdown.rows, hit), breakdown.dimension, result.answer ?? "");
      const shaped = shapeBreakdown(rows, breakdown.dimension, hit?.call.metric ?? null, windowLabelOf(hit?.call.dateRange));
      result.answerType = "table";
      result.chartType = null;
      result.chartSeries = null;
      result.tableData = shaped?.rows ?? rows;
      if (shaped && !result.spec?.name?.trim()) result.spec = { ...(result.spec ?? {}), name: shaped.title } as typeof result.spec;
      logger.warn(
        { question, dimension: breakdown.dimension, rows: (shaped?.rows ?? breakdown.rows).length, shaped: !!shaped },
        "ask-service: forced prose→table for an executed dimension breakdown the model ignored",
      );
    }
  }

  // RCA answers must SHOW their support, not just narrate it. If the model
  // didn't produce a visualization, build one in code from the
  // investigation's own scan — guaranteed correct because these are the
  // exact executor-computed numbers the argument rests on.
  if (investigation && !result.tableData?.length && !result.chartData?.length) {
    const scan = [...investigation.dimensionsScanned].sort((a, z) => z.materiality - a.materiality)[0];
    if (scan && scan.topContributors.length >= 2) {
      if (investigation.outcome === "explained") {
        // Concluded RCA: waterfall-style contribution chart — signed
        // per-contributor deltas, the shape of "what happened" at a glance.
        result.answerType = "chart";
        result.chartType = "bar";
        result.chartSeries = null;
        result.tableData = null;
        result.chartData = scan.topContributors.map((c) => ({
          label: c.key,
          value: Math.round(c.delta),
        }));
      } else {
        // In-progress investigation: the evidence table.
        result.answerType = "table";
        result.chartType = null;
        result.chartSeries = null;
        result.tableData = scan.topContributors.map((c) => ({
          [scan.dimension]: c.key,
          "Prior Period": Math.round(c.prior),
          "Current Period": Math.round(c.current),
          "Change": Math.round(c.delta),
          "Share of Delta": c.shareOfDelta === null ? "—" : `${Math.round(c.shareOfDelta * 100)}%`,
        }));
      }
    }
  }

  // Third net (the deterministic wantsVisual gate): promote a flat answer
  // whose executed data plainly warrants a chart — one measure across 3+
  // entities → bar, a 5+-point dated series → line. Skips anything that
  // already carries a chart, a component, or a block report.
  promoteVisual(result, gathered, question);
}

/**
 * The agent's propose_card proposal onto the result (finalizeStep). The
 * tool's card replaces the draft's verdict — it was built from the evidence
 * ledger (or the tile's own stored figures) and validated by the same
 * buildBoardCardSpec — and, when attachable, the answer's visual becomes that
 * card, because the approve path persists the answer's visual. A failed
 * proposal leaves a non-attachable verdict, so stripUnattachableOffers makes
 * the prose say what could not be built. No-op without a tool proposal: the
 * workflow engine's result is untouched.
 */
export function applyToolProposal(result: AskResult, proposal: PlannerResult["proposal"]): void {
  // draft_pulse (spec §3.2 step 4): the draft the user can accept, or — a
  // registered report with a pulse in context — the Phase D placement.
  if (proposal?.kind === "pulseDraft") {
    if (proposal.attachable && proposal.draft) result.pulseDraft = proposal.draft;
    if (proposal.attachable && proposal.pulseProposal) result.pulseProposal = proposal.pulseProposal;
    result.proposalRecord = { tool: "draft_pulse", action: proposal.action, attachable: proposal.attachable, errors: proposal.errors };
    return;
  }
  if (proposal?.kind !== "board") return;
  if (proposal.action === "add" || proposal.action === "replace") {
    if (proposal.boardCard) result.boardCard = proposal.boardCard;
    const spec = proposal.boardCard?.attachable ? proposal.boardCard.spec : undefined;
    if (spec) {
      result.answerType = spec.answerType;
      result.chartType = spec.chartType;
      result.chartSeries = spec.chartSeries ?? null;
      result.tableData = spec.tableData;
      result.chartData = spec.chartData;
    }
  }
  if (proposal.attachable && proposal.boardProposal) result.boardProposal = proposal.boardProposal;
  result.proposalRecord = { tool: "propose_card", action: proposal.action, attachable: proposal.attachable, errors: proposal.errors };
}

/** After the review degrades: an add/replace whose card ended non-attachable proposes nothing, and the record says why. */
export function settleToolProposal(result: AskResult, proposal: PlannerResult["proposal"]): void {
  if (proposal?.kind !== "board" || (proposal.action !== "add" && proposal.action !== "replace")) return;
  if (result.boardCard?.attachable) return;
  if (result.boardProposal) delete result.boardProposal;
  if (result.proposalRecord?.tool === "propose_card" && result.proposalRecord.attachable) {
    result.proposalRecord = { ...result.proposalRecord, attachable: false, errors: result.boardCard?.errors ?? [] };
  }
}

/**
 * An answer whose spec.metrics the model left empty still RAN dictionary
 * metrics: name them from the executed calls (their display names), so the
 * card contract can see them. Live test 15-Sep: answers with real calls came
 * back "no valid dictionary metric refs in spec.metrics", non-attachable —
 * which also stopped the board_edit handoff. A spec that names its metrics is
 * left alone; a call with no dictionary metric (a rawSpec) adds nothing.
 */
export function fillSpecMetrics(result: AskResult, calls: PlannerResult["metricCalls"]): void {
  if (!result.spec || (result.spec.metrics ?? []).length) return;
  const seen = new Set<string>();
  const refs: AskResult["spec"]["metrics"] = [];
  for (const c of calls) {
    if (!c.metric) continue;
    const key = `${c.table}.${c.metric}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const def = SEMANTIC_LAYER.tables[c.table]?.metrics.find((m) => m.name === c.metric);
    if (def) refs.push({ table: c.table, metricName: c.metric, displayLabel: def.displayName });
  }
  if (refs.length) result.spec = { ...result.spec, metrics: refs };
}

/**
 * Step: finalize (part 2) — the board-card emission contract, the
 * investigation state, and the usage roll-up ride on the answer.
 */
export function finalizeStep(
  result: AskResult,
  question: string,
  plan: PlannerResult,
  gathered: MetricResult[],
  investigation: Investigation | null,
  usage: LlmUsage[] = [],
  residualFindings: string[] = [],
  designFindings: string[] = [],
  retry?: { planAttempts: number; passes: number; validatorFindings: string[] },
  /**
   * cardQuestion: the card's source question when the turn is a COMMAND on
   * earlier data ("Add this to my board.", "Make it a bar chart") — the
   * originating analytic question (graph.ts cardSourceQuestion). Absent = the
   * turn's own question, as before.
   */
  opts: { cardQuestion?: string; /** T11: so the working drawer names the file behind an upload_ table. */ uploadTables?: UploadTable[] } = {},
): AskResult {
  // Ledger telemetry (ask-service.ts AskReview): what the pipeline did on the
  // way here, so a run row can say "went round twice, because …".
  result.review = {
    planAttempts: retry?.planAttempts ?? 1,
    passes: retry?.passes ?? 1,
    validatorFindings: retry?.validatorFindings ?? [],
    residualFindings,
    designFindings,
  };
  // L1: the executed scope survives to the NEXT turn regardless of whether
  // this answer is attachable — unlike boardCard.spec.metricCalls below
  // (only set when attachable:true), a prose-only RCA/causal answer still
  // needs its scope remembered for a follow-up. Read by
  // ask-service.ts's buildActiveContextBlock.
  result.lastMetricCalls = plan.metricCalls;

  // Dimension decorations (e.g. SKU images) re-attach from the executed
  // series AFTER the review gates and BEFORE buildBoardCardSpec snapshots
  // the rows — the model never carries them, code does.
  decorateAnswerTables(result, gathered, question);

  // The working drawer's rows — the CODE's account of what ran (one entry
  // per distinct metric, definitions from the semantic layer), never the
  // answer model's free-text recap. Empty when nothing executed (registry
  // path, pure-context answers) — the drawer simply doesn't render then.
  result.workingDetail = buildWorkingDetail(gathered, opts.uploadTables);

  // …and the same treatment for the one-line `working` summary, which was
  // still the model's own narration and could describe a filter that never
  // executed (groundedWorking). Kept as the model wrote it only when nothing
  // executed, where there is no executed call to describe.
  {
    const grounded = groundedWorking(gathered, result.working, opts.uploadTables);
    if (grounded.filters !== result.working.filters || grounded.metricName !== result.working.metricName) {
      logger.info(
        { question, model: result.working, executed: grounded },
        "ask-service: working summary replaced with the executed calls' own account",
      );
    }
    result.working = grounded;
  }

  // A concluded RCA always ships its contribution bridge — code-built from
  // the investigation's verified prior/current/delta numbers, so the owner
  // sees WHO MOVED even when the model's own chart showed levels (observed
  // on the first direct contribution probe: asked "who drove the change",
  // the model charted 14-day totals). Appended after the model's blocks —
  // both views render, per the owner's ask; with no blocks, the flat
  // chart/table is lifted into a block first so it isn't suppressed.
  if (investigation) {
    const waterfall = buildWaterfallBlock(
      investigation,
      (k) => storeNameById.get(k) ?? (k === "web" ? "Online" : k),
      metricKeyDisplayName(investigation.primaryMetric) ?? humanizeKey(investigation.primaryMetric),
    );
    if (waterfall) {
      if (result.blocks?.length) {
        result.blocks = [...result.blocks, waterfall];
      } else {
        const lifted: AskReportBlock[] = [];
        if (result.chartData?.length) {
          lifted.push({
            kind: "chart",
            title: result.entityDimension ? `Breakdown by ${humanizeKey(result.entityDimension).toLowerCase()}` : "Breakdown",
            chartType: result.chartType ?? "bar",
            ...(result.chartSeries ? { chartSeries: result.chartSeries } : {}),
            data: result.chartData,
          });
        } else if (result.tableData?.length) {
          lifted.push({ kind: "table", title: "The evidence", rows: result.tableData });
        }
        result.blocks = [...lifted, waterfall];
      }
    }
  }

  // The card contract: validate what the model filled in, repair
  // deterministically, log the repairs (card-contract.ts).
  {
    const built = buildCardContract(result, question, result.spec?.name ?? null);
    result.card = built.card;
    // A headline that narrates a proposal ("I have created a proposal card…")
    // reads nothing: the first sentence of the prose that does stands in.
    if (result.card.headline && isProposalNarration(result.card.headline)) {
      result.card = { ...result.card, headline: firstPlainSentence(result.answer) };
    }
    if (built.repairs.length) logger.info({ question, repairs: built.repairs }, "ask-service: card contract repaired");
  }

  // Emission contract: is this answer one-click attachable as a board card?
  // The plan's metricCalls ride along as the tile's executable plan — and name
  // the card's metrics when the model left spec.metrics empty. On a command
  // turn the card's question is the originating analytic one, never the
  // command ("Add this to my board." became a tile's description, 15-Sep).
  fillSpecMetrics(result, plan.metricCalls);
  result.boardCard = buildBoardCardSpec(result, opts.cardQuestion ?? question, plan.metricCalls, executedDatasets(gathered));

  // The agent's propose_card (agent write-tools spec §2.2 step 5): its card IS
  // the card — built from the evidence and validated by the same contract —
  // and its placement is the proposal the approval card shows. The residual /
  // design degrades below apply to it exactly as to a workflow card.
  applyToolProposal(result, plan.proposal);

  // Review-gate findings that survived the one revision pass are logged by
  // the caller (never fatal — an imperfect answer with logged findings beats
  // a blocked user), but a residual finding must not ride silently into a
  // one-click-attachable board card: an unverified/invented figure would
  // otherwise sail straight onto a tile with no further human check. Same
  // "degrade, never block the answer" spirit buildBoardCardSpec already
  // applies to invalid components — this just adds review-gate findings as
  // another reason a card degrades to "not attachable" instead of shipping.
  if (residualFindings.length && result.boardCard?.attachable) {
    result.boardCard = {
      attachable: false,
      errors: [
        `${residualFindings.length} review-gate finding(s) survived the revision pass — not shipping into an attachable card`,
        ...residualFindings,
      ],
    };
  }

  // designReview (graph.ts) already degraded the pre-finalize draft's
  // boardCard when it found issues, but buildBoardCardSpec above just
  // rebuilt boardCard from scratch — reapply the same degrade here, same
  // "log, never block the answer" posture as residualFindings above.
  // A "no baseline" finding on a card whose rows carry one (card-rules.ts) is
  // settled by the rows, so it never degrades the card — the belt to the
  // design-review node's own filter.
  const liveDesignFindings = dropSatisfiedBaselineFindings(designFindings, result.boardCard?.spec?.tableData);
  if (liveDesignFindings.length && result.boardCard?.attachable) {
    result.boardCard = {
      attachable: false,
      errors: [`design review: ${liveDesignFindings.length} issue(s) found — not shipping into an attachable card`, ...liveDesignFindings],
    };
  }

  // A degraded tool card keeps no add/replace proposal, and the ledger's
  // record follows the final verdict.
  settleToolProposal(result, plan.proposal);

  // The no-cause guard (no-cause-guard.ts): after a gated "not an anomaly"
  // verdict — the answer path, or RCA under the deviation policy — the prose
  // may describe what moved but may not attribute it to a cause. Same
  // sentence-level, logged, never-blocking posture as the two strips below.
  {
    const causalNotes = stripCausalAttributions(result, investigation);
    if (causalNotes.length) {
      logger.info({ question, stripped: causalNotes, outcome: investigation?.outcome, rcaReason: investigation?.rcaReason }, "ask-service: causal attribution after a not-an-anomaly verdict — removed");
      result.iterations = {
        passes: result.iterations?.passes ?? retry?.passes ?? 1,
        corrected: result.iterations?.corrected ?? false,
        deepDived: result.iterations?.deepDived ?? false,
        findings: result.iterations?.findings ?? [],
        residualFindings: result.iterations?.residualFindings ?? residualFindings,
        stripped: [...(result.iterations?.stripped ?? []), ...causalNotes],
      };
    }
  }

  // The verdict is final at this point — so make the PROSE agree with it.
  // A non-attachable answer may not go on offering to save/pin/schedule the
  // view as a card: the button it names isn't rendered (stripUnattachableOffers).
  {
    const offerNotes = stripUnattachableOffers(result, result.boardCard);
    if (offerNotes.length) {
      logger.info(
        { question, stripped: offerNotes, errors: result.boardCard?.errors },
        "ask-service: prose offered a card the emission contract blocked — offer removed, reason appended",
      );
      result.iterations = {
        passes: result.iterations?.passes ?? retry?.passes ?? 1,
        corrected: result.iterations?.corrected ?? false,
        deepDived: result.iterations?.deepDived ?? false,
        findings: result.iterations?.findings ?? [],
        residualFindings: result.iterations?.residualFindings ?? residualFindings,
        stripped: [...(result.iterations?.stripped ?? []), ...offerNotes],
      };
    }
  }

  // A question that counted a list gets the whole list in the prose
  // (completeRankedList) — last, so it reads the prose the strips left. Not
  // on a board or pulse card: there the prose is the one line UNDER the
  // table (rule 15), and "the table below" would point the wrong way.
  if (plan.intent !== "board" && plan.intent !== "pulse") {
    const listNotes = completeRankedList(result, question, gathered);
    if (listNotes.length) {
      logger.info({ question, added: listNotes }, "ask-service: the prose named fewer rows than the question counted — completed from the executed rows");
      result.iterations = {
        passes: result.iterations?.passes ?? retry?.passes ?? 1,
        corrected: result.iterations?.corrected ?? false,
        deepDived: result.iterations?.deepDived ?? false,
        findings: result.iterations?.findings ?? [],
        residualFindings: result.iterations?.residualFindings ?? residualFindings,
        stripped: [...(result.iterations?.stripped ?? []), ...listNotes],
      };
    }
  }

  // Investigation state rides on the answer — visible, redirectable.
  if (investigation) result.investigation = investigation;

  if (usage.length) result.usage = summarizeUsage(usage);

  return result;
}

/** The answer returned when the pipeline failed outright (both engines). */
export function failedResult(question: string, err: unknown): AskResult {
  const transient = isTransient(err);
  return {
    answer: transient
      ? UPSTREAM_UNAVAILABLE_MESSAGE
      : "I ran into a problem fetching that answer — the model may be temporarily unavailable. Try rephrasing your question.",
    confidence: "low",
    sourceFunction: "error",
    grain: "n/a",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    chartSeries: null,
    tableData: null,
    chartData: null,
    working: fallbackWorking(),
    spec: fallbackSpec(question),
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
    failed: true,
    failureReason: transient ? "upstream-unavailable" : "request-failed",
  };
}
