// The actions pass with ACTIONS_BOARD_SUMMARY=on, against a local brand: rule
// scans, the pattern scan (with the duplicate check), then every board's summary
// and the summary across boards. Prints each summary and its coverage.
// Spends Gemini (flex): one pattern call per holistic board, one per board, one overall.
import { writeFileSync } from "node:fs";

const out = process.argv[2] ?? "board-summary.md";
const wk = await import("../../../artifacts/api-server/src/features/materializations/worker.ts");
await wk.startMaterializationWorker();
const store = await import("../../../artifacts/api-server/src/features/boards/board-store.ts");
await store.seedBuiltinBoards().catch(() => undefined);
const pass = await import("../../../artifacts/api-server/src/features/actions/background-pass.ts");
const t0 = Date.now();
// "--summaries-only": the ledger as the last pass left it, only the summaries are rewritten.
const only = process.argv.includes("--summaries-only");
const sm = await import("../../../artifacts/api-server/src/features/actions/board-summary.ts");
const report = only ? { boards: [] as { slug: string; flagged: number; holistic: unknown }[] } : await pass.runActionsInvestigationPass({});
if (only) await sm.runBoardSummaries(null);
const { overall, boards } = await sm.listSummaries();
const lines: string[] = [`# Actions pass with board summaries (${Math.round((Date.now() - t0) / 1000)} s)`, "", "## Coverage", "", "| board | status | tiles with figures | covered | unavailable | open items | dropped (ungrounded) |", "|---|---|---|---|---|---|---|"];
for (const b of boards) lines.push(`| ${b.title} | ${b.status} | ${b.coverage.tilesWithFigures.length} | ${b.coverage.tilesCovered.length} | ${b.coverage.tilesUnavailable.length} | ${b.coverage.openItems} | ${b.coverage.droppedUngrounded} |`);
if (overall) lines.push("", `Overall: ${overall.status}, named ${overall.coverage.boardsNamed.length} of ${overall.coverage.boards.length} boards (missing: ${overall.coverage.boards.filter((t) => !overall.coverage.boardsNamed.includes(t)).join(", ") || "none"}), dropped ${overall.coverage.droppedUngrounded}.`);
const fmt = (h: string, p: { about: string; severity: string; text: string }[], a: string | null) => [h, ...p.map((x) => `- [${x.severity}] ${x.about}: ${x.text}`), `Action: ${a ?? "none"}`].join("\n");
if (overall) lines.push("", "## Actions across boards", "", "```", fmt(overall.headline, overall.points, overall.action), "```");
for (const b of boards) lines.push("", `## ${b.title}`, "", "```", fmt(b.headline, b.points, b.action), "```", `Uncovered tiles: ${b.coverage.tilesWithFigures.filter((t) => !b.coverage.tilesCovered.includes(t)).join("; ") || "none"}`);
lines.push("", "## Pass report", "", "```json", JSON.stringify(report.boards.map((r) => ({ slug: r.slug, flagged: r.flagged, holistic: r.holistic })), null, 1), "```");
writeFileSync(out, lines.join("\n") + "\n");
console.log(lines.slice(0, 14).join("\n"));
process.exit(0);
