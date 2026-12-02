/**
 * Ask Munim — an attached CSV/XLSX as a SESSION TABLE in the query engine
 * (T11 v1, 27-Sep-2026; .agents/specs/tds-reading-2026-09-27-plan.md §T11;
 * flag ASK_UPLOAD_TABLES, default off).
 *
 * The founder's ask: "filter based on the list of SKUs in this Excel file",
 * "choose this CSV file as a database in the query engine". Today a sheet
 * reaches the model only as text under [ATTACHED FILE: name] (attachments.ts),
 * so a list filter works only if the model TRANSCRIBES the ids into an `in`
 * filter — fine for a dozen, wrong or truncated for three hundred — and
 * nothing can aggregate a column of the file.
 *
 * This module registers the parsed sheet on the data service
 * (`POST /data/v3/uploads` → `upload_<12hex>`, owned by the user, expiring on
 * the data service, NOTHING written to data/v3 and the manifest untouched),
 * and describes it to the planner as an ATTACHED TABLES block with the two
 * shapes it may use:
 *   - a FILTER SOURCE: `{"column": "sku_id", "op": "in", "valueFrom":
 *     {"upload": "upload_x", "column": "SKU"}}` — the data service resolves it
 *     in SQL (`sku_id IN (SELECT "SKU" FROM upload_x)`), never by copying
 *     values through the model (schema.ts FilterSpec.valueFrom);
 *   - a TABLE: `rawSpec.table = "upload_x"`, run under the rawSpec caps.
 * The one-hop JOIN to the file (spec step 3) is deliberately out of v1.
 *
 * Three halves, kept apart so the tests need no network: `parseSheetRows`
 * (bytes → header + rows, pure), `uploadTablesBlock` (tables → prompt text,
 * pure, deterministic) and `registerUploadTables` (object storage → data
 * service, with an in-memory per-(user, object) cache so a follow-up turn
 * does not re-upload). Every failure is an `{ error }` entry, never a throw
 * — the turn proceeds exactly as it does today, with the file as text.
 *
 * SOURCES (28-Sep-2026). The data service holds a session table in the memory
 * of the machine that registered it, and prod runs two: the next request
 * landed on the other one and the table was unknown, which is why the flag
 * came back off in prod within the hour. So the parsed sheet is also kept as
 * an object in the bucket (`ask-upload-tables/<user>/<hash>.json`, beside the
 * attachment whose path the conversation already stores in Postgres), and
 * every request that may touch an upload carries a short-lived signed link to
 * it (`uploadSourceHeaders`). A machine that does not hold the table loads it
 * from that link before answering.
 */
import { createHash } from "node:crypto";
import * as XLSX from "xlsx";
import { getPrivateObjectDir, objectFile, signObjectURL } from "../../lib/object-storage.js";
import { logger } from "../../lib/logger.js";
import { isImageType, isSheetType } from "./attachments.js";
import type { AttachmentMeta } from "./conversation-store.js";
import { ASK_UPLOAD_TABLES_MAX_ROWS, ASK_UPLOAD_TABLES_TIMEOUT_MS, DATA_SVC } from "./config.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export type SheetCell = string | number | null;

export interface ParsedSheet {
  columns: string[];
  rows: SheetCell[][];
  /** Rows beyond the cap were dropped (the data service would 413 them anyway). */
  truncated?: boolean;
}

export interface UploadTableColumn {
  name: string;
  /** The data service's own type word (VARCHAR, BIGINT, DOUBLE, DATE, …) — see `columnKind`. */
  type: string;
}

/** One registered session table — the data service's reply plus the attachment it came from. */
export interface UploadTable {
  /** `upload_<12hex>` — the only name the executor accepts as an upload. */
  table: string;
  /** The original file name — what the planner, the labels and the working drawer call it. */
  name: string;
  /** sha256 of the parsed content; same owner + hash → the same table (reused). */
  hash: string;
  rowCount: number;
  /** Column names AS THE DATA SERVICE RETURNED THEM (it may sanitise) — the only names valid in valueFrom / rawSpec. */
  columns: UploadTableColumn[];
  /** ISO timestamp; the cache entry dies with it. */
  expiresAt: string;
  /** The attachment's object-storage path — the cache key together with the owner. */
  objectPath: string;
  /** Where the PARSED sheet is kept in the bucket — what a data-service machine without the table loads. Absent when it could not be stored. */
  sourcePath?: string;
}

