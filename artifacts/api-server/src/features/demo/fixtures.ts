/**
 * Demo fixtures — the frozen answers the public demo serves (artifacts/api-server/demo-fixtures/).
 *
 * Layout:
 *   v3/index.json        { "<sub>?<sortedQuery>": "<file>.json" }  board tile payloads
 *   v3/<sha>.json        one /api/v3 payload, byte for byte as the data service returned it
 *   ask/index.json       [{ id, question }]                          the predefined questions
 *   ask/<id>.json        one saved Ask answer (AskResult JSON), produced once by the real pipeline
 *   pulse/morning-brief.png                                          the sample Pulse card
 *
 * Nothing here is computed at request time. Record mode (DEMO_RECORD=1, never in production)
 * fills v3/ by reading the data service directly on a miss — no DB, no snapshot queue, no LLM.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function candidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [
    process.env["DEMO_FIXTURES_DIR"] ?? "",
    path.resolve(here, "../demo-fixtures"), // dist/index.mjs → artifacts/api-server/demo-fixtures
    path.resolve(here, "../../../demo-fixtures"), // src/features/demo (tsx, vitest)
    path.resolve(process.cwd(), "artifacts/api-server/demo-fixtures"), // repo root (Docker WORKDIR /app)
    path.resolve(process.cwd(), "demo-fixtures"),
  ].filter(Boolean);
}

let _dir: string | null = null;
export function fixturesDir(): string {
  if (_dir) return _dir;
  _dir = candidates().find((d) => fs.existsSync(path.join(d, "v3"))) ?? candidates()[1]!;
  return _dir;
}

/** Test hook: point at another directory (or reset with null). */
export function setFixturesDirForTests(dir: string | null): void {
  _dir = dir;
  _v3Index = null;
}

export function isRecordMode(): boolean {
  return process.env["DEMO_RECORD"] === "1" && process.env["NODE_ENV"] !== "production";
}

let _v3Index: Record<string, string> | null = null;
function v3Index(): Record<string, string> {
  if (_v3Index) return _v3Index;
  const f = path.join(fixturesDir(), "v3", "index.json");
  _v3Index = fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, string>) : {};
  return _v3Index;
}

export function v3Key(sub: string, sortedQuery: string): string {
  return sortedQuery ? `${sub}?${sortedQuery}` : sub;
}

export function readV3(key: string): Buffer | null {
  const file = v3Index()[key];
  if (!file) return null;
  const p = path.join(fixturesDir(), "v3", path.basename(file));
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

/**
 * Fixtures are public: a value that names or links to the real tenant (e.g. a product image on the
 * tenant's Shopify CDN) is written as null. fixtures.test.ts pins the result.
 */
const TENANT = /pilotstore|pilot store/i;
export function scrubTenant(bytes: Buffer): Buffer {
  const text = bytes.toString("utf8");
  if (!TENANT.test(text)) return bytes;
  const scrub = (v: unknown): unknown =>
    typeof v === "string" ? (TENANT.test(v) ? null : v)
      : Array.isArray(v) ? v.map(scrub)
        : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]))
          : v;
  return Buffer.from(JSON.stringify(scrub(JSON.parse(text))));
}

/** Every recorded key, in order (the refresh command re-reads each one). */
export function v3Keys(): string[] {
  return Object.keys(v3Index());
}

export function recordV3(key: string, raw: Buffer): void {
  if (!isRecordMode()) throw new Error("recordV3 outside record mode");
  const bytes = scrubTenant(raw);
  const dir = path.join(fixturesDir(), "v3");
  fs.mkdirSync(dir, { recursive: true });
  const file = `${crypto.createHash("sha1").update(key).digest("hex").slice(0, 16)}.json`;
  fs.writeFileSync(path.join(dir, file), bytes);
  const index = { ...v3Index(), [key]: file };
  const sorted = Object.fromEntries(Object.entries(index).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(sorted, null, 2) + "\n");
  _v3Index = sorted;
}

export interface DemoQuestion {
  id: string;
  question: string;
  /** A follow-up names the root question it was asked after (the next turn of that thread). */
  parent?: string;
}

export function askQuestions(): DemoQuestion[] {
  const f = path.join(fixturesDir(), "ask", "index.json");
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as DemoQuestion[]) : [];
}

export function readAskAnswer(id: string): Buffer | null {
  if (!askQuestions().some((q) => q.id === id)) return null; // only listed ids, never a path
  const p = path.join(fixturesDir(), "ask", `${path.basename(id)}.json`);
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

export function readPulsePng(file = "morning-brief"): Buffer | null {
  const p = path.join(fixturesDir(), "pulse", `${path.basename(file)}.png`);
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}
