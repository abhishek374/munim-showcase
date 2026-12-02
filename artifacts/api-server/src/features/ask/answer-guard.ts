/**
 * The last guard before an answer is sent (founder, 5-Oct-2026, Munim Ask
 * batch-3 on PilotStore, data to 1 Oct 2026). Pure: text and table in, text and
 * table out, with a note per change for the log. Runs in finalize after every
 * other repair, before the owner labels; code-built lines (Window:,
 * Convention:, Counted as:, Returns:, the data-as-of note) are never touched.
 *
 *   1. stripUngroundedAdvice — advice may only cite figures the answer shows.
 *      An action that names a timing or amount no fact sentence or table cell
 *      states goes ("a second-order incentive 14 to 21 days after first
 *      purchase", f08; "audit … within their first 30 days" of a cohort not
 *      30 days old, a16); a promised result is cut from its action ("to
 *      recover up to ₹91.9K in lost sales", a17); an action on Munim's own
 *      plumbing goes ("Review GoKwik return sync logs …", f06). When no action
 *      is left the caller puts back a neutral next step.
 *   2. textGuard — mangled text: a sentence ending on a dangling word ("The
 *      overall monthly drop was primarily.", f06), a leaked internal note
 *      ("Added to the table, in ranking order: ig (37,336.07).", f10),
 *      duplicate table rows ("ig" beside "Instagram (ig)", f10), and a ratio
 *      shown as rupees ("₹0.72", a17).
 */
import { isActionSentence } from "./capability-honesty.js";
import { legacyPatchesOn } from "./rulebook-config.js";
import { maskDimensionValues } from "./dimension-values.js";

type Row = Record<string, unknown>;

const CODE_LINE_RE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

/** Sentences, keeping decimals ("₹4.15L") and abbreviations intact. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function mapProse(answer: string, fn: (s: string) => string): string {
  return answer
    .split(/\n{2,}/)
    .map((para) => (CODE_LINE_RE.test(para.trim()) ? para : sentences(para).map(fn).filter((s) => s.trim()).join(" ")))
    .filter((p) => p.trim())
    .join("\n\n");
}

// ── 1. advice cites only the answer's figures ────────────────────────────────

/** A speculative benefit in prose that is not an imperative ("Triggering an incentive … could capture …"). */
const BENEFIT_ADVICE =
  /^(?:Triggering|Running|Launching|Offering|Sending|Adding|Introducing|Bundling|Pushing|Featuring|Promoting|Targeting|Scheduling|Creating|Using|Testing|Raising|Cutting|Lowering|Extending|Setting up|Re-?engaging|Retargeting|Nudging|Reminding)\b[^.]*\b(?:could|would|can|may|might|will|should)\b/;
export function isAdvice(sentence: string): boolean {
  // ASK_RULEBOOK_LEGACY_PATCHES: BENEFIT_ADVICE → rule invented_specifics
  return isActionSentence(sentence) || (legacyPatchesOn() && BENEFIT_ADVICE.test(sentence.replace(/^[*_\s]+/, "")));
}

