/**
 * Draft metrics never cross brands (schema version 40). One deployment serves
 * the demo and every brand, so every read and write of metric_request and
 * rawspec_gap carries the request's brandClientId(). A fake db records each
 * query's WHERE / VALUES and renders the conditions to SQL — no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import * as schema from "@workspace/db/schema";

const brand = vi.hoisted(() => ({ client: "acme" }));
vi.mock("../../lib/brand-context.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  brandClientId: () => brand.client,
}));

const seen = vi.hoisted(() => ({ wheres: [] as unknown[], values: [] as Record<string, unknown>[], rows: [] as unknown[] }));
function chain(): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "orderBy", "limit", "set", "returning"]) c[m] = () => c;
  c.where = (w: unknown) => {
    seen.wheres.push(w);
    return c;
  };
  c.values = (v: Record<string, unknown>) => {
    seen.values.push(v);
    return c;
  };
  c.then = (resolve: (rows: unknown[]) => unknown) => resolve(seen.rows);
  return c;
}
vi.mock("@workspace/db", async () => ({
  ...(await import("@workspace/db/schema")),
  db: { select: () => chain(), insert: () => chain(), update: () => chain(), delete: () => chain() },
}));

const ledger = await import("./rawspec-gap-ledger.js");

const dialect = new PgDialect();
function rendered(w: unknown): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(w as SQL);
}

beforeEach(() => {
  seen.wheres.length = 0;
  seen.values.length = 0;
  seen.rows = [];
  brand.client = "acme";
});

describe("metric_request is per brand", () => {
  it("listing reads only this brand's drafts", async () => {
    await ledger.listMetricRequests();
    const q = rendered(seen.wheres[0]);
    expect(q.sql).toContain('"metric_request"."client_id"');
    expect(q.params).toContain("acme");
  });

  it("the duplicate check and review both look inside this brand only", async () => {
    await ledger.findOpenMetricRequestForKey("k1");
    await ledger.reviewMetricRequest("r1", "approved", "u1", null);
    for (const w of seen.wheres) expect(rendered(w).params).toContain("acme");
  });

  it("a new draft is written with this brand", async () => {
    seen.rows = [
      { id: "r1", metricName: "m", tableName: "t", requestType: "add_metric", description: "d", sourceGapKey: null, submittedAt: new Date(), status: "pending" },
    ];
    await ledger.createMetricRequest({ metricName: "m", tableName: "t", requestType: "add_metric", description: "d" });
    expect(seen.values[0]).toMatchObject({ clientId: "acme" });
  });

  it("the demo is client 'default', like every other client_id", async () => {
    brand.client = "default";
    await ledger.listMetricRequests();
    expect(rendered(seen.wheres[0]).params).toContain("default");
  });
});

describe("rawspec_gap (Suggested from Ask) is per brand", () => {
  it("suggestions read only this brand's composed formulas", async () => {
    await ledger.suggestedMetrics();
    const q = rendered(seen.wheres[0]);
    expect(q.sql).toContain('"rawspec_gap"."client_id"');
    expect(q.params).toContain("acme");
  });
});

// Keep the schema import honest: the columns the queries filter on exist.
it("both tables declare client_id", () => {
  expect(schema.metricRequest.clientId.name).toBe("client_id");
  expect(schema.rawspecGap.clientId.name).toBe("client_id");
});
