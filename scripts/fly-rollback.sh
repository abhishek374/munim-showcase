#!/bin/bash
# Roll a prod Fly app back to a previous release's image — no rebuild.
#
# Usage:
#   scripts/fly-rollback.sh <app> [version]
#
#   <app>      munim-intelligence | munim-data  (required)
#   [version]  release version to roll back to, e.g. v42 (optional —
#              defaults to the release immediately before the current one)
#
# Needs: flyctl logged in (or FLY_API_TOKEN set) and node (used to parse
# `flyctl releases --json` — not jq, which isn't installed on this machine).
#
# What this does NOT do: touch git/GitHub. `main` still points at whatever
# commit deploy-prod.yml last built. Rolling back here buys you time to fix
# forward — once the real fix lands and deploy-prod.yml runs again, that
# becomes prod again regardless of this rollback. To find which commit a
# past release corresponds to, match its date against `git tag -l 'prod-*'`.
set -euo pipefail

APP="${1:-}"
TARGET_VERSION="${2:-}"

if [[ -z "$APP" ]]; then
  echo "Usage: $0 <munim-intelligence|munim-data> [version]" >&2
  exit 1
fi
if [[ "$APP" != "munim-intelligence" && "$APP" != "munim-data" ]]; then
  echo "Refusing: '$APP' isn't a known prod app (munim-intelligence, munim-data)." >&2
  exit 1
fi
command -v flyctl >/dev/null || { echo "flyctl not found on PATH" >&2; exit 1; }
command -v node >/dev/null || { echo "node not found on PATH" >&2; exit 1; }

echo "Fetching release history for $APP..."
RELEASES_JSON="$(flyctl releases -a "$APP" --image --json)"

# Picks the target release and prints "version<TAB>image<TAB>description",
# or nothing if none match. Complete releases only; "current" is the first
# one, so the default target (no version given) is the one right after it.
read -r VERSION IMAGE DESC < <(node -e '
  const releases = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const complete = releases.filter(r => r.Status === "complete");
  const wanted = process.argv[1];
  const target = wanted
    ? complete.find(r => r.Version === parseInt(wanted.replace(/^v/, ""), 10))
    : complete[1];
  if (!target) process.exit(0);
  const image = target.ImageRef || target.Image || "";
  process.stdout.write([target.Version, image, target.Description || "(no description)"].join("\t") + "\n");
' "$TARGET_VERSION" <<< "$RELEASES_JSON") || true

if [[ -z "${VERSION:-}" ]]; then
  echo "Could not find a target release. Run 'flyctl releases -a $APP --image' and pick a version by hand." >&2
  exit 1
fi
if [[ -z "${IMAGE:-}" ]]; then
  echo "Release v$VERSION has no recorded image ref. Run 'flyctl releases -a $APP --image' and roll back manually with 'flyctl deploy -a $APP --image <ref>'." >&2
  exit 1
fi

echo
echo "About to roll back $APP to v$VERSION ($DESC)"
echo "  image: $IMAGE"
echo
read -r -p "Type 'yes' to deploy this image to $APP now: " CONFIRM
if [[ "$CONFIRM" != "yes" ]]; then
  echo "Aborted."
  exit 1
fi

flyctl deploy -a "$APP" --image "$IMAGE" --remote-only
