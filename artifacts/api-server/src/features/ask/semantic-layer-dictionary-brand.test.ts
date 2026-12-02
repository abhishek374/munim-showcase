/**
 * Metric Dictionary — demo ↔ brand parity (6-Oct-2026).
 *
 * Pins, on one in-memory database holding the demo's rows ('default') and
 * PilotStore's ('t_pilot'):
 *   - the list shows only the request brand's entries, filtered by its
 *     capabilities (the demo: every entry);
 *   - a brand with no physical stores reads its own words (Orders / AOV), as
 *     the boards and Ask already do — the demo's labels are byte for byte;
 *   - a change request is nudged / resolved only through an entry of the
 *     request's brand: another brand's request is 404 and untouched (before
 *     this fix a brand admin could resolve the demo's by id).
 *
 * The database is a tiny fake: drizzle's eq / and / inArray become row
 * predicates, so the route's real WHERE clauses decide what each brand sees.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Pred = (r: Record<string, Row>) => boolean;
interface Col {
  __col: true;
  t: string;
  c: string;
}

const fake = vi.hoisted(() => {
  const tables: Record<string, Row[]> = { entry: [], changelog: [] };
  const table = (name: string) =>
    new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => (k === "__t" ? name : k === "__col" || typeof k === "symbol" ? undefined : { __col: true, t: name, c: String(k) }),
    });
  const isCol = (v: unknown): v is Col => Boolean(v && typeof v === "object" && (v as Col).__col);
  const val = (r: Record<string, Row>, v: unknown) => (isCol(v) ? r[v.t]?.[v.c] : v);
  const orm = {
    eq: (a: unknown, b: unknown): Pred => (r) => val(r, a) === val(r, b),
    and: (...ps: (Pred | undefined)[]): Pred => (r) => ps.every((p) => !p || p(r)),
    inArray: (a: unknown, list: unknown[]): Pred => (r) => list.includes(val(r, a)),
    desc: (a: unknown) => a,
    sql: () => ({}),
  };
  const nameOf = (t: unknown) => (t as { __t: string }).__t;

  function select(projection?: Record<string, unknown>) {
    let from = "";
    const joins: { name: string; on: Pred }[] = [];
    let where: Pred = () => true;
    let limit = Infinity;
    const run = () => {
      let rows: Record<string, Row>[] = tables[from]!.map((r) => ({ [from]: r }));
      for (const j of joins) {
        rows = rows.flatMap((left) => tables[j.name]!.map((r) => ({ ...left, [j.name]: r })).filter(j.on));
      }
      return rows
        .filter(where)
        .slice(0, limit)
        .map((r) =>
          projection
            ? Object.fromEntries(Object.entries(projection).map(([k, t]) => [k, isCol(t) ? val(r, t) : r[nameOf(t)]]))
            : r[from],
        );
    };
    const q = {
      from(t: unknown) {
        from = nameOf(t);
        return q;
      },
      innerJoin(t: unknown, on: Pred) {
        joins.push({ name: nameOf(t), on });
        return q;
      },
      where(p: Pred) {
        where = p;
        return q;
      },
      orderBy() {
        return q;
      },
      limit(n: number) {
        limit = n;
        return q;
      },
      then(ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) {
        return Promise.resolve().then(run).then(ok, bad);
      },
    };
    return q;
  }

  function update(t: unknown) {
    const name = nameOf(t);
    let patch: Row = {};
    let where: Pred = () => true;
    const q = {
      set(p: Row) {
        patch = p;
        return q;
      },
      where(p: Pred) {
        where = p;
        return q;
      },
      returning() {
        const hit = tables[name]!.filter((r) => where({ [name]: r }));
        for (const r of hit) Object.assign(r, patch);
        return Promise.resolve(hit.map((r) => ({ ...r })));
      },
    };
    return q;
  }

  function insert(t: unknown) {
    const name = nameOf(t);
    return {
      values(v: Row) {
        const row = { id: `${name}-${tables[name]!.length + 1}`, ...v };
        tables[name]!.push(row);
        return { returning: () => Promise.resolve([row]) };
      },
    };
  }

  const db = { select, update, insert, transaction: (fn: (tx: unknown) => unknown) => fn(db) };
  return { tables, db, orm, entry: table("entry"), changelog: table("changelog") };
});

vi.mock("drizzle-orm", () => fake.orm);
vi.mock("@workspace/db", () => ({
  db: fake.db,
  metricDictionaryEntry: fake.entry,
  metricDictionaryChangelog: fake.changelog,
}));
vi.mock("./metric-context.js", () => ({
  EMPTY_USAGE: { boards: [], pulses: [] },
  buildMetricUsageIndex: vi.fn(async () => new Map()),
}));
vi.mock("./rawspec-gap-ledger.js", () => ({
  METRIC_REQUEST_REVIEW_STATUSES: ["approved", "rejected"],
  METRIC_REQUEST_TYPES: ["formula_change", "add_metric", "rename", "other"],
  createMetricRequest: vi.fn(),
  findOpenMetricRequestForKey: vi.fn(),
  listMetricRequests: vi.fn(),
  reviewMetricRequest: vi.fn(),
  suggestedMetrics: vi.fn(),
}));
// The brand folder is not on disk in a test, so the brand's semantic layer
// cannot be built: the definitions come from here (the demo's own text).
const DEFINITIONS: Record<string, string> = {
  bills: "Bills — transaction count across the network.",
  avg_bill_value: "Average bill value: net sales ÷ bills.",
  target: "The month's sales target.",
};
vi.mock("./semantic-layer/schema.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  metricTier: () => null,
  resolveDictionaryMetric: (_table: string, name: string) =>
    DEFINITIONS[name] ? { definition: DEFINITIONS[name], formula: "", unit: "", baselineRule: "", dimensions: [] } : null,
}));
const admin = vi.hoisted(() => ({ canAdminBrand: vi.fn(async () => true) }));
vi.mock("../../lib/admin.js", () => admin);
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { runWithBrand } = await import("../../lib/brand-context.js");
const { _setCapabilitiesForTest, parseCapabilities } = await import("../../lib/capabilities.js");
const { default: router } = await import("./routes/semantic-layer.js");

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

const USER = "33333333-3333-4333-8333-333333333333";

function app(brand: "demo" | "t_pilot") {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: USER };
    runWithBrand(brand, next);
  });
  a.use("/semantic-layer", router);
  return a;
}

function entry(id: string, clientId: string, metricTable: string, metricName: string, label: string): Row {
  return { id, clientId, metricTable, metricName, label, grain: "store × day", domain: "sales", status: "active", descriptionOverride: null, ownerLabel: null, ownerUserId: null };
}

beforeEach(() => {
  fake.tables.entry = [
    entry("d-bills", "default", "v4_trading_day", "bills", "Bills"),
    entry("d-abv", "default", "v4_trading_day", "avg_bill_value", "Average Bill Value (₹)"),
    entry("d-target", "default", "targets", "target", "Target"),
    entry("g-bills", "t_pilot", "v4_trading_day", "bills", "Bills"),
    entry("g-abv", "t_pilot", "v4_trading_day", "avg_bill_value", "Average Bill Value (₹)"),
    entry("g-target", "t_pilot", "targets", "target", "Target"),
  ];
  fake.tables.changelog = [
    { id: "cr-demo", entryId: "d-bills", action: "change_requested", status: "open", resolutionNote: null, lastNudgedAt: null },
    { id: "cr-gg", entryId: "g-bills", action: "change_requested", status: "open", resolutionNote: null, lastNudgedAt: null },
  ];
  admin.canAdminBrand.mockResolvedValue(true);
});
afterEach(() => _setCapabilitiesForTest(undefined));

describe("GET /semantic-layer/dictionary — per brand", () => {
  it("the demo: its own entries, every one, in the chain's words (unchanged)", async () => {
    _setCapabilitiesForTest(null);
    const res = await request(app("demo")).get("/semantic-layer/dictionary");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.metrics.map((m: { id: string; label: string }) => [m.id, m.label]));
    expect(byId).toEqual({ "d-bills": "Bills", "d-abv": "Average Bill Value (₹)", "d-target": "Target" });
    const defs = res.body.metrics.map((m: { definition: string }) => m.definition).sort();
    expect(defs).toEqual(Object.values(DEFINITIONS).sort());
  });

  it("PilotStore: only its own entries its data feeds, in its own words (Orders / AOV)", async () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const res = await request(app("t_pilot")).get("/semantic-layer/dictionary");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.metrics.map((m: { id: string; label: string }) => [m.id, m.label]));
    // targets.target is `no` for PilotStore; the demo's rows never show.
    expect(byId).toEqual({ "g-bills": "Orders", "g-abv": "AOV (₹)" });
    const defs = Object.fromEntries(res.body.metrics.map((m: { id: string; definition: string }) => [m.id, m.definition]));
    expect(defs).toEqual({
      "g-bills": "Orders — transaction count.",
      "g-abv": "AOV: net sales ÷ orders.",
    });
  });

  it("a store brand keeps the chain's words", async () => {
    _setCapabilitiesForTest({ ...PILOTSTORE, flags: { ...PILOTSTORE.flags, has_physical_stores: true } });
    const res = await request(app("t_pilot")).get("/semantic-layer/dictionary");
    expect(res.body.metrics.map((m: { label: string }) => m.label).sort()).toEqual(["Average Bill Value (₹)", "Bills"]);
  });
});

describe("change requests — only the request brand's", () => {
  it("the demo nudges and resolves its own request (unchanged)", async () => {
    _setCapabilitiesForTest(null);
    const nudge = await request(app("demo")).post("/semantic-layer/dictionary/d-bills/requests/cr-demo/nudge");
    expect(nudge.status).toBe(200);
    const done = await request(app("demo"))
      .patch("/semantic-layer/dictionary/d-bills/requests/cr-demo")
      .send({ status: "resolved", resolutionNote: "done" });
    expect(done.status).toBe(200);
    expect(fake.tables.changelog.find((r) => r.id === "cr-demo")).toMatchObject({ status: "resolved", resolutionNote: "done" });
  });

  it("PilotStore resolves its own request", async () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const res = await request(app("t_pilot"))
      .patch("/semantic-layer/dictionary/g-bills/requests/cr-gg")
      .send({ status: "no_action" });
    expect(res.status).toBe(200);
    expect(fake.tables.changelog.find((r) => r.id === "cr-gg")!.status).toBe("no_action");
  });

  it("a PilotStore admin cannot nudge or resolve the demo's request, by either id", async () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const viaDemoEntry = await request(app("t_pilot"))
      .patch("/semantic-layer/dictionary/d-bills/requests/cr-demo")
      .send({ status: "resolved" });
    const viaOwnEntry = await request(app("t_pilot"))
      .patch("/semantic-layer/dictionary/g-bills/requests/cr-demo")
      .send({ status: "resolved" });
    const nudge = await request(app("t_pilot")).post("/semantic-layer/dictionary/d-bills/requests/cr-demo/nudge");
    expect([viaDemoEntry.status, viaOwnEntry.status, nudge.status]).toEqual([404, 404, 404]);
    expect(fake.tables.changelog.find((r) => r.id === "cr-demo")).toMatchObject({ status: "open", lastNudgedAt: null });
  });

  it("the demo cannot touch PilotStore's request either", async () => {
    _setCapabilitiesForTest(null);
    const res = await request(app("demo")).patch("/semantic-layer/dictionary/g-bills/requests/cr-gg").send({ status: "resolved" });
    expect(res.status).toBe(404);
    expect(fake.tables.changelog.find((r) => r.id === "cr-gg")!.status).toBe("open");
  });
});
