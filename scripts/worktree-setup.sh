#!/usr/bin/env bash
# Set up a .claude/worktrees/<name> checkout of Munim so an agent can typecheck
# and run targeted tests there WITHOUT touching the main checkout's node_modules.
#
#   bash scripts/worktree-setup.sh            # from inside the worktree: install + build libs + verify
#   bash scripts/worktree-setup.sh --check    # from anywhere: only the poisoning scan of the main checkout
#
# Why this exists (blueprint D3, 15-Sep-2026): a worktree starts with no
# node_modules, no .env and no lib dist (memory: munim-worktree-env), and a
# plain `pnpm install` run from inside one has rewritten symlinks in the MAIN
# checkout's node_modules to point at the worktree (memory:
# munim-worktree-symlink-poisoning) — an error that looks exactly like a real
# type conflict. This script installs, builds the libs, and then proves the
# main checkout was not touched; --check runs that proof alone.
#
# It deliberately does NOT copy .env into the worktree: with no DATABASE_URL a
# worktree cannot hit the live Neon database by accident. Scripts that need
# secrets read them from the main checkout at run time (see
# eval/ask-munim/checks and .claude/skills/munim-ask-eval).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The main checkout is the git common dir's parent; a worktree's .git is a FILE pointing there.
if [ -f "$here/.git" ]; then
  common="$(git -C "$here" rev-parse --git-common-dir)"
  main="$(cd "$common/.." && pwd)"
  in_worktree=1
else
  main="$here"
  in_worktree=0
fi

scan_main() {
  # Every package symlink under the main checkout's node_modules trees must resolve
  # INSIDE the main checkout — never into .claude/worktrees/.
  local bad=0
  echo "scanning $main for symlinks that point into a worktree…"
  for dir in "$main/node_modules" "$main"/artifacts/*/node_modules "$main"/lib/*/node_modules; do
    [ -d "$dir" ] || continue
    while IFS= read -r link; do
      target="$(readlink "$link" 2>/dev/null || true)"
      case "$target" in
        *".claude/worktrees/"*) echo "  POISONED: ${link#"$main"/} -> $target"; bad=$((bad + 1)) ;;
      esac
    done < <(find "$dir" -maxdepth 2 -type l 2>/dev/null)
  done
  if [ "$bad" -gt 0 ]; then
    echo "  $bad symlink(s) in the MAIN checkout point into a worktree. Fix from the MAIN checkout root:"
    echo "    cd \"$main\" && pnpm install --prefer-offline"
    echo "  (never from inside a worktree). Until then, deleting that worktree breaks the main build."
    return 1
  fi
  echo "  clean: no main-checkout symlink points into a worktree."
}

if [ "${1:-}" = "--check" ]; then
  scan_main
  exit $?
fi

if [ "$in_worktree" -eq 0 ]; then
  echo "This is the main checkout ($here). Nothing to set up here — run plain \`pnpm install\` if you need to." >&2
  echo "Use --check to scan the main checkout for worktree-poisoned symlinks." >&2
  exit 2
fi

echo "worktree: $here"
echo "main:     $main"

# Two supported modes — never mix them:
#   self-contained: the worktree has its OWN node_modules (this script installs it).
#                   `pnpm run` is then safe, because pnpm's verify-deps pre-check
#                   installs into this worktree, not the main checkout.
#   junction:       node_modules IS a junction/symlink to the main checkout's (the
#                   14-Sep recipe, memory munim-worktrees). Then pnpm must never run
#                   here — `pnpm run`'s verify-deps would re-link the MAIN tree —
#                   so only node_modules/.bin binaries are used, and @workspace/*
#                   imports resolve to the MAIN checkout's lib sources.
if [ -L "$here/node_modules" ] || { [ -d "$here/node_modules" ] && [ ! -d "$here/node_modules/.pnpm" ]; }; then
  mode=junction
  echo "mode: junction (node_modules points at the main checkout) — pnpm will not be run here."
else
  mode=self-contained
fi

# 1. Install INSIDE the worktree (self-contained mode only). pnpm resolves the
#    workspace root by walking up to the nearest pnpm-workspace.yaml, which is this
#    worktree's own copy, so the virtual store lands in $here/node_modules/.pnpm.
#    --prefer-offline reuses the machine's content-addressable store (the install
#    is ~10 min under OneDrive otherwise); --frozen-lockfile never rewrites
#    pnpm-lock.yaml from a worktree.
if [ "$mode" = self-contained ]; then
  if [ -d "$here/node_modules/.pnpm" ]; then
    echo "mode: self-contained — node_modules already present, skipping install (delete it to force one)."
  else
    echo "mode: self-contained — installing into this worktree."
    ( cd "$here" && pnpm install --prefer-offline --frozen-lockfile )
  fi
fi

# 2. Every @workspace/* link in THIS worktree must point into THIS worktree.
echo "checking this worktree's @workspace links…"
for dir in "$here"/artifacts/*/node_modules/@workspace "$here"/lib/*/node_modules/@workspace; do
  [ -d "$dir" ] || continue
  for link in "$dir"/*; do
    [ -L "$link" ] || continue
    target="$(readlink "$link")"
    case "$target" in
      "$here"/*|../*|./*) ;;
      *) echo "  WARNING: ${link#"$here"/} -> $target (outside this worktree)";;
    esac
  done
done

# 3. Build the libs (tsc --build) so api-server's typecheck does not report TS6305.
#    Through the binary, not `pnpm run`, so junction mode never triggers verify-deps.
( cd "$here" && ./node_modules/.bin/tsc --build )

# 4. Prove the main checkout was not touched.
scan_main

cat <<EOF

ready. In this worktree:
  pnpm --filter @workspace/api-server exec tsc -p tsconfig.json --noEmit     # typecheck
  npx vitest run src/features/ask/<file>.test.ts                              # targeted tests only (the guard hook blocks broad runs)
  DATA_SERVICE_URL=http://127.0.0.1:8097 …                                    # a data service started from this checkout; the deployed ones are private (AGENTS.md, "Reaching the data services")
There is no .env here on purpose. Never run \`pnpm install\` in this worktree again unless node_modules is gone.
EOF
