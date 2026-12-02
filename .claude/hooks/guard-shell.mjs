// PreToolUse guard for Bash / PowerShell commands — the standing rules that used to
// live only as memory text (blueprint D1, 15-Sep-2026). Reads the hook JSON on stdin
// and denies with a reason; anything else passes silently.
//
//   1. never `git add -A` / `git add --all` / `git add .` — other sessions leave edits
//      in this shared checkout, and a blanket add commits their work under your name.
//   2. never a BROAD vitest run that reaches @workspace/api-server — its tests hit the
//      live Neon database (.env DATABASE_URL is the shared prod/dev DB); name test files.
//   3. never `fly deploy` / `flyctl deploy` to the prod apps by hand — prod deploys only
//      from main through .github/workflows/deploy-prod.yml.
//   4. never force eval run output into git — `git add -f` on eval/*/runs/ bypasses
//      the .gitignore that keeps transcripts and verdicts local (28-Sep-2026: they
//      were 1,402 of 2,960 tracked files). A run commits its Markdown readout only.
//   5. never a session-level read-only SET on the database — DATABASE_URL is Neon's
//      pooled address, shared by dev and prod, and the setting stays on the pooled
//      connection after the client has gone (28-Sep-2026: answers stopped saving on
//      prod for an hour). Catches a command that carries the SQL itself; a script
//      file is covered by the rule in AGENTS.md, not by this.
//   6. DENY any database-level change; only the founder runs it: a push to dev/main touching
//      schema or migration files, or a direct Neon / drizzle-kit command
//      (db-change-gate.mjs, shared with the d2c repo).
//
// Test: echo '{"tool_input":{"command":"git add -A"}}' | node .claude/hooks/guard-shell.mjs
import { readFileSync } from "node:fs";
import { dbChangeGate } from "./db-change-gate.mjs";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  process.exit(0);
}
const raw = String(input?.tool_input?.command ?? "");
if (!raw) process.exit(0);
// Judge the COMMAND, not the prose it carries: drop heredoc bodies (commit
// messages piped through `-F -`) and quoted -m / -F strings, which mention
// "vitest run" or "git add -A" exactly when they explain why we don't do it.
const cmd = raw
  .split(/<<-?\s*['"]?[A-Za-z_]+['"]?/)[0]
  .replace(/\s-m\s+"(?:[^"\\]|\\.)*"/g, " -m ''")
  .replace(/\s-m\s+'[^']*'/g, " -m ''");

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
  process.exit(0);
}

// 1. blanket git add
if (/\bgit\s+(?:-C\s+\S+\s+)?add\s+(?:[^\n;&|]*\s)?(?:-A\b|--all\b|\.(?:\s|$|;|&|\|)|:\/)/.test(cmd)) {
  deny(
    "Blocked by .claude/hooks/guard-shell.mjs: `git add -A` / `git add .` stages other sessions' uncommitted edits in this shared checkout. Run `git status --short` and `git add <the files you changed>`.",
  );
}

// 4. eval run output forced past the .gitignore
if (/\bgit\s+(?:-C\s+\S+\s+)?add(?=\s)[^\n;&|]*(?:\s-[A-Za-z]*f[A-Za-z]*\b|\s--force\b)/.test(cmd) && /\beval\/[^\s/]+\/runs\//.test(cmd.replace(/\\/g, "/"))) {
  deny(
    "Blocked by .claude/hooks/guard-shell.mjs: eval run output stays local. Transcripts, verdicts, generation.json, summary.json and results.csv under eval/*/runs/ are ignored on purpose; commit the run's README.md / report.md (no -f needed) and keep the rest on disk.",
  );
}

// 5. a session-level read-only SET through the pooled database. Read from the
// RAW command: the SQL usually sits in a heredoc or a quoted -c string. A
// commit or a PR that only writes about it is let through.
if (
  !/\bgit\s+(?:-C\s+\S+\s+)?commit\b|\bgh\s+(?:pr|issue)\b/.test(cmd) &&
  /\bSET\s+(?:SESSION\s+)?default_transaction_read_only\b|\bSET\s+SESSION\s+CHARACTERISTICS\b|default_transaction_read_only\s*=\s*(?:on|true|1)\b/i.test(raw)
) {
  deny(
    "Blocked by .claude/hooks/guard-shell.mjs: a session-level read-only SET stays on Neon's pooled connection and is handed to the prod and dev apps, whose writes then fail. Wrap the reads in one transaction instead: BEGIN READ ONLY; …; COMMIT; (or SET LOCAL inside a transaction). See AGENTS.md, Conventions and gotchas.",
  );
}

// 2. broad vitest reaching the api-server (live Neon DB)
// `pnpm test`, `pnpm run test`, `pnpm -r test`, `pnpm --filter <pkg> run test`, `npm test`, any vitest.
const runsTests = /\bvitest\b|\bpnpm\b[^\n;&|]*\btest\b|\bnpm\s+(?:run\s+)?test\b/.test(cmd);
if (runsTests) {
  const namesFiles = /\.(?:test|spec)\.[cm]?[jt]sx?\b/.test(cmd);
  const safePackage = /--filter\s+@workspace\/(?:web|mockup-sandbox|board-grammar|pulse-web-flow-text|api-spec|api-zod|api-client-react)\b|artifacts\/web\b|\blib\/(?:board-grammar|pulse-web-flow-text|api-spec|api-zod)\b/.test(cmd);
  if (!namesFiles && !safePackage) {
    deny(
      "Blocked by .claude/hooks/guard-shell.mjs: a broad vitest run reaches @workspace/api-server, whose tests hit the LIVE Neon database. Name the test files (e.g. `npx vitest run src/features/ask/graph.test.ts`) or scope to a package that has no DB (`--filter @workspace/web`).",
    );
  }
}

// 3. hand deploys to prod
if (/\b(?:fly|flyctl)\s+deploy\b/.test(cmd)) {
  const prodApp = /(?:-a|--app)\s+(?:munim-intelligence|munim-data)\b|fly\.(?:intelligence|data)-prod\.toml/.test(cmd);
  const devApp = /(?:-a|--app)\s+(?:munim-dev|munim-data-dev)\b|fly\.(?:intelligence|data)-dev\.toml/.test(cmd);
  if (prodApp || !devApp) {
    deny(
      "Blocked by .claude/hooks/guard-shell.mjs: prod deploys only from main via .github/workflows/deploy-prod.yml — never `fly deploy` to munim-intelligence / munim-data by hand. A dev deploy must name the dev app explicitly (`-c fly.intelligence-dev.toml --app munim-dev`).",
    );
  }
}
// 6. database-level changes need the founder's OK. DENY, not "ask": in auto
// permission mode an "ask" can be approved without reaching the founder
// (4-Oct-2026). The founder runs the command themselves.
const gate = dbChangeGate(cmd, String(input?.cwd ?? process.cwd()));
if (gate) {
  deny(`${gate.reason}\nOnly the founder may run this. Hand them the exact command to run in their own terminal.`);
}
process.exit(0);