const MONTH = String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)`;
/** A figure in prose: ₹ amounts, percentages, counts and timings; dates and years are not figures. */
const FIGURE = /₹\s?\d[\d,]*(?:\.\d+)?\s?(?:Cr|L|K|k|lakh|crore)?|(?<![\w.₹])\d[\d,]*(?:\.\d+)?(?:\s?%)?(?![\w])/g;

function figuresOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(FIGURE)) {
    const tok = m[0];
    const at = m.index!;
    const before = text.slice(Math.max(0, at - 12), at);
    const after = text.slice(at + tok.length, at + tok.length + 12);
    if (/^(?:19|20)\d\d$/.test(tok)) continue; // a year
    if (new RegExp(String.raw`^\s*${MONTH}\b`).test(after) || new RegExp(String.raw`\b${MONTH}\s*$`).test(before)) continue; // a date
    if (/\btop\s*$/i.test(before) && Number(tok) <= 10) continue; // "the top 3"
    out.push(tok);
  }
  return out;
}

/** "₹91.9K" → 91900; "14" → 14; "72%" → 72. */
function valueOf(tok: string): number {
  const m = /(\d[\d,]*(?:\.\d+)?)\s?(Cr|L|K|k|lakh|crore)?/.exec(tok)!;
  const n = Number(m[1]!.replace(/,/g, ""));
  const u = (m[2] ?? "").toLowerCase();
  return n * (u === "cr" || u === "crore" ? 1e7 : u === "l" || u === "lakh" ? 1e5 : u === "k" ? 1e3 : 1);
}

/** A promised result cut from its action: "…, to recover up to ₹91.9K in lost sales". */
const PROMISE =
  /(?:,\s*|\s+)(?:(?:in order )?to |and |which (?:could|would|can|may) |that (?:could|would|can|may) |(?:could|would|can|may) )?(?:help (?:to )?)?(?:recover|regain|win back|capture|unlock|add|gain|generate|save|lift|boost|grow|increase|protect)\b[^.;]*?(?:up to|as much as|an extra|another|around|about|roughly|over|nearly|by)?\s*₹\s?\d[\d,]*(?:\.\d+)?[^.;]*/i;

/** An action on Munim's own plumbing, not the owner's business. */
const PLUMBING =
  /\b(?:sync(?:ing)? logs?|(?:data|processing|sync) pipelines?|pipeline events?|webhooks?|integration (?:logs?|settings?|health)|data feeds?|api (?:logs?|errors?)|sync (?:status|errors?|issues?|gaps?)|connector (?:logs?|status|errors?))\b/i;

export interface AdviceRepair {
  answer: string;
  removed: string[];
}

/**
 * Advice that cites a figure the answer does not show goes; a promised amount is cut from its
 * action; an action on Munim's plumbing goes. The caller adds a neutral next step when no action
 * is left (capability-honesty.ts neutralClose / withClose).
 */
export function stripUngroundedAdvice(answer: string, tableData?: Row[] | null, dimensionValues: string[] = []): AdviceRepair {
  if (!answer) return { answer, removed: [] };
  const removed: string[] = [];
  // A number inside a dimension value the executed rows carry ("check the ₹300–₹699 band", "Bottle
  // (710 ml)") is part of a name, not a figure the advice cites (kn-02, dimension-values.ts).
  const figures = (text: string) => figuresOf(dimensionValues.length ? maskDimensionValues(text, dimensionValues) : text);
  const all = answer.split(/\n{2,}/).filter((p) => !CODE_LINE_RE.test(p.trim())).flatMap(sentences);
  const facts = new Set<number>();
  for (const s of all) if (!isAdvice(s)) for (const f of figures(s)) facts.add(valueOf(f));
  for (const row of tableData ?? []) for (const v of Object.values(row)) for (const f of figures(String(v))) facts.add(valueOf(f));
  const shown = (tok: string) => {
    const v = valueOf(tok);
    // a fact shown at another precision ("₹91.9K" vs "91,889.70") still counts
    return [...facts].some((f) => f === v || (v !== 0 && Math.abs(f - v) / Math.abs(v) < 0.006));
  };
  const out = mapProse(answer, (s) => {
    if (!isAdvice(s) || /^Next, ask:/.test(s)) return s;
    // ASK_RULEBOOK_LEGACY_PATCHES: PLUMBING → rule generic_next_step; PROMISE → rule invented_specifics.
    // The figure check below (advice cites only figures the answer shows) is a number check and stays.
    const legacy = legacyPatchesOn();
    if (legacy && PLUMBING.test(s)) {
      removed.push(`advice on Munim's data plumbing — "${s}"`);
      return "";
    }
    let t = s;
    const promise = legacy ? PROMISE.exec(t) : null;
    if (promise) {
      removed.push(`a promised amount — "${promise[0].trim()}"`);
      const end = /[.!?]["'”)]*$/.exec(t)?.[0] ?? ".";
      t = `${t.slice(0, promise.index).replace(/[\s,;:—–-]+$/, "")}${t.slice(promise.index + promise[0].length).replace(/[.!?]["'”)]*$/, "")}${end}`;
      if (!/[a-z]{3}/i.test(t.replace(/[.!?]$/, ""))) return "";
    }
    const invented = figures(t).filter((f) => !shown(f));
    if (invented.length) {
      removed.push(`advice citing ${invented.join(", ")}, which the answer does not show — "${t}"`);
      return "";
    }
    return t;
  });
  return { answer: removed.length ? out : answer, removed };
}

/**
 * The follow-ups a closing "Next, ask: …" may use: none that names a figure the answer does not show
 * (a16's "What is the 30-day repeat rate for September new customers?" on a cohort not 30 days old).
 */