export interface UploadTableError {
  error: string;
  name: string;
  objectPath: string;
}

export type UploadTableEntry = UploadTable | UploadTableError;

export const isUploadTable = (e: UploadTableEntry): e is UploadTable => !("error" in e);

/** The shape of an upload table name — the executor's gate, so it is pinned here once. */
export const UPLOAD_TABLE_NAME = /^upload_[0-9a-f]{12}$/;
export const isUploadTableName = (name: string | undefined | null): boolean => !!name && UPLOAD_TABLE_NAME.test(name);

// ── parseSheetRows — pure ─────────────────────────────────────────────────────

const NUMERIC = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
/** A "0012"-style code keeps its leading zero — it is an identifier, not the number 12. */
const LEADING_ZERO_CODE = /^0\d+$/;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** A Date cell → "YYYY-MM-DD" (or the full ISO instant when it carries a time of day). */
function isoOf(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  const hasTime = d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds();
  const day = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  return hasTime ? d.toISOString() : day;
}

/** One cell → string | number | null. Numeric-looking text becomes a number (except leading-zero codes). */
export function normalizeCell(v: unknown): SheetCell {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v instanceof Date) return isoOf(v);
  const s = String(v).trim();
  if (!s) return null;
  if (NUMERIC.test(s) && !LEADING_ZERO_CODE.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function headerNames(raw: unknown[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((cell, i) => {
    const base = (cell === null || cell === undefined ? "" : String(cell).trim()) || `col_${i + 1}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}_${n + 1}` : base;
  });
}

const isEmptyRow = (row: unknown[]): boolean => row.every((c) => c === null || c === undefined || String(c).trim() === "");

/**
 * Bytes → { columns, rows }. The FIRST non-empty sheet is the table (a table is
 * one grid; sheetToText's multi-sheet concatenation is for reading, not for
 * querying); its first non-empty row is the header; rows are capped at
 * `maxRows` (the flag's value by default). A CSV is read with SheetJS's
 * `raw` option so a date-looking string stays the string it was — the numeric
 * coercion happens here, in one place, for both formats.
 */
export function parseSheetRows(buf: Buffer, name: string, mimeType: string, maxRows: number = ASK_UPLOAD_TABLES_MAX_ROWS): ParsedSheet {
  const isCsv = mimeType === "text/csv" || /\.csv$/i.test(name);
  const wb = XLSX.read(buf, { type: "buffer", cellDates: true, ...(isCsv ? { raw: true } : {}) });
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null });
    const headerAt = grid.findIndex((row) => !isEmptyRow(row));
    if (headerAt < 0) continue;
    const columns = headerNames(grid[headerAt]!);
    const rows: SheetCell[][] = [];
    let truncated = false;
    for (let i = headerAt + 1; i < grid.length; i++) {
      const raw = grid[i]!;
      if (isEmptyRow(raw)) continue;
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      rows.push(columns.map((_c, j) => normalizeCell(raw[j])));
    }
    return truncated ? { columns, rows, truncated } : { columns, rows };
  }
  return { columns: [], rows: [] };
}

/** sha256 of the parsed content — the data service's dedupe key per owner. */
export function sheetHash(sheet: ParsedSheet): string {
  return createHash("sha256").update(JSON.stringify({ columns: sheet.columns, rows: sheet.rows })).digest("hex");
}

// ── uploadTablesBlock — pure, deterministic ───────────────────────────────────

export type ColumnKind = "number" | "date" | "boolean" | "text";

/** The data service's type word (or a profile class) → the four words the planner needs. */
export function columnKind(type: string): ColumnKind {
  const t = type.toLowerCase();
  if (/bool/.test(t)) return "boolean";
  if (/date|time/.test(t)) return "date";
  if (/int|double|float|decimal|numeric|number|real|metric/.test(t)) return "number";
  return "text";
}

const KEY_WORDS = new Set(["sku", "store", "id", "code", "email", "url", "page", "account"]);

