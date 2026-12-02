#!/usr/bin/env node
// The ONE way a judge writes its output (round 6, 6-Oct-2026). Batch 5's scratch scripts
// (wv.py / w.py, hardcoded to runs/2026-10-05-batch5 with the verdicts pasted in) re-wrote an
// earlier round's verdicts long after that round was judged. This writer only writes inside a
// run folder that is OPEN for judging, and only under that folder's verdicts/ (or a judge-*.md
// beside them):
//
//   node eval/ask-munim/judge-out.mjs open  <run-dir>                        # the driver does this
//   node eval/ask-munim/judge-out.mjs write <run-dir> <arm|-> <id> < verdict.json
//   node eval/ask-munim/judge-out.mjs note  <run-dir> <judge-part.md> < text
//   node eval/ask-munim/judge-out.mjs close <run-dir>                        # judging is done
//
// <run-dir> must be eval/ask-munim/runs/<name>. `write` refuses a closed or never-opened run,
// an id or arm with a path in it, and an existing verdict (pass --replace to re-judge one, in the
// same open run). Once a round is closed nothing can write into it again: a later round judges
// into its own folder.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const RUNS = resolve(dirname(fileURLToPath(import.meta.url)), "runs");
const MARK = ".judge-open";

function die(msg) {
  console.error(`judge-out: ${msg}`);
  process.exit(2);
}

/** The run folder, resolved and proven to be a direct child of eval/ask-munim/runs/. */
export function runFolder(dir) {
  const abs = resolve(dir);
  const rel = relative(RUNS, abs);
  if (!rel || rel.startsWith("..") || rel.includes(sep) || rel.includes("/")) die(`${dir} is not a run folder directly under ${RUNS}`);
  return abs;
}

const safeName = (s, what) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) || s.includes("..")) die(`bad ${what}: ${s}`);
  return s;
};

function readStdin() {
  return readFileSync(0, "utf8");
}

export function main(argv) {
  const [cmd, dir, ...rest] = argv;
  if (!cmd || !dir) die("usage: open|write|note|close <run-dir> …");
  const run = runFolder(dir);
  const mark = join(run, MARK);
  switch (cmd) {
    case "open":
      mkdirSync(run, { recursive: true });
      writeFileSync(mark, `${new Date().toISOString()}\n`);
      console.log(`judge-out: ${basename(run)} open for judging`);
      return;
    case "close":
      if (existsSync(mark)) rmSync(mark);
      console.log(`judge-out: ${basename(run)} closed — nothing writes into it again`);
      return;
    case "write": {
      if (!existsSync(mark)) die(`${basename(run)} is not open for judging (closed, or never opened by the driver) — judge into the current round's folder`);
      const [arm, id, ...flags] = rest;
      if (!arm || !id) die("write needs <arm|-> <id>");
      const folder = arm === "-" ? join(run, "verdicts") : join(run, "verdicts", safeName(arm, "arm"));
      const file = join(folder, `${safeName(id, "id")}.json`);
      if (existsSync(file) && !flags.includes("--replace")) die(`${relative(RUNS, file)} exists — pass --replace to re-judge it in this open round`);
      let verdict;
      try {
        verdict = JSON.parse(readStdin());
      } catch (e) {
        die(`stdin is not JSON: ${e.message}`);
      }
      if (!verdict || typeof verdict !== "object" || verdict.id !== id) die(`the verdict's id must be "${id}"`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(file, `${JSON.stringify(verdict, null, 1)}\n`);
      console.log(`judge-out: wrote ${relative(RUNS, file)}`);
      return;
    }
    case "note": {
      if (!existsSync(mark)) die(`${basename(run)} is not open for judging`);
      const [name] = rest;
      if (!name || !/^judge[A-Za-z0-9._-]*\.md$/.test(name)) die("note needs a judge-*.md file name");
      writeFileSync(join(run, name), readStdin());
      console.log(`judge-out: wrote ${basename(run)}/${name}`);
      return;
    }
    default:
      die(`unknown command ${cmd}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
