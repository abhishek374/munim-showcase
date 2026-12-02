/**
 * The rawSpec promotion queue's routes (T5): GET /semantic-layer/metric-
 * requests/suggested, GET/POST /semantic-layer/metric-requests. The ledger
 * (rawspec-gap-ledger.ts) and the database are mocked — this pins the HTTP
 * contract (ordering passes through, bounds on the query, 400/409/201) and
 * that the static paths sit BEFORE the /dictionary/:id param routes.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ledger = vi.hoisted(() => ({
  suggestedMetrics: vi.fn(),
  listMetricRequests: vi.fn(),
  findOpenMetricRequestForKey: vi.fn(),
  createMetricRequest: vi.fn(),
  reviewMetricRequest: vi.fn(),
  METRIC_REQUEST_REVIEW_STATUSES: ["approved", "rejected"] as const,
  METRIC_REQUEST_TYPES: ["formula_change", "add_metric", "rename", "other"] as const,
}));

vi.mock("./rawspec-gap-ledger.js", () => ledger);
vi.mock("@workspace/db", () => ({ db: {}, metricDictionaryEntry: {}, metricDictionaryChangelog: {} }));
vi.mock("./metric-context.js", () => ({ EMPTY_USAGE: { boards: [], pulses: [] }, buildMetricUsageIndex: vi.fn(async () => new Map()) }));
const admin = vi.hoisted(() => ({ canAdminBrand: vi.fn(async () => false) }));
vi.mock("../../lib/admin.js", () => admin);
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { default: semanticLayerRouter } = await import("./routes/semantic-layer.js");

const USER = "33333333-3333-4333-8333-333333333333";

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: USER };
    next();
  });
  app.use("/semantic-layer", semanticLayerRouter);
  return app;
}

const suggestion = (key: string, questions: number) => ({
  key,
  table: "sales_sku_day",
  aggregation: "SUM",
  column: "discount_inr",
  questions,
  users: 1,
  uses: questions,
  firstSeen: "2026-09-01T00:00:00.000Z",
  lastSeen: "2026-09-20T00:00:00.000Z",
  exampleQuestion: "total discount last week",
  draft: {
    name: "total_discount_inr",
    displayName: "Total Discount (INR)",
    formulaDescription: "SUM(discount_inr) on sales_sku_day",
    unit: "INR",
    kind: "simple",
    spec: { table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" },
  },
  alreadyRequested: false,
});

beforeEach(() => {
  vi.clearAllMocks();
  ledger.suggestedMetrics.mockResolvedValue([suggestion("A", 5), suggestion("B", 2)]);
  ledger.listMetricRequests.mockResolvedValue([]);
  ledger.findOpenMetricRequestForKey.mockResolvedValue(null);
  ledger.createMetricRequest.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "r1",
    metricName: input.metricName,
    tableName: input.tableName,
    requestType: input.requestType,
    description: input.description,
    sourceGapKey: input.sourceGapKey ?? null,
    submittedAt: "2026-09-27T00:00:00.000Z",
    status: "pending",
  }));
});

describe("GET /semantic-layer/metric-requests/suggested", () => {
  it("returns the ledger's ranking as { items } with the defaults", async () => {
    const res = await request(makeApp()).get("/semantic-layer/metric-requests/suggested");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { key: string }) => i.key)).toEqual(["A", "B"]);
    expect(ledger.suggestedMetrics).toHaveBeenCalledWith({ minQuestions: 2, days: 30, limit: 20 });
  });

  it("passes bounded query parameters through", async () => {
    await request(makeApp()).get("/semantic-layer/metric-requests/suggested?minQuestions=1&days=900&limit=5");
    expect(ledger.suggestedMetrics).toHaveBeenCalledWith({ minQuestions: 1, days: 365, limit: 5 });
    await request(makeApp()).get("/semantic-layer/metric-requests/suggested?minQuestions=abc&limit=0");
    expect(ledger.suggestedMetrics).toHaveBeenLastCalledWith({ minQuestions: 2, days: 30, limit: 1 });
  });

  it("degrades to an empty list when the ledger cannot be read", async () => {
    ledger.suggestedMetrics.mockRejectedValueOnce(new Error("no database"));
    const res = await request(makeApp()).get("/semantic-layer/metric-requests/suggested");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [] });
  });
});

describe("GET/POST /semantic-layer/metric-requests", () => {
  it("lists requests", async () => {
    ledger.listMetricRequests.mockResolvedValueOnce([{ id: "r0" }]);
    const res = await request(makeApp()).get("/semantic-layer/metric-requests");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: "r0" }]);
  });

  it("files a request with the gap key and the session user, 201", async () => {
    const res = await request(makeApp())
      .post("/semantic-layer/metric-requests")
      .send({
        metricName: "Total Discount (INR)",
        tableName: "sales_sku_day",
        requestType: "add_metric",
        description: "SUM(discount_inr) on sales_sku_day",
        sourceGapKey: "sales_sku_day|SUM(discount_inr)",
        draft: suggestion("A", 5).draft,
      });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe("r1");
    expect(res.body.sourceGapKey).toBe("sales_sku_day|SUM(discount_inr)");
    expect(ledger.findOpenMetricRequestForKey).toHaveBeenCalledWith("sales_sku_day|SUM(discount_inr)");
    expect(ledger.createMetricRequest).toHaveBeenCalledWith(
      expect.objectContaining({ submittedBy: USER, requestType: "add_metric", draft: expect.objectContaining({ name: "total_discount_inr" }) }),
    );
  });

  it("defaults requestType to add_metric and does not check the key when none is given", async () => {
    const res = await request(makeApp()).post("/semantic-layer/metric-requests").send({ description: "free-form ask" });
    expect(res.status).toBe(201);
    expect(ledger.findOpenMetricRequestForKey).not.toHaveBeenCalled();
    expect(ledger.createMetricRequest).toHaveBeenCalledWith(expect.objectContaining({ requestType: "add_metric", metricName: "", tableName: "", sourceGapKey: null }));
  });

  it("400 without a description or with an unknown requestType", async () => {
    expect((await request(makeApp()).post("/semantic-layer/metric-requests").send({})).status).toBe(400);
    expect((await request(makeApp()).post("/semantic-layer/metric-requests").send({ description: "x", requestType: "delete" })).status).toBe(400);
    expect(ledger.createMetricRequest).not.toHaveBeenCalled();
  });

  it("409 when an open request already cites the gap key", async () => {
    ledger.findOpenMetricRequestForKey.mockResolvedValueOnce({ id: "r9", status: "pending" });
    const res = await request(makeApp()).post("/semantic-layer/metric-requests").send({ description: "again", sourceGapKey: "K" });
    expect(res.status).toBe(409);
    expect(res.body.request.id).toBe("r9");
    expect(ledger.createMetricRequest).not.toHaveBeenCalled();
  });

  it("is registered before the /dictionary/:id param routes (source order)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(resolve(__dirname, "./routes/semantic-layer.ts"), "utf8");
    const suggested = src.indexOf('router.get("/metric-requests/suggested"');
    const create = src.indexOf('router.post("/metric-requests"');
    const firstParam = src.indexOf('"/dictionary/:id');
    expect(suggested).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(-1);
    expect(firstParam).toBeGreaterThan(suggested);
    expect(firstParam).toBeGreaterThan(create);
  });
});

describe("PATCH /semantic-layer/metric-requests/:id — a super admin or the brand's admin approves or rejects a draft", () => {
  const reviewed = (status: string) => ({ id: "r1", status, reviewedBy: USER, reviewNote: "looks right" });

  it("refuses a non-admin with 403 and touches nothing", async () => {
    admin.canAdminBrand.mockResolvedValueOnce(false);
    const res = await request(makeApp()).patch("/semantic-layer/metric-requests/r1").send({ status: "approved" });
    expect(res.status).toBe(403);
    expect(ledger.reviewMetricRequest).not.toHaveBeenCalled();
  });

  it("rejects any status other than approved / rejected with 400", async () => {
    admin.canAdminBrand.mockResolvedValueOnce(true);
    const res = await request(makeApp()).patch("/semantic-layer/metric-requests/r1").send({ status: "merged" });
    expect(res.status).toBe(400);
    expect(ledger.reviewMetricRequest).not.toHaveBeenCalled();
  });

  it("approves with the reviewer and a trimmed note", async () => {
    admin.canAdminBrand.mockResolvedValueOnce(true);
    ledger.reviewMetricRequest.mockResolvedValueOnce({ request: reviewed("approved"), changed: true });
    const res = await request(makeApp()).patch("/semantic-layer/metric-requests/r1").send({ status: "approved", note: "  looks right " });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
    expect(ledger.reviewMetricRequest).toHaveBeenCalledWith("r1", "approved", USER, "looks right");
  });

  it("404 for an unknown id, 409 when it was already reviewed", async () => {
    admin.canAdminBrand.mockResolvedValue(true);
    ledger.reviewMetricRequest.mockResolvedValueOnce(null);
    expect((await request(makeApp()).patch("/semantic-layer/metric-requests/nope").send({ status: "rejected" })).status).toBe(404);
    ledger.reviewMetricRequest.mockResolvedValueOnce({ request: reviewed("approved"), changed: false });
    const res = await request(makeApp()).patch("/semantic-layer/metric-requests/r1").send({ status: "rejected" });
    expect(res.status).toBe(409);
    expect(res.body.request.status).toBe("approved");
    admin.canAdminBrand.mockResolvedValue(false);
  });
});