/**
 * "Looks like an id/key" — by NAME only, guidance for the planner rather than
 * a contract: `sku_id`, `SKU`, `StoreCode`, `Email`, `page_url` all qualify.
 */
export function looksLikeKey(column: string): boolean {
  const words = column
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => KEY_WORDS.has(w));
}

/** The fact-side column a key column most likely filters — a hint in the example, never enforced. */
function factColumnHint(column: string): string {
  const c = column.toLowerCase();
  if (/sku|product|item/.test(c)) return "sku_id";
  if (/store|branch|outlet/.test(c)) return "store_id";
  if (/customer|phone|email/.test(c)) return "customer_id";
  if (/order|txn|bill|invoice/.test(c)) return "order_id";
  if (/campaign/.test(c)) return "campaign_id";
  if (/vendor|supplier/.test(c)) return "vendor_id";
  if (/categor/.test(c)) return "category";
  return "<the matching fact-table column>";
}

/** The only column names a dateRange resolves to on the data service. */
const DATE_RANGE_COLUMNS = new Set(["date", "snapshot_date"]);

function describeColumn(c: UploadTableColumn): string {
  const kind = columnKind(c.type);
  return kind === "text" && looksLikeKey(c.name) ? `${c.name} (text, looks like an id)` : `${c.name} (${kind})`;
}

/** One table's entry — the same text for the planner block and the answer block. */
function describeTable(t: UploadTable): string {
  const cols = t.columns;
  const key = cols.find((c) => columnKind(c.type) === "text" && looksLikeKey(c.name)) ?? cols.find((c) => columnKind(c.type) === "text") ?? cols[0];
  const num = cols.find((c) => columnKind(c.type) === "number");
  // The data service windows a table on a column NAMED date (or snapshot_date)
  // and on nothing else (main.py _metric_date_col_from_cols). A date-typed
  // "Day" or "Order Date" is a column to filter on, not one a dateRange finds:
  // promising it here sent the planner into a 400 and a re-plan.
  const dates = cols.filter((c) => columnKind(c.type) === "date");
  const date = dates.find((c) => DATE_RANGE_COLUMNS.has(c.name));
  const filterForm = key
    ? `a filter — ${JSON.stringify({ column: factColumnHint(key.name), op: "in", valueFrom: { upload: t.table, column: key.name } })}`
    : "a filter — not applicable (no text column to match on)";
  const rawSpec = num
    ? { table: t.table, aggregation: "SUM", column: num.name }
    : { table: t.table, aggregation: "COUNT", column: cols[0]?.name ?? "" };
  const dateNote = date
    ? `(a dateRange, if any, filters on its date column ${date.name})`
    : dates.length
      ? `(no dateRange: a dateRange needs a column named "date" and this file's is ${dates[0]!.name} — to window it, filter ${dates[0]!.name} with gte / lte in rawSpec.filters)`
      : "(no dateRange: it has no date column)";
  const tableForm = `a table — {"table":${JSON.stringify(t.table)},"rawSpec":${JSON.stringify(rawSpec)}} ${dateNote}`;
  return `${t.table} — from ${JSON.stringify(t.name)}, ${t.rowCount} row${t.rowCount === 1 ? "" : "s"}. Columns: ${cols.map(describeColumn).join(", ")}. Use it as: ${filterForm}; or ${tableForm}.`;
}

export const UPLOAD_TABLES_HEADER = "ATTACHED TABLES (this conversation only — session tables in the query engine, gone after 24h)";

/**
 * The planner's block. Deterministic: same tables (in the order given) →
 * the same bytes. Empty when there is nothing to describe, so a turn without
 * uploads builds exactly the prompt it always did.
 */
export function uploadTablesBlock(tables: UploadTableEntry[]): string {
  if (!tables.length) return "";
  const lines = [UPLOAD_TABLES_HEADER];
  for (const t of tables) {
    lines.push(isUploadTable(t) ? `- ${describeTable(t)}` : `- ${JSON.stringify(t.name)} is attached as text only — it could not be registered as a table (${t.error}).`);
  }
  const ok = tables.filter(isUploadTable);
  if (ok.length) {
    lines.push(
      "Rules: a list the user attached is a FILTER SOURCE, never something to transcribe — filter with valueFrom on the upload's key column (op \"in\", no \"value\"); names in the sheet still resolve through distinct_values / value discovery as before. A rawSpec over an upload has no dateRange unless the upload has a date column. Column names must be exactly the ones listed here.",
    );
  }
  return lines.join("\n");
}

