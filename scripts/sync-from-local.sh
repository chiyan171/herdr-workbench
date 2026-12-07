#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

if [ ! -f "$SRC/installed.json" ]; then
  echo "ERROR: $SRC/installed.json not found." >&2
  exit 1
fi

echo "==> Syncing non-builtin mods from $SRC -> $REPO_ROOT/overlay ..."
MODS="$(node -e '
const fs = require("fs");
const root = process.argv[1];
const inst = new Set(Object.keys(JSON.parse(fs.readFileSync(root + "/installed.json", "utf8"))).filter(k => !k.startsWith("layout:")));
console.log(fs.readdirSync(root + "/mods").filter(d => !inst.has(d) && fs.statSync(root + "/mods/" + d).isDirectory()).sort().join("\n"));
' "$SRC")"

while IFS= read -r m; do
  [ -n "$m" ] || continue
  mkdir -p "$REPO_ROOT/overlay/mods/$m"
  rsync -a --delete --exclude="gpui-kit.d.ts" --exclude=".DS_Store" "$SRC/mods/$m/" "$REPO_ROOT/overlay/mods/$m/"
done <<< "$MODS"

cp "$SRC/layouts/herdr-powertools.json" "$REPO_ROOT/overlay/layouts/herdr-powertools.json"
cp "$SRC/keys.json" "$REPO_ROOT/overlay/keys.json"
cp "$SRC/settings.json" "$REPO_ROOT/overlay/settings.json"

# Re-apply public sanitization rules automatically
node -e '
const fs = require("fs");
const root = process.argv[1];
// 1. Keep only standard public writers in git-panel/write.js (strip any private gateway model lines)
const wp = root + "/overlay/mods/git-panel/write.js";
if (fs.existsSync(wp)) {
  const lines = fs.readFileSync(wp, "utf8").split("\n").filter(l => !/id:\s*"codex:[^"]*\//.test(l));
  fs.writeFileSync(wp, lines.join("\n"));
}
// 2. Strip any hardcoded /Users/<name> node path from session-park/main.js
const sp = root + "/overlay/mods/session-park/main.js";
if (fs.existsSync(sp)) {
  const lines = fs.readFileSync(sp, "utf8").split("\n").filter(l => !/\/Users\/[^"]+\/bin\/node/.test(l));
  fs.writeFileSync(sp, lines.join("\n"));
}
' "$REPO_ROOT"

echo "==> Running privacy gate..."
node "$REPO_ROOT/scripts/check-privacy.mjs"

echo "==> Running property test suites..."
node --test "$REPO_ROOT/tests/"*.property.test.mjs

echo "==> Sync complete. Review with: git status && git diff --stat"
