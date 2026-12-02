// Database-change gate (founder rule, 4-Oct-2026): dev and prod share one Neon
// database, and a dev deploy runs its startup migrations on it. So anything that
// can change the database's shape needs the founder's OK first:
//
//   - a `git push` to dev or main whose commits touch schema / migration files;
//   - a command that talks to Neon directly, or runs drizzle-kit push / migrate.
//
// Returns { reason } when the founder must be asked, otherwise null. Shared by this
// repo's guard-shell.mjs; Munim's .claude/hooks keeps a copy of this file.
import { execFileSync } from "node:child_process";

// Paths whose change alters the database: Drizzle schemas, Munim's startup
// migrations (ensure-schema.ts), migration folders and drizzle configs.
const DB_PATH = /(?:^|\/)lib\/db\/|ensure-schema|(?:^|\/)migrations?\/|drizzle\.config/;
// Branches that deploy (dev auto-deploys dev; main auto-deploys prod).
const DEPLOY_BRANCHES = new Set(["dev", "main"]);

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
}

/** The repo a command runs in: `git -C <dir>`, a leading `cd <dir> &&`, else the hook's cwd. */
function repoDir(cmd, cwd) {
  const unq = (s) => s.replace(/^["']|["']$/g, "");
  const c = cmd.match(/\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/);
  if (c) return unq(c[1]);
  const d = cmd.match(/(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|\S+)\s*(?:&&|;)/);
  if (d) return unq(d[1]);
  return cwd;
}

/** [src, dst] refs of the first `git push`, or null. */
function pushRefs(cmd, dir) {
  const m = cmd.match(/\bgit\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?push\b([^\n;&|]*)/);
  if (!m) return null;
  const args = m[1].trim().split(/\s+/).filter((a) => a && !a.startsWith("-"));
  const refspec = args[1];
  if (!refspec) {
    const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    let dst = branch;
    try {
      dst = git(dir, ["rev-parse", "--abbrev-ref", "@{u}"]).replace(/^[^/]+\//, "");
    } catch {}
    return [branch, dst];
  }
  const [src, dst] = refspec.includes(":") ? refspec.split(":") : [refspec, refspec];
  return [src || "HEAD", dst.replace(/^refs\/heads\//, "")];
}

export function dbChangeGate(cmd, cwd) {
  if (/neon\.tech|\bneonctl\b|\bdrizzle-kit\s+(?:push|migrate)\b/.test(cmd)) {
    return {
      reason:
        "Database gate (.claude/hooks/db-change-gate.mjs): this command talks to the shared Neon database or migrates it. Dev and prod share it, so the founder approves every database-level change.",
    };
  }
  if (!/\bgit\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?push\b/.test(cmd)) return null;
  const dir = repoDir(cmd, cwd);
  let refs;
  try {
    refs = pushRefs(cmd, dir);
  } catch {
    return null;
  }
  if (!refs || !DEPLOY_BRANCHES.has(refs[1])) return null;
  const [src, dst] = refs;
  let files;
  try {
    files = git(dir, ["diff", "--name-only", `origin/${dst}...${src}`]).split("\n").filter(Boolean);
  } catch {
    return {
      reason: `Database gate: could not list what this push to ${dst} changes, so it cannot rule out a database change. Approve only if you know it has none.`,
    };
  }
  const hits = files.filter((f) => DB_PATH.test(f));
  if (!hits.length) return null;
  return {
    reason: `Database gate: this push to ${dst} changes database schema / migration files, which run on the shared Neon database (dev and prod share it):\n${hits.map((f) => `  - ${f}`).join("\n")}\nApprove only after reviewing these changes.`,
  };
}