/**
 * The answer prompt's block — what the file is called and how to say it was
 * used. The gathered lines already read "filtered by 312 SKU from
 * \"promo-list.xlsx\"" (metric-tool.ts describeFilter); this tells the answer
 * to say so in prose and never to name the internal table.
 */
export function uploadTablesAnswerBlock(tables: UploadTable[]): string {
  if (!tables.length) return "";
  const lines = [
    "ATTACHED TABLES (the user's own files, registered as session tables for this conversation):",
    ...tables.map((t) => `- ${t.table} = ${JSON.stringify(t.name)} (${t.rowCount} row${t.rowCount === 1 ? "" : "s"}; columns: ${t.columns.map((c) => c.name).join(", ")})`),
    "When a gathered result was filtered by or computed over one of these, say so in ONE plain line (e.g. \"filtered to the 312 SKUs in promo-list.xlsx\"), naming the FILE — never the upload_ name — and never list the file's values back.",
  ];
  return lines.join("\n");
}

/** The registered table an upload_ name refers to, from this turn's list. */
export function findUploadTable(tables: UploadTable[] | undefined, name: string | undefined | null): UploadTable | undefined {
  return name ? tables?.find((t) => t.table === name) : undefined;
}

/** The upload's column for a caller's spelling — exact first, then case-insensitive (DuckDB identifiers are). */
export function findUploadColumn(t: UploadTable, column: string | undefined | null): UploadTableColumn | undefined {
  if (!column) return undefined;
  const exact = t.columns.find((c) => c.name === column);
  if (exact) return exact;
  const low = column.trim().toLowerCase();
  return t.columns.find((c) => c.name.toLowerCase() === low);
}

/**
 * The hint every upload_ miss carries in the agent loop: the only place an
 * attached table is named is the ATTACHED TABLES block of the first message.
 */
export const UPLOAD_NOT_THIS_TURN_HINT =
  "Attached tables (upload_…) are listed under ATTACHED TABLES in the first message of this conversation; use one of those names exactly. A name not listed there has expired or belongs to another conversation — ask the user to attach the file again.";

// ── describe_table / search_metrics / distinct_values on an upload (T11 follow-up) ──

/**
 * `describe_table` on an attached table — answered from the registration
 * itself, no data-service call: what the file is, its columns and types,
 * which columns look like keys, the two forms the executor accepts, and the
 * one line that says it is a session table outside the semantic layer.
 * Pure and deterministic, like uploadTablesBlock.
 */
export function uploadTableDescription(t: UploadTable): Record<string, unknown> {
  const keyColumns = t.columns.filter((c) => columnKind(c.type) === "text" && looksLikeKey(c.name)).map((c) => c.name);
  const key = t.columns.find((c) => keyColumns.includes(c.name)) ?? t.columns.find((c) => columnKind(c.type) === "text") ?? t.columns[0];
  const num = t.columns.find((c) => columnKind(c.type) === "number");
  const date = t.columns.find((c) => columnKind(c.type) === "date");
  return {
    table: t.table,
    kind: "attached table (session upload)",
    sourceFile: t.name,
    rowCount: t.rowCount,
    columns: t.columns.map((c) => ({ column: c.name, type: columnKind(c.type), ...(keyColumns.includes(c.name) ? { looksLikeKey: true } : {}) })),
    keyColumns,
    dateColumn: date ? date.name : "none (a rawSpec over this table takes no dateRange)",
    useAs: {
      filter: key
        ? { column: factColumnHint(key.name), op: "in", valueFrom: { upload: t.table, column: key.name } }
        : "not applicable — no text column to match a fact column on",
      rawSpec: {
        table: t.table,
        rawSpec: num ? { table: t.table, aggregation: "SUM", column: num.name } : { table: t.table, aggregation: "COUNT", column: t.columns[0]?.name ?? "" },
        ...(date ? { note: `a dateRange filters on ${date.name}` } : { note: "no dateRange" }),
      },
    },
    metrics: [],
    dimensions: t.columns.map((c) => c.name),
    note: `Not in the semantic layer — a session table for this conversation only, expires ${t.expiresAt}. Column names must be exactly as listed. A number from this file is the file's number, never a Munim metric; the answer names the file (${JSON.stringify(t.name)}), never ${t.table}.`,
  };
}