export function groundedFollowUps(answer: string, followUps: string[], tableData?: Row[] | null, dimensionValues: string[] = []): string[] {
  const figures = (text: string) => figuresOf(dimensionValues.length ? maskDimensionValues(text, dimensionValues) : text);
  const facts = new Set<number>();
  for (const s of answer.split(/\n{2,}/).filter((p) => !CODE_LINE_RE.test(p.trim())).flatMap(sentences)) if (!isAdvice(s)) for (const f of figures(s)) facts.add(valueOf(f));
  for (const row of tableData ?? []) for (const v of Object.values(row)) for (const f of figures(String(v))) facts.add(valueOf(f));
  return followUps.filter((f) => figures(f.replace(/\b\d+(?:st|nd|rd|th)\b/g, "")).every((t) => facts.has(valueOf(t))));
}

// ── 2. mangled text ──────────────────────────────────────────────────────────

/** A sentence that stops on a word that cannot end one ("… was primarily.", "… driven by."). */
const DANGLING_END =
  /\b(?:primarily|mainly|largely|mostly|partly|chiefly|the|a|an|of|to|by|for|with|and|or|but|was|were|is|are|from|in|on|at|as|than|that|which|because|due|via|its|their|our|your)\s*[.!?]$/i;
/** Internal notes that leaked into the owner's text. */
const LEAKED = /^(?:Added to the table\b|Table (?:rows )?(?:added|completed)\b|Note to self\b|Internal note\b)|\braw sums?\b|\bin this pass\b/i;

/** "Instagram (ig)" → {"instagram (ig)", "instagram", "ig"}. */
function labelKeys(label: string): Set<string> {
  const l = label.trim().toLowerCase();
  const out = new Set([l]);
  const m = /^(.*?)\s*[([]\s*([^)\]]+?)\s*[)\]]\s*$/.exec(l);
  if (m) {
    if (m[1]) out.add(m[1]);
    out.add(m[2]!);
  }
  return out;
}

const filled = (v: unknown) => v !== null && v !== undefined && !/^\s*(?:—|-|–|n\/a)?\s*$/i.test(String(v));

/** Rows that repeat another row's label (or its bracketed alias) with no conflicting figure: the fuller row stays. */
export function dedupeRows(rows: Row[] | null | undefined): { rows: Row[] | null | undefined; removed: string[] } {
  if (!rows || rows.length < 2) return { rows, removed: [] };
  const labelKey = Object.keys(rows[0]!).find((k) => rows.every((r) => typeof r[k] === "string" || r[k] === null));
  if (!labelKey) return { rows, removed: [] };
  const drop = new Set<number>();
  const removed: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (drop.has(i) || drop.has(j)) continue;
      const a = labelKeys(String(rows[i]![labelKey] ?? ""));
      const b = labelKeys(String(rows[j]![labelKey] ?? ""));
      if (![...a].some((k) => k && b.has(k))) continue;
      const cols = Object.keys(rows[i]!).filter((k) => k !== labelKey);
      if (cols.some((k) => filled(rows[i]![k]) && filled(rows[j]![k]) && String(rows[i]![k]) !== String(rows[j]![k]))) continue;
      const fill = (r: Row) => cols.filter((k) => filled(r[k])).length;
      const lose = fill(rows[j]!) > fill(rows[i]!) ? i : j;
      drop.add(lose);
      removed.push(`duplicate table row "${String(rows[lose]![labelKey])}"`);
    }
  }
  return drop.size ? { rows: rows.filter((_, k) => !drop.has(k)), removed } : { rows, removed };
}

const RATIO_HEADER = /\b(?:ratio|index|multiple)\b/i;
const GROWTH_HEADER = /\b(?:growth|change|uplift)\b/i;

/** A ratio column shown in rupees ("Sales Growth Ratio (₹)": "₹0.72") reads as a percentage (growth) or a plain number. */
export function ratioCells(rows: Row[] | null | undefined): { rows: Row[] | null | undefined; removed: string[] } {
  if (!rows?.length) return { rows, removed: [] };
  const fix = Object.keys(rows[0]!).filter(
    (k) => RATIO_HEADER.test(k) && rows.every((r) => !filled(r[k]) || (/₹/.test(String(r[k])) && Math.abs(valueOf(String(r[k]))) < 10)) && rows.some((r) => /₹/.test(String(r[k]))),
  );
  if (!fix.length) return { rows, removed: [] };
  const out = rows.map((r) => {
    const o: Row = {};
    for (const [k, v] of Object.entries(r)) {
      if (!fix.includes(k)) {
        o[k] = v;
        continue;
      }
      const growth = GROWTH_HEADER.test(k);
      const key = k.replace(/\s*\(₹\)\s*/, growth ? " (%)" : "").trim();
      if (!filled(v)) {
        o[key] = v;
        continue;
      }
      const n = (String(v).includes("-") ? -1 : 1) * Math.abs(valueOf(String(v)));
      o[key] = growth ? `${(Math.round(n * 1000) / 10).toLocaleString("en-IN")}%` : Math.round(n * 100) / 100;
    }
    return o;
  });
  return { rows: out, removed: fix.map((k) => `ratio column "${k}" shown in rupees`) };
}

