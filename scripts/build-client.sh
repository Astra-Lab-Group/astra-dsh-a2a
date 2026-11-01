#!/usr/bin/env bash
# Build the WebUI client half.
#
# The harness client bundler (packages/client/tsdown.client.ts) only builds
# packages that are members of the dsh workspace, so this script deposits the
# source into a dsh checkout, builds there, and copies the bundle back.
#
# Usage: DSH_SRC=/path/to/dsh ./scripts/build-client.sh
set -euo pipefail

DSH_SRC="${DSH_SRC:?set DSH_SRC to a dsh checkout}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$DSH_SRC/packages/client/a2a-next-ui"

[ -d "$DSH_SRC/packages/client" ] || { echo "not a dsh checkout: $DSH_SRC" >&2; exit 1; }

mkdir -p "$TARGET"
cp -r "$REPO/ui/src" "$REPO/ui/package.json" "$REPO/ui/tsconfig.json" "$REPO/ui/tsdown.config.ts" "$TARGET/"

(cd "$TARGET" && "$DSH_SRC/node_modules/.bin/tsdown")

mkdir -p "$REPO/lib"
cp "$TARGET/lib/client.js" "$REPO/lib/client.js"
[ -f "$TARGET/lib/client.js.map" ] && cp "$TARGET/lib/client.js.map" "$REPO/lib/client.js.map"
echo "client bundle → $REPO/lib/client.js"
