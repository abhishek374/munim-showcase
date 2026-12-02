/**
 * Every ready-made question a user can see, per brand, as Markdown — the body
 * of d2c's `docs/review/suggested-questions.md` (the founder ticks each one
 * before a brand goes live).
 *
 *   pnpm --filter @workspace/api-server exec tsx scripts/list-suggested-questions.ts            # the demo (legacy lists)
 *   pnpm --filter @workspace/api-server exec tsx scripts/list-suggested-questions.ts <brandDir> # a brand folder (brand.json, capabilities.json, semantic_overlay.json)
 *
 * A brand's lists come from the one helper the app reads
 * (features/ask/preset-questions.ts `presetVerdicts`), with the dropped
 * candidates and why. The demo's lists, and the neutral set a brand sees while
 * its presets load, are read from the web app's source (the constants named
 * below), so the file never drifts from what ships.
 *
 * Reads files only: no database, no LLM, no network.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://none:none@127.0.0.1:1/none";
process.env.LOG_LEVEL ??= "silent"; // stdout is the Markdown

const ROOT = path.resolve(import.meta.dirname, "../..");
const WEB = path.join(ROOT, "web/src");

/** The string literals inside `const NAME = [ ... ]` / `NAME = { ... }` (or one property of it). */
function literalsOf(file: string, name: string, prop?: string): { line: number; q: string }[] {
  const text = readFileSync(path.join(WEB, file), "utf8");
  const start = text.search(new RegExp(`(?:const|let)\\s+${name}\\b[^=]*=`));
  if (start < 0) throw new Error(`${name} not found in ${file}`);
  // A single string constant: `const NAME =\n  "…"`.
  const eq = text.indexOf("=", start) + 1;
  const single = /^\s*(["'])((?:(?!\1)[^\\]|\\.)*)\1/.exec(text.slice(eq));
  if (single) {
    return [{ line: text.slice(0, eq + single[0].length).split("\n").length, q: single[2]!.replace(/\\(.)/g, "$1") }];
  }
  // The balanced [...] or {...} after the "=".
  const open = text.slice(eq).search(/[[{]/) + eq;
  let depth = 0;
  let end = open;
  let inStr: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") inStr = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  let body = text.slice(open, end + 1);
  let bodyStart = open;
  if (prop) {
    const m = new RegExp(`(?:^|[\\s{,])["']?${prop}["']?\\s*:\\s*\\[`).exec(body);
    if (!m) throw new Error(`${name}.${prop} not found in ${file}`);
    const s = m.index + m[0].length;
    const e = body.indexOf("]", s);
    bodyStart += s;
    body = body.slice(s, e);
  }
  const out: { line: number; q: string }[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
  for (let m; (m = re.exec(body)); ) {
    const q = (m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1");
    if (!q.trim() || /^(?:[\w-]+)$/.test(q)) continue; // keys / ids, not questions
    out.push({ line: text.slice(0, bodyStart + m.index).split("\n").length, q });
  }
  return out;
}

const box = (q: string, surface: string, source: string) => `| [ ] | ${surface} | ${q.replace(/\|/g, "\\|")} | ${source} |`;
const HEAD = ["| reviewed | surface | question | source |", "|---|---|---|---|"];

/** The demo / legacy lists, as shipped in the web app. */
function demoSection(): string[] {
  const rows: string[] = [];
  const add = (surface: string, file: string, name: string, prop?: string) => {
    for (const { line, q } of literalsOf(file, name, prop)) rows.push(box(q, surface, `${"artifacts/web/src/"}${file}:${line}`));
  };
  add("Ask landing cards + composer ghost text", "features/ask/api.ts", "SUGGESTIONS", "none");
  add("Ask about a board", "features/ask/api.ts", "SUGGESTIONS", "board");
  add("Ask about a tile", "features/ask/api.ts", "SUGGESTIONS", "tile");
  add("Pulse studio starters", "features/ask/api.ts", "SUGGESTIONS", "pulse");
  add("New-board starters", "features/ask/api.ts", "SUGGESTIONS", '"new-board"');
  add("Composer placeholder (rotating)", "features/ask/composer-hints.ts", "COMPOSER_HINTS");
  add("Board dock placeholder (rotating)", "features/boards/components/BoardAskPanel.tsx", "DOCK_HINTS");
  add("Pulse dock placeholder (rotating)", "features/pulse/components/PulseDock.tsx", "PULSE_HINTS");
  add("Actions dock placeholder", "features/actions/components/ActionsAskDock.tsx", "HINTS");
  add("Actions dock chips", "features/actions/components/ActionsAskDock.tsx", "CHIPS");
  add("Sidebar new-board seed", "components/layout/Sidebar.tsx", "NEW_BOARD_QUESTION");
  add("Metric dictionary Ask chips", "features/boards/pages/Metrics.tsx", "METRIC_CHIPS");
  return [
    "## Demo brand (legacy lists, GG Gifts retail chain)",
    "",
    "Shown in the public demo, to demo guests and in legacy mode (no brand folder). Unchanged by design.",
    "",
    ...HEAD,
    ...rows,
    "",
  ];
}

/** A brand's lists: what the presets helper keeps, then what it drops and why. */
async function brandSection(dir: string): Promise<string[]> {
  process.env["MUNIM_BRAND_DIR"] = path.resolve(dir);
  const { getBrand } = await import("../src/lib/brand-profile.js");
  const { PRESET_SURFACES, presetVerdicts, allPresetQuestions } = await import("../src/features/ask/preset-questions.js");
  const brand = getBrand();
  if (!brand) throw new Error(`${dir} is not a brand folder (brand.json missing or unreadable)`);
  const sets = allPresetQuestions()!;
  const id = brand.brand.brand_id ?? path.basename(dir);
  const label: Record<string, string> = {
    landing: "Ask landing cards + composer ghost text + follow-up starters",
    board: "Ask about a board",
    tile: "Ask about a tile",
    pulse: "Pulse studio starters",
    newBoard: "New-board seed (sidebar) + new-board starters",
    boardEdit: "Board dock placeholder + empty hint",
    actions: "Actions dock placeholder + chips",
    tour: "App tour, Ask step",
    dockExample: "Board / pulse dock data-question example",
    whatsapp: "WhatsApp greeting list",
  };
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const s of PRESET_SURFACES) {
    const verdicts = presetVerdicts(s) ?? [];
    for (const q of sets[s]) {
      const v = verdicts.find((x) => x.q === q);
      const src =
        v?.source === "reviewed"
          ? `${id} reviewed_questions (d2c presets.reviewed.json, eval-judged EXACT)`
          : v?.source === "overlay"
            ? `${id}/semantic_overlay.json sample_questions (d2c builder)`
            : "preset-questions.ts built-in";
      kept.push(box(q, `${label[s]} (\`${s}\`)`, src));
    }
    for (const v of verdicts.filter((x) => !x.kept)) dropped.push(`| ${s} | ${v.q.replace(/\|/g, "\\|")} | ${v.source} | ${v.reason ?? ""} |`);
  }
  // The neutral set (while the presets load, or a failed request) and the composer's fixed hints.
  const neutral: string[] = [];
  for (const s of PRESET_SURFACES) {
    for (const { line, q } of literalsOf("features/ask/presets.ts", "NEUTRAL_PRESETS", s)) {
      neutral.push(box(q, `${label[s]} (\`${s}\`), while loading`, `artifacts/web/src/features/ask/presets.ts:${line}`));
    }
  }
  const hints = literalsOf("features/ask/composer-hints.ts", "COMPOSER_HINTS").slice(1);
  const first = literalsOf("features/ask/composer-hints.ts", "BRAND_FIRST_HINT");
  const fixed = [...first, ...hints].map(({ line, q }) => box(q, "Composer placeholder (rotating)", `artifacts/web/src/features/ask/composer-hints.ts:${line}`));
  // The docks' fixed lines a brand keeps (the rest of each list is its presets, above).
  const fixedFrom = (surface: string, file: string, name: string, pick: (i: number) => boolean) =>
    literalsOf(file, name)
      .filter((_, i) => pick(i))
      .forEach(({ line, q }) => fixed.push(box(q, surface, `artifacts/web/src/${file}:${line}`)));
  fixedFrom("Board dock placeholder (rotating)", "features/boards/components/BoardAskPanel.tsx", "DOCK_HINTS", (i) => i === 0 || i === 3);
  fixedFrom("Pulse dock placeholder (rotating)", "features/pulse/components/PulseDock.tsx", "PULSE_HINTS", (i) => i === 0 || i === 2 || i === 3);
  fixedFrom("Pulse dock placeholder (rotating)", "features/pulse/components/PulseDock.tsx", "BRAND_CARD_HINT", () => true);
  fixedFrom("Metric dictionary Ask chips", "features/boards/pages/Metrics.tsx", "METRIC_CHIPS", () => true);
  return [
    `## ${brand.brand.display_name ?? id} (\`${id}\`)`,
    "",
    `Generated from \`${path.resolve(dir).replace(/\\/g, "/")}\`.`,
    "",
    "### Shown to the brand",
    "",
    ...HEAD,
    ...kept,
    ...fixed,
    "",
    "### Neutral set (while the brand's presets load, or if that request fails)",
    "",
    ...HEAD,
    ...neutral,
    "",
    "### Dropped for this brand (never shown)",
    "",
    "| surface | question | source | why |",
    "|---|---|---|---|",
    ...dropped,
    "",
  ];
}

const dir = process.argv[2];
const lines = dir ? await brandSection(dir) : demoSection();
process.stdout.write(lines.join("\n") + "\n");
process.exit(0);