export interface UploadColumnHit {
  table: string;
  file: string;
  column: string;
  type: ColumnKind;
  use: string;
}

/**
 * `search_metrics`' ATTACHED TABLES hit list: every column of this turn's
 * uploads whose name matches the query (case-insensitive substring either
 * way, on the query's words of 3+ characters and on the whole query). Never
 * a metric name — an upload has none; the hit says how to aggregate the
 * column with a rawSpec.
 */
export function searchUploadColumns(uploads: UploadTable[] | undefined, query: unknown): UploadColumnHit[] {
  if (!uploads?.length) return [];
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return [];
  const needles = new Set([q, ...q.split(/[^a-z0-9₹%]+/).filter((w) => w.length > 2)]);
  const hits: UploadColumnHit[] = [];
  for (const t of uploads) {
    for (const c of t.columns) {
      const name = c.name.toLowerCase();
      const words = c.name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      const match = [...needles].some((n) => name.includes(n) || (name.length > 2 && n.includes(name)) || words.some((w) => w.length > 2 && (w.includes(n) || n.includes(w))));
      if (!match) continue;
      const kind = columnKind(c.type);
      const agg = kind === "number" ? "SUM" : "COUNT";
      hits.push({
        table: t.table,
        file: t.name,
        column: c.name,
        type: kind,
        use: `rawSpec ${JSON.stringify({ table: t.table, aggregation: agg, column: c.name })} with "table": ${JSON.stringify(t.table)} on the call — the file's number, not a Munim metric`,
      });
    }
  }
  return hits;
}

// ── registerUploadTables — object storage → data service, cached ─────────────

const cache = new Map<string, UploadTable>();
const cacheKey = (userId: string, objectPath: string): string => `${userId}\n${objectPath}`;

/** Tests only. */
export function _testResetUploadCache(): void {
  cache.clear();
  signed.clear();
}

// ── sources — the stored copy a data-service machine loads on a miss ──────────

export const UPLOAD_SOURCES_HEADER = "x-upload-sources";
/** The data service reads at most this many per request (uploads.py MAX_SOURCES). */
const UPLOAD_SOURCES_MAX = 8;
const SOURCE_LINK_TTL_SEC = 15 * 60;
/** A link is handed out again for this long — a request never carries one about to lapse. */
const SOURCE_LINK_REUSE_MS = 10 * 60 * 1000;

const signed = new Map<string, { url: string; until: number }>();

function sourcePathFor(userId: string, hash: string): string {
  return `${getPrivateObjectDir()}/ask-upload-tables/${userId}/${hash}.json`;
}

/** Keep the registration body in the bucket. Never throws: without it the table still works on the machine that holds it. */
async function storeSource(userId: string, hash: string, body: string, name: string): Promise<string | undefined> {
  try {
    const path = sourcePathFor(userId, hash);
    await objectFile(path).save(body, { contentType: "application/json" });
    return path;
  } catch (err) {
    logger.warn({ name, err: String((err as Error)?.message ?? err) }, "ask upload-tables: the parsed sheet could not be stored — only one data-service machine will know the table");
    return undefined;
  }
}

async function sourceLink(path: string, now: number): Promise<string | undefined> {
  const hit = signed.get(path);
  if (hit && hit.until > now) return hit.url;
  try {
    const url = await signObjectURL({ objectPath: path, method: "GET", ttlSec: SOURCE_LINK_TTL_SEC });
    if (!url) return undefined;
    signed.set(path, { url, until: now + SOURCE_LINK_REUSE_MS });
    return url;
  } catch (err) {
    logger.warn({ err: String((err as Error)?.message ?? err) }, "ask upload-tables: could not sign the link to a stored sheet");
    return undefined;
  }
}

