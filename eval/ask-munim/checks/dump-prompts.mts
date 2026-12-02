/**
 * Dump the static Ask prompts for the current environment, so a prompt edit can
 * be proved byte-identical in legacy mode and inspected in brand mode. No model
 * call, no database query (lib/db only needs a URL to import).
 *
 *   cd artifacts/api-server
 *   DATABASE_URL=postgres://x:x@127.0.0.1:1/none [MUNIM_BRAND_DIR=<brand folder>] \
 *     node --import tsx ../../eval/ask-munim/checks/dump-prompts.mts <out.json>
 *
 * Writes { name: text } plus a sha256 per prompt to stdout. Compare two dumps
 * with `node ../../eval/ask-munim/checks/dump-prompts.mts --diff a.json b.json`.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

if (process.argv[2] === "--diff") {
  const a = JSON.parse(readFileSync(process.argv[3]!, "utf8")) as Record<string, string>;
  const b = JSON.parse(readFileSync(process.argv[4]!, "utf8")) as Record<string, string>;
  let same = true;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const eq = a[k] === b[k];
    if (!eq) same = false;
    console.log(`${eq ? "same" : "DIFF"}  ${k}  ${sha(a[k] ?? "")} ${sha(b[k] ?? "")}`);
  }
  console.log(same ? "ALL IDENTICAL" : "DIFFERENCES FOUND");
  process.exit(same ? 0 : 1);
}

process.env.DATABASE_URL ??= "postgres://x:x@127.0.0.1:1/none";
process.env.GEMINI_API_KEY ??= "dump-prompts-makes-no-model-call";
const STORES = "  <STORE LIST>";
const planner = await import("../../../artifacts/api-server/src/features/ask/planner.js");
const steps = await import("../../../artifacts/api-server/src/features/ask/pipeline-steps.js");
const router = await import("../../../artifacts/api-server/src/features/ask/router-prompt.js");
const agent = await import("../../../artifacts/api-server/src/features/ask/agent-engine.js");
const standing = await import("../../../artifacts/api-server/src/features/ask/standing-context.js");
const core = await import("../../../artifacts/api-server/src/features/ask/core-guidelines.js");

const prompts: Record<string, string> = {
  planner_chat: planner.buildPlannerPrompt("chat" as never, STORES),
  planner_pulse: planner.buildPlannerPrompt("pulse" as never, STORES),
  semantic_index: planner.semanticIndex(),
  answer_system: steps.buildSystemPrompt(STORES, "<SNAPSHOT>", "<CONTEXT>", "<PLANNER>", undefined, undefined, undefined, "<GATHERED>"),
  semantic_context: steps.buildSemanticContext(),
  router_system: router.routerSystemPrompt(),
  agent_system: agent.agentSystemPrompt({ storeList: STORES }),
  standing_header: standing.STANDING_SNAPSHOT_HEADER,
  standing_rule: standing.STANDING_CONTEXT_RULE,
  core_guidelines: core.ASK_CORE_GUIDELINES,
};
// Ask v2 roles (ASK_ROLES=on): the shorter planner, the router with the reading, the composer.
if (process.env.ASK_ROLES === "on") {
  const roles = await import("../../../artifacts/api-server/src/features/ask/planner-roles.js");
  const composer = await import("../../../artifacts/api-server/src/features/ask/composer.js");
  prompts.planner_roles_static = roles.rolesPlannerStatic("chat" as never, STORES);
  prompts.router_system_roles = router.routerSystemPrompt(undefined, { roles: true });
  prompts.composer_system = composer.composerSystemPrompt();
}
writeFileSync(process.argv[2]!, JSON.stringify(prompts, null, 1));
for (const [k, v] of Object.entries(prompts)) console.log(`${k.padEnd(18)} ${String(v.length).padStart(7)} chars  ${sha(v)}`);
process.exit(0);
