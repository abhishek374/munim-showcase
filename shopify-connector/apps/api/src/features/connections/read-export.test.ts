// The read-only export: 404 until configured, 401 on a bad token, one tenant only (never from the
// request), and the fixed file list, so customer records and other tenants' files cannot leave.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Deps } from "../../deps.js";
import { EXPORT_BRAND_FILES, EXPORT_CANONICAL_FILES, exportFiles, readExportRoutes } from "./read-export.js";

let root: string;
const base = (): Deps => ({}) as Deps; // the route reads only deps.readExport
const configured = (): Deps => ({
  ...base(),
  readExport: { token: "tok", tenantId: "t_one", dataDir: root, brandsRoot: path.join(root, "munim", "brands") },
});

function put(rel: string) {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, rel);
}

async function call(d: Deps, opts: { auth?: string; query?: string } = {}) {
  const server = express().use("/api", readExportRoutes(d)).listen(0);
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/internal/export${opts.query ?? ""}`, { headers: opts.auth ? { authorization: opts.auth } : {} });
    return { status: res.status, type: res.headers.get("content-type"), body: Buffer.from(await res.arrayBuffer()) };
  } finally {
    server.close();
  }
}

function listing(tgz: Buffer): string[] {
  writeFileSync(path.join(root, "out.tgz"), tgz);
  return execFileSync("tar", ["tzf", "out.tgz"], { cwd: root, encoding: "utf8" }).split(/\r?\n/).filter(Boolean).sort();
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "read-export-"));
  for (const t of ["t_one", "t_two"]) {
    for (const f of [...EXPORT_BRAND_FILES, "v3/dim_customer.parquet", "business_context.md"]) put(`munim/brands/${t}/${f}`);
    for (const f of [...EXPORT_CANONICAL_FILES, "customers.parquet"]) put(`canonical/tenant=${t}/${f}`);
  }
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("read-only export (/api/internal/export)", () => {
  it("404 when not configured, 401 without the right token", async () => {
    expect((await call(base(), { auth: "Bearer tok" })).status).toBe(404);
    expect((await call(configured())).status).toBe(401);
    expect((await call(configured(), { auth: "Bearer nope" })).status).toBe(401);
  });

  it("sends exactly the listed files of the configured tenant, whatever the request asks for", async () => {
    const res = await call(configured(), { auth: "Bearer tok", query: "?tenant=t_two&tenantId=t_two" });
    expect(res.status).toBe(200);
    expect(res.type).toBe("application/gzip");
    const expected = [
      ...EXPORT_BRAND_FILES.map((f) => `munim/brands/t_one/${f}`),
      ...EXPORT_CANONICAL_FILES.map((f) => `canonical/tenant=t_one/${f}`),
    ].sort();
    const got = listing(res.body);
    expect(got).toEqual(expected);
    expect(got.join("\n")).not.toContain("t_two");
    expect(got.join("\n")).not.toMatch(/customer/i);
  });

  it("a tenant with no files is a 404, and a missing file is skipped, never an error", async () => {
    const empty = { ...configured(), readExport: { ...configured().readExport!, tenantId: "t_none" } };
    expect((await call(empty, { auth: "Bearer tok" })).status).toBe(404);
    rmSync(path.join(root, "munim/brands/t_one/v3/dim_occasion.parquet"));
    const files = exportFiles(root, path.join(root, "munim", "brands"), "t_one");
    expect(files).toHaveLength(EXPORT_BRAND_FILES.length + EXPORT_CANONICAL_FILES.length - 1);
    expect((await call(configured(), { auth: "Bearer tok" })).status).toBe(200);
  });
});
