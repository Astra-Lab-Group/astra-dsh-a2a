#!/usr/bin/env bash
# Build the WebUI client half.
#
# The harness client bundler (packages/client/tsdown.client.ts) only builds
# packages that are members of the dsh workspace, so this script deposits the
# source into a dsh checkout, builds there, and copies the bundle back.
#
# The deposited manifest is renamed to the plugin's own package name on purpose:
# the bundle stamps window.__ModuleLoader__.load({ id }) with the name it finds in
# package.json, and the host treats that id as the registration key for the boot
# graph row it is executing — which is the plugin id, because the plugin's
# package.json is what the server serves at <plugin-id>/client.js. Keeping the
# internal ui name here produced a bundle that loaded, registered under a key
# nothing executed, and so its panel never appeared on any surface.
#
# Usage: DSH_SRC=/path/to/dsh ./scripts/build-client.sh
set -euo pipefail

DSH_SRC="${DSH_SRC:?set DSH_SRC to a dsh checkout}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_ID="$(python3 -c 'import json;print(json.load(open("'"$REPO"'/package.json"))["name"])')"
TARGET="$DSH_SRC/packages/client/$(echo "$PLUGIN_ID" | tr -d '@/')-ui"

[ -d "$DSH_SRC/packages/client" ] || { echo "not a dsh checkout: $DSH_SRC" >&2; exit 1; }

mkdir -p "$TARGET"
rm -rf "$TARGET/src"
cp -r "$REPO/ui/src" "$REPO/ui/tsconfig.json" "$REPO/ui/tsdown.config.ts" "$TARGET/"
cp "$REPO/ui/package.json" "$TARGET/package.json"

# Stamp the plugin id as the registration key, while keeping the ui directory
# distinct from any same-named workspace package the checkout might already hold.
PLUGIN_ID="$PLUGIN_ID" TARGET="$TARGET" python3 - <<'PY'
import json, os
path = os.path.join(os.environ["TARGET"], "package.json")
manifest = json.load(open(path, encoding="utf8"))
manifest["name"] = os.environ["PLUGIN_ID"]
json.dump(manifest, open(path, "w", encoding="utf8"), indent=2)
open(path, "a").write("\n")
PY

(cd "$TARGET" && "$DSH_SRC/node_modules/.bin/tsdown")

mkdir -p "$REPO/lib"
# The bundle must not land on lib/client.js: that file is the shared A2A client module, compiled from
# src/client.ts and imported by the server half, so a browser bundle there makes `import` fail in Node and
# takes the whole plugin (and its host) down. The WebUI bundle is its own artefact, advertised through
# exports["./client"].
cp "$TARGET/lib/client.js" "$REPO/lib/ui.js"
[ -f "$TARGET/lib/client.js.map" ] && cp "$TARGET/lib/client.js.map" "$REPO/lib/ui.js.map"
echo "client bundle → $REPO/lib/ui.js  (registration id: $PLUGIN_ID)"
