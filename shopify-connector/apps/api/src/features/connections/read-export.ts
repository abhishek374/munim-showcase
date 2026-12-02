// The read-only data export behind the daily anomaly brief (.claude/skills/daily-anomaly-deep-dive).
// GET /internal/export streams a tar.gz of one brand's files, laid out as under DATA_DIR, so a
// reader off the machine needs no shell on prod.
// Server to server only: Bearer READ_EXPORT_TOKEN, and 404 while it or READ_EXPORT_TENANT is unset.
// The tenant comes from that config, never the request, and the files are this fixed list: a new
// file is a deliberate change here. Customer records (dim_customer, canonical customers) are left
// out on purpose. fact_order and fact_order_line carry Shopify's opaque customer ids only.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { Router } from "express";
import type { Deps } from "../../deps.js";
import { sameSecret } from "./sync-trigger.js";

export const EXPORT_BRAND_FILES = [
  "capabilities.json",
  "data_incidents.json",
  "v3/fact_order_line.parquet",
  "v3/fact_order.parquet",
  "v3/dim_sku.parquet",
  "v3/dim_occasion.parquet",
  "v3/business_targets.parquet",
  "v3/native_session_funnel_daily.parquet",
  "v3/inventory_snapshot.parquet",
];
export const EXPORT_CANONICAL_FILES = ["variants.parquet", "sessions_landing_daily.parquet"];

/** The files to send, relative to the data root, for the one configured tenant. */
export function exportFiles(dataDir: string, brandsRoot: string, tenantId: string): string[] {
  const brand = path.relative(dataDir, path.join(brandsRoot, tenantId)).split(path.sep).join("/");
  const canonical = `canonical/tenant=${tenantId}`;
  return [...EXPORT_BRAND_FILES.map((f) => `${brand}/${f}`), ...EXPORT_CANONICAL_FILES.map((f) => `${canonical}/${f}`)].filter((f) =>
    existsSync(path.join(dataDir, f)),
  );
}

export function readExportRoutes(deps: Deps): Router {
  const r = Router();
  r.get("/internal/export", (req, res) => {
    const x = deps.readExport;
    if (!x) return void res.status(404).json({ error: "not found", code: "not_found" });
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), x.token)) {
      return void res.status(401).json({ error: "unauthorised", code: "unauthenticated" });
    }
    const files = exportFiles(x.dataDir, x.brandsRoot, x.tenantId);
    if (!files.length) return void res.status(404).json({ error: "not found", code: "not_found" });
    console.log(`[api] read export: ${files.length} files`);
    res.setHeader("content-type", "application/gzip");
    const tar = spawn("tar", ["czf", "-", "-C", x.dataDir, ...files], { stdio: ["ignore", "pipe", "ignore"] });
    tar.stdout.pipe(res);
    res.on("close", () => tar.kill());
    // A half archive must read as a failed download, never a complete one.
    tar.on("close", (code) => {
      if (code) res.destroy();
    });
    tar.on("error", () => res.destroy());
  });
  return r;
}