export interface GuardResult {
  answer: string;
  tableData: Row[] | null | undefined;
  removed: string[];
}

/** Dangling sentences and leaked notes out of the prose; duplicate rows and rupee ratios out of the table. */
export function textGuard(answer: string, tableData?: Row[] | null): GuardResult {
  const removed: string[] = [];
  // ASK_RULEBOOK_LEGACY_PATCHES: DANGLING_END → rule mangled_text; LEAKED → rule internal_jargon.
  // dedupeRows and ratioCells are structural and stay.
  const legacy = legacyPatchesOn();
  const text = mapProse(answer ?? "", (s) => {
    if (legacy && (DANGLING_END.test(s) || LEAKED.test(s))) {
      removed.push(`mangled sentence — "${s}"`);
      return "";
    }
    return s;
  });
  const d = dedupeRows(tableData);
  const r = ratioCells(d.rows);
  removed.push(...d.removed, ...r.removed);
  return { answer: removed.length ? text : answer, tableData: r.rows, removed };
}

// ── 3. a table the answer refers to must ship (round 6, j8) ─────────────────

/** A reference to a table in the prose ("the table lists all 10 pairs", "see the table below"). */
const TABLE_REF = /\b(?:the|this|that|a|our)\s+(?:(?:full|ranked|summary|following|attached)\s+)?table\b|\btable\s+(?:below|above|lists?|shows?|has|holds|contains|gives)\b/i;

/** What shipped beside the prose: the table rows, the chart points, the answer blocks. */
export interface ShippedParts {
  tableData?: Row[] | null;
  chartData?: unknown[] | null;
  blocks?: unknown[] | null;
}

/** The result carries a table: table rows, or a table block with rows. Structural — what shipped, not what the text says. */
export function shipsTable(parts: ShippedParts): boolean {
  if (Array.isArray(parts.tableData) && parts.tableData.length > 0) return true;
  return (parts.blocks ?? []).some((b) => {
    const blk = b as { kind?: string; rows?: unknown[] };
    return blk?.kind === "table" && Array.isArray(blk.rows) && blk.rows.length > 0;
  });
}

const shipsChart = (parts: ShippedParts) => Array.isArray(parts.chartData) && parts.chartData.length > 0;

/**
 * Round 6 (j8): "the table lists all 10 top product pairs" when no table
 * shipped (the pairs were in the chart). Checked against what the result
 * carries, not a list of phrasings: with no table, a reference to one reads
 * "chart" when a chart ships, else its clause goes (its sentence when the
 * clause is the whole sentence and other prose remains). Code-built lines are
 * never touched.
 */
export function phantomTableRepair(answer: string, parts: ShippedParts): { answer: string; removed: string[] } {
  if (!answer || shipsTable(parts) || !TABLE_REF.test(answer)) return { answer, removed: [] };
  const chart = shipsChart(parts);
  const removed: string[] = [];
  const proseCount = answer.split(/\n{2,}/).filter((p) => p.trim() && !CODE_LINE_RE.test(p.trim())).flatMap((p) => sentences(p)).length;
  const out = mapProse(answer, (s) => {
    if (!TABLE_REF.test(s)) return s;
    if (chart) {
      const fixed = s.replace(new RegExp(TABLE_REF.source, "gi"), (m) => m.replace(/table/i, "chart"));
      removed.push(`no table shipped — "table" read as the chart that did: "${s}"`);
      return fixed;
    }
    // the clause that refers to the table goes: after a semicolon or a dash, else a trailing ", …" clause
    const clauses = s.split(/(?<=;)\s+|\s+[—–]\s+/);
    if (clauses.length > 1) {
      const kept = clauses.filter((c) => !TABLE_REF.test(c));
      if (kept.length) {
        removed.push(`no table shipped — clause referring to one removed: "${s}"`);
        return kept.join(" ").replace(/[;,\s]+$/, "").replace(/([^.!?])$/, "$1.");
      }
    }
    if (proseCount > 1) {
      removed.push(`no table shipped — sentence referring to one removed: "${s}"`);
      return "";
    }
    return s;
  });
  return { answer: removed.length ? out : answer, removed };
}
