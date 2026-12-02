/**
 * Capture the public demo's board fixtures without the full API (which connects to Neon).
 *
 *   DATA_SERVICE_URL=http://127.0.0.1:8187 PORT=8096 npx tsx scripts/demo-record-server.ts
 *   then run the web app against it (API_PORT=8096) and open /demo/boards and /demo/products.
 *
 * Mounts ONLY the demo router, in record mode: each board payload the page asks for is read from
 * the data service once and written to demo-fixtures/v3/. No database, no session, no LLM.
 * Refuses to start in production.
 */
import express from "express";

if (process.env["NODE_ENV"] === "production") {
  console.error("demo-record-server refuses to run with NODE_ENV=production");
  process.exit(1);
}
// --replay serves the saved fixtures only, exactly as production does (no data service reads).
const replay = process.argv.includes("--replay");
process.env["DEMO_RECORD"] = replay ? "0" : "1";
process.env["DATA_SERVICE_URL"] ??= "http://127.0.0.1:8187"; // read by ask/config at import

const { demoRouter } = await import("../src/features/demo/index.js");
const { fixturesDir } = await import("../src/features/demo/fixtures.js");

const app = express();
app.set("trust proxy", 1);
app.use("/api/demo", demoRouter);
app.use("/api", (_req, res) => res.status(404).json({ error: "record server serves /api/demo only" }));

const port = Number(process.env["PORT"] ?? 8096);
app.listen(port, "127.0.0.1", () => {
  console.log(`demo ${replay ? "replay" : "record"} server on http://127.0.0.1:${port} → ${process.env["DATA_SERVICE_URL"] ?? "(default data service)"}`);
  console.log(`fixtures: ${fixturesDir()}`);
});
