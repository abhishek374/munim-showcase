/**
 * Column-values drift check — the sibling of check-metric-registry.ts, and
 * wired into `pnpm check` the same way.
 *
 * Two checks, deliberately with two different severities:
 *
 * 1. FAILS the build when semantic-layer/column-values.generated.ts no longer
 *    matches data/v3. That file is what the planner prompt lists as a
 *    column's real values and what metric-tool.ts accepts as a filter value,
 *    so a stale one either hides a value that now exists (a legitimate filter
 *    rejected as a plan error) or advertises one that no longer does. The
 *    generator itself owns the comparison — `--check` rebuilds from the real
 *    data in memory and diffs, ignoring only the generated-on date and the
 *    manifest hash, both of which move without the VALUES moving.
 *
 * 2. WARNS about hand-typed `enumValues` in schema.ts that disagree with what
 *    the data contains (column-values.ts declaredEnumDrift) — the staleness
 *    an auto-discovered list cannot have, and the original argument for
 *    generating these at all: schema.ts declares 3 price bands, dim_sku has
 *    4, so a real "<300" SKU question is rejected as invalid today. A warning
 *    rather than a failure because these are pre-existing schema bugs to fix
 *    one at a time, and blocking every unrelated build until someone does
 *    would just get the check disabled.
 *
 * Like check-metric-registry.ts, this is a DETECTOR — it never rewrites the
 * generated file. `pnpm gen:column-values` does that, deliberately as a
 * human-run step so a data change that moves a value list is seen in review.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { declaredEnumDrift, COLUMN_VALUES_AS_OF } from "../src/features/ask/column-values.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const dataServiceDir = path.join(repoRoot, "artifacts", "data-service");
const generator = path.join(dataServiceDir, "scripts", "gen_column_values_ts.py");

/** The data-service venv when there is one (a worktree checkout has none), else whatever `python` resolves to. */
function pythonBin(): string {
  const venv = path.join(dataServiceDir, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(venv)) return venv;
  const posixVenv = path.join(dataServiceDir, ".venv", "bin", "python");
  if (fs.existsSync(posixVenv)) return posixVenv;
  return "python";
}

let stale = false;
try {
  const out = execFileSync(pythonBin(), [generator, "--check"], { cwd: dataServiceDir, encoding: "utf8" });
  console.log(out.trim());
} catch (err) {
  stale = true;
  const e = err as { stdout?: string; stderr?: string; message?: string };
  console.error(`\n${(e.stderr || e.stdout || e.message || "").trim()}\n`);
}

const drift = declaredEnumDrift();
if (drift.length > 0) {
  console.warn(
    `\nWARNING — hand-typed enumValues in schema.ts disagree with the real data (as of ${COLUMN_VALUES_AS_OF}).\n` +
      `A "missing" value EXISTS in the data but is rejected as an invalid filter value today:\n` +
      drift
        .map((d) => {
          const bits = [
            d.missing.length ? `missing from schema.ts: ${d.missing.join(", ")}` : "",
            d.extra.length ? `declared but never observed: ${d.extra.join(", ")}` : "",
          ].filter(Boolean);
          return `  - ${d.table}.${d.column} — ${bits.join("; ")}`;
        })
        .join("\n") +
      `\n\nFix by correcting enumValues, or by dropping the enum entirely and letting the column be a plain\n` +
      `string — its values are auto-discovered and cannot go stale (see ColumnDef.enumValues in schema.ts).\n`,
  );
}

if (stale) process.exit(1);
console.log(`OK — ${drift.length} declared-enum drift warning(s), generated file in sync.`);
