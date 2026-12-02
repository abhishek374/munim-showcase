import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createBrandRefreshRouter, writeOwnNotes, type BrandRefreshDeps } from "./brand-refresh.js";

const sha = (b: string) => createHash("sha256").update(b).digest("hex");

function setup(over: Partial<BrandRefreshDeps> = {}) {
  const calls: Array<{ path: string; body: any }> = [];
  let resets = 0;
  const dir = mkdtempSync(path.join(os.tmpdir(), "brand-refresh-"));
  writeFileSync(path.join(dir, "capabilities.json"), "{}");
  const deps: BrandRefreshDeps = {
    token: () => "tok",
    source: () => undefined,
    brandId: () => "t_acme",
    brandDir: () => dir,
    readObject: async () => Buffer.from(""),
    signGet: async (p) => `https://bucket.fly.storage.tigris.dev${p}?sig=1`,
    dataPost: async (p, body) => {
      calls.push({ path: p, body });
      return { status: 200, body: { fetched: 2, kept: 3 } };
    },
    resetCaches: () => {
      resets += 1;
    },
    ...over,
  };
  const app = express();
  app.use(express.json());
  app.use("/api", createBrandRefreshRouter(deps));
  return { app, calls, dir, resets: () => resets };
}

describe("POST /api/brand/refresh", () => {
  it("is closed unless a token is configured and a brand is loaded", async () => {
    expect((await request(setup({ token: () => undefined }).app).post("/api/brand/refresh")).status).toBe(404);
    expect((await request(setup({ brandId: () => null }).app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(404);
  });

  it("refuses a wrong token and another brand's id", async () => {
    const { app, calls } = setup();
    expect((await request(app).post("/api/brand/refresh").set("authorization", "Bearer nope")).status).toBe(401);
    const other = await request(app).post("/api/brand/refresh").set("authorization", "Bearer tok").send({ brandId: "t_other" });
    expect(other.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("folder delivered in place: the data service reloads and this process drops its caches", async () => {
    const s = setup();
    const res = await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok").send({ brandId: "t_acme" });
    expect(res.status).toBe(200);
    expect(s.calls.map((c) => c.path)).toEqual(["/data/brand/reload"]);
    expect(s.resets()).toBe(1);
    expect(res.body.installed).toBeNull();
  });

  it("starts the actions pass after answering, and a failing start never fails the refresh", async () => {
    const started: Array<string | null> = [];
    const s = setup({ afterRefresh: (v) => void started.push(v) });
    const res = await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok").send({ brandId: "t_acme" });
    expect(res.status).toBe(200);
    expect(started).toEqual([res.body.dataVersion]);
    const boom = setup({ afterRefresh: () => { throw new Error("no"); } });
    expect((await request(boom.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(200);
    // A refused or failed refresh starts nothing.
    const none: Array<string | null> = [];
    const bad = setup({ afterRefresh: (v) => void none.push(v), dataPost: async () => ({ status: 500, body: {} }) });
    expect((await request(bad.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(502);
    expect(none).toEqual([]);
  });

  it("from object storage: signed links for every file, then this process's own copy of the JSON files", async () => {
    const caps = '{"freshness": {"data_through": "2026-10-02T00:00:00+05:30"}}';
    const pointer = {
      brand_id: "t_acme",
      export_id: "e1",
      files: { "v3/a.parquet": { sha256: sha("A") }, "capabilities.json": { sha256: sha(caps) } },
    };
    const objects: Record<string, string> = {
      "/b/dev/t_acme/current.json": JSON.stringify(pointer),
      [`/b/dev/t_acme/objects/${sha(caps)}`]: caps,
    };
    const s = setup({ source: () => "/b/dev/t_acme", readObject: async (p) => Buffer.from(objects[p] ?? "") });
    const res = await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok");
    expect(res.status).toBe(200);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.path).toBe("/data/brand/install");
    expect(s.calls[0]!.body.files).toEqual([
      { path: "v3/a.parquet", sha256: sha("A"), url: `https://bucket.fly.storage.tigris.dev/b/dev/t_acme/objects/${sha("A")}?sig=1` },
      { path: "capabilities.json", sha256: sha(caps), url: `https://bucket.fly.storage.tigris.dev/b/dev/t_acme/objects/${sha(caps)}?sig=1` },
    ]);
    expect(readFileSync(path.join(s.dir, "capabilities.json"), "utf8")).toBe(caps);
    expect(res.body.installed).toEqual({ exportId: "e1", fetched: 2, kept: 3 });
    expect(s.resets()).toBe(1);
  });

  it("refuses a published export of another brand", async () => {
    const s = setup({
      source: () => "/b/dev/t_acme",
      readObject: async () => Buffer.from(JSON.stringify({ brand_id: "t_other", export_id: "e", files: {} })),
    });
    expect((await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(409);
    expect(s.calls).toEqual([]);
  });

  it("a base-only delivery: 202 with the build's run id, then the status route finishes it once", async () => {
    const pointer = {
      brand_id: "t_acme",
      export_id: "e2",
      derived: "munim",
      changed: ["sales_sku_day"],
      files: { "v3/sales_sku_day.parquet": { sha256: sha("S") } },
    };
    const caps = { derived: { by: "munim", status: "built" }, metrics: {} };
    let state = "running";
    const gets: string[] = [];
    const s = setup({
      source: () => "/b/dev/t_acme",
      readObject: async () => Buffer.from(JSON.stringify(pointer)),
      dataPost: async (p, body) => {
        expect(body).toMatchObject({ derived: "munim", changed: ["sales_sku_day"], exportId: "e2" });
        return { status: 202, body: { runId: "r1", status: "running", stage: "fetch" } };
      },
      dataGet: async (p) => {
        gets.push(p);
        return {
          status: 200,
          body: { runId: "r1", status: state, ...(state === "ok" ? { capabilitiesDoc: caps, brandDoc: { brand_id: "t_acme" }, notesDocs: { "business_context.md": "Status: REVIEWED" } } : {}) },
        };
      },
      buildPollMs: 60_000, // the background watch does not fire within the test
    });
    const res = await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ runId: "r1", status: "running", installed: { exportId: "e2" } });
    expect(s.resets()).toBe(0); // nothing is swapped in yet

    expect((await request(s.app).get("/api/brand/refresh/r1").set("authorization", "Bearer nope")).status).toBe(401);
    const running = await request(s.app).get("/api/brand/refresh/r1").set("authorization", "Bearer tok");
    expect(running.status).toBe(200);
    expect(running.body.status).toBe("running");
    expect(s.resets()).toBe(0);

    state = "ok";
    const done = await request(s.app).get("/api/brand/refresh/r1").set("authorization", "Bearer tok");
    expect(done.body.status).toBe("ok");
    expect(done.body.capabilitiesDoc).toBeUndefined(); // documents stay in this process
    expect(done.body.notesDocs).toBeUndefined();
    expect(readFileSync(path.join(s.dir, "business_context.md"), "utf8")).toBe("Status: REVIEWED");
    expect(JSON.parse(readFileSync(path.join(s.dir, "capabilities.json"), "utf8"))).toEqual(caps);
    expect(s.resets()).toBe(1);
    await request(s.app).get("/api/brand/refresh/r1").set("authorization", "Bearer tok");
    expect(s.resets()).toBe(1); // once only
    expect(gets[0]).toBe("/data/brand/build/r1?docs=true");
  });

  it("adds the notes from notes.json (never current.json) to the install's files", async () => {
    const ov = '{"version": 1}';
    const pointer = { brand_id: "t_acme", export_id: "e4", files: { "v3/a.parquet": { sha256: sha("A") } } };
    const notes = { version: 1, brand_id: "t_acme", files: { "semantic_overlay.json": { sha256: sha(ov) }, "owner_profile.json": { sha256: sha("x") } } };
    const objects: Record<string, string> = {
      "/b/dev/t_acme/current.json": JSON.stringify(pointer),
      "/b/dev/t_acme/notes.json": JSON.stringify(notes),
    };
    const s = setup({ source: () => "/b/dev/t_acme", readObject: async (p) => Buffer.from(objects[p] ?? "") });
    expect((await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(200);
    expect(s.calls[0]!.body.files.map((f: any) => f.path)).toEqual(["v3/a.parquet", "semantic_overlay.json"]);
    // no notes.json (d2c before notes): the install gets the data files only
    const t = setup({
      source: () => "/b/dev/t_acme",
      readObject: async (p) => {
        if (p.endsWith("notes.json")) throw new Error("No such object");
        return Buffer.from(JSON.stringify(pointer));
      },
    });
    expect((await request(t.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(200);
    expect(t.calls[0]!.body.files.map((f: any) => f.path)).toEqual(["v3/a.parquet"]);
  });

  it("adds d2c's data_incidents.json from notes.json; the older reader (note names only) never picks it", async () => {
    const inc = '{"version": 1, "brand_id": "t_acme", "incidents": []}';
    const pointer = { brand_id: "t_acme", export_id: "e5", files: { "v3/a.parquet": { sha256: sha("A") } } };
    const notes = { version: 1, brand_id: "t_acme", files: { "data_incidents.json": { sha256: sha(inc) } } };
    const objects: Record<string, string> = {
      "/b/dev/t_acme/current.json": JSON.stringify(pointer),
      "/b/dev/t_acme/notes.json": JSON.stringify(notes),
    };
    const s = setup({ source: () => "/b/dev/t_acme", readObject: async (p) => Buffer.from(objects[p] ?? "") });
    expect((await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(200);
    expect(s.calls[0]!.body.files.map((f: any) => f.path)).toEqual(["v3/a.parquet", "data_incidents.json"]);
    // a Munim before 9-Oct-2026 read only these two names from notes.json: the new key is never among them
    expect(["semantic_overlay.json", "business_context.md"].filter((n) => n in notes.files)).toEqual([]);
    // notes.json naming another brand: nothing added
    objects["/b/dev/t_acme/notes.json"] = JSON.stringify({ ...notes, brand_id: "t_other" });
    const t = setup({ source: () => "/b/dev/t_acme", readObject: async (p) => Buffer.from(objects[p] ?? "") });
    expect((await request(t.app).post("/api/brand/refresh").set("authorization", "Bearer tok")).status).toBe(200);
    expect(t.calls[0]!.body.files.map((f: any) => f.path)).toEqual(["v3/a.parquet"]);
  });

  it("writes its own copy of the delivered notes, and a base-only build's once it is done", async () => {
    const overlay = '{"version": 1, "gotchas": ["GoKwik is a checkout app"]}';
    const pointer = { brand_id: "t_acme", export_id: "e3", files: { "v3/a.parquet": { sha256: sha("A") } } };
    const s = setup({
      source: () => "/b/dev/t_acme",
      readObject: async () => Buffer.from(JSON.stringify(pointer)),
      dataPost: async () => ({ status: 200, body: { fetched: 1, kept: 0, notesDocs: { "semantic_overlay.json": overlay } } }),
    });
    const res = await request(s.app).post("/api/brand/refresh").set("authorization", "Bearer tok");
    expect(res.status).toBe(200);
    expect(readFileSync(path.join(s.dir, "semantic_overlay.json"), "utf8")).toBe(overlay);
    expect(JSON.stringify(res.body)).not.toContain("GoKwik"); // the note's text never goes back to d2c
    expect(s.resets()).toBe(1);
  });
});

describe("writeOwnNotes", () => {
  const dir = () => mkdtempSync(path.join(os.tmpdir(), "brand-notes-"));
  const backups = (d: string) => {
    const b = path.join(d, ".munim", "overlay-backups");
    return existsSync(b) ? readdirSync(b) : [];
  };

  it("backs up a copy edited here, leaves equal bytes alone, and never removes an undelivered note", () => {
    const d = dir();
    writeFileSync(path.join(d, "semantic_overlay.json"), '{"gotchas": ["manual"]}');
    writeFileSync(path.join(d, "business_context.md"), "ours");
    expect(writeOwnNotes(d, { "semantic_overlay.json": '{"version": 1}' })).toEqual(["semantic_overlay.json"]);
    expect(backups(d)).toHaveLength(1); // the manual copy (no record of a delivery) is kept
    expect(readFileSync(path.join(d, "business_context.md"), "utf8")).toBe("ours");
    expect(writeOwnNotes(d, { "semantic_overlay.json": '{"version": 1}' })).toEqual([]); // unchanged
    expect(writeOwnNotes(d, { "semantic_overlay.json": '{"version": 2}' })).toEqual(["semantic_overlay.json"]);
    expect(backups(d)).toHaveLength(1); // ours was the last delivered one: no backup
    writeFileSync(path.join(d, "semantic_overlay.json"), '{"version": 2, "gotchas": ["hand edit"]}');
    writeOwnNotes(d, { "semantic_overlay.json": '{"version": 3}' });
    expect(backups(d)).toHaveLength(2);
  });

  it("refuses an overlay that is no JSON object and an empty context", () => {
    const d = dir();
    writeFileSync(path.join(d, "semantic_overlay.json"), "{}");
    expect(writeOwnNotes(d, { "semantic_overlay.json": "{oops", "business_context.md": " " })).toEqual([]);
    expect(writeOwnNotes(d, { "semantic_overlay.json": "[1]" })).toEqual([]);
    expect(readFileSync(path.join(d, "semantic_overlay.json"), "utf8")).toBe("{}");
    expect(existsSync(path.join(d, "business_context.md"))).toBe(false);
  });
});