/**
 * The header for a data-service request that may touch these uploads: a signed
 * link per table, so a machine that does not hold one loads it first. `refs`
 * are this turn's tables, or bare `upload_…` names (looked up among the ones
 * this process registered for `owner`). Empty when there is nothing to send —
 * a request without uploads is byte for byte what it always was.
 */
export async function uploadSourceHeaders(owner: string | undefined, refs: Array<UploadTable | string | undefined | null> | undefined): Promise<Record<string, string>> {
  if (!owner || !refs?.length) return {};
  const now = Date.now();
  const paths = new Map<string, string>();
  for (const ref of refs) {
    if (!ref) continue;
    if (typeof ref !== "string") {
      if (ref.sourcePath) paths.set(ref.table, ref.sourcePath);
      continue;
    }
    if (!isUploadTableName(ref) || paths.has(ref)) continue;
    for (const [key, t] of cache) {
      if (t.table === ref && t.sourcePath && key === cacheKey(owner, t.objectPath)) paths.set(ref, t.sourcePath);
    }
  }
  const sources: { table: string; url: string }[] = [];
  for (const [table, path] of [...paths].slice(0, UPLOAD_SOURCES_MAX)) {
    const url = await sourceLink(path, now);
    if (url) sources.push({ table, url });
  }
  return sources.length ? { [UPLOAD_SOURCES_HEADER]: Buffer.from(JSON.stringify(sources), "utf8").toString("base64url") } : {};
}

/** The data service's reply, read defensively — the fields the contract names, validated. */
function readRegistration(body: Record<string, unknown>, meta: AttachmentMeta, hash: string): UploadTable | { error: string } {
  const table = typeof body["table"] === "string" ? body["table"] : "";
  if (!isUploadTableName(table)) return { error: `data service returned an invalid upload table name ${JSON.stringify(body["table"])}` };
  const rawCols = Array.isArray(body["columns"]) ? (body["columns"] as unknown[]) : [];
  const columns: UploadTableColumn[] = rawCols
    .map((c) => (c && typeof c === "object" ? { name: String((c as Record<string, unknown>)["name"] ?? ""), type: String((c as Record<string, unknown>)["type"] ?? "") } : null))
    .filter((c): c is UploadTableColumn => !!c && !!c.name);
  if (!columns.length) return { error: "data service returned no columns for the upload" };
  const rowCount = typeof body["rowCount"] === "number" ? body["rowCount"] : Number(body["rowCount"]);
  const expiresAt = typeof body["expiresAt"] === "string" ? body["expiresAt"] : "";
  return {
    table,
    name: meta.name,
    hash: typeof body["hash"] === "string" && body["hash"] ? body["hash"] : hash,
    rowCount: Number.isFinite(rowCount) ? rowCount : 0,
    columns,
    expiresAt,
    objectPath: meta.objectPath,
  };
}

function cached(userId: string, objectPath: string, now: number): UploadTable | undefined {
  const hit = cache.get(cacheKey(userId, objectPath));
  if (!hit) return undefined;
  const exp = Date.parse(hit.expiresAt);
  // An unparseable expiresAt is treated as expired — re-registering is cheap
  // (same owner + hash → the same table, reused=true) and never wrong.
  if (!Number.isFinite(exp) || exp <= now) {
    cache.delete(cacheKey(userId, objectPath));
    return undefined;
  }
  return hit;
}

/** How long the still-there check may take before the cached entry is trusted as it is. */
const UPLOAD_CHECK_TIMEOUT_MS = 2_500;

/**
 * Is a cached table still on the data service? Its tables are in memory: a
 * deploy or a restart forgets every one, while this cache remembers them
 * until `expiresAt` — up to a day in which every question about the file
 * was a plan error ("unknown upload table … attach the file again") that a
 * re-plan could not fix, because the re-plan was handed the same name.
 *
 * One GET per cached file per turn; it also renews the table's 24 hours.
 * Only a definite "not here" (404) or "not yours" (403) drops the entry and
 * registers the file again. A timeout or an unreachable service keeps it:
 * if the service is down the question fails either way, and the entry is
 * right again the moment it is back.
 */
