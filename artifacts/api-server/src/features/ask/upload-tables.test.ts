/**
 * upload-tables.ts (T11 v1) — the three halves, each without a network:
 * parseSheetRows (bytes → header + rows), uploadTablesBlock (deterministic
 * prompt text with the two usage forms), registerUploadTables (object storage
 * and the data service both mocked: a 201 is cached, a 413 and a timeout are
 * `{ error }` entries, and the second call for the same object is a cache hit).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";

vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const blobs = new Map<string, Buffer>();
const saved = new Map<string, string>();
const bucket = { writable: true };
vi.mock("../../lib/object-storage.js", () => ({
  objectFile: (path: string) => ({
    download: async () => {
      const b = blobs.get(path);
      if (!b) throw new Error(`no such object ${path}`);
      return [b];
    },
    save: async (content: string | Buffer) => {
      if (!bucket.writable) throw new Error("bucket is read-only");
      saved.set(path, String(content));
    },
  }),
  getPrivateObjectDir: () => "/bucket/private",
  signObjectURL: async (o: { objectPath: string }) => `https://bucket.example${o.objectPath}?X-Amz-Signature=s`,
}));

const {
  parseSheetRows,
  uploadTablesBlock,
  uploadTablesAnswerBlock,
  registerUploadTables,
  sheetHash,
  looksLikeKey,
  columnKind,
  isUploadTableName,
  isUploadTable,
  uploadSourceHeaders,
  UPLOAD_TABLES_HEADER,
  _testResetUploadCache,
} = await import("./upload-tables.js");
type UploadTable = import("./upload-tables.js").UploadTable;

const CSV = Buffer.from("SKU,Region,Target\nsku-a-01,North,120\nsku-b-02,South,80.5\n0012,East,7\n\n", "utf8");

function xlsxBuffer(rows: unknown[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

describe("parseSheetRows", () => {
  it("reads a CSV: first row is the header, numeric-looking cells become numbers, leading-zero codes stay text", () => {
    const sheet = parseSheetRows(CSV, "promo-list.csv", "text/csv");
    expect(sheet.columns).toEqual(["SKU", "Region", "Target"]);
    expect(sheet.rows).toEqual([
      ["sku-a-01", "North", 120],
      ["sku-b-02", "South", 80.5],
      ["0012", "East", 7],
    ]);
    expect(sheet.truncated).toBeUndefined();
  });

  it("reads an XLSX built with the xlsx lib, skipping leading empty rows and coercing numbers", () => {
    const buf = xlsxBuffer([
      [],
      ["SKU", "Target", ""],
      ["sku-a-01", 120],
      ["sku-b-02", "80"],
      [null, null],
      ["sku-c-03", 7],
    ]);
    const sheet = parseSheetRows(buf, "promo.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(sheet.columns).toEqual(["SKU", "Target", "col_3"]);
    expect(sheet.rows).toEqual([
      ["sku-a-01", 120, null],
      ["sku-b-02", 80, null],
      ["sku-c-03", 7, null],
    ]);
  });

  it("caps the rows at the limit and says so", () => {
    const sheet = parseSheetRows(CSV, "promo-list.csv", "text/csv", 2);
    expect(sheet.rows).toHaveLength(2);
    expect(sheet.truncated).toBe(true);
  });

  it("the hash is a function of the parsed content, not the bytes", () => {
    const a = parseSheetRows(CSV, "a.csv", "text/csv");
    const b = parseSheetRows(Buffer.from(CSV.toString("utf8").replace("\n\n", "\n"), "utf8"), "b.csv", "text/csv");
    expect(sheetHash(a)).toBe(sheetHash(b));
    expect(sheetHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

const promo: UploadTable = {
  table: "upload_0123456789ab",
  name: "promo-list.xlsx",
  hash: "h",
  rowCount: 312,
  columns: [
    { name: "SKU", type: "VARCHAR" },
    { name: "Region", type: "VARCHAR" },
    { name: "Target", type: "DOUBLE" },
  ],
  expiresAt: "2099-01-01T00:00:00Z",
  objectPath: "/bucket/private/ask-attachments/u1/a",
};

describe("uploadTablesBlock", () => {
  it("is deterministic and carries both usage forms — the valueFrom filter and the rawSpec table — with no dateRange note", () => {
    const block = uploadTablesBlock([promo]);
    expect(block).toBe(uploadTablesBlock([promo]));
    expect(block.startsWith(UPLOAD_TABLES_HEADER)).toBe(true);
    expect(block).toContain('upload_0123456789ab — from "promo-list.xlsx", 312 rows.');
    expect(block).toContain("SKU (text, looks like an id), Region (text), Target (number)");
    expect(block).toContain('{"column":"sku_id","op":"in","valueFrom":{"upload":"upload_0123456789ab","column":"SKU"}}');
    expect(block).toContain('"rawSpec":{"table":"upload_0123456789ab","aggregation":"SUM","column":"Target"}');
    expect(block).toContain("no dateRange: it has no date column");
    expect(block).toContain("FILTER SOURCE, never something to transcribe");
  });

  it("offers a dateRange only on a column NAMED date — the one the data service windows on", () => {
    const dated: UploadTable = { ...promo, columns: [...promo.columns, { name: "date", type: "DATE" }] };
    expect(uploadTablesBlock([dated])).toContain("a dateRange, if any, filters on its date column date");
    // A date-typed column under any other name is a column to filter, not one a dateRange finds.
    const day: UploadTable = { ...promo, columns: [...promo.columns, { name: "Day", type: "DATE" }] };
    const block = uploadTablesBlock([day]);
    expect(block).not.toContain("filters on its date column");
    expect(block).toContain('no dateRange: a dateRange needs a column named "date" and this file\'s is Day');
    expect(block).toContain("filter Day with gte / lte in rawSpec.filters");
  });

  it("reports a failed registration as text-only", () => {
    const block = uploadTablesBlock([{ error: "HTTP 413", name: "big.csv", objectPath: "/x" }]);
    expect(block).toContain('"big.csv" is attached as text only');
    expect(block).not.toContain("Rules:");
  });

  it("is empty with nothing to describe, so a turn without uploads builds the prompt it always did", () => {
    expect(uploadTablesBlock([])).toBe("");
    expect(uploadTablesAnswerBlock([])).toBe("");
  });

  it("the answer block names the file and forbids the upload_ name in prose", () => {
    const block = uploadTablesAnswerBlock([promo]);
    expect(block).toContain('upload_0123456789ab = "promo-list.xlsx" (312 rows; columns: SKU, Region, Target)');
    expect(block).toMatch(/never the upload_ name/);
  });

  it("key-looking columns and column kinds are decided by name and type word", () => {
    expect(looksLikeKey("SKU")).toBe(true);
    expect(looksLikeKey("StoreCode")).toBe(true);
    expect(looksLikeKey("page_url")).toBe(true);
    expect(looksLikeKey("Region")).toBe(false);
    expect(columnKind("BIGINT")).toBe("number");
    expect(columnKind("DATE")).toBe("date");
    expect(columnKind("BOOLEAN")).toBe("boolean");
    expect(columnKind("VARCHAR")).toBe("text");
    expect(isUploadTableName("upload_0123456789ab")).toBe(true);
    expect(isUploadTableName("upload_x")).toBe(false);
    expect(isUploadTableName("dim_sku")).toBe(false);
  });
});

describe("registerUploadTables", () => {
  const meta = { objectPath: "/bucket/private/ask-attachments/u1/aaaa", name: "promo-list.csv", mimeType: "text/csv", size: CSV.length };
  const registered = {
    table: "upload_0123456789ab",
    owner: "u1",
    name: "promo-list.csv",
    hash: "server-hash",
    rowCount: 3,
    columns: [
      { name: "SKU", type: "VARCHAR" },
      { name: "Region", type: "VARCHAR" },
      { name: "Target", type: "DOUBLE" },
    ],
    expiresAt: "2099-01-01T00:00:00Z",
    reused: false,
  };
  const originalFetch = global.fetch;

  beforeEach(() => {
    _testResetUploadCache();
    blobs.clear();
    saved.clear();
    bucket.writable = true;
    blobs.set(meta.objectPath, CSV);
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("POSTs the parsed sheet with the owner and hash, uses the RESPONSE's columns, and serves the second call from the cache", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const checks: string[] = [];
    global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        checks.push(String(input));
        return new Response(JSON.stringify(registered), { status: 200 });
      }
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(registered), { status: 201 });
    }) as typeof fetch;

    const [entry] = await registerUploadTables("u1", [meta]);
    expect(entry && isUploadTable(entry)).toBe(true);
    const t = entry as UploadTable;
    expect(t.table).toBe("upload_0123456789ab");
    expect(t.name).toBe("promo-list.csv");
    expect(t.rowCount).toBe(3);
    expect(t.columns.map((c) => c.name)).toEqual(["SKU", "Region", "Target"]);
    expect(t.objectPath).toBe(meta.objectPath);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/\/data\/v3\/uploads$/);
    expect(calls[0]!.body).toMatchObject({ owner: "u1", name: "promo-list.csv", columns: ["SKU", "Region", "Target"] });
    expect(calls[0]!.body["rows"]).toEqual([
      ["sku-a-01", "North", 120],
      ["sku-b-02", "South", 80.5],
      ["0012", "East", 7],
    ]);
    expect(calls[0]!.body["hash"]).toMatch(/^[0-9a-f]{64}$/);

    expect(checks).toHaveLength(0);

    // Follow-up turn: the same object for the same owner never re-uploads —
    // one look to see the table is still there, no download, no POST.
    const [again] = await registerUploadTables("u1", [meta]);
    expect(again).toEqual(entry);
    expect(calls).toHaveLength(1);
    expect(checks).toEqual([expect.stringMatching(/\/data\/v3\/uploads\/upload_0123456789ab\?owner=u1$/)]);
    // …but another owner is not served the first owner's table.
    await registerUploadTables("u2", [meta]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body["owner"]).toBe("u2");
  });

  const sourcesOf = (headers: Record<string, string>): { table: string; url: string }[] =>
    headers["x-upload-sources"] ? JSON.parse(Buffer.from(headers["x-upload-sources"], "base64url").toString("utf8")) : [];

  it("keeps the parsed sheet in the bucket and sends a signed link to it, so a machine that never saw the table can load it", async () => {
    const posts: string[] = [];
    const checks: Record<string, string>[] = [];
    global.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        checks.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(JSON.stringify(registered), { status: 200 });
      }
      posts.push(String(init?.body));
      return new Response(JSON.stringify(registered), { status: 201 });
    }) as typeof fetch;

    const [entry] = await registerUploadTables("u1", [meta]);
    const t = entry as UploadTable;
    const hash = JSON.parse(posts[0]!).hash as string;
    expect(t.sourcePath).toBe(`/bucket/private/ask-upload-tables/u1/${hash}.json`);
    // the stored copy is the registration itself — the same bytes on every machine
    expect(saved.get(t.sourcePath!)).toBe(posts[0]);

    const link = { table: t.table, url: `https://bucket.example${t.sourcePath}?X-Amz-Signature=s` };
    expect(sourcesOf(await uploadSourceHeaders("u1", [t]))).toEqual([link]);
    // by name, for the callers that hold only the name — and only for its owner
    expect(sourcesOf(await uploadSourceHeaders("u1", [t.table, "dim_sku", undefined]))).toEqual([link]);
    expect(await uploadSourceHeaders("u2", [t.table])).toEqual({});
    expect(await uploadSourceHeaders(undefined, [t])).toEqual({});
    expect(await uploadSourceHeaders("u1", [])).toEqual({});

    // the follow-up turn's "still there?" look carries the link too
    await registerUploadTables("u1", [meta]);
    expect(sourcesOf(checks[0]!)).toEqual([link]);
    expect(posts).toHaveLength(1);
  });

  it("a bucket that cannot be written leaves the table usable, with no link to send", async () => {
    bucket.writable = false;
    global.fetch = vi.fn(async () => new Response(JSON.stringify(registered), { status: 201 })) as typeof fetch;
    const [entry] = await registerUploadTables("u1", [meta]);
    expect(isUploadTable(entry!)).toBe(true);
    expect((entry as UploadTable).sourcePath).toBeUndefined();
    expect(await uploadSourceHeaders("u1", [entry as UploadTable])).toEqual({});
  });

  it("a table the data service has forgotten (a restart) is registered again, not served from the cache", async () => {
    let alive = true;
    let posts = 0;
    global.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        return alive
          ? new Response(JSON.stringify(registered), { status: 200 })
          : new Response(JSON.stringify({ detail: "unknown or expired upload table upload_0123456789ab — attach the file again" }), { status: 404 });
      }
      posts += 1;
      alive = true;
      return new Response(JSON.stringify(registered), { status: 201 });
    }) as typeof fetch;

    await registerUploadTables("u1", [meta]);
    expect(posts).toBe(1);
    alive = false; // the data service restarted: its tables are in memory
    const [entry] = await registerUploadTables("u1", [meta]);
    expect(posts).toBe(2);
    expect(isUploadTable(entry!)).toBe(true);
    // and the fresh registration is what the next turn is served
    await registerUploadTables("u1", [meta]);
    expect(posts).toBe(2);
  });

  it("a slow or unreachable check keeps the cached table — only a definite 'not here' drops it", async () => {
    let posts = 0;
    let down = false;
    global.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        if (down) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
        return new Response("{}", { status: 500 });
      }
      posts += 1;
      return new Response(JSON.stringify(registered), { status: 201 });
    }) as typeof fetch;

    const [first] = await registerUploadTables("u1", [meta]);
    expect(await registerUploadTables("u1", [meta])).toEqual([first]); // a 500 is not "not here"
    down = true;
    expect(await registerUploadTables("u1", [meta])).toEqual([first]);
    expect(posts).toBe(1);
  });

  it("a 413 from the data service is an { error } entry, never a throw, and is not cached", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ detail: "too many rows: 60000 > 50000" }), { status: 413 })) as typeof fetch;
    const [entry] = await registerUploadTables("u1", [meta]);
    expect(isUploadTable(entry!)).toBe(false);
    expect((entry as { error: string }).error).toMatch(/too many rows/);
    expect((entry as { name: string }).name).toBe("promo-list.csv");
    await registerUploadTables("u1", [meta]);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("a timeout is an { error } entry naming the timeout", async () => {
    global.fetch = vi.fn(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }) as typeof fetch;
    const [entry] = await registerUploadTables("u1", [meta]);
    expect((entry as { error: string }).error).toMatch(/timed out after 6000 ms/);
  });

  it("skips images and non-sheet files, dedupes by object path, and needs an owner", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify(registered), { status: 201 })) as typeof fetch;
    const image = { objectPath: "/bucket/private/ask-attachments/u1/img", name: "shelf.png", mimeType: "image/png", size: 10 };
    const entries = await registerUploadTables("u1", [image, meta, meta]);
    expect(entries).toHaveLength(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(await registerUploadTables("", [meta])).toEqual([]);
  });

  it("an unreadable blob or an empty sheet is an { error } entry with no data-service call", async () => {
    global.fetch = vi.fn() as typeof fetch;
    const missing = { ...meta, objectPath: "/bucket/private/ask-attachments/u1/gone" };
    const [e1] = await registerUploadTables("u1", [missing]);
    expect((e1 as { error: string }).error).toMatch(/could not read the file/);
    blobs.set(meta.objectPath, Buffer.from("SKU,Target\n", "utf8"));
    const [e2] = await registerUploadTables("u1", [meta]);
    expect((e2 as { error: string }).error).toMatch(/no data rows/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
