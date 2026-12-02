import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Load the repo-root .env before any test module is imported.
 *
 * lib/db throws at import time when DATABASE_URL is missing, so a suite that
 * touches the database fails during collection rather than in a test body.
 * On a hosted workspace the variable is ambient, which hid this: the documented acceptance
 * gate (`pnpm --filter @workspace/api-server run test -- src/features/ask/...`)
 * passed there and failed everywhere else. Reading the file here makes the gate
 * reproducible for anyone with a local database configured.
 *
 * Ambient values win — CI and hosted environments must not be overridden by a stray file.
 */
function loadRootEnv(): void {
  const envPath = path.resolve(import.meta.dirname, "..", "..", ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    if (process.env[key] !== undefined) continue;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadRootEnv();

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // Feature tests import real modules (db, baileys) — allow generous timeout
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // The planner / answer nodes' patient retry waits 5 s then 15 s in prod
    // (config.ts ASK_PATIENT_RETRY_MS); tests keep the real schedule's shape at
    // 400 ms, the old TRANSIENT_RETRY start, so a mocked 503 stays fast.
    env: { ASK_PATIENT_RETRY_MS: process.env.ASK_PATIENT_RETRY_MS ?? "400" },
  },
});