async function stillRegistered(userId: string, table: UploadTable): Promise<boolean> {
  try {
    // With its source attached, a machine that never saw this table loads it
    // and answers 200 — the check heals what it used to only detect.
    const r = await fetch(`${DATA_SVC}/data/v3/uploads/${table.table}?owner=${encodeURIComponent(userId)}`, {
      headers: await uploadSourceHeaders(userId, [table]),
      signal: AbortSignal.timeout(UPLOAD_CHECK_TIMEOUT_MS),
    });
    return r.status !== 404 && r.status !== 403;
  } catch {
    return true;
  }
}

async function registerOne(userId: string, meta: AttachmentMeta): Promise<UploadTableEntry> {
  const fail = (error: string): UploadTableError => ({ error, name: meta.name, objectPath: meta.objectPath });
  let sheet: ParsedSheet;
  try {
    const [buf] = await objectFile(meta.objectPath).download();
    sheet = parseSheetRows(buf, meta.name, meta.mimeType);
  } catch (err) {
    return fail(`could not read the file: ${String((err as Error)?.message ?? err)}`);
  }
  if (!sheet.columns.length) return fail("the sheet has no header row");
  if (!sheet.rows.length) return fail("the sheet has no data rows");
  const hash = sheetHash(sheet);
  const registration = JSON.stringify({ owner: userId, name: meta.name, hash, columns: sheet.columns, rows: sheet.rows });
  // Stored while the first machine registers it — the same bytes either way.
  const storing = storeSource(userId, hash, registration, meta.name);
  let r: Response;
  try {
    r = await fetch(`${DATA_SVC}/data/v3/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: registration,
      signal: AbortSignal.timeout(ASK_UPLOAD_TABLES_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = String((err as Error)?.name === "TimeoutError" ? `timed out after ${ASK_UPLOAD_TABLES_TIMEOUT_MS} ms` : ((err as Error)?.message ?? err));
    return fail(`data service unreachable: ${msg}`);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await r.json()) as Record<string, unknown>;
  } catch {
    /* a non-JSON body is reported through the status below */
  }
  if (!r.ok) return fail(String(body["detail"] ?? `HTTP ${r.status}`));
  const reg = readRegistration(body, meta, hash);
  if ("error" in reg) return fail(reg.error);
  const sourcePath = await storing;
  if (sourcePath) reg.sourcePath = sourcePath;
  if (sheet.truncated) {
    logger.info({ name: meta.name, kept: sheet.rows.length }, "ask upload-tables: sheet truncated to the row cap before registering");
  }
  cache.set(cacheKey(userId, meta.objectPath), reg);
  return reg;
}

/**
 * Register every SHEET attachment (images skipped) of this turn as a session
 * table for `userId`, in parallel, returning one entry per distinct object
 * path in the order given. A success is cached until its expiresAt, so the
 * next turn in the thread (whose history carries the same attachment) is a
 * memory hit — no download, no POST. Never throws.
 */
export async function registerUploadTables(userId: string, metas: AttachmentMeta[]): Promise<UploadTableEntry[]> {
  if (!userId) return [];
  const seen = new Set<string>();
  const sheets = metas.filter((m) => {
    if (!m?.objectPath || seen.has(m.objectPath)) return false;
    seen.add(m.objectPath);
    return !isImageType(m.mimeType) && isSheetType(m.mimeType, m.name);
  });
  if (!sheets.length) return [];
  const now = Date.now();
  const entries = await Promise.all(
    sheets.map(async (meta): Promise<UploadTableEntry> => {
      const hit = cached(userId, meta.objectPath, now);
      if (hit) {
        if (await stillRegistered(userId, hit)) return hit;
        cache.delete(cacheKey(userId, meta.objectPath));
        logger.info({ name: meta.name, table: hit.table }, "ask upload-tables: the data service no longer has this table — registering the file again");
      }
      try {
        return await registerOne(userId, meta);
      } catch (err) {
        // registerOne already reports every expected failure; this is the belt
        // for an unexpected one — the turn must proceed with the file as text.
        return { error: String((err as Error)?.message ?? err), name: meta.name, objectPath: meta.objectPath };
      }
    }),
  );
  for (const e of entries) {
    if (!isUploadTable(e)) logger.warn({ name: e.name, error: e.error }, "ask upload-tables: attachment not registered as a table — continuing with the file as text");
  }
  return entries;
}
