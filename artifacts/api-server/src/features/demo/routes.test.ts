/**
 * The public demo router's guarantees: read-only, fixtures only, no record mode unless asked for
 * outside production, and a rate limit. Fixtures come from a temp dir; nothing here needs a DB.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
// A brand host gates its built-in boards (getBoardSpec: tiles removed, hour moved). The demo must
// not follow it: it is always the sample business its fixtures were recorded for.
vi.mock("../boards/board-specs.js", async (orig) => ({
  ...(await orig<typeof import("../boards/board-specs.js")>()),
  getBoardSpec: () => ({ slug: "gated", title: "Gated", subtitle: "a brand host's cut-down board", tiles: [] }),
}));

import { BOARD_SPECS } from "../boards/board-specs.js";
import { readableTitles } from "../ask/report-mode.js";
import { metricKeyDisplayName } from "../ask/semantic-layer/schema.js";
import { setFixturesDirForTests } from "./fixtures.js";
import demoRouter, { resetRateLimitForTests } from "./routes.js";

const app = express();
app.use("/api/demo", demoRouter);

let dir: string;
const fetchSpy = vi.spyOn(globalThis, "fetch");

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-fixtures-"));
  fs.mkdirSync(path.join(dir, "v3"));
  fs.mkdirSync(path.join(dir, "ask"));
  fs.writeFileSync(path.join(dir, "v3", "a.json"), '{"rows":[1,2,3]}');
  fs.writeFileSync(path.join(dir, "v3", "index.json"), JSON.stringify({ "product/catalog?days=30&limit=10": "a.json" }));
  fs.writeFileSync(path.join(dir, "ask", "index.json"), JSON.stringify([{ id: "adsets", question: "Which adsets are below breakeven?" }]));
  fs.writeFileSync(path.join(dir, "ask", "adsets.json"), JSON.stringify({
    answer: "Two adsets.",
    blocks: [{ kind: "waterfall", title: "What moved meta_ads.meta_spend_below_breakeven — last 30 days vs the 30 days before", steps: [] }],
  }));
  fs.writeFileSync(path.join(dir, "ask", "secret.json"), '{"answer":"not listed"}');
  fs.mkdirSync(path.join(dir, "pulse"));
  fs.writeFileSync(path.join(dir, "pulse", "catalogue-health.png"), Buffer.alloc(2000, 1));
  fs.writeFileSync(path.join(dir, "pulse", "unlisted.png"), Buffer.alloc(2000, 1));
  setFixturesDirForTests(dir);
});
afterAll(() => {
  setFixturesDirForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  resetRateLimitForTests();
  fetchSpy.mockClear();
  delete process.env["DEMO_RECORD"];
});

describe("/api/demo", () => {
  it("refuses every write method", async () => {
    for (const m of ["post", "put", "patch", "delete"] as const) {
      const r = await request(app)[m]("/api/demo/v3/product/catalog").send({});
      expect(r.status).toBe(405);
    }
  });

  it("serves a recorded board payload whatever the query order", async () => {
    const r = await request(app).get("/api/demo/v3/product/catalog?limit=10&days=30");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ rows: [1, 2, 3] });
  });

  it("404s an unrecorded payload without calling the data service", async () => {
    const r = await request(app).get("/api/demo/v3/product/catalog?days=7");
    expect(r.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("never records in production even with DEMO_RECORD=1", async () => {
    process.env["DEMO_RECORD"] = "1";
    const was = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    try {
      const r = await request(app).get("/api/demo/v3/product/catalog?days=7");
      expect(r.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      process.env["NODE_ENV"] = was;
    }
  });

  it("rejects path tricks", async () => {
    expect((await request(app).get("/api/demo/v3/..%2F..%2Fetc")).status).toBe(404);
    expect((await request(app).get("/api/demo/v3/a%20b")).status).toBe(404);
  });

  it("serves only the demo's boards", async () => {
    expect((await request(app).get("/api/demo/boards/product-catalogue")).status).toBe(200);
    expect((await request(app).get("/api/demo/boards/inventory-aging")).status).toBe(404);
  });

  it("serves the full built-in board whatever brand the host is gated to", async () => {
    const r = await request(app).get("/api/demo/boards/sales-hourly");
    expect(r.status).toBe(200);
    expect(r.body.spec).toEqual(JSON.parse(JSON.stringify(BOARD_SPECS["sales-hourly"])));
    expect(r.body.spec.tiles.map((t: { key: string }) => t.key)).toContain("sales-hourly:stores-now");
    expect(r.body.spec.subtitle).toContain("16:00");
  });

  it("answers only the listed questions", async () => {
    const list = await request(app).get("/api/demo/ask");
    expect(list.body.questions).toEqual([{ id: "adsets", question: "Which adsets are below breakeven?" }]);
    expect((await request(app).get("/api/demo/ask/adsets")).body.answer).toBe("Two adsets.");
    expect((await request(app).get("/api/demo/ask/secret")).status).toBe(404);
    expect((await request(app).get("/api/demo/ask/..%2Fv3%2Fa")).status).toBe(404);
  });

  it("titles a saved answer's chart with the metric's display name, never its internal key", async () => {
    const r = await request(app).get("/api/demo/ask/adsets");
    expect(r.headers["content-type"]).toContain("application/json");
    expect(r.body.blocks[0].title).toBe("What moved Spend on Adsets Below Breakeven — last 30 days vs the 30 days before");
  });

  it("leaves no registered metric key in any real demo answer's titles", () => {
    const real = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../demo-fixtures/ask");
    const titles: string[] = [];
    const collect = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(collect);
      else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          if (k === "title" && typeof x === "string") titles.push(x);
          else collect(x);
        }
      }
    };
    for (const f of fs.readdirSync(real).filter((n) => n.endsWith(".json") && !n.endsWith(".calls.json") && n !== "index.json")) {
      collect(readableTitles(JSON.parse(fs.readFileSync(path.join(real, f), "utf8")), metricKeyDisplayName));
    }
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.filter((t) => /\b[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\b/.test(t) && /_/.test(t))).toEqual([]);
  });

  it("serves only the listed cards, embeddable from another site", async () => {
    const ok = await request(app).get("/api/demo/pulse/catalogue-health.png");
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/png");
    expect(ok.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect((await request(app).get("/api/demo/pulse/unlisted.png")).status).toBe(404);
    expect((await request(app).get("/api/demo/pulse/..%2Fv3%2Fa.json")).status).toBe(404);
  });

  it("rate-limits one address", async () => {
    let last = 0;
    for (let i = 0; i < 245; i++) last = (await request(app).get("/api/demo/ask")).status;
    expect(last).toBe(429);
  });
});
